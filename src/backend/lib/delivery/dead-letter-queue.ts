import type { Env } from "../../types.ts";
import type { IQueueBatch } from "../../runtime/queue.ts";
import type { Logger } from "../logger.ts";
import {
  type DeliveryQueueMessageV1,
  isDeliveryDlqMessageV1,
  isDeliveryQueueMessageV1,
} from "./types.ts";
import {
  buildReconcileJobMessage,
  DELIVERY_RECONCILE_DELAY_SECONDS,
  MAX_RECONCILE_ATTEMPTS,
} from "./endpoint-jobs.ts";
import { nowIso } from "./transformers.ts";
import { sendQueueMessageRequired } from "./queue-transport.ts";
import { emitMetric } from "./metrics.ts";
import {
  deliveryFanoutIntentFromMessage,
  failDeliveryFanoutJob,
} from "./fanout-outbox.ts";
import { recoverDeadLetteredNotificationPushJob } from "../notification-push-outbox.ts";

// Cloudflare puts the raw MAIN-queue body onto the DLQ after transport/runtime
// retries are exhausted. Redrive idempotent delivery work a few times so one
// infrastructure incident does not become permanent data loss, while keeping
// a poison message or persistent code failure from cycling MAIN -> DLQ forever.
export const MAX_AUTO_DLQ_REDRIVES = 3;

export function createDeliveryDlqHandler(log: Pick<Logger, "warn" | "error">) {
  /**
   * Recover / account for a MAIN-queue message that Cloudflare auto-dead-lettered
   * (retries exhausted with the raw body). `notification_push` rows are durable,
   * so reset the job to retry through the outbox instead of stranding it;
   * idempotent federation work is sent back to MAIN with a bounded generation.
   */
  async function handleAutoDeadLetteredMessage(
    env: Env,
    body: DeliveryQueueMessageV1,
  ): Promise<void> {
    if (body.type === "notification_push") {
      try {
        const recovered = await recoverDeadLetteredNotificationPushJob(
          env.DB_INSTANCE,
          body.jobId,
        );
        log.error("notification_push dead-lettered; reset durable outbox row", {
          event: "delivery.dlq.notification_push_recovered",
          jobId: body.jobId,
          recovered,
        });
        emitMetric("delivery.dlq.notification_push_recovered", 1, {});
      } catch (error) {
        log.error("Failed to recover dead-lettered notification_push", {
          event: "delivery.dlq.notification_push_recover_failed",
          jobId: body.jobId,
          error,
        });
        emitMetric("delivery.dlq.notification_push_recover_failed", 1, {});
        throw error;
      }
      return;
    }

    const autoDlqAttempt = body.autoDlqAttempt ?? 0;
    if (autoDlqAttempt >= MAX_AUTO_DLQ_REDRIVES) {
      if (
        body.type === "fanout_followers" ||
        body.type === "fanout_community"
      ) {
        const db = (env as Partial<Env>).DB_INSTANCE;
        if (db) {
          await failDeliveryFanoutJob(
            db,
            deliveryFanoutIntentFromMessage(body),
            `Queue delivery exhausted after ${autoDlqAttempt} automatic redrives`,
          );
        }
      }
      log.error("Delivery message exhausted automatic DLQ redrives; dropping", {
        event: "delivery.dlq.auto_redrive_exhausted",
        messageType: body.type,
        autoDlqAttempt,
      });
      emitMetric("delivery.dlq.auto_redrive_exhausted", 1, {
        message_type: body.type,
      });
      return;
    }

    // Fanout pages preserve their cursor/stage, resolve preserves its own fetch
    // attempt, and deliver/reconcile preserve the durable job generation. Their
    // handlers are idempotent (stable inbox/job keys plus CAS), so replay the
    // exact semantic position with only the transport-redrive generation and
    // schedule timestamp changed.
    const redriven = {
      ...body,
      autoDlqAttempt: autoDlqAttempt + 1,
      scheduledAt: nowIso(),
    } as DeliveryQueueMessageV1;
    await sendQueueMessageRequired(env, redriven, 60);
    log.error(
      "Delivery message auto-dead-lettered; bounded redrive scheduled",
      {
        event: "delivery.dlq.auto_redrive_scheduled",
        messageType: body.type,
        autoDlqAttempt: autoDlqAttempt + 1,
      },
    );
    emitMetric("delivery.dlq.auto_redrive_scheduled", 1, {
      message_type: body.type,
    });
  }

  return async function handleDeliveryDlqBatch(
    batch: IQueueBatch<unknown>,
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      // The configured DLQ receives both app-built DeliveryDlqMessageV1 bodies
      // and the raw original MAIN-queue bodies. Check both wire formats here.
      const body = message.body;
      if (!isDeliveryDlqMessageV1(body)) {
        // Not an app-built `dlq` message. Cloudflare Queues also delivers here
        // the RAW original body of any MAIN-queue message that exhausted its
        // retries (automatic dead-lettering). Those must NOT be silently acked as
        // "invalid": a lost fanout/resolve drops local notifications or delivery
        // planning, and a lost notification_push strands its durable outbox row.
        if (isDeliveryQueueMessageV1(body)) {
          try {
            await handleAutoDeadLetteredMessage(env, body);
            message.ack();
          } catch (error) {
            log.warn("Failed to recover auto-dead-lettered message", {
              event: "delivery.dlq.auto_recovery_failed",
              messageType: body.type,
              error,
            });
            emitMetric("delivery.dlq.auto_recovery_failed", 1, {
              message_type: body.type,
            });
            // Keep the raw DLQ message alive until its durable repair or bounded
            // MAIN-queue redrive succeeds.
            message.retry({ delaySeconds: 60 });
          }
          continue;
        }
        log.warn("Invalid DLQ message format, skipping", {
          event: "delivery.dlq.invalid_message",
          bodyPreview: JSON.stringify(body).slice(0, 200),
        });
        emitMetric("delivery.dlq.invalid_message", 1, {});
        message.ack();
        continue;
      }

      // Structured log for alerting/monitoring.
      log.error("Delivery job dead-lettered", {
        event: "delivery.dlq.job_dead_lettered",
        jobId: body.jobId,
        activityId: body.activityId,
        endpoint: body.endpoint,
        attempts: body.attempts,
        lastError: body.lastError,
        deadLetteredAt: body.deadLetteredAt,
      });

      // This envelope is a compatibility wakeup, not retry authority. The
      // reconcile worker checks the retained DB intent, exact successor and due
      // time atomically. The durable sweep also recovers lost DLQ/MAIN signals.
      const reconcileAttempt = body.reconcileAttempt ?? 0;
      if (reconcileAttempt >= MAX_RECONCILE_ATTEMPTS) {
        log.warn("Delivery job exhausted reconciliation budget; giving up", {
          event: "delivery.dlq.reconciliation_exhausted",
          jobId: body.jobId,
          endpoint: body.endpoint,
          reconcileAttempt,
        });
        message.ack();
        continue;
      }
      try {
        await sendQueueMessageRequired(
          env,
          buildReconcileJobMessage(body.jobId, reconcileAttempt + 1),
          DELIVERY_RECONCILE_DELAY_SECONDS,
        );
      } catch (e) {
        log.warn("Failed to schedule DLQ reconciliation", {
          event: "delivery.dlq.reconciliation_schedule_failed",
          jobId: body.jobId,
          error: e,
        });
        // The dead-letter row is already the durable evidence that delivery did
        // not complete. ACKing its DLQ message here used to discard the only
        // trigger that can revive it after a transient main-queue outage, leaving
        // the ActivityPub delivery permanently dead_letter. Ask Cloudflare
        // Queues to redeliver this exact DLQ message instead; the successful path
        // below remains the sole ACK point.
        message.retry({ delaySeconds: 60 });
        continue;
      }

      message.ack();
    }
  };
}
