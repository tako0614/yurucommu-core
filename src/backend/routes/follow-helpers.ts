import type { Context } from "hono";
import { and, eq, sql } from "drizzle-orm";
import type { Env, Variables } from "../types.ts";
import type { D1Statement, Database } from "../../db/index.ts";
import {
  activities,
  actorCache,
  actors,
  follows,
  inbox,
  runBatch,
} from "../../db/index.ts";
import { activityApId, generateId, isLocal } from "../lib/ap-ids.ts";
import { isSafeRemoteUrl } from "../lib/ssrf.ts";
import { enqueueDeliveryToActor } from "../lib/delivery/queue.ts";
import { prepareDeliveryResolutionJobs } from "../lib/delivery/resolution-outbox.ts";
import { isActorBlockedStrict } from "../lib/blocklist.ts";
import { isTrustedRemoteActivityId } from "../lib/remote-activity-id.ts";
import {
  isUniqueConstraintError,
  parseJsonObject,
  parseNonEmptyString,
} from "../lib/parse-helpers.ts";
import { fetchAndUpsertActorCache } from "../lib/activitypub-actor-cache.ts";
import { actorIsBlockedBy } from "../lib/post-visibility.ts";
import { getInstanceFetchSigner } from "./activitypub/query-helpers.ts";
import { requireActor } from "./actors-helpers.ts";
import { logger } from "../lib/logger.ts";

const log = logger.child({ component: "follow.helpers" });

const REMOTE_FETCH_TIMEOUT_MS = 10000;

export type HonoContext = Context<{ Bindings: Env; Variables: Variables }>;

export type RemoteActor = {
  id: string;
  type?: string;
  preferredUsername?: string;
  name?: string;
  summary?: string;
  icon?: { url?: string };
  inbox?: string;
  outbox?: string;
  followers?: string;
  following?: string;
  endpoints?: { sharedInbox?: string };
  publicKey?: { id?: string; publicKeyPem?: string };
};

export type RequestContext = {
  actor: { ap_id: string };
  body: Record<string, unknown>;
  baseUrl: string;
  db: Database;
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export { isUniqueConstraintError, parseJsonObject, parseNonEmptyString };

export function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const parsed = value
    .map((v) => parseNonEmptyString(v))
    .filter((v): v is string => v !== null);
  if (parsed.length !== value.length) return null;
  return parsed;
}

export function buildApActivity(
  type: string,
  actorId: string,
  object: unknown,
  id: string,
): Record<string, unknown> {
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id,
    type,
    actor: actorId,
    object,
    published: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/**
 * Extracts the authenticated actor and parsed JSON body from a request.
 * Returns a Response on auth or parse failure, or the extracted context on success.
 */
export async function requireActorAndBody(
  c: HonoContext,
): Promise<RequestContext | Response> {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;
  const body = await parseJsonObject(c);
  if (!body) {
    return c.json({ error: "Invalid request body", code: "BAD_REQUEST" }, 400);
  }
  return { actor, body, baseUrl: c.env.APP_URL, db: c.get("db") };
}

export function isResponse(
  value: RequestContext | Response,
): value is Response {
  return value instanceof Response;
}

// ---------------------------------------------------------------------------
// Activity helpers
// ---------------------------------------------------------------------------

/**
 * Prepare an outbound Activity and its durable first-hop delivery intent so a
 * relationship mutation can co-commit them in one D1 batch.
 */
export type PreparedActivityDelivery = {
  readonly id: string;
  readonly statements: readonly [D1Statement, ...D1Statement[]];
  publish(): Promise<void>;
};

export async function prepareActivityDelivery(
  env: Env,
  db: Database,
  baseUrl: string,
  type: string,
  actorId: string,
  object: unknown,
  recipientApId: string,
  objectApId?: string | null,
): Promise<PreparedActivityDelivery> {
  const id = activityApId(baseUrl, generateId());
  const activity = buildApActivity(type, actorId, object, id);
  const recipientBlocked = await isActorBlockedStrict(db, recipientApId);
  const preparedResolution = recipientBlocked
    ? { statements: [] }
    : await prepareDeliveryResolutionJobs(db, [
        { activityId: id, recipientActorApId: recipientApId },
      ]);

  return {
    id,
    statements: [
      db.insert(activities).values({
        apId: id,
        type,
        actorApId: actorId,
        objectApId: objectApId || undefined,
        rawJson: JSON.stringify(activity),
        direction: "outbound",
      }) as D1Statement,
      ...preparedResolution.statements,
    ],
    async publish() {
      if (recipientBlocked) return;
      try {
        await enqueueDeliveryToActor(env, id, recipientApId);
      } catch (error) {
        log.error("Failed to publish prepared activity delivery wakeup", {
          event: "follow.activity.delivery_wakeup_failed",
          activityType: type,
          activityId: id,
          recipient: recipientApId,
          error,
        });
      }
    },
  };
}

/** Creates an outbound AP activity and durable delivery intent. */
export async function createAndDeliverActivity(
  env: Env,
  db: Database,
  baseUrl: string,
  type: string,
  actorId: string,
  object: unknown,
  recipientApId: string,
  objectApId?: string | null,
): Promise<void> {
  const prepared = await prepareActivityDelivery(
    env,
    db,
    baseUrl,
    type,
    actorId,
    object,
    recipientApId,
    objectApId,
  );
  await runBatch(db, prepared.statements);
  await prepared.publish();
}

/**
 * Resolve the peer-facing id for a follow edge's stored activity id.
 *
 * Inbound follow edges persist the origin-bound INTERNAL activity id (the
 * inbox stamps `activity.id` before dispatch so no remote string escapes into
 * internal keys). An Accept/Reject crosses the boundary in the OTHER
 * direction: the remote peer matches `object` against the Follow id IT
 * minted, so echoing our internal `.../inbound-<hash>` id leaves the peer's
 * edge pending forever. The original envelope survives in
 * activities.raw_json — echo its id, but only when it is a bounded id on the
 * requester's own origin (the same trust rule the inbox applies on the way
 * in). Anything else falls back to the stored id, which is already correct
 * for local requesters and for the outbound-follow edges we minted ourselves.
 */
export async function resolvePeerFollowActivityId(
  db: Database,
  requesterApId: string,
  storedActivityApId: string | null,
): Promise<string | null> {
  if (!storedActivityApId) return storedActivityApId;
  let rawJson: string | null | undefined;
  try {
    const row = await db
      .select({ rawJson: activities.rawJson })
      .from(activities)
      .where(eq(activities.apId, storedActivityApId))
      .get();
    rawJson = row?.rawJson;
  } catch {
    return storedActivityApId;
  }
  if (!rawJson) return storedActivityApId;
  let wireId: string;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const candidate =
      parsed && typeof parsed === "object"
        ? (parsed as { id?: unknown }).id
        : undefined;
    if (typeof candidate !== "string") return storedActivityApId;
    wireId = candidate;
  } catch {
    return storedActivityApId;
  }
  if (!isTrustedRemoteActivityId(wireId, requesterApId)) {
    return storedActivityApId;
  }
  return wireId;
}

/**
 * Delivers an Accept or Reject activity to a remote requester.
 * No-op if the requester is local.
 */
export async function deliverResponseIfRemote(
  env: Env,
  db: Database,
  baseUrl: string,
  type: "Accept" | "Reject",
  actorId: string,
  requesterApId: string,
  originalActivityApId: string | null,
): Promise<void> {
  const prepared = await prepareResponseIfRemote(
    env,
    db,
    baseUrl,
    type,
    actorId,
    requesterApId,
    originalActivityApId,
  );
  if (!prepared) return;
  await runBatch(db, prepared.statements);
  await prepared.publish();
}

export async function prepareResponseIfRemote(
  env: Env,
  db: Database,
  baseUrl: string,
  type: "Accept" | "Reject",
  actorId: string,
  requesterApId: string,
  originalActivityApId: string | null,
): Promise<PreparedActivityDelivery | null> {
  if (isLocal(requesterApId, baseUrl)) return null;
  const peerActivityApId = await resolvePeerFollowActivityId(
    db,
    requesterApId,
    originalActivityApId,
  );
  return await prepareActivityDelivery(
    env,
    db,
    baseUrl,
    type,
    actorId,
    peerActivityApId,
    requesterApId,
    peerActivityApId,
  );
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

/**
 * Finds a pending follow request where `requesterApId` is trying to follow `targetApId`.
 */
export async function findPendingFollow(
  db: Database,
  requesterApId: string,
  targetApId: string,
) {
  return db
    .select()
    .from(follows)
    .where(
      and(
        eq(follows.followerApId, requesterApId),
        eq(follows.followingApId, targetApId),
        eq(follows.status, "pending"),
      ),
    )
    .get();
}

// ---------------------------------------------------------------------------
// Follow flow handlers
// ---------------------------------------------------------------------------

export async function handleLocalFollow(
  c: HonoContext,
  db: Database,
  baseUrl: string,
  actor: { ap_id: string },
  targetApId: string,
) {
  const target = await db
    .select({ isPrivate: actors.isPrivate })
    .from(actors)
    .where(eq(actors.apId, targetApId))
    .get();
  if (!target) return c.json({ error: "Target actor not found" }, 404);

  // A blocked actor must not be able to follow / send a follow request to (and
  // notify) the target who blocked them, nor re-establish a follow edge to a
  // public account that blocked them. Same not-found shape so the block is not
  // leaked; mirrors the story-like / DM block guard.
  if (await actorIsBlockedBy(db, targetApId, actor.ap_id)) {
    return c.json({ error: "Target actor not found" }, 404);
  }

  const status = target.isPrivate ? "pending" : "accepted";
  const id = activityApId(baseUrl, generateId());
  const now = new Date().toISOString();
  const followActivity = buildApActivity("Follow", actor.ap_id, targetApId, id);

  try {
    const followInsert = db.insert(follows).values({
      followerApId: actor.ap_id,
      followingApId: targetApId,
      status,
      activityApId: id,
      acceptedAt: status === "accepted" ? now : null,
    });
    const activityInsert = db.insert(activities).values({
      apId: id,
      type: "Follow",
      actorApId: actor.ap_id,
      objectApId: targetApId,
      rawJson: JSON.stringify(followActivity),
      direction: "local",
    });
    const inboxInsert = db.insert(inbox).values({
      actorApId: targetApId,
      activityApId: id,
      read: 0,
    });

    if (status === "accepted") {
      // Co-commit the edge, both increments, ActivityPub ledger row, and target
      // inbox notification in ONE batch. A later activity/inbox failure used to
      // return 500 after the accepted relationship and counts had already
      // committed; the route's existing-edge guard then made every retry a 400,
      // permanently hiding the missing activity/notification. The whole local
      // follow is one authority mutation, so a failure leaves nothing behind.
      // Increments stay guarded by NOT EXISTS(edge), evaluated before the
      // in-batch insert, so a concurrent duplicate cannot double-count.
      const edgeAbsent = sql`NOT EXISTS (SELECT 1 FROM ${follows} WHERE ${follows.followerApId} = ${actor.ap_id} AND ${follows.followingApId} = ${targetApId})`;
      await runBatch(db, [
        db
          .update(actors)
          .set({ followingCount: sql`${actors.followingCount} + 1` })
          .where(and(eq(actors.apId, actor.ap_id), edgeAbsent)),
        db
          .update(actors)
          .set({ followerCount: sql`${actors.followerCount} + 1` })
          .where(and(eq(actors.apId, targetApId), edgeAbsent)),
        followInsert,
        activityInsert,
        inboxInsert,
      ]);
    } else {
      // A private-account request is the same atomic authority mutation minus
      // accepted-edge counters: never retain an invisible pending request when
      // its activity or inbox notification could not be stored.
      await runBatch(db, [followInsert, activityInsert, inboxInsert]);
    }
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return c.json({ error: "Already following or pending" }, 400);
    }
    throw error;
  }

  return c.json({ success: true, status });
}

export async function handleRemoteFollow(
  c: HonoContext,
  db: Database,
  baseUrl: string,
  actor: { ap_id: string },
  targetApId: string,
) {
  if (!isSafeRemoteUrl(targetApId)) {
    return c.json({ error: "Invalid target_ap_id" }, 400);
  }

  let cachedActorRow = await db
    .select()
    .from(actorCache)
    .where(eq(actorCache.apId, targetApId))
    .get();

  if (!cachedActorRow) {
    // Sign the actor GET as the instance actor so a remote running in
    // authorized-fetch / secure mode (which 401s unsigned GETs) serves the
    // document — otherwise following anyone on such an instance silently fails
    // at resolution.
    const result = await fetchAndUpsertActorCache(db, targetApId, {
      timeout: REMOTE_FETCH_TIMEOUT_MS,
      mode: "upsert",
      signer: await getInstanceFetchSigner(c),
    });
    if (!result.ok) {
      switch (result.reason) {
        case "fetch_not_ok":
          return c.json({ error: "Could not fetch remote actor" }, 400);
        case "id_mismatch":
          return c.json({ error: "Remote actor id mismatch" }, 400);
        case "invalid_document":
        case "missing_inbox":
        case "missing_public_key":
          return c.json({ error: "Invalid remote actor data" }, 400);
        case "fetch_failed":
        default:
          return c.json({ error: "Failed to fetch remote actor" }, 400);
      }
    }
    cachedActorRow = result.row;
  }

  if (!cachedActorRow?.inbox || !isSafeRemoteUrl(cachedActorRow.inbox)) {
    return c.json({ error: "Invalid inbox URL" }, 400);
  }

  const preparedDelivery = await prepareActivityDelivery(
    c.env,
    db,
    baseUrl,
    "Follow",
    actor.ap_id,
    targetApId,
    targetApId,
    targetApId,
  );

  try {
    await runBatch(db, [
      db.insert(follows).values({
        followerApId: actor.ap_id,
        followingApId: targetApId,
        status: "pending",
        activityApId: preparedDelivery.id,
      }),
      ...preparedDelivery.statements,
    ]);
  } catch (e) {
    log.error("Failed to create remote follow", {
      event: "follow.remote.create_failed",
      actor: actor.ap_id,
      target: targetApId,
      error: e,
    });
    return c.json({ error: "Failed to follow remote actor" }, 500);
  }

  await preparedDelivery.publish();
  return c.json({ success: true, status: "pending" });
}
