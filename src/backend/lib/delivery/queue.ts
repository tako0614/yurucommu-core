/**
 * Delivery queue senders and route-facing producers.
 */

import type { Env } from "../../types.ts";
import type { IQueueMessage, IQueueProducer } from "../../runtime/queue.ts";
import { and, eq, sql } from "drizzle-orm";
import {
  actorCache,
  deliveryEndpointRecipients,
  deliveryQueue,
  type Database,
} from "../../../db/index.ts";
import { isSafeRemoteUrl } from "../../federation-helpers.ts";
import {
  DELIVERY_QUEUE_MESSAGE_VERSION,
  type DeliveryDlqMessageV1,
  type DeliveryQueueMessageV1,
} from "./types.ts";
import {
  computeDeliveryJobId,
  nowIso,
  safeEndpointHost,
} from "./transformers.ts";
import { emitMetric } from "./metrics.ts";
import { logger } from "../logger.ts";
import {
  buildEndpointRecoveryMessage,
  continueEndpointRecovery,
} from "./endpoint-recovery.ts";
import {
  filterBlockedActorApIdsStrict,
  isActorBlockedStrict,
} from "../blocklist.ts";
import {
  buildResolveActorMessage,
  enqueueDeliveryResolutionJobs,
  persistDeliveryResolutionJobs,
} from "./resolution-outbox.ts";
import {
  deliveryFanoutIntentFromMessage,
  enqueueDeliveryFanoutJob,
} from "./fanout-outbox.ts";

export {
  buildDeliverEndpointMessage,
  buildReconcileJobMessage,
  DELIVERY_RECONCILE_DELAY_SECONDS,
  enqueuePendingDeliveryEndpointJobs,
  MAX_RECONCILE_ATTEMPTS,
  purgeTerminalDeliveryEndpointJobs,
  upsertDeliveryJob,
} from "./endpoint-jobs.ts";
export { nowIso } from "./transformers.ts";
export { buildResolveActorMessage } from "./resolution-outbox.ts";

const log = logger.child({ component: "delivery.queue" });

// Without DELIVERY_QUEUE/DELIVERY_DLQ bindings, enqueued activities persist in
// the DB but never federate. That used to be a silent no-op; surface it as a
// structured error/metric on first occurrence so it is observable. Reset only
// once a successful enqueue happens again (so a later misconfiguration re-fires).
let producerUnavailableReported = false;

function reportProducerUnavailable(op: string): void {
  if (producerUnavailableReported) return;
  producerUnavailableReported = true;
  log.error("Delivery queue producer unavailable; activity will not federate", {
    event: "delivery.queue.producer_unavailable",
    op,
  });
  emitMetric("delivery.queue.producer_unavailable", 1, { op });
}

// ---------------------------------------------------------------------------
// Concurrency primitives
// ---------------------------------------------------------------------------

class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.available = limit;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.available -= 1;
  }

  release(): void {
    this.available += 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

export class Bulkhead {
  private global: Semaphore;
  private perHost = new Map<string, Semaphore>();

  constructor(globalLimit: number, perHostLimit: number) {
    this.global = new Semaphore(globalLimit);
    this.perHostLimit = perHostLimit;
  }

  private perHostLimit: number;

  async acquire(host: string): Promise<void> {
    await this.global.acquire();
    let sem = this.perHost.get(host);
    if (!sem) {
      sem = new Semaphore(this.perHostLimit);
      this.perHost.set(host, sem);
    }
    await sem.acquire();
  }

  release(host: string): void {
    const sem = this.perHost.get(host);
    if (sem) sem.release();
    this.global.release();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export type QueueEnv = Env & {
  DELIVERY_QUEUE: IQueueProducer<DeliveryQueueMessageV1>;
  DELIVERY_DLQ: IQueueProducer<DeliveryDlqMessageV1>;
};

function queueAvailable(env: Env): env is QueueEnv {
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
// Queue message builders & senders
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

export async function enqueueResolveForEndpointActors(
  db: Database,
  env: Env,
  activityId: string,
  endpoint: string,
  recovery?: { readonly jobId: string; readonly generation: string },
): Promise<number> {
  if (recovery) {
    // The caller has committed its exact HTTP claim's invalidation marker.
    // The DB generation remains authoritative over this Queue-style hint.
    return continueEndpointRecovery(
      db,
      env,
      buildEndpointRecoveryMessage(recovery.jobId, recovery.generation),
    );
  }
  // Compatibility synchronous helper. Production HTTP invalidation always
  // supplies its exact claim above, which owns resumable DB progress.
  if (!queueAvailable(env)) return 0;

  const PAGE_SIZE = 200;
  const SEND_BATCH_SIZE = 100;
  const MAX_ACTORS = 2000;

  let cursor: string | null = null;
  let enqueued = 0;

  while (enqueued < MAX_ACTORS) {
    // Only retained recipient attribution can authorize recovery. Sharing a
    // cached endpoint does not make another actor a recipient of this Activity.
    const conditions = [
      eq(deliveryQueue.activityApId, activityId),
      eq(deliveryQueue.inboxUrl, endpoint),
    ];
    if (cursor) {
      conditions.push(
        sql`${deliveryEndpointRecipients.recipientActorApId} > ${cursor}`,
      );
    }
    const page = await db
      .selectDistinct({ apId: deliveryEndpointRecipients.recipientActorApId })
      .from(deliveryEndpointRecipients)
      .innerJoin(
        deliveryQueue,
        eq(deliveryQueue.id, deliveryEndpointRecipients.deliveryJobId),
      )
      .where(and(...conditions))
      .orderBy(deliveryEndpointRecipients.recipientActorApId)
      .limit(PAGE_SIZE);

    if (page.length === 0) break;

    for (
      let i = 0;
      i < page.length && enqueued < MAX_ACTORS;
      i += SEND_BATCH_SIZE
    ) {
      const candidates = page
        .slice(i, i + SEND_BATCH_SIZE)
        .map((r) => r.apId)
        .filter((apId) => isSafeRemoteUrl(apId));

      // Drop recipients the operator has defederated before re-enqueueing
      // resolve_actor jobs (outbound blocklist enforcement). Batched (2 queries)
      // rather than a serial isActorBlocked per candidate.
      let blockedSet: Set<string>;
      try {
        blockedSet = await filterBlockedActorApIdsStrict(db, candidates);
      } catch (error) {
        // Preserve the resolution authority before surfacing a transient local
        // moderation outage. The resolver itself repeats the strict check, so
        // recovery cannot deliver to a blocked actor once the DB is readable.
        await persistDeliveryResolutionJobs(
          db,
          candidates.map((recipientActorApId) => ({
            activityId,
            recipientActorApId,
          })),
        );
        throw error;
      }
      const slice = candidates.filter((apId) => !blockedSet.has(apId));

      if (slice.length === 0) continue;

      await enqueueDeliveryResolutionJobs(
        db,
        env.DELIVERY_QUEUE,
        slice.map((recipientActorApId) => ({
          activityId,
          recipientActorApId,
        })),
        { reopenTerminal: true },
      );
      enqueued += slice.length;
    }

    cursor = page[page.length - 1]?.apId ?? null;
    if (page.length < PAGE_SIZE) break;
  }

  if (enqueued >= MAX_ACTORS) {
    log.warn(
      "Endpoint invalidation affected many actors; capped re-resolution enqueue",
      {
        event: "delivery.queue.reresolution_capped",
        endpoint,
        activityId,
        enqueued,
        max: MAX_ACTORS,
      },
    );
  }

  return enqueued;
}

// ---------------------------------------------------------------------------
// Public enqueue entry points
// ---------------------------------------------------------------------------

export async function enqueueFanoutToFollowers(
  env: Env,
  activityId: string,
  followeeApId: string,
): Promise<void> {
  const body = {
    version: DELIVERY_QUEUE_MESSAGE_VERSION,
    type: "fanout_followers" as const,
    activityId,
    followeeApId,
    scheduledAt: nowIso(),
  };
  const db = (env as Partial<Env>).DB_INSTANCE;
  if (db) {
    const queue = queueAvailable(env) ? env.DELIVERY_QUEUE : undefined;
    await enqueueDeliveryFanoutJob(
      db,
      queue,
      deliveryFanoutIntentFromMessage(body),
    );
    if (!queue) reportProducerUnavailable("enqueueFanoutToFollowers");
    else producerUnavailableReported = false;
    return;
  }
  await sendQueueMessage(env, body);
}

export async function enqueueDeliveryToActor(
  env: Env,
  activityId: string,
  recipientActorApId: string,
): Promise<void> {
  // Enforce the operator blocklist on the OUTBOUND single-actor path (DMs,
  // Accept/Follow responses, targeted post/story interactions). A defederated
  // domain/actor must never receive our activities, mirroring the inbound
  // enforcement in the inbox handler. A DB read failure retains the delivery
  // intent and propagates so unavailable authority never becomes a bypass.
  const db = (env as Partial<Env>).DB_INSTANCE;
  if (db) {
    try {
      if (await isActorBlockedStrict(db, recipientActorApId)) {
        log.info("Skipping outbound delivery to blocked actor", {
          event: "delivery.blocklist.actor_skip",
          actor: recipientActorApId,
          activityId,
        });
        emitMetric("delivery.blocklist.actor_skip", 1, {});
        return;
      }
    } catch (error) {
      // The Activity may already be committed and some callers deliberately
      // treat queue publication as best-effort. Persist the semantic intent so
      // a later outbox sweep can resume after moderation authority recovers.
      await persistDeliveryResolutionJobs(db, [
        { activityId, recipientActorApId },
      ]);
      throw error;
    }
    const queue = queueAvailable(env) ? env.DELIVERY_QUEUE : undefined;
    await enqueueDeliveryResolutionJobs(db, queue, [
      { activityId, recipientActorApId },
    ]);
    if (!queue) reportProducerUnavailable("enqueueDeliveryToActor");
    else producerUnavailableReported = false;
    return;
  }

  await sendQueueMessage(
    env,
    buildResolveActorMessage(activityId, recipientActorApId),
  );
}

/**
 * Enqueue several distinct activities to the same actor without one Queue RPC
 * per activity. Cloudflare Queues accepts at most 100 messages per sendBatch;
 * keep the provider-neutral port bounded to that same size. Replaying a batch
 * is safe: endpoint resolution later derives the durable delivery-job id from
 * activity id + endpoint and upserts it idempotently.
 */
export async function enqueueDeliveriesToActor(
  env: Env,
  activityIds: readonly string[],
  recipientActorApId: string,
): Promise<void> {
  if (activityIds.length === 0) return;
  const db = (env as Partial<Env>).DB_INSTANCE;
  const intents = activityIds.map((activityId) => ({
    activityId,
    recipientActorApId,
  }));
  if (db) {
    try {
      if (await isActorBlockedStrict(db, recipientActorApId)) {
        log.info("Skipping outbound deliveries to blocked actor", {
          event: "delivery.blocklist.actor_batch_skip",
          actor: recipientActorApId,
          activityCount: activityIds.length,
        });
        emitMetric(
          "delivery.blocklist.actor_batch_skip",
          activityIds.length,
          {},
        );
        return;
      }
    } catch (error) {
      await persistDeliveryResolutionJobs(db, intents);
      throw error;
    }
  }

  if (db) await persistDeliveryResolutionJobs(db, intents);
  if (!queueAvailable(env)) {
    reportProducerUnavailable("enqueueDeliveriesToActor");
    // This batched path is used by account Move after its pending edges and
    // outbound activities have already committed. A silent no-op would make
    // those local users follow a destination that never learned about them,
    // with no remaining old edges from which to reconstruct delivery. Throw so
    // the inbound dispatch stays retryable and can resume the durable activity
    // namespace after the operator restores the producer bindings.
    throw new Error(
      "DELIVERY_QUEUE and DELIVERY_DLQ bindings are required for batched delivery",
    );
  }
  producerUnavailableReported = false;

  if (db) {
    await enqueueDeliveryResolutionJobs(db, env.DELIVERY_QUEUE, intents);
    return;
  }

  const SEND_BATCH_SIZE = 100;
  for (let offset = 0; offset < activityIds.length; offset += SEND_BATCH_SIZE) {
    await env.DELIVERY_QUEUE.sendBatch(
      activityIds.slice(offset, offset + SEND_BATCH_SIZE).map((activityId) => ({
        body: buildResolveActorMessage(activityId, recipientActorApId),
      })),
    );
  }
}

/**
 * Fan an activity out to a community's audience (members + community
 * followers) instead of the author's personal follower graph. Used for
 * community-scoped posts so reach == community.
 */
export async function enqueueFanoutToCommunity(
  env: Env,
  activityId: string,
  communityApId: string,
  announceActivityId?: string,
): Promise<void> {
  const body = {
    version: DELIVERY_QUEUE_MESSAGE_VERSION,
    type: "fanout_community" as const,
    activityId,
    communityApId,
    ...(announceActivityId ? { announceActivityId } : {}),
    scheduledAt: nowIso(),
  };
  const db = (env as Partial<Env>).DB_INSTANCE;
  if (db) {
    const queue = queueAvailable(env) ? env.DELIVERY_QUEUE : undefined;
    await enqueueDeliveryFanoutJob(
      db,
      queue,
      deliveryFanoutIntentFromMessage(body),
    );
    if (!queue) reportProducerUnavailable("enqueueFanoutToCommunity");
    else producerUnavailableReported = false;
    return;
  }
  await sendQueueMessage(env, body);
}
