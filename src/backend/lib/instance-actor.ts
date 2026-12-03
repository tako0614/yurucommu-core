import { eq } from "drizzle-orm";
import { instanceActor, type Database } from "../../db/index.ts";
import { generateKeyPair } from "./ap-signing.ts";
import type { Logger } from "./logger.ts";

export const INSTANCE_ACTOR_USERNAME = "community";

export type InstanceActorResult = {
  apId: string;
  preferredUsername: string;
  name: string | null;
  summary: string | null;
  publicKeyPem: string;
  privateKeyPem: string;
  joinPolicy: string;
  postingPolicy: string;
  visibility: string;
};

type InstanceActorContext = {
  get(key: "db"): Database;
  readonly env: { readonly APP_URL: string };
};

function projectInstanceActor(
  row: typeof instanceActor.$inferSelect,
): InstanceActorResult {
  return {
    apId: row.apId,
    preferredUsername: row.preferredUsername,
    name: row.name,
    summary: row.summary,
    publicKeyPem: row.publicKeyPem,
    privateKeyPem: row.privateKeyPem,
    joinPolicy: row.joinPolicy,
    postingPolicy: row.postingPolicy,
    visibility: row.visibility,
  };
}

function projectFetchSigner(
  row: Pick<InstanceActorResult, "apId" | "privateKeyPem">,
): RemoteFetchSigner {
  return { keyId: `${row.apId}#main-key`, privateKeyPem: row.privateKeyPem };
}

/**
 * The signing identity used to HTTP-sign an outbound actor GET so instances
 * running in authorized-fetch / secure mode (which 401 unsigned GETs) will
 * serve the actor document. `keyId` must resolve to a publicly-fetchable key
 * (e.g. the instance actor's `#main-key`) so the remote can verify us.
 */
export interface RemoteFetchSigner {
  keyId: string;
  privateKeyPem: string;
}

/**
 * Load the instance actor's signing identity straight from the DB (there is
 * exactly one instance actor row per deployment), WITHOUT lazy-creating it.
 * Returns null if the row does not exist yet — callers then fall back to an
 * unsigned fetch. Used by paths that have only a `db` handle (e.g. inbound
 * signature verification) and not the request context the lazy-creating
 * `getInstanceFetchSigner(c)` needs.
 */
export async function getInstanceFetchSignerByDb(
  db: Database,
): Promise<RemoteFetchSigner | null> {
  const row = await db.query.instanceActor.findFirst({
    columns: { apId: true, privateKeyPem: true },
  });
  if (!row?.privateKeyPem) return null;
  return projectFetchSigner(row);
}

export function createInstanceActorAccess(log: Pick<Logger, "error">) {
  /**
   * Process-local in-flight lock for `getInstanceActor`. Two concurrent
   * cold-start callers used to race: each would observe a missing row,
   * each would generate its own RSA keypair, and the loser of the insert
   * would simply drop its key. That is correct (because `onConflictDoNothing`
   * keeps the winner's row) but wasteful — RSA generation is ~250ms.
   *
   * Cloudflare D1 does not support `SELECT FOR UPDATE`, so the synthetic
   * advisory lock here is a single in-process Promise keyed by AP-ID. Across
   * processes / D1 shards the race is still resolved by the database's
   * conflict-do-nothing semantics, but the local lock keeps the hot path
   * cheap when the same worker isolate receives a burst of concurrent
   * requests.
   */
  const inFlightInstanceActor = new Map<string, Promise<InstanceActorResult>>();

  async function getInstanceActor(
    c: InstanceActorContext,
  ): Promise<InstanceActorResult> {
    const db = c.get("db");
    const baseUrl = c.env.APP_URL;
    const apId = `${baseUrl}/ap/actor`;

    // Hot path: row exists, no lock acquisition needed.
    const existing = await db.query.instanceActor.findFirst({
      where: eq(instanceActor.apId, apId),
    });
    if (existing) {
      return projectInstanceActor(existing);
    }

    // Cold path: serialise lazy-create through the synthetic advisory lock.
    const inflight = inFlightInstanceActor.get(apId);
    if (inflight) return await inflight;

    const promise = (async (): Promise<InstanceActorResult> => {
      try {
        // Re-check under lock. Some other in-isolate caller may have created
        // the row between our initial findFirst and lock acquisition.
        const racy = await db.query.instanceActor.findFirst({
          where: eq(instanceActor.apId, apId),
        });
        if (racy) {
          return projectInstanceActor(racy);
        }

        // NO interactive transaction: the production runtime is Cloudflare D1,
        // whose drizzle driver does not support `db.transaction()` (it throws),
        // which previously made this cold path 500 on every call — the instance
        // actor row could never be lazily created, breaking `/ap/actor` and any
        // path that signs as the instance actor. The insert is idempotent on the
        // natural primary key (`ap_id`) via `onConflictDoNothing`, so concurrent
        // creators race safely: the loser's insert is a no-op and BOTH re-read
        // the winner's row (and thus the winner's keypair) via the trailing
        // findFirst — no transaction is needed for correctness here.
        const { publicKeyPem, privateKeyPem } = await generateKeyPair();
        const now = new Date().toISOString();
        await db
          .insert(instanceActor)
          .values({
            apId,
            preferredUsername: INSTANCE_ACTOR_USERNAME,
            name: "Yurucommu",
            summary: "Yurucommu Community",
            publicKeyPem,
            privateKeyPem,
            joinPolicy: "open",
            postingPolicy: "members",
            visibility: "public",
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: instanceActor.apId });

        const created = await db.query.instanceActor.findFirst({
          where: eq(instanceActor.apId, apId),
        });
        if (!created) {
          throw new Error("Failed to load instance actor after lazy-create");
        }

        return projectInstanceActor(created);
      } catch (err) {
        log.error("getInstanceActor failed", {
          event: "ap.instance_actor.lazy_create_failed",
          apId,
          error: err,
        });
        throw err;
      } finally {
        inFlightInstanceActor.delete(apId);
      }
    })();

    inFlightInstanceActor.set(apId, promise);
    return await promise;
  }

  /**
   * Build the authorized-fetch signing identity from the instance actor. Used to
   * HTTP-sign outbound actor/object GETs so secure-mode remotes serve the
   * document. The `keyId` matches the `#main-key` fragment the served instance
   * actor doc (`GET /ap/actor`) exposes, so the remote can fetch + verify it.
   */
  async function getInstanceFetchSigner(
    c: InstanceActorContext,
  ): Promise<RemoteFetchSigner> {
    const instance = await getInstanceActor(c);
    return projectFetchSigner(instance);
  }

  /** @internal Test-only helper for inspecting the synthetic lock. */
  const __instanceActorInternals = {
    inflightSize: () => inFlightInstanceActor.size,
    clear: () => inFlightInstanceActor.clear(),
  };

  return { getInstanceActor, getInstanceFetchSigner, __instanceActorInternals };
}
