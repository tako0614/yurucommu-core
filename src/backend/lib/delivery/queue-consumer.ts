/** Delivery queue batch dispatch and dead-letter recovery. */
import type { Env } from "../../types.ts";
import type { IQueueBatch, IQueueMessage } from "../../runtime/queue.ts";
import {
  type DeliveryDeliverEndpointMessageV1,
  type DeliveryDlqMessageV1,
  type DeliveryQueueMessageV1,
  isDeliveryQueueMessageV1,
} from "./types.ts";
import { createDeliveryDlqHandler } from "./dead-letter-queue.ts";
import { Bulkhead } from "./bulkhead.ts";
import { logger } from "../logger.ts";
import { continueEndpointRecovery } from "./endpoint-recovery.ts";
import { processNotificationPushJob } from "../notification-push.ts";
import { runOutboxSweep } from "../../runtime/outbox-sweep.ts";

const log = logger.child({ component: "delivery.queue" });
// Keep the published queue entry's log attribution for unknown batches.
const dispatchLog = logger.child({ component: "backend.index" });

const BULKHEAD_PER_DOMAIN = 3;
const BULKHEAD_GLOBAL_CONCURRENCY = 10;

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
    return handleDeliveryDlqBatch(batch, env);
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
  await runOutboxSweep(env, log, async (sweepEnv) => {
    // Initialize the realtime sweep cursor on first use by the queue.
    const { sweepRealtimeNotifications } =
      await import("../../runtime/realtime-hub.ts");
    await sweepRealtimeNotifications(sweepEnv);
  });
}

export const handleDeliveryDlqBatch = createDeliveryDlqHandler(log);
export { MAX_AUTO_DLQ_REDRIVES } from "./dead-letter-queue.ts";
