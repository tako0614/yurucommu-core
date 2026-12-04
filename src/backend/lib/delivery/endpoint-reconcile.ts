import { and, eq, lte } from "drizzle-orm";
import {
  affectedRowCount,
  deliveryQueue,
  type Database,
} from "../../../db/index.ts";
import type { IQueueMessage } from "../../runtime/queue.ts";
import type { Env } from "../../types.ts";
import {
  buildDeliverEndpointMessage,
  MAX_RECONCILE_ATTEMPTS,
} from "./endpoint-jobs.ts";
import { requireQueue, sendQueueMessage } from "./queue-transport.ts";
import { nowIso, safeParseIsoTimeMs } from "./transformers.ts";
import type {
  DeliveryQueueMessageV1,
  DeliveryReconcileJobMessageV1,
} from "./types.ts";

export async function processReconcileJob(
  db: Database,
  env: Env,
  msg: DeliveryReconcileJobMessageV1,
  message: IQueueMessage<DeliveryQueueMessageV1>,
): Promise<void> {
  if (!requireQueue(env, "reconcile", message)) return;

  if (
    !Number.isSafeInteger(msg.reconcileAttempt) ||
    msg.reconcileAttempt < 1 ||
    msg.reconcileAttempt > MAX_RECONCILE_ATTEMPTS
  ) {
    message.ack();
    return;
  }

  const job = await db
    .select({
      id: deliveryQueue.id,
      status: deliveryQueue.status,
      reconcileAttempt: deliveryQueue.reconcileAttempt,
      dlqPending: deliveryQueue.dlqPending,
      nextAttemptAt: deliveryQueue.nextAttemptAt,
    })
    .from(deliveryQueue)
    .where(eq(deliveryQueue.id, msg.jobId))
    .get();

  // Only the exact successor may consume a retained repair intent. Duplicate,
  // stale, future, failed, delivered and deleted jobs cannot mint a new budget.
  if (
    !job ||
    job.status !== "dead_letter" ||
    job.dlqPending !== 1 ||
    msg.reconcileAttempt !== job.reconcileAttempt + 1
  ) {
    message.ack();
    return;
  }
  const now = nowIso();
  const dueMs = safeParseIsoTimeMs(job.nextAttemptAt);
  if (dueMs === null) {
    // Invalid durable scheduling needs operator repair; a message cannot grant
    // authority to revive it early. Keep the intent, rather than resetting it.
    message.ack();
    return;
  }
  if (dueMs > Date.now()) {
    await sendQueueMessage(
      env,
      msg,
      Math.max(
        1,
        Math.min(12 * 60 * 60, Math.ceil((dueMs - Date.now()) / 1000)),
      ),
    );
    message.ack();
    return;
  }

  const revived = await db
    .update(deliveryQueue)
    .set({
      status: "pending",
      reconcileAttempt: msg.reconcileAttempt,
      dlqPending: 0,
      attempts: 0,
      error: null,
      lastAttemptAt: null,
      processingStartedAt: null,
      processingToken: null,
      nextAttemptAt: now,
    })
    .where(
      and(
        eq(deliveryQueue.id, job.id),
        eq(deliveryQueue.status, "dead_letter"),
        eq(deliveryQueue.dlqPending, 1),
        eq(deliveryQueue.reconcileAttempt, msg.reconcileAttempt - 1),
        lte(deliveryQueue.nextAttemptAt, now),
      ),
    );
  if (affectedRowCount(revived) === 0) {
    message.ack();
    return;
  }

  // Failed or accepted-but-lost sends leave a pending row; endpoint sweeping
  // recovers it with the same durable generation and never resets attempts.
  await sendQueueMessage(
    env,
    buildDeliverEndpointMessage(job.id, msg.reconcileAttempt),
  );
  message.ack();
}
