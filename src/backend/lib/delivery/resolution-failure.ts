import type { IQueueMessage } from "../../runtime/queue.ts";
import type { Env } from "../../types.ts";
import type { Logger } from "../logger.ts";
import { sendQueueMessage } from "./queue-transport.ts";
import {
  buildResolveActorMessage,
  MAX_RESOLVE_ATTEMPTS,
  type retryDeliveryResolutionJob,
} from "./resolution-outbox.ts";
import type { DeliveryResolveActorMessageV1 } from "./types.ts";

type ResolutionFailure = {
  msg: DeliveryResolveActorMessageV1;
  error: unknown;
  log: Pick<Logger, "warn">;
};

function warnResolutionFailure(
  { msg, error, log }: ResolutionFailure,
  nextAttempt: number,
  exhausted: boolean,
): void {
  if (exhausted) {
    log.warn("resolve_actor giving up after max attempts", {
      event: "delivery.resolve_actor.exhausted",
      actor: msg.recipientActorApId,
      activityId: msg.activityId,
      attempts: nextAttempt,
      error,
    });
    return;
  }
  log.warn("resolve_actor fetch failed", {
    event: "delivery.resolve_actor.failed",
    actor: msg.recipientActorApId,
    activityId: msg.activityId,
    attempt: nextAttempt,
    error,
  });
}

export function settleManagedResolutionFailure(
  failure: ResolutionFailure,
  result: Awaited<ReturnType<typeof retryDeliveryResolutionJob>>,
  previousAttempts: number,
  message: Pick<IQueueMessage<unknown>, "ack" | "retry">,
): void {
  const nextAttempt = previousAttempts + 1;
  if (!result.owned) {
    message.ack();
    return;
  }
  const exhausted = result.terminal;
  warnResolutionFailure(failure, nextAttempt, exhausted);
  if (exhausted) {
    message.ack();
    return;
  }
  // The retry intent is already durable. The outbox can republish it if this
  // signal is lost.
  message.retry({ delaySeconds: 60 });
}

// Legacy messages own their attempt count and rely on a successful successor
// send before the consumer acknowledges the current message.
export function startLegacyResolutionRetry(
  failure: ResolutionFailure,
  env: Env,
): Promise<void> | undefined {
  const { msg } = failure;
  const nextAttempt = (msg.attempts ?? 0) + 1;
  const exhausted = nextAttempt > MAX_RESOLVE_ATTEMPTS;
  warnResolutionFailure(failure, nextAttempt, exhausted);
  if (exhausted) return;
  return sendQueueMessage(
    env,
    buildResolveActorMessage(
      msg.activityId,
      msg.recipientActorApId,
      nextAttempt,
    ),
    60,
  );
}
