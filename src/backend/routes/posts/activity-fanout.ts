import { and, eq, isNull } from "drizzle-orm";
import {
  activities,
  communities,
  runBatch,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";
import { activityApId, generateId } from "../../lib/ap-ids.ts";
import { prepareDeliveryFanoutJob } from "../../lib/delivery/fanout-outbox.ts";
import {
  enqueueFanoutToCommunity,
  enqueueFanoutToFollowers,
} from "../../lib/delivery/queue.ts";
import { logger } from "../../lib/logger.ts";
import type { Env } from "../../types.ts";

// Keep the established component name for fanout logs.
const log = logger.child({ component: "posts.queries" });

/** Merge extra recipient IRIs into a cc array, de-duplicating and dropping empties. */
export function mergeCc(cc: string[], extra: string[]): string[] {
  const seen = new Set(cc);
  const out = [...cc];
  for (const iri of extra) {
    if (iri && !seen.has(iri)) {
      seen.add(iri);
      out.push(iri);
    }
  }
  return out;
}

type Visibility = "public" | "unlisted" | "followers" | "direct";

function assertNever(x: never): never {
  throw new Error(`Unhandled visibility: ${JSON.stringify(x)}`);
}

function classifyVisibility(value: string): Visibility {
  switch (value) {
    case "public":
    case "unlisted":
    case "followers":
    case "direct":
      return value;
    default:
      // Unknown visibility (e.g. from external AP server) — fail closed
      // by treating as direct (no public delivery, equivalent to the
      // previous `{to:[], cc:[]}` default).
      return "direct";
  }
}

const PUBLIC_URL = "https://www.w3.org/ns/activitystreams#Public";

/** Compute to/cc fields from visibility for ActivityPub delivery. */
export function buildAddressing(
  visibility: string,
  followersUrl: string,
): { to: string[]; cc: string[] } {
  const publicUrl = PUBLIC_URL;
  const narrowed = classifyVisibility(visibility);
  switch (narrowed) {
    case "public":
      return { to: [publicUrl], cc: [followersUrl] };
    case "unlisted":
      return { to: [followersUrl], cc: [publicUrl] };
    case "followers":
      return { to: [followersUrl], cc: [] };
    case "direct":
      return { to: [], cc: [] };
    default:
      return assertNever(narrowed);
  }
}

export type CommunityAddressingTarget = {
  apId: string;
  followersUrl: string;
};

/**
 * Compute the stored object addressing (to/cc/audience) for a post.
 *
 * For a community-scoped post the reach is the COMMUNITY, not the open public
 * timeline: the community Group actor and its followers collection are placed
 * in `to`, and the community is recorded in `audience`. Because the public /
 * home feed filters on `audienceJson = "[]"`, a non-empty audience is exactly
 * what keeps the post out of those feeds while keeping it visible in the
 * community-scoped feed (which filters by `communityApId`). `#Public` is
 * downgraded to `cc` (unlisted-style) so the post is not boosted into the
 * federated public stream even when the post visibility is "public".
 *
 * For a non-community post this returns empty arrays, preserving the prior
 * object defaults (the activity-level addressing in the Create still drives
 * follower delivery).
 */
export function buildCommunityObjectAddressing(
  visibility: string,
  community: CommunityAddressingTarget | null,
): { to: string[]; cc: string[]; audience: string[] } {
  if (!community) {
    return { to: [], cc: [], audience: [] };
  }
  const narrowed = classifyVisibility(visibility);
  const to = [community.apId, community.followersUrl];
  const cc: string[] = [];
  if (narrowed === "public" || narrowed === "unlisted") {
    cc.push(PUBLIC_URL);
  }
  return { to, cc, audience: [community.apId] };
}

/**
 * Persist an outbound ActivityPub activity WITHOUT any follower/community
 * fanout. Used when the only recipients are explicit (e.g. a "direct" post
 * whose reach is exactly its mentioned actors), so the activity is on record
 * for direct per-actor delivery but is never broadcast to the follower graph.
 */
export async function persistActivity(
  db: Database,
  activity: { id: string; type: string; actor: string; [key: string]: unknown },
  objectApIdValue: string,
): Promise<void> {
  await db.insert(activities).values({
    apId: activity.id,
    type: activity.type,
    actorApId: activity.actor,
    objectApId: objectApIdValue,
    rawJson: JSON.stringify(activity),
    direction: "outbound",
  });
}

/** Persist an outbound ActivityPub activity and enqueue federation fanout. */
export type PreparedActivityFanout = {
  readonly statements: readonly [D1Statement, ...D1Statement[]];
  /** Best-effort Queue wakeup; the durable intent is already in statements. */
  publish(): Promise<void>;
};

/**
 * Prepare an outbound Activity + durable follower-fanout intent without
 * executing either statement. Callers that also mutate local state can place
 * these statements in the SAME D1 batch and avoid a local-only partial commit.
 */
export async function preparePersistAndFanout(
  db: Database,
  env: Env,
  activity: { id: string; type: string; actor: string; [key: string]: unknown },
  objectApIdValue: string,
): Promise<PreparedActivityFanout> {
  const preparedFanout = await prepareDeliveryFanoutJob(db, {
    kind: "followers",
    activityId: activity.id,
    targetApId: activity.actor,
  });
  return {
    statements: [
      db.insert(activities).values({
        apId: activity.id,
        type: activity.type,
        actorApId: activity.actor,
        objectApId: objectApIdValue,
        rawJson: JSON.stringify(activity),
        direction: "outbound",
      }) as D1Statement,
      preparedFanout.statement,
    ],
    async publish() {
      try {
        await enqueueFanoutToFollowers(env, activity.id, activity.actor);
      } catch (err) {
        log.error("Failed to enqueue federation fanout", {
          event: "posts.fanout.enqueue_failed",
          activityType: activity.type,
          activityId: activity.id,
          actor: activity.actor,
          error: err,
        });
      }
    },
  };
}

/** Persist an outbound ActivityPub activity and enqueue federation fanout. */
export async function persistAndFanout(
  db: Database,
  env: Env,
  activity: { id: string; type: string; actor: string; [key: string]: unknown },
  objectApIdValue: string,
): Promise<void> {
  const prepared = await preparePersistAndFanout(
    db,
    env,
    activity,
    objectApIdValue,
  );
  await runBatch(db, prepared.statements);
  await prepared.publish();
}

/**
 * Persist an outbound activity and fan it out to a COMMUNITY's audience
 * (members + community followers) instead of the author's personal followers.
 * Used for community-scoped posts so reach == community.
 */
export async function preparePersistAndFanoutToCommunity(
  db: Database,
  env: Env,
  activity: { id: string; type: string; actor: string; [key: string]: unknown },
  objectApIdValue: string,
  communityApId: string,
): Promise<PreparedActivityFanout> {
  // Announce-relay: for a new post (Create), the GROUP re-broadcasts it to its
  // followers as its OWN Announce (Lemmy/Mobilizon convention) so the post is
  // attributed to the community and reaches remote followers whose server
  // cannot enumerate the group's follower collection. The Announce is signed by
  // the community (its actor) at delivery time, appears in the community outbox
  // (the outbox query keys on actorApId == group), and is delivered to REMOTE
  // followers in place of the raw author Create; LOCAL members still get the
  // Create. Edit/Delete (Update/Delete) relay the activity directly (no
  // announce) for now.
  // Only PUBLIC communities federate as Group actors (their actor/inbox/outbox
  // are served + followable; a private community 404s). So only a public
  // community gets a Group Announce — building one for a private community
  // would mint a `cc: Public` activity that, while currently undelivered (a
  // private community has no remote followers) and unserved (its outbox 404s),
  // would leak into the outbox the moment the community is flipped public.
  let isPublicCommunity = false;
  if (activity.type === "Create") {
    const row = await db
      .select({ visibility: communities.visibility })
      .from(communities)
      .where(
        and(eq(communities.apId, communityApId), isNull(communities.deletedAt)),
      )
      .get();
    if (!row) {
      log.warn("Skipped fanout for a retired community", {
        event: "posts.fanout.community_retired",
        activityId: activity.id,
        communityApId,
      });
      return {
        statements: [
          db.insert(activities).values({
            apId: activity.id,
            type: activity.type,
            actorApId: activity.actor,
            objectApId: objectApIdValue,
            rawJson: JSON.stringify(activity),
            direction: "outbound",
          }) as D1Statement,
        ],
        async publish() {},
      };
    }
    isPublicCommunity = row.visibility === "public";
  }

  let announceActivityId: string | undefined;
  let announceStatement: D1Statement | undefined;
  if (activity.type === "Create" && isPublicCommunity) {
    const baseUrl = env.APP_URL;
    announceActivityId = activityApId(baseUrl, generateId());
    const announce = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: announceActivityId,
      type: "Announce",
      actor: communityApId,
      object: objectApIdValue,
      to: [`${communityApId}/followers`],
      cc: [PUBLIC_URL],
      published: new Date().toISOString(),
    };
    announceStatement = db.insert(activities).values({
      apId: announceActivityId,
      type: "Announce",
      actorApId: communityApId,
      objectApId: objectApIdValue,
      rawJson: JSON.stringify(announce),
      direction: "outbound",
    }) as D1Statement;
  }

  const preparedFanout = await prepareDeliveryFanoutJob(db, {
    kind: "community",
    activityId: activity.id,
    targetApId: communityApId,
    ...(announceActivityId ? { announceActivityId } : {}),
  });
  const statements: D1Statement[] = [
    db.insert(activities).values({
      apId: activity.id,
      type: activity.type,
      actorApId: activity.actor,
      objectApId: objectApIdValue,
      rawJson: JSON.stringify(activity),
      direction: "outbound",
    }) as D1Statement,
  ];
  if (announceStatement) statements.push(announceStatement);
  statements.push(preparedFanout.statement);
  return {
    statements: statements as [D1Statement, ...D1Statement[]],
    async publish() {
      try {
        await enqueueFanoutToCommunity(
          env,
          activity.id,
          communityApId,
          announceActivityId,
        );
      } catch (err) {
        log.error("Failed to enqueue community federation fanout", {
          event: "posts.fanout.community_enqueue_failed",
          activityType: activity.type,
          activityId: activity.id,
          actor: activity.actor,
          communityApId,
          error: err,
        });
      }
    },
  };
}

export async function persistAndFanoutToCommunity(
  db: Database,
  env: Env,
  activity: { id: string; type: string; actor: string; [key: string]: unknown },
  objectApIdValue: string,
  communityApId: string,
): Promise<void> {
  const prepared = await preparePersistAndFanoutToCommunity(
    db,
    env,
    activity,
    objectApIdValue,
    communityApId,
  );
  await runBatch(db, prepared.statements);
  await prepared.publish();
}
