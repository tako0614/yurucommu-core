import { eq } from "drizzle-orm";
import { activities, actorCache, type Database } from "../../../db/index.ts";
import type { IQueueMessage } from "../../runtime/queue.ts";
import type { Env } from "../../types.ts";
import { isActorBlockedStrict } from "../blocklist.ts";
import { chooseDeliveryEndpoint } from "./planner.ts";
import {
  fetchAndUpsertActorCache,
  getInstanceFetchSignerByDb,
  isRemoteActorTombstoned,
} from "../activitypub-actor-cache.ts";
import type {
  DeliveryQueueMessageV1,
  DeliveryResolveActorMessageV1,
} from "./types.ts";
import {
  computeDeliveryJobId,
  DELIVERY_ENDPOINT_CACHE_TTL_MS,
  safeParseIsoTimeMs,
} from "./transformers.ts";
import {
  buildDeliverEndpointMessage,
  upsertDeliveryJob,
} from "./endpoint-jobs.ts";
import { requireQueue, sendQueueMessage } from "./queue-transport.ts";
import { logger } from "../logger.ts";
import {
  claimDeliveryResolutionJob,
  completeDeliveryResolutionJob,
  deferDeliveryResolutionJob,
  retryDeliveryResolutionJob,
} from "./resolution-outbox.ts";
import {
  settleManagedResolutionFailure,
  startLegacyResolutionRetry,
} from "./resolution-failure.ts";

const DELIVERY_HTTP_TIMEOUT_MS = 8000;
const log = logger.child({ component: "delivery.batching" });

async function fetchAndCacheRemoteActor(
  db: Database,
  actorApId: string,
): Promise<void> {
  await fetchAndUpsertActorCache(db, actorApId, {
    timeout: DELIVERY_HTTP_TIMEOUT_MS,
    mode: "upsert",
    // Sign as the instance actor so resolving a delivery target on a
    // secure-mode instance doesn't 401 (unsigned otherwise).
    signer: (await getInstanceFetchSignerByDb(db)) ?? undefined,
  });
}

export async function processResolveActor(
  db: Database,
  env: Env,
  msg: DeliveryResolveActorMessageV1,
  message: IQueueMessage<DeliveryQueueMessageV1>,
): Promise<void> {
  if (!requireQueue(env, "resolve_actor", message)) return;

  const resolutionClaim = await claimDeliveryResolutionJob(
    db,
    msg.activityId,
    msg.recipientActorApId,
  );
  if (resolutionClaim.state === "terminal") {
    message.ack();
    return;
  }
  if (
    resolutionClaim.state === "deferred" ||
    resolutionClaim.state === "busy"
  ) {
    message.retry({ delaySeconds: resolutionClaim.delaySeconds });
    return;
  }
  const managedClaim =
    resolutionClaim.state === "claimed" ? resolutionClaim : null;

  // A projection cascade may delete the Activity while an old resolve message
  // remains in flight. Never recreate delivery work for a deleted Activity.
  const activityExists = await db
    .select({ apId: activities.apId })
    .from(activities)
    .where(eq(activities.apId, msg.activityId))
    .get();
  if (!activityExists) {
    if (managedClaim) {
      await completeDeliveryResolutionJob(
        db,
        managedClaim,
        "discarded",
        "activity_not_found",
      );
    }
    message.ack();
    return;
  }

  // A verified self-Delete is durable recipient authority. The Delete handler
  // normally removes actor-addressed resolution rows atomically, but an
  // already-claimed Queue message may outlive that row. Fence it here before
  // any remote fetch or endpoint materialization; endpoint jobs may aggregate
  // a shared inbox and therefore cannot safely be cancelled per actor later.
  if (await isRemoteActorTombstoned(db, msg.recipientActorApId)) {
    if (managedClaim) {
      await completeDeliveryResolutionJob(
        db,
        managedClaim,
        "discarded",
        "recipient_tombstoned",
      );
    }
    message.ack();
    return;
  }

  // Defense-in-depth: the fanout/enqueue side already drops blocked recipients
  // via planEndpointsFromActorCache, but enforce the operator blocklist at the
  // resolve seam too so a re-resolved actor (or a domain blocked after enqueue)
  // never gets a delivery job. ACK silently — same posture as the inbox handler.
  let recipientBlocked: boolean;
  try {
    recipientBlocked = await isActorBlockedStrict(db, msg.recipientActorApId);
  } catch (error) {
    if (managedClaim) {
      const owned = await deferDeliveryResolutionJob(db, managedClaim, error);
      if (owned) message.retry({ delaySeconds: 60 });
      else message.ack();
      return;
    }
    throw error;
  }
  if (recipientBlocked) {
    if (managedClaim) {
      await completeDeliveryResolutionJob(
        db,
        managedClaim,
        "discarded",
        "recipient_blocked",
      );
    }
    message.ack();
    return;
  }

  const cached = await db
    .select({
      apId: actorCache.apId,
      inbox: actorCache.inbox,
      sharedInbox: actorCache.sharedInbox,
      lastFetchedAt: actorCache.lastFetchedAt,
    })
    .from(actorCache)
    .where(eq(actorCache.apId, msg.recipientActorApId))
    .get();
  const lastFetchedMs = safeParseIsoTimeMs(cached?.lastFetchedAt ?? null);
  const stale =
    lastFetchedMs === null ||
    Date.now() - lastFetchedMs > DELIVERY_ENDPOINT_CACHE_TTL_MS;
  if (!cached || stale) {
    try {
      await fetchAndCacheRemoteActor(db, msg.recipientActorApId);
    } catch (error) {
      const failure = { msg, error, log };
      if (managedClaim) {
        const result = await retryDeliveryResolutionJob(
          db,
          managedClaim,
          error,
        );
        settleManagedResolutionFailure(
          failure,
          result,
          managedClaim.attempts,
          message,
        );
      } else {
        const send = startLegacyResolutionRetry(failure, env);
        if (send) await send;
        message.ack();
      }
      return;
    }
  }

  const row = await db
    .select({
      inbox: actorCache.inbox,
      sharedInbox: actorCache.sharedInbox,
    })
    .from(actorCache)
    .where(eq(actorCache.apId, msg.recipientActorApId))
    .get();
  const chosen = row ? chooseDeliveryEndpoint(row) : null;

  if (!chosen) {
    log.warn("Could not resolve endpoint for actor", {
      event: "delivery.endpoint.unresolved",
      actor: msg.recipientActorApId,
      activityId: msg.activityId,
    });
    if (managedClaim) {
      await completeDeliveryResolutionJob(
        db,
        managedClaim,
        "discarded",
        "endpoint_unresolved",
      );
    }
    message.ack();
    return;
  }

  const { endpoint } = chosen;
  const jobId = await computeDeliveryJobId(msg.activityId, endpoint);
  const active = await upsertDeliveryJob(db, jobId, msg.activityId, endpoint, [
    msg.recipientActorApId,
  ]);
  if (!active) {
    if (managedClaim) {
      await completeDeliveryResolutionJob(
        db,
        managedClaim,
        "discarded",
        "recipient_tombstoned",
      );
    }
    message.ack();
    return;
  }
  await sendQueueMessage(env, buildDeliverEndpointMessage(jobId));
  if (managedClaim) {
    await completeDeliveryResolutionJob(db, managedClaim, "resolved");
  }
  message.ack();
}
