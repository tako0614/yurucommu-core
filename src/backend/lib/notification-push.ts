import type { IQueueMessage } from "../runtime/queue.ts";
import { and, asc, eq, exists, inArray, lte, ne, sql } from "drizzle-orm";

import {
  activities,
  affectedRowCount,
  communityMembers,
  inbox,
  notificationPushers,
  notificationPushJobs,
  objectRecipients,
  objects,
  type Database,
} from "../../db/index.ts";
import type { Env } from "../types.ts";
import type { SocialNotificationProduct } from "./notification-pusher-contract.ts";
import type { StoredPusher } from "./notification-pushers.ts";
import {
  deliverGatewayGroup,
  groupGatewayPushers,
} from "./notification-push-gateway.ts";
import type {
  DeliveryNotificationPushMessageV1,
  DeliveryQueueMessageV1,
  NotificationPushAttemptResult,
} from "./delivery/types.ts";
import { excludeModeratedActors } from "./feed-exclude.ts";
import {
  NOTIFICATION_ACTIVITY_TYPES,
  notificationEligibilityWhere,
} from "./notification-eligibility.ts";
import { yurumeUnreadCounts } from "./unread-counts.ts";
import { logger } from "./logger.ts";
import { generateId } from "./oauth-utils.ts";
import { MAX_NOTIFICATION_PUSH_ATTEMPTS } from "./notification-push-outbox.ts";
import {
  prepareWebPushDelivery,
  type WebPushDelivery,
} from "./web-push/delivery.ts";

export { setWebPushEndpointResolverForTests } from "./web-push/delivery.ts";

export {
  buildNotificationPushMessage,
  enqueuePendingNotificationPushJobs,
  MAX_NOTIFICATION_PUSH_ATTEMPTS,
  MAX_NOTIFICATION_PUSH_JOB_PURGE,
  NOTIFICATION_PUSH_JOB_RETENTION_DAYS,
  purgeExpiredNotificationPushJobs,
  recoverDeadLetteredNotificationPushJob,
} from "./notification-push-outbox.ts";

// Preserve existing source imports of pusher operations.
export {
  deleteNotificationPusher,
  deleteSessionWebPushers,
  isNotificationGatewayAllowed,
  isWebPushEndpointAllowed,
  MAX_NOTIFICATION_PUSHERS_PER_APP,
  MAX_NOTIFICATION_PUSHERS_PER_PRODUCT,
  MAX_NOTIFICATION_PUSHER_PURGE,
  NOTIFICATION_PUSHER_RETENTION_DAYS,
  NotificationPusherConflictError,
  purgeExpiredNotificationPushers,
  registerNotificationPusher,
  type NotificationPusherRegistrationContext,
  type NotificationPusherRegistrationResponse,
} from "./notification-pushers.ts";

const log = logger.child({ component: "notification.push" });

export const MAX_NOTIFICATION_PUSH_DISPATCH = 16;

const STALE_PROCESSING_MS = 2 * 60 * 1000;

type ProcessingLease = {
  jobId: string;
  processingToken: string;
};

export async function processNotificationPushJob(
  env: Env,
  body: DeliveryNotificationPushMessageV1,
  message: IQueueMessage<DeliveryQueueMessageV1>,
): Promise<void> {
  const db = env.DB_INSTANCE;
  let job = await db
    .select()
    .from(notificationPushJobs)
    .where(eq(notificationPushJobs.id, body.jobId))
    .get();
  if (!job || job.status === "delivered" || job.status === "failed") {
    message.ack();
    return;
  }

  const processingAgeMs = Date.now() - Date.parse(job.updatedAt);
  if (job.status === "processing") {
    if (processingAgeMs < STALE_PROCESSING_MS) {
      message.retry({ delaySeconds: 30 });
      return;
    }
    // Reclaim a stale processing row through an actual status transition.
    // Updating processing -> processing lets two workers that read the same
    // stale row both satisfy the old broad claim predicate and duplicate a
    // push. Only the worker that wins this processing -> queued CAS may proceed.
    const reclaimedAt = new Date().toISOString();
    const reclaimed = await db
      .update(notificationPushJobs)
      .set({
        status: "queued",
        processingToken: null,
        updatedAt: reclaimedAt,
      })
      .where(
        and(
          eq(notificationPushJobs.id, job.id),
          eq(notificationPushJobs.status, "processing"),
          eq(notificationPushJobs.updatedAt, job.updatedAt),
        ),
      );
    if (affectedRowCount(reclaimed) === 0) {
      message.retry({ delaySeconds: 30 });
      return;
    }
    job = {
      ...job,
      status: "queued",
      processingToken: null,
      updatedAt: reclaimedAt,
    };
  }

  const now = new Date().toISOString();
  const processingToken = generateId(16);
  const claimed = await db
    .update(notificationPushJobs)
    .set({ status: "processing", processingToken, updatedAt: now })
    .where(
      and(
        eq(notificationPushJobs.id, job.id),
        eq(notificationPushJobs.status, job.status),
        eq(notificationPushJobs.updatedAt, job.updatedAt),
        // Honor the backoff schedule: a duplicate message that survived a
        // double-enqueue race must not claim a retry_wait row before its
        // nextAttemptAt, which would bypass exponential backoff / Retry-After
        // and hammer a gateway that is actively rate-limiting us.
        lte(notificationPushJobs.nextAttemptAt, now),
      ),
    );
  if (affectedRowCount(claimed) === 0) {
    // Another Queue delivery owns this job now, or it is not yet due. Do not
    // ack the competing message permanently: a retry lets it observe the
    // terminal row, become due, or recover if that owner crashes after claiming.
    message.retry({ delaySeconds: 30 });
    return;
  }
  const lease: ProcessingLease = { jobId: job.id, processingToken };
  // Pushers of this job that reached a final answer (delivered, removed, or a
  // permanent failure). If the job throws part-way, the retry is narrowed to
  // the rest so nobody gets the same notification twice.
  const settledIds = new Set<string>();
  let dispatchIds: string[] | null = null;

  try {
    const explicitProduct =
      job.product === "yurucommu" || job.product === "yurume"
        ? job.product
        : null;
    const event = await loadPushEvent(
      db,
      job.actorApId,
      job.activityApId,
      explicitProduct,
    );
    if (!event) {
      await finishJob(db, lease, "notification is no longer eligible");
      message.ack();
      return;
    }

    const product: SocialNotificationProduct =
      explicitProduct ??
      (event.visibility === "direct" ? "yurume" : "yurucommu");
    let pendingIds = parsePendingIds(job.pendingPusherIdsJson);
    if (pendingIds === null) {
      // Retention purge of idle pushers is a bounded sweep in
      // enqueuePendingNotificationPushJobs, NOT an unbounded all-actor DELETE
      // on this hot per-job path. Stale rows simply resolve to zero deliveries
      // here and get reaped by the sweep.
      pendingIds = (
        await db
          .select({ id: notificationPushers.id })
          .from(notificationPushers)
          .where(
            and(
              eq(notificationPushers.actorApId, job.actorApId),
              eq(notificationPushers.product, product),
              lte(notificationPushers.createdAt, job.createdAt),
            ),
          )
          .orderBy(asc(notificationPushers.createdAt))
          .limit(MAX_NOTIFICATION_PUSH_DISPATCH)
      ).map((row) => row.id);
      const pendingIdsUpdated = await db
        .update(notificationPushJobs)
        .set({
          pendingPusherIdsJson: JSON.stringify(pendingIds),
          updatedAt: now,
        })
        .where(processingLeaseWhere(lease));
      if (affectedRowCount(pendingIdsUpdated) === 0) {
        message.ack();
        return;
      }
    }

    dispatchIds = pendingIds;
    if (pendingIds.length === 0) {
      await finishJob(db, lease, null);
      message.ack();
      return;
    }

    const pushers = (await db
      .select({
        id: notificationPushers.id,
        actorApId: notificationPushers.actorApId,
        product: notificationPushers.product,
        kind: notificationPushers.kind,
        appId: notificationPushers.appId,
        pushkey: notificationPushers.pushkey,
        pushkeyHash: notificationPushers.pushkeyHash,
        lang: notificationPushers.lang,
        dataJson: notificationPushers.dataJson,
        gatewayUrl: notificationPushers.gatewayUrl,
      })
      .from(notificationPushers)
      .where(
        and(
          inArray(notificationPushers.id, pendingIds),
          eq(notificationPushers.actorApId, job.actorApId),
          eq(notificationPushers.product, product),
        ),
      )) as StoredPusher[];
    if (pushers.length === 0) {
      await finishJob(db, lease, null);
      message.ack();
      return;
    }

    const unread = await unreadCountForProduct(db, job.actorApId, product);
    const webPushers = pushers.filter((row) => row.kind === "webpush");
    const gatewayGroups = groupGatewayPushers(
      pushers.filter((row) => row.kind !== "webpush"),
    );
    // A pending id whose row no longer loads (deleted since) is settled; so is
    // every pusher whose attempt below reaches a final answer.
    const loadedIds = new Set(pushers.map((row) => row.id));
    for (const id of pendingIds) {
      if (!loadedIds.has(id)) settledIds.add(id);
    }
    const retryIds: string[] = [];
    let retryAfterSeconds = 0;
    const errors: string[] = [];
    const record = (
      ids: readonly string[],
      outcome: NotificationPushAttemptResult,
    ) => {
      const retry = new Set(outcome.retryIds);
      for (const id of ids) {
        if (!retry.has(id)) settledIds.add(id);
      }
      retryIds.push(...outcome.retryIds);
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        outcome.retryAfterSeconds,
      );
      if (outcome.error) errors.push(outcome.error);
    };
    // An exception while handling one pusher must not make the job resend to
    // pushers that already got the message: it retries only that pusher.
    const thrown = (
      ids: readonly string[],
      error: unknown,
    ): NotificationPushAttemptResult => ({
      retryIds: [...ids],
      retryAfterSeconds: 0,
      error: error instanceof Error ? error.message : String(error),
    });
    if (webPushers.length > 0) {
      let deliverWebPush: WebPushDelivery | null = null;
      try {
        deliverWebPush = await prepareWebPushDelivery(
          db,
          env,
          job.actorApId,
          product,
          event,
          unread,
        );
      } catch (error) {
        const ids = webPushers.map((row) => row.id);
        record(ids, thrown(ids, error));
      }
      if (deliverWebPush) {
        for (const row of webPushers) {
          // Same lease heartbeat as the gateway fanout: one bounded network
          // call per subscription.
          if (!(await refreshProcessingLease(db, lease))) {
            message.ack();
            return;
          }
          let outcome: NotificationPushAttemptResult;
          try {
            outcome = await deliverWebPush(row);
          } catch (error) {
            outcome = thrown([row.id], error);
          }
          record([row.id], outcome);
        }
      }
    }
    for (const group of gatewayGroups) {
      // A job can fan out to sixteen different gateways. Refresh the durable
      // lease before each bounded network call so a healthy worker cannot age
      // past the stale-reclaim window while progressing through that fanout.
      if (!(await refreshProcessingLease(db, lease))) {
        message.ack();
        return;
      }
      const ids = group.pushers.map((row) => row.id);
      let outcome: NotificationPushAttemptResult;
      try {
        outcome = await deliverGatewayGroup(env, db, group, event, unread);
      } catch (error) {
        outcome = thrown(ids, error);
      }
      record(ids, outcome);
    }

    if (retryIds.length === 0) {
      await finishJob(db, lease, errors.length > 0 ? errors.join("; ") : null);
      message.ack();
      return;
    }

    const attempts = job.attempts + 1;
    const lastError =
      errors.join("; ").slice(0, 1024) || "retryable gateway failure";
    const delaySeconds =
      attempts >= MAX_NOTIFICATION_PUSH_ATTEMPTS
        ? null
        : Math.max(
            retryAfterSeconds,
            Math.min(12 * 60 * 60, 30 * 2 ** Math.max(0, attempts - 1)),
          );
    const retryDeadline =
      delaySeconds === null
        ? {}
        : {
            nextAttemptAt: new Date(
              Date.now() + delaySeconds * 1000,
            ).toISOString(),
          };
    const updated = await recordPushFailure(db, lease, attempts, () => ({
      pendingPusherIdsJson: JSON.stringify([...new Set(retryIds)]),
      ...retryDeadline,
      lastError,
    }));
    if (affectedRowCount(updated) === 0) {
      message.ack();
      return;
    }
    if (delaySeconds === null) {
      log.error("Notification push exhausted its retry budget", {
        event: "notification.push.exhausted",
        jobId: job.id,
        attempts,
      });
      message.ack();
      return;
    }
    message.retry({ delaySeconds });
  } catch (error) {
    const attempts = job.attempts + 1;
    const errorText = error instanceof Error ? error.message : String(error);
    const remaining =
      dispatchIds && settledIds.size > 0
        ? {
            pendingPusherIdsJson: JSON.stringify(
              dispatchIds.filter((id) => !settledIds.has(id)),
            ),
          }
        : {};
    const delaySeconds =
      attempts >= MAX_NOTIFICATION_PUSH_ATTEMPTS
        ? null
        : Math.min(12 * 60 * 60, 30 * 2 ** (attempts - 1));
    const updated = await recordPushFailure(db, lease, attempts, () => ({
      ...remaining,
      ...(delaySeconds === null
        ? {}
        : {
            nextAttemptAt: new Date(
              Date.now() + delaySeconds * 1000,
            ).toISOString(),
          }),
      lastError: errorText.slice(0, 1024),
    }));
    if (affectedRowCount(updated) === 0 || delaySeconds === null) {
      message.ack();
      return;
    }
    message.retry({ delaySeconds });
  }
}

async function loadPushEvent(
  db: Database,
  actorApId: string,
  activityApId: string,
  explicitProduct: SocialNotificationProduct | null,
) {
  const selectEvent = () =>
    db.select({
      activityApId: activities.apId,
      type: activities.type,
      actorApId: activities.actorApId,
      objectApId: activities.objectApId,
      objectType: objects.type,
      visibility: objects.visibility,
      conversation: objects.conversation,
    });

  if (explicitProduct !== null) {
    // Explicit jobs currently represent community talk, which intentionally
    // has no social-inbox row. It still observes per-recipient block/mute and
    // self-notification rules at delivery time.
    const currentCommunityMembership = db
      .select({ actorApId: communityMembers.actorApId })
      .from(objectRecipients)
      .innerJoin(
        communityMembers,
        eq(communityMembers.communityApId, objectRecipients.recipientApId),
      )
      .where(
        and(
          eq(objectRecipients.objectApId, activities.objectApId),
          eq(objectRecipients.type, "audience"),
          eq(communityMembers.actorApId, actorApId),
        ),
      );
    return selectEvent()
      .from(activities)
      .leftJoin(objects, eq(activities.objectApId, objects.apId))
      .where(
        and(
          eq(activities.apId, activityApId),
          ne(activities.actorApId, actorApId),
          inArray(activities.type, [...NOTIFICATION_ACTIVITY_TYPES]),
          exists(currentCommunityMembership),
          excludeModeratedActors(actorApId, activities.actorApId),
        ),
      )
      .get();
  }

  // The inbox trigger intentionally captures every unread insert so it cannot
  // lose a notification in a route-specific crash window. Eligibility is
  // therefore re-checked here immediately before external delivery, using the
  // SAME shared predicate builder as the notification list/count. Direct
  // Creates remain eligible (archived DMs excepted) and route to Yurume below.
  return selectEvent()
    .from(inbox)
    .innerJoin(activities, eq(inbox.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inbox.actorApId, actorApId),
        eq(inbox.activityApId, activityApId),
        ...notificationEligibilityWhere(db, actorApId, {
          direct: "unless-dm-archived",
        }),
      ),
    )
    .get();
}

/** Product-specific unread badge included in the event-id-only push payload. */
async function unreadCountForProduct(
  db: Database,
  actorApId: string,
  product: SocialNotificationProduct,
): Promise<number> {
  if (product === "yurume") {
    // Reuse the SAME helper as GET /api/dm/unread/count so the badge a push
    // sets can never drift from the badge the client computes on open.
    return (await yurumeUnreadCounts(db, actorApId)).total;
  }

  // Reuse the SAME eligibility predicate as the notification list/badge. A
  // Yurume DM row must never inflate the Yurucommu app badge (direct: exclude).
  const row = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(inbox)
    .innerJoin(activities, eq(inbox.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inbox.actorApId, actorApId),
        eq(inbox.read, 0),
        ...notificationEligibilityWhere(db, actorApId, { direct: "exclude" }),
      ),
    )
    .get();
  return Number(row?.count ?? 0);
}

function recordPushFailure(
  db: Database,
  lease: ProcessingLease,
  attempts: number,
  detailsForUpdate: () => {
    pendingPusherIdsJson?: string;
    nextAttemptAt?: string;
    lastError: string;
  },
) {
  const update = db.update(notificationPushJobs);
  const details = detailsForUpdate();
  return update
    .set({
      status: details.nextAttemptAt === undefined ? "failed" : "retry_wait",
      processingToken: null,
      attempts,
      ...details,
      updatedAt: new Date().toISOString(),
    })
    .where(processingLeaseWhere(lease));
}

async function finishJob(
  db: Database,
  lease: ProcessingLease,
  lastError: string | null,
): Promise<boolean> {
  const now = new Date().toISOString();
  const finished = await db
    .update(notificationPushJobs)
    .set({
      status: "delivered",
      processingToken: null,
      pendingPusherIdsJson: "[]",
      lastError,
      deliveredAt: now,
      updatedAt: now,
    })
    .where(processingLeaseWhere(lease));
  return affectedRowCount(finished) > 0;
}

function processingLeaseWhere(lease: ProcessingLease) {
  return and(
    eq(notificationPushJobs.id, lease.jobId),
    eq(notificationPushJobs.status, "processing"),
    eq(notificationPushJobs.processingToken, lease.processingToken),
  );
}

async function refreshProcessingLease(
  db: Database,
  lease: ProcessingLease,
): Promise<boolean> {
  const refreshed = await db
    .update(notificationPushJobs)
    .set({ updatedAt: new Date().toISOString() })
    .where(processingLeaseWhere(lease));
  return affectedRowCount(refreshed) > 0;
}

function parsePendingIds(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
      ? parsed
      : [];
  } catch {
    return [];
  }
}
