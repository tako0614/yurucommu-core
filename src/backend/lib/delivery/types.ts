export const DELIVERY_QUEUE_MESSAGE_VERSION = 1 as const;

/**
 * Bounded generation for a MAIN-queue message that exhausted Cloudflare's
 * retries, reached the DLQ as its raw body, and was sent back to the MAIN
 * queue. Optional keeps existing v1 producers and in-flight messages wire-
 * compatible; absent means no prior redrive.
 */
export type DeliveryAutoDlqStateV1 = {
  autoDlqAttempt?: number;
};

export type DeliveryFanoutFollowersMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "fanout_followers";
  activityId: string;
  followeeApId: string;
  /** Stable keyset cursor used when a large graph spans queue invocations. */
  cursor?: string;
  scheduledAt: string; // ISO8601 UTC
};

/**
 * Fan-out of an activity to a community's audience (members + community
 * followers) rather than the author's personal follower graph. Used for
 * community-scoped posts so reach == community, not author-followers.
 */
export type DeliveryFanoutCommunityMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "fanout_community";
  activityId: string;
  communityApId: string;
  // The Group's Announce of the post (Announce-relay): delivered to REMOTE
  // community followers in place of the raw author activity, so the post is
  // attributed to the group (Lemmy/Mobilizon convention). Local members still
  // receive `activityId`. Absent for non-Create activities (edit/delete relay
  // the activity directly).
  announceActivityId?: string;
  /** Current bounded fan-out phase; absent means start with local members. */
  stage?: "local_members" | "remote_members" | "remote_followers";
  /** Stable actor-id keyset cursor within `stage`. */
  cursor?: string;
  scheduledAt: string; // ISO8601 UTC
};

export type DeliveryResolveActorMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "resolve_actor";
  activityId: string;
  recipientActorApId: string;
  // How many resolve attempts this message represents. Each failed actor fetch
  // re-enqueues with attempts+1; the handler gives up at a cap so a permanently
  // unresolvable recipient does not generate a queue message forever. Absent on
  // the initial enqueue (treated as 0).
  attempts?: number;
  scheduledAt: string; // ISO8601 UTC
};

export type DeliveryDeliverEndpointMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "deliver_endpoint";
  jobId: string;
  // Compatibility hint only. delivery_queue.reconcile_attempt is authoritative
  // even when an older or swept wakeup carries zero/omits this field.
  reconcileAttempt?: number;
  scheduledAt: string; // ISO8601 UTC
};

export type DeliveryReconcileJobMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "reconcile_job";
  jobId: string;
  reconcileAttempt: number;
  scheduledAt: string; // ISO8601 UTC
};

/** Only a wakeup for DB-owned endpoint invalidation progress. */
export type DeliveryRecoverEndpointMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "recover_endpoint";
  jobId: string;
  generation: string;
  scheduledAt: string;
};

/**
 * Product notification delivery. The queue carries only the durable outbox id;
 * device pushkeys, gateway URLs, and notification content remain in the DB.
 */
export type DeliveryNotificationPushMessageV1 = DeliveryAutoDlqStateV1 & {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "notification_push";
  jobId: string;
  scheduledAt: string; // ISO8601 UTC
};

export type NotificationPushAttemptResult = {
  retryIds: string[];
  retryAfterSeconds: number;
  error: string | null;
};

export type DeliveryQueueMessageV1 =
  | DeliveryFanoutFollowersMessageV1
  | DeliveryFanoutCommunityMessageV1
  | DeliveryResolveActorMessageV1
  | DeliveryDeliverEndpointMessageV1
  | DeliveryReconcileJobMessageV1
  | DeliveryRecoverEndpointMessageV1
  | DeliveryNotificationPushMessageV1;

export type DeliveryDlqMessageV1 = {
  version: typeof DELIVERY_QUEUE_MESSAGE_VERSION;
  type: "dlq";
  jobId: string;
  activityId: string;
  endpoint: string;
  attempts: number;
  lastError: string | null;
  // Compatibility hint from the dead-lettered row. Reconciliation checks the
  // durable generation and repair intent before changing any job state.
  reconcileAttempt?: number;
  deadLetteredAt: string; // ISO8601 UTC
};

export function isDeliveryQueueMessageV1(
  value: unknown,
): value is DeliveryQueueMessageV1 {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.version !== DELIVERY_QUEUE_MESSAGE_VERSION) return false;
  if (typeof v.type !== "string") return false;
  if (!isOptionalNonNegativeInteger(v.autoDlqAttempt)) return false;

  switch (v.type) {
    case "recover_endpoint":
      return (
        typeof v.jobId === "string" &&
        typeof v.generation === "string" &&
        v.generation.length > 0 &&
        typeof v.scheduledAt === "string"
      );
    case "fanout_followers":
      return (
        typeof v.activityId === "string" &&
        typeof v.followeeApId === "string" &&
        (v.cursor === undefined || typeof v.cursor === "string") &&
        typeof v.scheduledAt === "string"
      );
    case "fanout_community":
      return (
        typeof v.activityId === "string" &&
        typeof v.communityApId === "string" &&
        (v.stage === undefined ||
          v.stage === "local_members" ||
          v.stage === "remote_members" ||
          v.stage === "remote_followers") &&
        (v.cursor === undefined || typeof v.cursor === "string") &&
        typeof v.scheduledAt === "string"
      );
    case "resolve_actor":
      return (
        typeof v.activityId === "string" &&
        typeof v.recipientActorApId === "string" &&
        isOptionalNonNegativeInteger(v.attempts) &&
        typeof v.scheduledAt === "string"
      );
    case "deliver_endpoint":
      return (
        typeof v.jobId === "string" &&
        isOptionalNonNegativeInteger(v.reconcileAttempt) &&
        typeof v.scheduledAt === "string"
      );
    case "reconcile_job":
      return (
        typeof v.jobId === "string" &&
        typeof v.reconcileAttempt === "number" &&
        Number.isSafeInteger(v.reconcileAttempt) &&
        v.reconcileAttempt >= 0 &&
        typeof v.scheduledAt === "string"
      );
    case "notification_push":
      return typeof v.jobId === "string" && typeof v.scheduledAt === "string";
    default:
      return false;
  }
}

function isOptionalNonNegativeInteger(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

export function isDeliveryDlqMessageV1(
  value: unknown,
): value is DeliveryDlqMessageV1 {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === DELIVERY_QUEUE_MESSAGE_VERSION &&
    v.type === "dlq" &&
    typeof v.jobId === "string" &&
    typeof v.activityId === "string" &&
    typeof v.endpoint === "string" &&
    typeof v.attempts === "number" &&
    (v.lastError === null || typeof v.lastError === "string") &&
    isOptionalNonNegativeInteger(v.reconcileAttempt) &&
    typeof v.deadLetteredAt === "string"
  );
}
