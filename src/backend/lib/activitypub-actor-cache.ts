/**
 * Canonical remote-actor fetch + parse + cache helper.
 *
 * Before this module existed, four separate code paths (inbox cold-cache fill,
 * Move-target refresh, delivery resolve-actor, and remote-follow) each inlined
 * their own fetch/parse/guard/upsert block with *divergent* column sets. The
 * inbox path in particular omitted `outbox` / `followersUrl` / `sharedInbox`,
 * so which columns a cached actor row carried depended on whichever path
 * happened to fetch it first. `sharedInbox` is the primary fan-out target for
 * Mastodon-scale servers, so a row first seen via the inbox path silently lost
 * the column that drives delivery — a federation-correctness bug.
 *
 * This helper owns the single canonical SUPERSET cache-field shape and the
 * one fetch/guard/upsert flow, so every cached actor row is now populated
 * identically regardless of entry path.
 */
import { and, eq, notExists, sql } from "drizzle-orm";
import {
  actorCache,
  type D1Statement,
  remoteActorFetchFailures,
  remoteActorTombstones,
  runBatch,
} from "../../db/index.ts";
import type { Database } from "../../db/index.ts";
import { isSafeRemoteUrl } from "./ssrf.ts";
import { signRequest } from "./ap-signing.ts";
import { fetchWithTimeout } from "./federation-fetch.ts";
import {
  tryParseRemoteActor,
  type RemoteActorDocument,
} from "./activitypub-validators.ts";
import { normalizeActivityPubActorId } from "./activitypub-actor-identity.ts";
import type { RemoteFetchSigner } from "./instance-actor.ts";
import {
  parseRetryAfterSeconds,
  type ActorCacheFailureResult,
} from "./remote-actor-fetch-failures.ts";
export {
  getInstanceFetchSignerByDb,
  type RemoteFetchSigner,
} from "./instance-actor.ts";

const DEFAULT_FETCH_TIMEOUT_MS = 15000;

/**
 * Remote actor display fields are attacker-controlled — bounded only by the
 * fetched document size, which can run to megabytes. The cached `name` /
 * `summary` / `preferredUsername` columns are rendered verbatim in every feed
 * row and search result, so an unbounded value bloats those payloads (and the
 * handle the client builds). Truncate at the single cache chokepoint, mirroring
 * the local profile caps (display name 50, summary 500). `rawJson` keeps the
 * full document for re-parsing; only the indexed/rendered columns are bounded.
 */
const MAX_REMOTE_NAME_LENGTH = 50;
const MAX_REMOTE_SUMMARY_LENGTH = 500;
const MAX_REMOTE_USERNAME_LENGTH = 100;

function boundField(s: string | null | undefined, max: number): string | null {
  if (typeof s !== "string" || s.length === 0) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/** Drizzle insert-values shape for the `actor_cache` table. */
type ActorCacheInsert = typeof actorCache.$inferInsert;

/**
 * The ONE canonical superset of columns written to `actor_cache`. Every fetch
 * path goes through this so no entry point can silently drop a column (notably
 * `outbox` / `followersUrl` / `sharedInbox`, the delivery-relevant ones).
 */
export function buildActorCacheFields(
  data: RemoteActorDocument,
): Omit<ActorCacheInsert, "apId" | "createdAt"> {
  return {
    type: data.type || "Person",
    preferredUsername: boundField(
      data.preferredUsername,
      MAX_REMOTE_USERNAME_LENGTH,
    ),
    name: boundField(data.name, MAX_REMOTE_NAME_LENGTH),
    summary: boundField(data.summary, MAX_REMOTE_SUMMARY_LENGTH),
    iconUrl: data.icon?.url || null,
    inbox: data.inbox!,
    outbox: data.outbox || null,
    followersUrl: data.followers || null,
    followingUrl: data.following || null,
    sharedInbox: data.endpoints?.sharedInbox || null,
    publicKeyId: data.publicKey?.id || null,
    publicKeyPem: data.publicKey?.publicKeyPem || null,
    rawJson: JSON.stringify(data),
    lastFetchedAt: new Date().toISOString(),
  };
}

export type ActorCacheResult =
  | { ok: true; data: RemoteActorDocument; row: typeof actorCache.$inferSelect }
  | ActorCacheFailureResult;

function canonicalRemoteActorTombstoneId(actorApId: string): string {
  return normalizeActivityPubActorId(actorApId) ?? actorApId;
}

/** Return the durable self-Delete authority for one actor identity, if any. */
export async function getRemoteActorTombstone(
  db: Database,
  actorApId: string,
): Promise<typeof remoteActorTombstones.$inferSelect | null> {
  return (
    (await db
      .select()
      .from(remoteActorTombstones)
      .where(
        eq(
          remoteActorTombstones.actorApId,
          canonicalRemoteActorTombstoneId(actorApId),
        ),
      )
      .get()) ?? null
  );
}

export async function isRemoteActorTombstoned(
  db: Database,
  actorApId: string,
): Promise<boolean> {
  return (await getRemoteActorTombstone(db, actorApId)) !== null;
}

export interface FetchAndUpsertActorCacheOptions {
  /** Fetch timeout in ms. Defaults to 15s. */
  timeout?: number;
  /**
   * `"upsert"` (default) refreshes an existing row via `onConflictDoUpdate`.
   * `"insert"` is cache-when-absent: it uses `onConflictDoNothing`, so a row
   * that already exists is left untouched and the just-fetched `row` is still
   * returned by re-reading it.
   */
  mode?: "upsert" | "insert";
  /**
   * When `"require-key"`, an actor document without a `publicKey.publicKeyPem`
   * is rejected with `missing_public_key`. Defaults to `"allow-keyless"`,
   * matching the refresh/delivery paths that tolerate a missing key.
   */
  publicKey?: "require-key" | "allow-keyless";
  /**
   * When provided, the outbound GET is HTTP-signed with this identity so a
   * remote running in authorized-fetch / secure mode serves the document
   * instead of 401ing the unsigned request. Omit for plain (unsigned) fetches.
   */
  signer?: RemoteFetchSigner;
}

export type CacheRemoteActorDocumentOptions = Pick<
  FetchAndUpsertActorCacheOptions,
  "mode" | "publicKey"
>;

/**
 * Validate and persist an already-fetched remote actor document.
 *
 * This is the single successful-write authority for `actor_cache`: the cache
 * mutation and deletion of any older terminal/cooldown/lease row are committed
 * atomically. Indexed fields come from the bounded parsed shape while
 * `rawJson` preserves the original document, including extension fields such
 * as `attachment`, `alsoKnownAs`, and `endpoints.rtcSignal`.
 */
export async function cacheRemoteActorDocument(
  db: Database,
  expectedActorApId: string,
  rawDocument: unknown,
  options: CacheRemoteActorDocumentOptions = {},
): Promise<ActorCacheResult> {
  const { mode = "upsert", publicKey = "allow-keyless" } = options;

  if (!isSafeRemoteUrl(expectedActorApId)) {
    return { ok: false, reason: "missing_inbox" };
  }

  const data = tryParseRemoteActor(rawDocument);
  if (!data) return { ok: false, reason: "invalid_document" };
  if (data.id !== expectedActorApId) {
    return { ok: false, reason: "id_mismatch" };
  }
  if (
    !data.inbox ||
    !isSafeRemoteUrl(data.id) ||
    !isSafeRemoteUrl(data.inbox)
  ) {
    return { ok: false, reason: "missing_inbox" };
  }
  if (publicKey === "require-key" && !data.publicKey?.publicKeyPem) {
    return { ok: false, reason: "missing_public_key" };
  }

  const fields = {
    ...buildActorCacheFields(data),
    rawJson: JSON.stringify(rawDocument),
  };
  const tombstoneActorApId = canonicalRemoteActorTombstoneId(data.id);
  const tombstoneAbsent = () =>
    notExists(
      db
        .select({ actorApId: remoteActorTombstones.actorApId })
        .from(remoteActorTombstones)
        .where(eq(remoteActorTombstones.actorApId, tombstoneActorApId)),
    );
  // Keep the tombstone predicate inside the INSERT statement. A preflight
  // read would leave a check/write gap in which Delete(Actor) could commit and
  // then be undone by this stale network response.
  const candidate = db
    .select({
      apId: sql<string>`${data.id}`.as("ap_id"),
      type: sql<string>`${fields.type}`.as("type"),
      preferredUsername: sql<string | null>`${fields.preferredUsername}`.as(
        "preferred_username",
      ),
      name: sql<string | null>`${fields.name}`.as("name"),
      summary: sql<string | null>`${fields.summary}`.as("summary"),
      iconUrl: sql<string | null>`${fields.iconUrl}`.as("icon_url"),
      inbox: sql<string>`${fields.inbox}`.as("inbox"),
      outbox: sql<string | null>`${fields.outbox}`.as("outbox"),
      followersUrl: sql<string | null>`${fields.followersUrl}`.as(
        "followers_url",
      ),
      followingUrl: sql<string | null>`${fields.followingUrl}`.as(
        "following_url",
      ),
      sharedInbox: sql<string | null>`${fields.sharedInbox}`.as("shared_inbox"),
      publicKeyId: sql<string | null>`${fields.publicKeyId}`.as(
        "public_key_id",
      ),
      publicKeyPem: sql<string | null>`${fields.publicKeyPem}`.as(
        "public_key_pem",
      ),
      rawJson: sql<string>`${fields.rawJson}`.as("raw_json"),
      lastFetchedAt: sql<string>`${fields.lastFetchedAt}`.as("last_fetched_at"),
      createdAt: sql<string>`datetime('now')`.as("created_at"),
    })
    .from(sql`(SELECT 1) AS actor_cache_candidate`)
    .where(tombstoneAbsent());
  const write =
    mode === "insert"
      ? db.insert(actorCache).select(candidate).onConflictDoNothing()
      : db
          .insert(actorCache)
          .select(candidate)
          .onConflictDoUpdate({ target: actorCache.apId, set: fields });
  const clearFailure = db
    .delete(remoteActorFetchFailures)
    .where(
      and(eq(remoteActorFetchFailures.actorApId, data.id), tombstoneAbsent()),
    );

  await runBatch(db, [
    write as unknown as D1Statement,
    clearFailure as unknown as D1Statement,
  ]);

  if (await isRemoteActorTombstoned(db, data.id)) {
    return { ok: false, reason: "actor_tombstoned" };
  }
  const row = await db
    .select()
    .from(actorCache)
    .where(eq(actorCache.apId, data.id))
    .get();
  if (!row) {
    // Delete may have committed after the first tombstone read and removed the
    // row. Recheck so the caller observes terminal deletion, not availability.
    if (await isRemoteActorTombstoned(db, data.id)) {
      return { ok: false, reason: "actor_tombstoned" };
    }
    return { ok: false, reason: "fetch_failed" };
  }

  return { ok: true, data, row };
}

/**
 * Fetch a remote actor document, validate it, and upsert it into
 * `actor_cache` using the single canonical column set. Returns a discriminated
 * result so callers can surface their own error responses while still sharing
 * the fetch/guard/upsert logic.
 *
 * Guards (in order): SSRF safety on the requested URL, HTTP ok, parseable
 * actor document, `id` equals the requested URL, inbox present and SSRF-safe,
 * and (optionally) a public key present.
 */
export async function fetchAndUpsertActorCache(
  db: Database,
  actorApId: string,
  options: FetchAndUpsertActorCacheOptions = {},
): Promise<ActorCacheResult> {
  const {
    timeout = DEFAULT_FETCH_TIMEOUT_MS,
    mode = "upsert",
    publicKey = "allow-keyless",
    signer,
  } = options;

  if (!isSafeRemoteUrl(actorApId)) {
    return { ok: false, reason: "missing_inbox" };
  }

  let raw: unknown;
  try {
    const headers: Record<string, string> = {
      Accept: "application/activity+json, application/ld+json",
    };
    if (signer) {
      // Authorized-fetch: sign the bodyless GET as the instance actor so a
      // secure-mode remote (which 401s unsigned GETs) serves the document.
      // signRequest covers `(request-target) host date` for a bodyless request.
      Object.assign(
        headers,
        await signRequest(signer.privateKeyPem, signer.keyId, "GET", actorApId),
      );
    }
    const res = await fetchWithTimeout(actorApId, {
      headers,
      timeout,
    });
    if (!res.ok) {
      return {
        ok: false,
        reason: "fetch_not_ok",
        status: res.status,
        retryAfterSeconds: parseRetryAfterSeconds(
          res.headers.get("retry-after"),
          Date.now(),
        ),
      };
    }
    raw = await res.json();
  } catch {
    return { ok: false, reason: "fetch_failed" };
  }
  return await cacheRemoteActorDocument(db, actorApId, raw, {
    mode,
    publicKey,
  });
}
