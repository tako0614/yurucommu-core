import type { Env } from "./types.ts";
import { enqueuePendingNotificationPushJobs } from "./lib/notification-push.ts";
import { enqueuePendingDeliveryFanoutJobs } from "./lib/delivery/fanout-outbox.ts";
import { enqueuePendingDeliveryEndpointJobs } from "./lib/delivery/queue.ts";
import { enqueuePendingDeliveryResolutionJobs } from "./lib/delivery/resolution-outbox.ts";
import { reapDrainedTombstones } from "./lib/actor-tombstones.ts";
import { cleanupExpiredStories } from "./routes/stories/query-helpers.ts";
import { reapRemoteActorFetchFailures } from "./lib/activitypub-actor-cache.ts";
import { drainMediaBlobDeletionJobs } from "./lib/object-delete-cascade.ts";
import { resumeAbandonedAccountDeletions } from "./routes/account-deletion-lifecycle.ts";
import { drainSettledMediaUploadAttempts } from "./lib/media-upload-lifecycle.ts";
import { claimExpiredStagedMedia } from "./lib/staged-media-retention.ts";

export type YurucommuRetentionStep =
  | "account_deletions"
  | "media_upload_cleanup"
  | "staged_media"
  | "expired_stories"
  | "drained_tombstones"
  | "remote_actor_fetch_failures"
  | "delivery_fanout"
  | "delivery_endpoint"
  | "delivery_resolution"
  | "notification_push"
  | "media_blob_deletion";

export interface YurucommuRetentionResult {
  readonly resumedAccountDeletions: number;
  readonly drainedMediaUploadAttempts: number;
  readonly claimedStagedMedia: number;
  readonly expiredStories: number;
  readonly reapedTombstones: number;
  readonly reapedRemoteActorFetchFailures: number;
  readonly enqueuedDeliveryFanoutJobs: number;
  readonly enqueuedDeliveryEndpointJobs: number;
  readonly enqueuedDeliveryResolutionJobs: number;
  readonly enqueuedNotificationPushJobs: number;
  readonly drainedMediaBlobDeletionJobs: number;
}

/**
 * Identifies the exact bounded retention step that failed. Scheduled callers
 * must reject the invocation instead of treating a partial or skipped sweep as
 * success; the original database/runtime error remains available as `cause`.
 */
export class YurucommuRetentionError extends Error {
  constructor(
    readonly step: YurucommuRetentionStep,
    cause: unknown,
  ) {
    super(`yurucommu retention failed at ${step}`, { cause });
    this.name = "YurucommuRetentionError";
  }
}

/**
 * Run one bounded retention pass against the already-materialized runtime.
 *
 * This deliberately reuses the same race-safe cleanup paths as request/queue
 * handling:
 * - Story expiry uses the canonical object cascade and purges its media last.
 * - Tombstones remain until every Delete delivery has drained.
 * - Federation delivery republishes pending follower/community fanout,
 *   due endpoint jobs, and unresolved-recipient outbox rows whose first Queue
 *   RPC or owning worker was lost.
 * - Notification push performs bounded pusher/job retention, stale-job
 *   recovery, and enqueues due durable outbox rows when a queue is available.
 * - Media blob deletion drains at most 50 product-owned keys after all prior
 *   steps. Storage success is required before its durable jobs are removed;
 *   missing MEDIA or a provider failure rejects that step for retry.
 * - Upload cleanup drains at most 50 settled attempts. Putting attempts never
 *   expire: an external put has no write fence, so a lost writer requires
 *   operator reconciliation before account deletion can finish.
 * - Staged retention claims at most 50 newly settled, never-published uploads
 *   after their disclosed seven-day lifetime. Atomic reference fences preserve
 *   published/legacy keys; provider deletion uses the trailing durable drain.
 * - Account deletion resumes at most two expired leases from their durable
 *   target plans; expiry never releases those identities for ordinary writes.
 *
 * Steps are awaited sequentially because D1 is the shared authority. Any
 * failure rejects with its exact step; callers must retry the cron invocation
 * rather than silently acknowledging incomplete retention.
 */
export async function runYurucommuRetention(
  env: Env,
): Promise<YurucommuRetentionResult> {
  if (!env?.DB_INSTANCE) {
    throw new TypeError("Yurucommu retention requires DB_INSTANCE");
  }

  const expiredStories = await retentionStep("expired_stories", () =>
    cleanupExpiredStories(env.DB_INSTANCE, env.MEDIA),
  );
  const reapedTombstones = await retentionStep("drained_tombstones", () =>
    reapDrainedTombstones(env.DB_INSTANCE),
  );
  const reapedRemoteActorFetchFailures = await retentionStep(
    "remote_actor_fetch_failures",
    () => reapRemoteActorFetchFailures(env.DB_INSTANCE),
  );
  const enqueuedDeliveryFanoutJobs = await retentionStep(
    "delivery_fanout",
    () => enqueuePendingDeliveryFanoutJobs(env),
  );
  const enqueuedDeliveryEndpointJobs = await retentionStep(
    "delivery_endpoint",
    () => enqueuePendingDeliveryEndpointJobs(env),
  );
  const enqueuedDeliveryResolutionJobs = await retentionStep(
    "delivery_resolution",
    () => enqueuePendingDeliveryResolutionJobs(env),
  );
  const enqueuedNotificationPushJobs = await retentionStep(
    "notification_push",
    () => enqueuePendingNotificationPushJobs(env),
  );
  const claimedStagedMedia = await retentionStep("staged_media", () =>
    claimExpiredStagedMedia(env.DB_INSTANCE),
  );
  const drainedMediaBlobDeletionJobs = await retentionStep(
    "media_blob_deletion",
    () => drainMediaBlobDeletionJobs(env.DB_INSTANCE, env.MEDIA),
  );
  const drainedMediaUploadAttempts = await retentionStep(
    "media_upload_cleanup",
    () => drainSettledMediaUploadAttempts(env),
  );
  const resumedAccountDeletions = await retentionStep("account_deletions", () =>
    resumeAbandonedAccountDeletions(env),
  );

  return {
    resumedAccountDeletions,
    drainedMediaUploadAttempts,
    claimedStagedMedia,
    expiredStories,
    reapedTombstones,
    reapedRemoteActorFetchFailures,
    enqueuedDeliveryFanoutJobs,
    enqueuedDeliveryEndpointJobs,
    enqueuedDeliveryResolutionJobs,
    enqueuedNotificationPushJobs,
    drainedMediaBlobDeletionJobs,
  };
}

async function retentionStep<T>(
  step: YurucommuRetentionStep,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw new YurucommuRetentionError(step, cause);
  }
}
