import { isSafeRemoteUrl } from "../../../lib/ssrf.ts";
import { getInstanceFetchSignerByDb } from "../../../lib/activitypub-actor-cache.ts";
import { isSameActivityPubActor } from "../../../lib/activitypub-actor-identity.ts";
import {
  destinationDeclaresAlias,
  enqueuePersistedMoveRefollows,
  moveRefollowPrefix,
  rewriteMovedFollowGraph,
} from "../../../lib/account-migration.ts";
import { logger } from "../../../lib/logger.ts";
import {
  type Activity,
  type ActivityContext,
  getActivityObjectId,
} from "../inbox-types.ts";
import { refreshActorCache } from "./inbound-actor-cache-refresh.ts";

const log = logger.child({ component: "activitypub.inbox.content" });

export async function handleMove(
  c: ActivityContext,
  activity: Activity,
  actor: string,
) {
  const db = c.get("db");
  const claimedOldActorApId = getActivityObjectId(activity);
  const newActorApId = getActivityTargetId(activity);
  if (!claimedOldActorApId || !newActorApId) return;

  // Only accept self-move. Signature verification already ensures the request is signed,
  // but we also require Move.object to match Move.actor (defense-in-depth).
  if (!isSameActivityPubActor(claimedOldActorApId, actor)) return;
  if (isSameActivityPubActor(actor, newActorApId)) return;
  const oldActorApId = actor;

  if (!isSafeRemoteUrl(newActorApId)) {
    log.warn("Blocked unsafe Move target", {
      event: "ap.move.unsafe_target",
      newActor: newActorApId,
      oldActor: oldActorApId,
    });
    return;
  }

  const baseUrl = c.env.APP_URL;
  const refollowPrefix = await moveRefollowPrefix({
    baseUrl,
    inboundActivityId: activity.id,
    oldActorApId,
    newActorApId,
  });

  // The graph + outbound Follow activities commit atomically below, while the
  // external Queue send necessarily happens afterwards. If that send threw,
  // the inbox row remains processed=0 and a peer retry reaches this handler.
  // Resume from the durable activity namespace BEFORE re-fetching the alias:
  // the old edges are already gone, and a temporary destination fetch outage
  // must not turn a retryable Queue failure into a silently completed no-op.
  if (
    (await enqueuePersistedMoveRefollows({
      db,
      env: c.env,
      newActorApId,
      refollowPrefix,
    })) > 0
  ) {
    return;
  }

  // SECURITY (account-migration follow-graph hijack): a signed Move only proves
  // the OLD actor consents to move; it does NOT prove the destination is the same
  // person. Without verifying the destination's `alsoKnownAs` back-reference, a
  // remote actor that accumulated local followers could redirect them all to an
  // arbitrary unconsenting account (follower-stealing). Require the standard
  // Mastodon Move guard: the destination actor document must list the old actor
  // in `alsoKnownAs`. Fails closed.
  if (
    !(await destinationDeclaresAlias(
      newActorApId,
      oldActorApId,
      (await getInstanceFetchSignerByDb(db)) ?? undefined,
    ))
  ) {
    log.warn("Blocked Move without alsoKnownAs back-reference", {
      event: "ap.move.unverified_alias",
      newActor: newActorApId,
      oldActor: oldActorApId,
    });
    return;
  }

  // Refresh/cache the new actor document (best-effort).
  await refreshActorCache(db, newActorApId, log);

  await rewriteMovedFollowGraph({
    db,
    oldActorApId,
    newActorApId,
    refollowPrefix,
  });

  // Queue delivery is the only non-transactional step. Do not swallow a real
  // producer failure: the inbox claim remains uncommitted and a retry resumes
  // the durable activities through the prefix check at the top of this handler.
  await enqueuePersistedMoveRefollows({
    db,
    env: c.env,
    newActorApId,
    refollowPrefix,
  });
}

function getActivityTargetId(activity: Activity): string | null {
  const target = activity.target;
  if (!target) return null;
  if (typeof target === "string") return target;
  return target.id || null;
}
