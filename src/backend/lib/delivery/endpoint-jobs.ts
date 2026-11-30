import type { Env } from "../../types.ts";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  lt,
  lte,
  notInArray,
  notExists,
  or,
} from "drizzle-orm";
import {
  affectedRowCount,
  deliveryEndpointRecipients,
  deliveryQueue,
  insertMany,
  runBatch,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";
import { enqueuePendingEndpointRecoveries } from "./endpoint-recovery.ts";
import {
  DELIVERY_QUEUE_MESSAGE_VERSION,
  type DeliveryQueueMessageV1,
} from "./types.ts";
import { nowIso } from "./transformers.ts";

// Maximum reconcile cycles before a dead-lettered job is left terminally
// dead_letter. Each cycle revives the job (6h apart) for one more full retry
// series, so this bounds a permanently-dead endpoint instead of churning the
// queue forever. Exported so the DLQ consumer (handleDeliveryDlqBatch) and the
// reconcile worker (processReconcileJob) share one source of truth.
export const MAX_RECONCILE_ATTEMPTS = 5;
export const DELIVERY_RECONCILE_DELAY_SECONDS = 6 * 60 * 60;

export function buildDeliverEndpointMessage(
  jobId: string,
  reconcileAttempt = 0,
): DeliveryQueueMessageV1 {
  return {
    version: DELIVERY_QUEUE_MESSAGE_VERSION,
    type: "deliver_endpoint",
    jobId,
    // Only stamp the field once a reconcile cycle has begun, so the initial
    // delivery message stays byte-identical to before (treated as 0 on read).
    ...(reconcileAttempt > 0 ? { reconcileAttempt } : {}),
    scheduledAt: nowIso(),
  };
}

export function buildReconcileJobMessage(
  jobId: string,
  reconcileAttempt: number,
): DeliveryQueueMessageV1 {
  return {
    version: DELIVERY_QUEUE_MESSAGE_VERSION,
    type: "reconcile_job",
    jobId,
    reconcileAttempt,
    scheduledAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Job management
// ---------------------------------------------------------------------------

export async function upsertDeliveryJob(
  db: Database,
  jobId: string,
  activityId: string,
  endpoint: string,
  recipientActorApIds: readonly string[],
): Promise<boolean> {
  const uniqueRecipientActorApIds = [...new Set(recipientActorApIds)];
  if (uniqueRecipientActorApIds.length === 0) return false;

  const recipientInserts = insertMany(
    db,
    deliveryEndpointRecipients,
    uniqueRecipientActorApIds.map((recipientActorApId) => ({
      deliveryJobId: jobId,
      recipientActorApId,
    })),
    { conflict: "ignore" },
  );
  const firstRecipientInsert = recipientInserts[0];
  if (!firstRecipientInsert) return false;
  const hasRetainedRecipient = () =>
    exists(
      db
        .select({ deliveryJobId: deliveryEndpointRecipients.deliveryJobId })
        .from(deliveryEndpointRecipients)
        .where(eq(deliveryEndpointRecipients.deliveryJobId, jobId)),
    );
  const now = nowIso();

  // One deep materialization unit owns endpoint aggregation, recipient
  // attribution, tombstone fencing, and compatibility with legacy jobs. The
  // recipient trigger drops a deleted actor before the final cleanup runs.
  // A newly-created job is marked attributed; a pre-0029 conflict retains its
  // default 0 because its full historical recipient set cannot be recovered.
  await runBatch(db, [
    firstRecipientInsert,
    ...recipientInserts.slice(1),
    db
      .insert(deliveryQueue)
      .values({
        id: jobId,
        inboxUrl: endpoint,
        activityApId: activityId,
        attempts: 0,
        reconcileAttempt: 0,
        nextAttemptAt: now,
        status: "pending",
        recipientAttributionComplete: 1,
      })
      .onConflictDoNothing() as unknown as D1Statement,
    // Guard against overwriting in-flight or completed jobs, and do not update
    // a new all-tombstoned candidate that retained no recipient mapping.
    db
      .update(deliveryQueue)
      .set({ inboxUrl: endpoint, activityApId: activityId })
      .where(
        and(
          eq(deliveryQueue.id, jobId),
          notInArray(deliveryQueue.status, ["processing", "delivered"]),
          hasRetainedRecipient(),
        ),
      ) as unknown as D1Statement,
    // Only jobs born under the recipient-aware implementation are safe to
    // delete when every supplied recipient was already tombstoned. Legacy jobs
    // remain conservative because they may represent unknown co-recipients.
    db.delete(deliveryQueue).where(
      and(
        eq(deliveryQueue.id, jobId),
        eq(deliveryQueue.recipientAttributionComplete, 1),
        notExists(
          db
            .select({
              deliveryJobId: deliveryEndpointRecipients.deliveryJobId,
            })
            .from(deliveryEndpointRecipients)
            .where(eq(deliveryEndpointRecipients.deliveryJobId, jobId)),
        ),
      ),
    ) as unknown as D1Statement,
  ]);

  return Boolean(
    await db
      .select({ id: deliveryQueue.id })
      .from(deliveryQueue)
      .where(eq(deliveryQueue.id, jobId))
      .get(),
  );
}

const PENDING_DELIVERY_SCAN_LIMIT = 500;
const STALE_DELIVERY_PROCESSING_MS = 2 * 60 * 1000;
const TERMINAL_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TERMINAL_DELIVERY_PURGE_LIMIT = 50;
const TERMINAL_DELIVERY_STATUSES = [
  "delivered",
  "dead_letter",
  "failed",
] as const;

/**
 * Bound terminal endpoint-ledger growth while retaining a 30-day idempotency
 * and diagnostic window. Activity deletion still owns immediate projection
 * cleanup; this path handles Activities that legitimately remain in history.
 */
export async function purgeTerminalDeliveryEndpointJobs(
  db: Database,
  nowDate = new Date(),
): Promise<number> {
  const cutoff = new Date(
    nowDate.getTime() - TERMINAL_DELIVERY_RETENTION_MS,
  ).toISOString();
  const rows = await db
    .select({ id: deliveryQueue.id })
    .from(deliveryQueue)
    .where(
      and(
        inArray(deliveryQueue.status, [...TERMINAL_DELIVERY_STATUSES]),
        eq(deliveryQueue.dlqPending, 0),
        eq(deliveryQueue.endpointRecoveryPending, 0),
        lte(deliveryQueue.createdAt, cutoff),
      ),
    )
    .orderBy(asc(deliveryQueue.createdAt))
    .limit(TERMINAL_DELIVERY_PURGE_LIMIT);
  if (rows.length === 0) return 0;
  const result = await db.delete(deliveryQueue).where(
    and(
      inArray(
        deliveryQueue.id,
        rows.map((row) => row.id),
      ),
      inArray(deliveryQueue.status, [...TERMINAL_DELIVERY_STATUSES]),
      eq(deliveryQueue.dlqPending, 0),
      eq(deliveryQueue.endpointRecoveryPending, 0),
      lte(deliveryQueue.createdAt, cutoff),
    ),
  );
  return affectedRowCount(result);
}

/**
 * Re-publish durable endpoint jobs whose first Queue RPC was lost, whose
 * backoff has elapsed, or whose processing worker disappeared. Queue messages
 * are wakeups; delivery_queue remains the retry authority.
 */
export async function enqueuePendingDeliveryEndpointJobs(
  env: Env,
  nowDate = new Date(),
  options: {
    readonly includeDeferred?: boolean;
    readonly includeFreshPending?: boolean;
  } = {},
): Promise<number> {
  await purgeTerminalDeliveryEndpointJobs(env.DB_INSTANCE, nowDate);
  if (!env.DELIVERY_QUEUE) return 0;
  const endpointRepairs = await enqueuePendingEndpointRecoveries(env, nowDate);
  const now = nowDate.toISOString();
  const staleBefore = new Date(
    nowDate.getTime() - STALE_DELIVERY_PROCESSING_MS,
  ).toISOString();
  // A successful Queue send is not a durable receipt in the local runtime.
  // Scan repair intents separately so 500 active jobs cannot starve recovery.
  // Keep the intent until processReconcileJob actually consumes it atomically.
  const repairs = await env.DB_INSTANCE.select({
    id: deliveryQueue.id,
    reconcileAttempt: deliveryQueue.reconcileAttempt,
  })
    .from(deliveryQueue)
    .where(
      and(
        eq(deliveryQueue.status, "dead_letter"),
        eq(deliveryQueue.dlqPending, 1),
        lt(deliveryQueue.reconcileAttempt, MAX_RECONCILE_ATTEMPTS),
        lte(deliveryQueue.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(deliveryQueue.nextAttemptAt), asc(deliveryQueue.id))
    .limit(50);
  if (repairs.length) {
    await env.DELIVERY_QUEUE.sendBatch(
      repairs.map((row) => ({
        body: buildReconcileJobMessage(row.id, row.reconcileAttempt + 1),
      })),
    );
  }

  const rows = await env.DB_INSTANCE.select({
    id: deliveryQueue.id,
    reconcileAttempt: deliveryQueue.reconcileAttempt,
  })
    .from(deliveryQueue)
    .where(
      or(
        options.includeFreshPending
          ? eq(deliveryQueue.status, "pending")
          : and(
              eq(deliveryQueue.status, "pending"),
              lt(deliveryQueue.createdAt, staleBefore),
            ),
        options.includeDeferred
          ? eq(deliveryQueue.status, "retry_wait")
          : and(
              eq(deliveryQueue.status, "retry_wait"),
              lte(deliveryQueue.nextAttemptAt, now),
            ),
        and(
          eq(deliveryQueue.status, "processing"),
          lt(deliveryQueue.processingStartedAt, staleBefore),
        ),
      ),
    )
    .limit(PENDING_DELIVERY_SCAN_LIMIT);
  for (let offset = 0; offset < rows.length; offset += 100) {
    await env.DELIVERY_QUEUE.sendBatch(
      rows.slice(offset, offset + 100).map((row) => ({
        body: buildDeliverEndpointMessage(row.id, row.reconcileAttempt),
      })),
    );
  }
  return rows.length + repairs.length + endpointRepairs;
}
