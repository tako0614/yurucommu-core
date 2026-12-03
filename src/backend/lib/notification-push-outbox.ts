import { and, asc, eq, exists, inArray, lte, sql } from "drizzle-orm";

import {
  affectedRowCount,
  notificationPushers,
  notificationPushJobs,
  type Database,
} from "../../db/index.ts";
import type { Env } from "../types.ts";
import {
  DELIVERY_QUEUE_MESSAGE_VERSION,
  type DeliveryNotificationPushMessageV1,
} from "./delivery/types.ts";
import { purgeExpiredNotificationPushers } from "./notification-pushers.ts";

export const MAX_NOTIFICATION_PUSH_ATTEMPTS = 5;
export const NOTIFICATION_PUSH_JOB_RETENTION_DAYS = 90;
export const MAX_NOTIFICATION_PUSH_JOB_PURGE = 50;

const MAX_QUEUE_SCAN = 50;
// A 'queued'/'processing' row whose queue message is GONE (auto-dead-lettered
// after max retries with the raw body, dropped after queue retention, consumer
// down long enough) is otherwise unreachable: the sweep sends only
// pending/retry_wait and message-based recovery needs a message. Reclaim such
// rows to 'pending' once they are far staler than any live in-flight state —
// a live processing owner refreshes its lease before every gateway call
// (≤ ~40s between touches) and a queued message is consumed or dead-lettered
// within minutes.
const STALE_INFLIGHT_RECLAIM_MS = 15 * 60 * 1000;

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
