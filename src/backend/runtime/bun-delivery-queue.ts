import type {
  DeliveryDlqMessageV1,
  DeliveryQueueMessageV1,
} from "../lib/delivery/types.ts";
import type { Logger } from "../lib/logger.ts";
import type { Env } from "../types.ts";
import type {
  IQueueBatch,
  IQueueMessage,
  IQueueProducer,
  QueueBatchItem,
  QueueSendOptions,
} from "./queue.ts";

type LocalQueueBody = DeliveryQueueMessageV1 | DeliveryDlqMessageV1;

function createLocalMessageBatch<T extends LocalQueueBody>(
  queueName: string,
  bodies: T[],
  requeue: (body: T, delaySeconds?: number) => void,
): IQueueBatch<T> {
  const messages = bodies.map((body): IQueueMessage<T> => {
    let settled = false;
    return {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts: 1,
      body,
      ack: () => {
        settled = true;
      },
      retry: (options?: { delaySeconds?: number }) => {
        if (settled) return;
        settled = true;
        requeue(body, options?.delaySeconds);
      },
    };
  });

  return {
    queue: queueName,
    messages,
    ackAll: () => {
      for (const message of messages) message.ack();
    },
    retryAll: (options?: { delaySeconds?: number }) => {
      for (const message of messages) message.retry(options);
    },
  };
}

export function createLocalQueue<T extends LocalQueueBody>(
  env: Env,
  queueName: string,
  log: Pick<Logger, "error">,
): IQueueProducer<T> {
  const pending: T[] = [];
  let draining = false;
  let drainScheduled = false;

  const enqueue = (body: T, delaySeconds?: number) => {
    if (delaySeconds && delaySeconds > 0) {
      setTimeout(() => enqueue(body), delaySeconds * 1000);
      return;
    }
    pending.push(body);
    scheduleDrain();
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0) {
        const batchBodies = pending.splice(0, 100);
        const { handleYurucommuQueueBatch } =
          await import("../lib/delivery/queue-consumer.ts");
        await handleYurucommuQueueBatch(
          createLocalMessageBatch(queueName, batchBodies, enqueue),
          env,
        );
      }
    } catch (error) {
      log.error("Local delivery queue drain failed", {
        event: "server.local_delivery_queue.drain_failed",
        queueName,
        error,
      });
    } finally {
      draining = false;
      if (pending.length > 0) scheduleDrain();
    }
  };

  function scheduleDrain() {
    if (drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      void drain();
    });
  }

  return {
    send: async (body: T, options?: QueueSendOptions) => {
      enqueue(body, options?.delaySeconds);
    },
    sendBatch: async (messages: readonly QueueBatchItem<T>[]) => {
      for (const message of messages) {
        enqueue(message.body, message.delaySeconds);
      }
    },
  };
}
