/** Delivery queue batch dispatch and dead-letter recovery. */
import type { Env } from "../../types.ts";
import type { IQueueBatch, IQueueMessage } from "../../runtime/queue.ts";
import {
  type DeliveryDeliverEndpointMessageV1,
  type DeliveryDlqMessageV1,
  type DeliveryQueueMessageV1,
  isDeliveryDlqMessageV1,
  isDeliveryQueueMessageV1,
} from "./types.ts";
import {
  Bulkhead,
  buildReconcileJobMessage,
  DELIVERY_RECONCILE_DELAY_SECONDS,
  enqueuePendingDeliveryEndpointJobs,
  MAX_RECONCILE_ATTEMPTS,
  nowIso,
  sendQueueMessageRequired,
} from "./queue.ts";
import { logger } from "../logger.ts";
import { emitMetric } from "./metrics.ts";
import { continueEndpointRecovery } from "./endpoint-recovery.ts";
import {
  deliveryFanoutIntentFromMessage,
  enqueuePendingDeliveryFanoutJobs,
  failDeliveryFanoutJob,
} from "./fanout-outbox.ts";
import { enqueuePendingDeliveryResolutionJobs } from "./resolution-outbox.ts";
import {
  enqueuePendingNotificationPushJobs,
  processNotificationPushJob,
  recoverDeadLetteredNotificationPushJob,
} from "../notification-push.ts";

const log = logger.child({ component: "delivery.queue" });
// Keep the published queue entry's log attribution for unknown batches.
const dispatchLog = logger.child({ component: "backend.index" });

const BULKHEAD_PER_DOMAIN = 3;
const BULKHEAD_GLOBAL_CONCURRENCY = 10;

// Cloudflare puts the raw MAIN-queue body onto the DLQ after transport/runtime
// retries are exhausted. Redrive idempotent delivery work a few times so one
// infrastructure incident does not become permanent data loss, while keeping
// a poison message or persistent code failure from cycling MAIN -> DLQ forever.
export const MAX_AUTO_DLQ_REDRIVES = 3;

function assertNever(x: never): never {
  throw new Error(
    `Unhandled delivery queue message type: ${JSON.stringify(x)}`,
  );
}

export async function handleYurucommuQueueBatch(
  batch: IQueueBatch<DeliveryQueueMessageV1 | DeliveryDlqMessageV1>,
  env: Env,
): Promise<void> {
  const deliveryQueueName = env.DELIVERY_QUEUE_NAME ?? "yurucommu-delivery";
  const deliveryDlqName = env.DELIVERY_DLQ_NAME ?? "yurucommu-delivery-dlq";

  if (batch.queue === deliveryQueueName) {
    return handleDeliveryQueueBatch(
      batch as IQueueBatch<DeliveryQueueMessageV1>,
      env,
    );
  }
  if (batch.queue === deliveryDlqName) {
    return handleDeliveryDlqBatch(
      batch as IQueueBatch<DeliveryDlqMessageV1>,
      env,
    );
  }

  dispatchLog.warn("Unknown queue", {
    event: "queue.unknown",
    queue: batch.queue,
  });
  batch.ackAll();
}

export async function handleDeliveryQueueBatch(
  batch: IQueueBatch<DeliveryQueueMessageV1>,
  env: Env,
): Promise<void> {
  const db = env.DB_INSTANCE;
  const bulkhead = new Bulkhead(
    BULKHEAD_GLOBAL_CONCURRENCY,
    BULKHEAD_PER_DOMAIN,
  );

  // Keep the processor load sequence inside primary dispatch. In particular,
  // endpoint delivery loads on demand and can reject the primary batch.
  const {
    processFanoutFollowers,
    processFanoutCommunity,
    processResolveActor,
    processReconcileJob,
    runWithConcurrency,
  } = await import("./queue-batching.ts");
  const { processDeliverEndpoint } = await import("./queue-delivery.ts");

  // Process non-delivery messages first (planning/resolution).
  for (const message of batch.messages) {
    const body = message.body;
    if (!isDeliveryQueueMessageV1(body)) {
      log.warn("Invalid delivery message format, skipping", {
        event: "delivery.queue.invalid_message",
        bodyPreview: JSON.stringify(body).slice(0, 200),
      });
      message.ack();
      continue;
    }

    if (body.type === "deliver_endpoint") {
      // handled later with concurrency
      continue;
    }

    try {
      switch (body.type) {
        case "fanout_followers":
          await processFanoutFollowers(db, env, body, message);
          break;
        case "fanout_community":
          await processFanoutCommunity(db, env, body, message);
          break;
        case "resolve_actor":
          await processResolveActor(db, env, body, message);
          break;
        case "reconcile_job":
          await processReconcileJob(db, env, body, message);
          break;
        case "recover_endpoint":
          await continueEndpointRecovery(db, env, body);
          message.ack();
          break;
        case "notification_push":
          await processNotificationPushJob(env, body, message);
          break;
        default:
          assertNever(body);
      }
    } catch (e) {
      log.error("Non-delivery message failed", {
        event: "delivery.queue.non_delivery_failed",
        messageType: body.type,
        error: e,
      });
      message.retry({ delaySeconds: 60 });
    }
  }

  // Deliver endpoint messages with bulkhead+concurrency.
  const deliveryMessages = batch.messages.filter(
    (m: IQueueMessage<DeliveryQueueMessageV1>) =>
      isDeliveryQueueMessageV1(m.body) && m.body.type === "deliver_endpoint",
  ) as Array<IQueueMessage<DeliveryQueueMessageV1>>;
  await runWithConcurrency(
    deliveryMessages,
    BULKHEAD_GLOBAL_CONCURRENCY,
    async (m: IQueueMessage<DeliveryQueueMessageV1>) => {
      try {
        await processDeliverEndpoint(
          db,
          env,
          m.body as DeliveryDeliverEndpointMessageV1,
          m,
          bulkhead,
        );
      } catch (e) {
        const body = m.body as DeliveryDeliverEndpointMessageV1;
        log.error("deliver_endpoint failed", {
          event: "delivery.queue.deliver_endpoint_failed",
          jobId: body?.jobId,
          error: e,
        });
        m.retry({ delaySeconds: 60 });
      }
    },
  );

  // Community fanout can create local inbox rows inside this consumer rather
  // than an HTTP request. Flush the same DB-triggered outbox choke point here.
  try {
    await enqueuePendingDeliveryFanoutJobs(env);
    await enqueuePendingDeliveryEndpointJobs(env);
    await enqueuePendingDeliveryResolutionJobs(env);
  } catch (error) {
    log.error("Failed to enqueue durable federation outbox", {
      event: "delivery.outbox.enqueue_failed",
      error,
    });
  }
  try {
    await enqueuePendingNotificationPushJobs(env);
  } catch (error) {
    log.error("Failed to enqueue notification push outbox", {
      event: "notification.push.enqueue_failed",
      error,
    });
  }
  // Same choke point feeds the realtime stream (federated + fanout inserts).
  const { sweepRealtimeNotifications } =
    await import("../../runtime/realtime-hub.ts");
  await sweepRealtimeNotifications(env);
}

export async function handleDeliveryDlqBatch(
  batch: IQueueBatch<DeliveryDlqMessageV1>,
  env: Env,
): Promise<void> {
  for (const message of batch.messages) {
    // The configured DLQ receives both app-built DeliveryDlqMessageV1 bodies
    // and Cloudflare's raw original MAIN-queue bodies. The batch generic can
    // express only one of those at a time, so narrow the runtime union from
    // unknown through the two wire validators below.
    const body: unknown = message.body;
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
}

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
    if (body.type === "fanout_followers" || body.type === "fanout_community") {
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
  log.error("Delivery message auto-dead-lettered; bounded redrive scheduled", {
    event: "delivery.dlq.auto_redrive_scheduled",
    messageType: body.type,
    autoDlqAttempt: autoDlqAttempt + 1,
  });
  emitMetric("delivery.dlq.auto_redrive_scheduled", 1, {
    message_type: body.type,
  });
}
