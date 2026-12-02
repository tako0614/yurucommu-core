import type { Database } from "../../../../db/index.ts";
import { and, eq, exists, sql } from "drizzle-orm";
import {
  activities,
  actors,
  deliveryResolutions,
  follows,
} from "../../../../db/index.ts";
import {
  activityApId,
  generateId,
  isLocal,
} from "../../../federation-helpers.ts";
import { prepareDeliveryResolutionJobs } from "../../../lib/delivery/resolution-outbox.ts";
import { isSameActivityPubActor } from "../../../lib/activitypub-actor-identity.ts";
import { isActorBlockedStrict } from "../../../lib/blocklist.ts";
import { actorSuppressesInteractionFrom } from "../../../lib/post-visibility.ts";
import { logger } from "../../../lib/logger.ts";
import { resolveInboundActivityReference } from "../inbound-activity-reference.ts";
import {
  acceptRetainedFollowDirection,
  severFollowDirection,
} from "../../../lib/follow-edge-mutations.ts";
import {
  type Activity,
  type InboundDatabaseAccess,
  getActivityObject,
  getActivityObjectId,
  typeIncludes,
} from "../inbox-types.ts";
import {
  findFollowByActivityId,
  findFollowByFollowerIdentity,
  runBatch,
  undoInteraction,
  upsertActivityAndNotify,
} from "./inbox-shared-helpers.ts";

type ActorRow = typeof actors.$inferSelect;
type FollowDependencies = InboundDatabaseAccess & {
  readonly enqueueAccept: (
    activityId: string,
    recipientActorApId: string,
  ) => Promise<void>;
};
type FollowReference = {
  followerApId: string;
  followingApId: string;
  status: string;
};

const log = logger.child({ component: "activitypub.inbox.follow" });

function authorizesFollowUndo(
  follow: FollowReference,
  actor: string,
  recipientApId: string,
  activityId: string | null,
): boolean {
  if (!isSameActivityPubActor(follow.followerApId, actor)) {
    log.warn("Undo(Follow) actor mismatch", {
      event: "ap.undo.follow.actor_mismatch",
      actor,
      followOwner: follow.followerApId,
      activityId,
    });
    return false;
  }
  if (follow.followingApId !== recipientApId) {
    log.warn("Undo(Follow) recipient mismatch", {
      event: "ap.undo.follow.recipient_mismatch",
      actor,
      recipient: recipientApId,
      followedActor: follow.followingApId,
      activityId,
    });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Follow handler
// ---------------------------------------------------------------------------

export async function handleFollow(
  dependencies: FollowDependencies,
  activity: Activity,
  recipient: ActorRow,
  actor: string,
  baseUrl: string,
  sourceActivityId: string = activity.id || "",
) {
  const db = dependencies.getDb();

  // A Follow from an actor the recipient has personally blocked OR muted must be
  // dropped at write time. Without this, a suppressed remote could re-follow
  // (auto-accepting on a public recipient → followerCount++ + a follow
  // notification + an Accept, so the remote actor resumes receiving fan-out),
  // or surface in the owner's
  // follow-request list. `actor` is the HTTP-signature-verified signer. The inbox
  // already ACKs, so dropping here causes no retry storm and does not leak the
  // recipient's moderation choice to the sender.
  if (await actorSuppressesInteractionFrom(db, recipient.apId, actor)) {
    return;
  }

  const activityId = activity.id || activityApId(baseUrl, generateId());

  const now = new Date().toISOString();

  // Was the edge already present BEFORE this dispatch? Exact keys are the
  // steady-state path; the helper also recognizes a pre-invariant cosmetic
  // spelling so a retry cannot create a second logical edge. The original
  // insert + counter transition committed atomically, but notification/Accept
  // persistence can still fail afterwards. Only that SAME Follow may repair
  // those effects; a different Follow cannot replace the retained relationship.
  const existingEdge = await findFollowByFollowerIdentity(
    db,
    actor,
    recipient.apId,
  );
  if (existingEdge && existingEdge.activityApId !== activityId) return;
  const status =
    existingEdge?.status ?? (recipient.isPrivate ? "pending" : "accepted");
  if (status !== "pending" && status !== "accepted") return;

  // #COUNTER-SYM (crash-retry convergence): the followers-edge insert and the
  // recipient.followerCount +1 MUST commit together. Previously the edge was
  // inserted (onConflictDoNothing) and, for an auto-accept recipient, the count
  // was bumped in a SEPARATE statement gated on `isNewFollow`; under the
  // claim/processed re-dispatch model a crash between the insert and the +1, then
  // a peer retry (whose no-op insert sets isNewFollow=false → early return),
  // permanently SKIPPED the increment → a follower UNDER-count. Co-commit the
  // insert and the increment in one atomic batch (mirrors handleAccept / handleAdd).
  //
  // The increment runs BEFORE the insert, guarded by a correlated
  // `NOT EXISTS(edge)` subquery, so it fires only when THIS batch is the one that
  // creates the edge (the absent edge is observed in pre-insert state) AND only
  // for an 'accepted' (non-private) recipient. A duplicate Follow, or a retry
  // after the edge already existed, sees the edge present → the guard is false and
  // the insert is a no-op, so the count can neither double-bump nor under-count.
  // For a private recipient the edge inserts as 'pending' with no count change.
  if (!existingEdge && status === "accepted") {
    const edgeAbsent = sql`NOT EXISTS (SELECT 1 FROM ${follows} WHERE ${follows.followerApId} = ${actor} AND ${follows.followingApId} = ${recipient.apId})`;
    await runBatch(db, [
      db
        .update(actors)
        .set({ followerCount: sql`${actors.followerCount} + 1` })
        .where(and(eq(actors.apId, recipient.apId), edgeAbsent)),
      db
        .insert(follows)
        .values({
          followerApId: actor,
          followingApId: recipient.apId,
          status,
          activityApId: activityId,
          acceptedAt: now,
        })
        .onConflictDoNothing(),
    ]);
  } else if (!existingEdge) {
    // Private recipient: follow stays pending, no count change.
    await db
      .insert(follows)
      .values({
        followerApId: actor,
        followingApId: recipient.apId,
        status,
        activityApId: activityId,
        acceptedAt: null,
      })
      .onConflictDoNothing();
  }

  // Store activity and add to inbox (AP Native notification)
  await upsertActivityAndNotify(
    db,
    activityId,
    "Follow",
    actor,
    recipient.apId,
    activity,
    recipient.apId,
  );

  // Only an accepted relationship may reply; a retained pending approval is
  // never promoted merely because the recipient's privacy setting changed.
  if (status === "accepted" && !isLocal(actor, baseUrl)) {
    // Preserve the outbound producer's moderation gate before creating its
    // durable intent. The producer rechecks it before Queue publication.
    if (await isActorBlockedStrict(db, actor)) return;

    // Wire Follow ids can be reused by same-origin sibling actors. A retained
    // response is reusable only with a positive durable recipient binding;
    // an orphan legacy response cannot be attributed from its wire id alone.
    const retainedAccept = await db
      .select({ apId: activities.apId })
      .from(activities)
      .where(
        and(
          eq(activities.type, "Accept"),
          eq(activities.actorApId, recipient.apId),
          eq(activities.objectApId, sourceActivityId || activityId),
          eq(activities.direction, "outbound"),
          exists(
            db
              .select({ id: deliveryResolutions.id })
              .from(deliveryResolutions)
              .where(
                and(
                  eq(deliveryResolutions.activityApId, activities.apId),
                  eq(deliveryResolutions.recipientActorApId, actor),
                ),
              ),
          ),
        ),
      )
      .limit(1)
      .get();
    if (retainedAccept) {
      await dependencies.enqueueAccept(retainedAccept.apId, actor);
      return;
    }

    const acceptId = activityApId(baseUrl, generateId());
    const acceptActivity = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: acceptId,
      type: "Accept",
      actor: recipient.apId,
      // Echo the peer's bounded protocol id, not our origin-bound internal
      // ledger id. Remote servers match Accept.object to their Follow id.
      object: sourceActivityId || activityId,
    };

    // Commit the response with its exact recipient intent so a failed outbox
    // write cannot leave a new ambiguous orphan Accept. Wakeup remains trailing.
    const prepared = await prepareDeliveryResolutionJobs(db, [
      { activityId: acceptId, recipientActorApId: actor },
    ]);
    await runBatch(db, [
      db.insert(activities).values({
        apId: acceptId,
        type: "Accept",
        actorApId: recipient.apId,
        objectApId: sourceActivityId || activityId,
        rawJson: JSON.stringify(acceptActivity),
        direction: "outbound",
      }),
      ...prepared.statements,
    ]);

    // Outbound delivery must be async (no remote POST in request path).
    await dependencies.enqueueAccept(acceptId, actor);
  }
}

// ---------------------------------------------------------------------------
// Accept handler
// ---------------------------------------------------------------------------

export async function handleAccept(
  dependencies: InboundDatabaseAccess,
  activity: Activity,
  actor: string | null,
) {
  const db = dependencies.getDb();
  const followId = getActivityObjectId(activity);
  if (!followId) return;

  const follow = await findFollowByActivityId(db, followId);
  if (
    !follow ||
    (follow.status !== "pending" && follow.status !== "accepted")
  ) {
    return;
  }

  // Only the followed party may Accept the follow. The signing actor is bound to
  // its domain upstream, so without this a different-domain actor that learned
  // the follow activity id could flip someone else's pending follow to accepted.
  if (!isSameActivityPubActor(follow.followingApId, actor)) return;

  const now = new Date().toISOString();

  // Converge legacy cosmetic duplicates to one logical accepted relation. The
  // shared mutation derives the counter delta from the accepted rows that
  // actually exist, so pending->accepted adds one, a retry adds zero, and two
  // accepted spellings repair back to one in the same atomic batch.
  await acceptRetainedFollowDirection(
    db,
    follow.followerApId,
    follow.followingApId,
    now,
  );
}

// ---------------------------------------------------------------------------
// Reject handler
// ---------------------------------------------------------------------------

export async function handleReject(
  dependencies: InboundDatabaseAccess,
  activity: Activity,
  actor: string | null,
) {
  const db = dependencies.getDb();
  const followId = getActivityObjectId(activity);
  if (!followId) return;

  const follow = await findFollowByActivityId(db, followId);
  if (!follow) return;

  // Only the followed party may Reject the follow (see handleAccept).
  if (!isSameActivityPubActor(follow.followingApId, actor)) return;

  // A remote followee can Reject an ALREADY-ACCEPTED follow to terminate it
  // (Mastodon does this on lock + remove-follower). Remove every cosmetically
  // equivalent retained edge: deleting only the first activity-id match left a
  // second row authorized to receive posts. The shared mutation subtracts the
  // number of accepted rows and deletes them atomically; pending and duplicate
  // Reject deliveries remain counter-safe no-ops.
  await severFollowDirection(db, follow.followerApId, follow.followingApId);
}

// ---------------------------------------------------------------------------
// Undo handler
// ---------------------------------------------------------------------------

/**
 * `recipient` is null when the Undo arrived at the shared inbox as an
 * INSTANCE-scoped activity — i.e. Undo(Like|Announce), which is actor-keyed
 * and idempotent and names no local actor. Undo(Follow|Block) is object-actor
 * scoped and always dispatched with its resolved target, so a null recipient
 * on a follow branch means the target could not be resolved; that is logged
 * and refused rather than guessed at. The previous code guessed: it fell back
 * to deleting the signer's likes across EVERY object the "recipient" had
 * authored and rewriting every one of that actor's `objects` rows.
 */
export async function handleUndo(
  dependencies: InboundDatabaseAccess,
  activity: Activity,
  recipient: ActorRow | null,
  actor: string,
  baseUrl: string,
) {
  const db = dependencies.getDb();
  const activityObject = getActivityObject(activity);
  const objectType = activityObject?.type;
  const objectId = getActivityObjectId(activity);

  // If object is just a string (activity ID), try to find the original activity
  if (!objectType && objectId) {
    const resolved = await resolveUndoByActivityId(
      db,
      objectId,
      actor,
      recipient,
      baseUrl,
    );
    if (resolved) return;
  }

  if (typeIncludes(objectType, "Follow")) {
    if (!recipient) {
      log.warn("Undo(Follow) without a resolved local target", {
        event: "ap.undo.follow.no_recipient",
        actor,
        activityId: activity.id,
      });
      return;
    }
    await undoFollow(db, objectId, actor, recipient, baseUrl);
  } else if (typeIncludes(objectType, "Like")) {
    await undoLike(db, objectId, activityObject, actor);
  } else if (typeIncludes(objectType, "Announce")) {
    await undoAnnounce(db, objectId, activityObject, actor);
  }
}

// ---------------------------------------------------------------------------
// Undo sub-handlers (internal)
// ---------------------------------------------------------------------------

/**
 * When the Undo object is a bare ID string, look up the original activity
 * and undo it based on its stored type.
 * Returns true if handled (caller should return), false otherwise.
 */
async function resolveUndoByActivityId(
  db: Database,
  objectId: string,
  actor: string,
  recipient: ActorRow | null,
  baseUrl: string,
): Promise<boolean> {
  const resolvedActivityId = await resolveInboundActivityReference(
    db,
    objectId,
    actor,
    baseUrl,
  );
  if (!resolvedActivityId) return false;

  const originalActivity = await db
    .select({
      apId: activities.apId,
      type: activities.type,
      objectApId: activities.objectApId,
      actorApId: activities.actorApId,
    })
    .from(activities)
    .where(eq(activities.apId, resolvedActivityId))
    .get();
  if (!originalActivity) return false;

  if (
    originalActivity.actorApId &&
    !isSameActivityPubActor(originalActivity.actorApId, actor)
  ) {
    log.warn("Undo actor mismatch", {
      event: "ap.undo.actor_mismatch",
      actor,
      originalActor: originalActivity.actorApId,
      activityId: objectId,
    });
    return true;
  }

  if (originalActivity.type === "Follow") {
    // The followerCount decrement is keyed on the followed actor, so an
    // instance-dispatched Undo (no resolved local target) must not run it.
    if (!recipient) {
      log.warn("Undo(Follow) by activity id without a resolved local target", {
        event: "ap.undo.follow.no_recipient",
        actor,
        activityId: objectId,
      });
      return true;
    }
    const follow = await findFollowByActivityId(db, originalActivity.apId);
    if (follow) {
      if (!authorizesFollowUndo(follow, actor, recipient.apId, objectId)) {
        return true;
      }
      await undoFollowEdge(db, follow.followerApId, follow.followingApId);
    }
    return true;
  }

  if (
    (originalActivity.type === "Like" ||
      originalActivity.type === "Announce") &&
    originalActivity.objectApId
  ) {
    const kind =
      originalActivity.type === "Like"
        ? ("like" as const)
        : ("announce" as const);
    const countField =
      kind === "like" ? ("likeCount" as const) : ("announceCount" as const);
    // #COUNTER-SYM: delegate to `undoInteraction`'s activityId path, which now
    // co-commits the edge delete and a COUNT(*) recompute in one atomic batch.
    // A crash-then-retry converges (the recompute is idempotent against the true
    // edge set) instead of permanently over-counting on the retry's no-op
    // delete. The actor-mismatch guard above still constrains who may undo.
    await undoInteraction(
      db,
      kind,
      countField,
      undefined,
      originalActivity.apId,
      actor,
    );
    return true;
  }

  return true;
}

/**
 * Atomically remove a follow edge and reconcile `followerCount`.
 *
 * #COUNTER-SYM (crash-retry convergence): the edge delete and the -1 MUST
 * commit together. Previously the delete committed first and the decrement was
 * a SEPARATE statement; a crash between them left the edge gone but the count
 * un-decremented, and the peer's retry matched 0 rows so the decrement was
 * SKIPPED → a permanent OVER-count. Co-commit both in one batch. The decrement
 * runs BEFORE the delete and is guarded by a correlated
 * `EXISTS(... status='accepted')` subquery (so a pending/never-counted edge,
 * a duplicate Undo, or an unknown edge does not drift the count) plus a
 * `followerCount > 0` underflow guard (mirrors the local API delete paths in
 * posts/interactions.ts which batch + guard both sides).
 */
async function undoFollowEdge(
  db: Database,
  followerApId: string,
  followingApId: string,
): Promise<void> {
  await severFollowDirection(db, followerApId, followingApId);
}

async function undoFollow(
  db: Database,
  objectId: string | null,
  actor: string,
  recipient: ActorRow,
  baseUrl: string,
): Promise<void> {
  const follow = objectId
    ? await findFollowByActivityId(db, objectId, {
        actorApId: actor,
        localBaseUrl: baseUrl,
      })
    : null;

  // Bind the undo to the VERIFIED signer: an Undo(Follow) may only remove the
  // SIGNER's own follow edge. The activity id is public (it appears in the
  // originator's outbox), so a resolved edge whose follower != `actor` is a
  // cross-actor forgery — an attacker severing a victim's follow + decrementing
  // their followerCount. The bare-string Undo path already enforces this via
  // resolveUndoByActivityId; the typed-object path must too.
  if (
    follow &&
    !authorizesFollowUndo(follow, actor, recipient.apId, objectId)
  ) {
    return;
  }

  // #COUNTER-SYM: co-commit the edge delete and the followerCount -1 atomically
  // (see `undoFollowEdge`). `handleFollow` increments followerCount only for an
  // 'accepted' follow, so the decrement is gated on the edge being accepted; a
  // duplicate Undo, an Undo of a never-accepted (pending) follow, or an Undo of
  // an unknown follow is a clean no-op and a crash-then-retry converges instead
  // of permanently over-counting.
  const followerApId = follow ? follow.followerApId : actor;
  const followingApId = follow ? follow.followingApId : recipient.apId;
  await undoFollowEdge(db, followerApId, followingApId);
}

/**
 * Undo(Like).
 *
 * If the like edge cannot be identified — from the inner object's `object`, or
 * from the referenced Like activity id — there is NOTHING to undo and we say
 * so. There used to be a "last resort" here that deleted every like the signer
 * held on ANY object authored by the delivery recipient and then recomputed
 * `likeCount` for EVERY one of that actor's `objects` rows. It was reachable
 * from a malformed `{type:'Undo', object:{type:'Like', id:...}}` with no inner
 * `object` (and from the actor-mismatch branch), and under the shared inbox it
 * ran once per local follower, so a single non-conformant peer could both wipe
 * a user's likes across an author's whole timeline and amplify a full-table
 * UPDATE by the follower count. Nothing about the activity authorised that
 * scope: the only thing it identified was the signer.
 */
async function undoLike(
  db: Database,
  objectId: string | null,
  activityObject: ReturnType<typeof getActivityObject>,
  actor: string,
): Promise<void> {
  const handled = await undoInteraction(
    db,
    "like",
    "likeCount",
    activityObject?.object,
    objectId,
    actor,
  );
  if (handled) return;

  log.warn("Undo(Like) names no resolvable like edge; ignoring", {
    event: "ap.undo.like.unresolved",
    actor,
    activityId: objectId,
    object: activityObject?.object,
  });
}
async function undoAnnounce(
  db: Database,
  objectId: string | null,
  activityObject: ReturnType<typeof getActivityObject>,
  actor: string,
): Promise<void> {
  await undoInteraction(
    db,
    "announce",
    "announceCount",
    activityObject?.object,
    objectId,
    actor,
  );
}
