import type { Env } from "../../types.ts";
import type { IQueueMessage, IQueueProducer } from "../../runtime/queue.ts";
import type { DeliveryDlqMessageV1, DeliveryQueueMessageV1 } from "./types.ts";
import { emitMetric } from "./metrics.ts";
import { logger } from "../logger.ts";

const log = logger.child({ component: "delivery.queue" });
export { log as deliveryQueueLog };

// Without DELIVERY_QUEUE/DELIVERY_DLQ bindings, enqueued activities persist in
// the DB but never federate. That used to be a silent no-op; surface it as a
// structured error/metric on the first occurrence between producer resets.
let producerUnavailableReported = false;

export function reportProducerUnavailable(op: string): void {
  if (producerUnavailableReported) return;
  producerUnavailableReported = true;
  log.error("Delivery queue producer unavailable; activity will not federate", {
    event: "delivery.queue.producer_unavailable",
    op,
  });
  emitMetric("delivery.queue.producer_unavailable", 1, { op });
}

export function resetProducerUnavailableReport(): void {
  producerUnavailableReported = false;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export type QueueEnv = Env & {
  DELIVERY_QUEUE: IQueueProducer<DeliveryQueueMessageV1>;
  DELIVERY_DLQ: IQueueProducer<DeliveryDlqMessageV1>;
};

export function queueAvailable(env: Env): env is QueueEnv {
  return Boolean(env.DELIVERY_QUEUE) && Boolean(env.DELIVERY_DLQ);
}

export function requireQueue(
  env: Env,
  label: string,
  message: IQueueMessage<DeliveryQueueMessageV1>,
): env is QueueEnv {
  if (queueAvailable(env)) return true;
  log.warn("Missing DELIVERY_QUEUE/DELIVERY_DLQ bindings; dropping job", {
    event: "delivery.queue.bindings_missing",
    label,
  });
  message.ack();
  return false;
}

// ---------------------------------------------------------------------------
// Queue senders
// ---------------------------------------------------------------------------

export async function sendQueueMessage(
  env: Env,
  body: DeliveryQueueMessageV1,
  delaySeconds?: number,
): Promise<void> {
  if (!queueAvailable(env)) {
    reportProducerUnavailable("sendQueueMessage");
    return;
  }
  producerUnavailableReported = false;
  await env.DELIVERY_QUEUE.send(
    body,
    delaySeconds ? { delaySeconds } : undefined,
  );
}

/**
 * DLQ recovery cannot use the ordinary best-effort producer contract: a
 * missing binding must keep the DLQ message retryable rather than look like a
 * successful redrive and get ACKed. Runtime send failures already throw; make
 * binding drift do the same while preserving the shared alert/metric.
 */
export async function sendQueueMessageRequired(
  env: Env,
  body: DeliveryQueueMessageV1,
  delaySeconds?: number,
): Promise<void> {
  if (!queueAvailable(env)) {
    reportProducerUnavailable("sendQueueMessageRequired");
    throw new Error("DELIVERY_QUEUE and DELIVERY_DLQ bindings are required");
  }
  await sendQueueMessage(env, body, delaySeconds);
}

export async function sendDlqMessage(
  env: Env,
  payload: DeliveryDlqMessageV1,
): Promise<void> {
  if (!queueAvailable(env)) {
    reportProducerUnavailable("sendDlqMessage");
    throw new Error("DELIVERY_QUEUE and DELIVERY_DLQ bindings are required");
  }
  producerUnavailableReported = false;
  await env.DELIVERY_DLQ.send(payload);
}
