import type { Env } from "../types.ts";
import type { Logger } from "../lib/logger.ts";
import { enqueuePendingDeliveryFanoutJobs } from "../lib/delivery/fanout-outbox.ts";
import { enqueuePendingDeliveryEndpointJobs } from "../lib/delivery/endpoint-jobs.ts";
import { enqueuePendingDeliveryResolutionJobs } from "../lib/delivery/resolution-outbox.ts";
import { enqueuePendingNotificationPushJobs } from "../lib/notification-push-outbox.ts";

/** Flush one pass of outbox work after a request or primary queue batch. */
export async function runOutboxSweep(
  env: Env,
  log: Pick<Logger, "error">,
  sweepRealtime: (env: Env) => Promise<void>,
): Promise<void> {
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
  await sweepRealtime(env);
}
