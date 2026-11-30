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
import {
  normalizeGatewayUrl,
  type JsonObject,
  type SocialNotificationProduct,
} from "./notification-pusher-contract.ts";
import {
  deletePusherRow,
  isNotificationGatewayAllowed,
  parseNotificationPushTimeoutMs,
  parseStoredPusherData,
  publicStoredPusherData,
  pusherSessionIsLive,
  purgeExpiredNotificationPushers,
  type StoredPusher,
} from "./notification-pushers.ts";
import {
  DELIVERY_QUEUE_MESSAGE_VERSION,
  type DeliveryNotificationPushMessageV1,
  type DeliveryQueueMessageV1,
  type NotificationPushAttemptResult,
} from "./delivery/types.ts";
import { excludeModeratedActors } from "./feed-exclude.ts";
import {
  NOTIFICATION_ACTIVITY_TYPES,
  notificationEligibilityWhere,
} from "./notification-eligibility.ts";
import { yurumeUnreadCounts } from "./unread-counts.ts";
import { logger } from "./logger.ts";
import { generateId } from "./oauth-utils.ts";
import {
  prepareWebPushDelivery,
  type WebPushDelivery,
} from "./web-push/delivery.ts";

export { setWebPushEndpointResolverForTests } from "./web-push/delivery.ts";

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
export const MAX_NOTIFICATION_PUSH_ATTEMPTS = 5;
export const NOTIFICATION_PUSH_JOB_RETENTION_DAYS = 90;
export const MAX_NOTIFICATION_PUSH_JOB_PURGE = 50;

const MAX_GATEWAY_RESPONSE_BYTES = 64 * 1024;
const MAX_QUEUE_SCAN = 50;
const STALE_PROCESSING_MS = 2 * 60 * 1000;
// A 'queued'/'processing' row whose queue message is GONE (auto-dead-lettered
// after max retries with the raw body, dropped after queue retention, consumer
// down long enough) is otherwise unreachable: the sweep sends only
// pending/retry_wait and message-based recovery needs a message. Reclaim such
// rows to 'pending' once they are far staler than any live in-flight state —
// a live processing owner refreshes its lease before every gateway call
// (≤ ~40s between touches) and a queued message is consumed or dead-lettered
// within minutes.
const STALE_INFLIGHT_RECLAIM_MS = 15 * 60 * 1000;

type NotificationPushFormat = "event_id_only" | "full";

type GatewayDispatchGroup = {
  gatewayUrl: string;
  format: NotificationPushFormat;
  pushers: StoredPusher[];
};

type ProcessingLease = {
  jobId: string;
  processingToken: string;
};

export function buildNotificationPushMessage(
  jobId: string,
): DeliveryNotificationPushMessageV1 {
  return {
    version: DELIVERY_QUEUE_MESSAGE_VERSION,
    type: "notification_push",
    jobId,
    scheduledAt: new Date().toISOString(),
  };
}

/** Enqueue durable outbox rows. Safe to call after every request/queue batch. */
export async function enqueuePendingNotificationPushJobs(
  env: Env,
): Promise<number> {
  const db = env.DB_INSTANCE;
  // Expired rows are retained long enough to preserve the deterministic job
  // idempotency window, then removed opportunistically in a bounded batch.
  // This runs even without a Queue binding so disabled push delivery cannot
  // turn the outbox ledger into unbounded storage. Stale pushers are purged
  // here too (bounded), NOT inside per-job processing.
  await purgeExpiredNotificationPushJobs(db);
  await purgeExpiredNotificationPushers(db);
  if (!env.DELIVERY_QUEUE) return 0;
  const now = new Date().toISOString();

  // Reclaim in-flight rows whose queue message is gone (see
  // STALE_INFLIGHT_RECLAIM_MS). The reclaim consumes one attempt so a
  // crash-looping job terminates at the same MAX_NOTIFICATION_PUSH_ATTEMPTS
  // budget instead of ping-ponging forever.
  const staleCutoff = new Date(
    Date.now() - STALE_INFLIGHT_RECLAIM_MS,
  ).toISOString();
  await db
    .update(notificationPushJobs)
    .set({
      status: sql`CASE WHEN ${notificationPushJobs.attempts} + 1 >= ${MAX_NOTIFICATION_PUSH_ATTEMPTS} THEN 'failed' ELSE 'pending' END`,
      attempts: sql`${notificationPushJobs.attempts} + 1`,
      processingToken: null,
      lastError: sql`COALESCE(${notificationPushJobs.lastError}, 'reclaimed stale in-flight push job')`,
      updatedAt: now,
    })
    .where(
      and(
        inArray(notificationPushJobs.status, ["queued", "processing"]),
        lte(notificationPushJobs.updatedAt, staleCutoff),
      ),
    );

  // The trigger creates a job for EVERY unread inbox insert, including
  // recipients with zero pushers. Only enqueue jobs that can actually deliver;
  // pusher-less rows stay pending (no queue traffic, no processing cycle) and
  // age out through the retention purge above.
  const actorHasPusher = exists(
    db
      .select({ id: notificationPushers.id })
      .from(notificationPushers)
      .where(eq(notificationPushers.actorApId, notificationPushJobs.actorApId)),
  );
  const rows = await db
    .select({ id: notificationPushJobs.id })
    .from(notificationPushJobs)
    .where(
      and(
        inArray(notificationPushJobs.status, ["pending", "retry_wait"]),
        lte(notificationPushJobs.nextAttemptAt, now),
        actorHasPusher,
      ),
    )
    .orderBy(asc(notificationPushJobs.createdAt))
    .limit(MAX_QUEUE_SCAN);
  if (rows.length === 0) return 0;

  await env.DELIVERY_QUEUE.sendBatch(
    rows.map((row) => ({ body: buildNotificationPushMessage(row.id) })),
  );
  await db
    .update(notificationPushJobs)
    .set({ status: "queued", processingToken: null, updatedAt: now })
    .where(
      and(
        inArray(
          notificationPushJobs.id,
          rows.map((row) => row.id),
        ),
        inArray(notificationPushJobs.status, ["pending", "retry_wait"]),
      ),
    );
  return rows.length;
}

/**
 * Reset a dead-lettered push job so the durable outbox can retry it. Called by
 * the DLQ consumer when a `notification_push` message exhausted its Cloudflare
 * Queue retries with the RAW body (automatic dead-lettering) — without this,
 * the job row would be stranded in 'queued'/'processing' forever. Consumes one
 * attempt so a permanently failing job still terminates at the attempts budget.
 */
export async function recoverDeadLetteredNotificationPushJob(
  db: Database,
  jobId: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const recovered = await db
    .update(notificationPushJobs)
    .set({
      status: sql`CASE WHEN ${notificationPushJobs.attempts} + 1 >= ${MAX_NOTIFICATION_PUSH_ATTEMPTS} THEN 'failed' ELSE 'retry_wait' END`,
      attempts: sql`${notificationPushJobs.attempts} + 1`,
      processingToken: null,
      nextAttemptAt: now,
      lastError: sql`COALESCE(${notificationPushJobs.lastError}, 'queue message dead-lettered')`,
      updatedAt: now,
    })
    .where(
      and(
        eq(notificationPushJobs.id, jobId),
        inArray(notificationPushJobs.status, [
          "pending",
          "queued",
          "processing",
          "retry_wait",
        ]),
      ),
    );
  return affectedRowCount(recovered) > 0;
}

/**
 * Remove at most one bounded batch of jobs past the retention window. ANY
 * status qualifies: terminal rows have served their idempotency window, a
 * pending row that old belongs to a pusher-less recipient (never enqueued —
 * see the sweep's actorHasPusher filter), and no live in-flight state survives
 * 90 days (stale queued/processing rows are reclaimed within minutes).
 */
export async function purgeExpiredNotificationPushJobs(
  db: Database,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(
    now.getTime() - NOTIFICATION_PUSH_JOB_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  const expired = await db
    .select({ id: notificationPushJobs.id })
    .from(notificationPushJobs)
    .where(lte(notificationPushJobs.updatedAt, cutoff))
    .orderBy(asc(notificationPushJobs.updatedAt), asc(notificationPushJobs.id))
    .limit(MAX_NOTIFICATION_PUSH_JOB_PURGE);
  if (expired.length === 0) return 0;

  const deleted = await db.delete(notificationPushJobs).where(
    and(
      inArray(
        notificationPushJobs.id,
        expired.map((row) => row.id),
      ),
      lte(notificationPushJobs.updatedAt, cutoff),
    ),
  );
  return affectedRowCount(deleted);
}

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
    const grouped = groupByGatewayAndFormat(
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
    for (const group of grouped.values()) {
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
        outcome = await deliverGatewayGroup(
          env,
          db,
          group.gatewayUrl,
          group.pushers,
          group.format,
          {
            id: event.activityApId,
            type:
              event.visibility === "direct" ? "dm" : event.type.toLowerCase(),
            sender: event.actorApId,
            scopeId: event.objectApId,
            unread,
          },
        );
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
    if (attempts >= MAX_NOTIFICATION_PUSH_ATTEMPTS) {
      const failed = await db
        .update(notificationPushJobs)
        .set({
          status: "failed",
          processingToken: null,
          attempts,
          pendingPusherIdsJson: JSON.stringify([...new Set(retryIds)]),
          lastError,
          updatedAt: new Date().toISOString(),
        })
        .where(processingLeaseWhere(lease));
      if (affectedRowCount(failed) === 0) {
        message.ack();
        return;
      }
      log.error("Notification push exhausted its retry budget", {
        event: "notification.push.exhausted",
        jobId: job.id,
        attempts,
      });
      message.ack();
      return;
    }

    const delaySeconds = Math.max(
      retryAfterSeconds,
      Math.min(12 * 60 * 60, 30 * 2 ** Math.max(0, attempts - 1)),
    );
    const nextAttemptAt = new Date(
      Date.now() + delaySeconds * 1000,
    ).toISOString();
    const retryScheduled = await db
      .update(notificationPushJobs)
      .set({
        status: "retry_wait",
        processingToken: null,
        attempts,
        pendingPusherIdsJson: JSON.stringify([...new Set(retryIds)]),
        nextAttemptAt,
        lastError,
        updatedAt: new Date().toISOString(),
      })
      .where(processingLeaseWhere(lease));
    if (affectedRowCount(retryScheduled) === 0) {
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
    if (attempts >= MAX_NOTIFICATION_PUSH_ATTEMPTS) {
      const failed = await db
        .update(notificationPushJobs)
        .set({
          status: "failed",
          processingToken: null,
          attempts,
          ...remaining,
          lastError: errorText.slice(0, 1024),
          updatedAt: new Date().toISOString(),
        })
        .where(processingLeaseWhere(lease));
      if (affectedRowCount(failed) === 0) {
        message.ack();
        return;
      }
      message.ack();
      return;
    }
    const delaySeconds = Math.min(12 * 60 * 60, 30 * 2 ** (attempts - 1));
    const retryScheduled = await db
      .update(notificationPushJobs)
      .set({
        status: "retry_wait",
        processingToken: null,
        attempts,
        ...remaining,
        nextAttemptAt: new Date(Date.now() + delaySeconds * 1000).toISOString(),
        lastError: errorText.slice(0, 1024),
        updatedAt: new Date().toISOString(),
      })
      .where(processingLeaseWhere(lease));
    if (affectedRowCount(retryScheduled) === 0) {
      message.ack();
      return;
    }
    message.retry({ delaySeconds });
  }
}

async function deliverGatewayGroup(
  env: Env,
  db: Database,
  gatewayUrl: string,
  pushers: StoredPusher[],
  format: NotificationPushFormat,
  event: {
    id: string;
    type: string;
    sender: string;
    scopeId: string | null;
    unread: number;
  },
): Promise<NotificationPushAttemptResult> {
  if (!isNotificationGatewayAllowed(env, gatewayUrl)) {
    return {
      retryIds: [],
      retryAfterSeconds: 0,
      error: "gateway is no longer operator-allowed",
    };
  }
  const livePushers: StoredPusher[] = [];
  for (const row of pushers) {
    const stored = parseStoredPusherData(row.dataJson);
    if (
      "session" in stored &&
      !(await pusherSessionIsLive(db, row.actorApId, stored))
    ) {
      await deletePusherRow(db, row);
    } else {
      livePushers.push(row);
    }
  }
  pushers = livePushers;
  if (pushers.length === 0) {
    return { retryIds: [], retryAfterSeconds: 0, error: null };
  }
  const data = pushers.map((row) => normalizedStoredData(row.dataJson));
  const eventIdOnly = format === "event_id_only";
  const payload = {
    notification: {
      event_id: event.id,
      room_id: event.scopeId ?? undefined,
      counts: { unread: event.unread },
      ...(!eventIdOnly
        ? {
            type: event.type,
            sender: event.sender,
            user_is_target: true,
            prio: "high",
          }
        : {}),
      devices: pushers.map((row, index) => ({
        app_id: row.appId,
        pushkey: row.pushkey,
        pushkey_ts: Math.floor(Date.now() / 1000),
        data: data[index],
      })),
    },
  };

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    parseNotificationPushTimeoutMs(
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TIMEOUT_MS,
    ),
  );
  let response: Response;
  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    const canonical = normalizeGatewayUrl(
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_URL,
    );
    if (
      canonical === normalizeGatewayUrl(gatewayUrl) &&
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN &&
      new URL(gatewayUrl).protocol === "https:"
    ) {
      headers.set(
        "Authorization",
        `Bearer ${env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN}`,
      );
    }
    response = await fetch(gatewayUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 429 || response.status >= 500) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: parseRetryAfter(response.headers.get("Retry-After")),
      error: `gateway HTTP ${response.status}`,
    };
  }
  if (!response.ok) {
    return {
      retryIds: [],
      retryAfterSeconds: 0,
      error: `gateway HTTP ${response.status}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readResponseText(response, MAX_GATEWAY_RESPONSE_BYTES),
    );
  } catch (error) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error:
        error instanceof Error ? error.message : "invalid gateway response",
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: "invalid gateway response",
    };
  }
  const responseBody = parsed as Record<string, unknown>;
  const rejected = stringArray(responseBody.rejected);
  const retryable = stringArray(responseBody.retryable);
  const failed = stringArray(responseBody.failed);
  if (!rejected || !retryable || !failed) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: "invalid gateway result arrays",
    };
  }

  const byPushkey = new Map(pushers.map((row) => [row.pushkey, row]));
  for (const pushkey of rejected) {
    const row = byPushkey.get(pushkey);
    if (!row) continue;
    await deletePusherRow(db, row);
  }
  const terminal = new Set([...rejected, ...failed]);
  const retrySet = new Set(retryable);
  return {
    retryIds: pushers
      .filter((row) => retrySet.has(row.pushkey) && !terminal.has(row.pushkey))
      .map((row) => row.id),
    retryAfterSeconds: parseRetryAfter(response.headers.get("Retry-After")),
    error: failed.length > 0 ? "gateway reported permanent failures" : null,
  };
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

function groupByGatewayAndFormat(
  pushers: StoredPusher[],
): Map<string, GatewayDispatchGroup> {
  const result = new Map<string, GatewayDispatchGroup>();
  for (const row of pushers) {
    const format = notificationPushFormat(parseStoredPusherData(row.dataJson));
    const key = JSON.stringify([row.gatewayUrl, format]);
    const group = result.get(key) ?? {
      gatewayUrl: row.gatewayUrl,
      format,
      pushers: [],
    };
    group.pushers.push(row);
    result.set(key, group);
  }
  return result;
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

function notificationPushFormat(data: JsonObject): NotificationPushFormat {
  return data.format === "full" ? "full" : "event_id_only";
}

function normalizedStoredData(value: string): JsonObject {
  const data = publicStoredPusherData(value);
  return { ...data, format: notificationPushFormat(data) };
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return null;
  }
  return value;
}

function parseRetryAfter(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(12 * 60 * 60, Math.ceil(seconds));
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 0;
  return Math.min(
    12 * 60 * 60,
    Math.max(0, Math.ceil((timestamp - Date.now()) / 1000)),
  );
}

async function readResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("gateway response is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
