import { and, eq, lte } from "drizzle-orm";
import {
  affectedRowCount,
  notificationPushJobs,
  type Database,
} from "../../db/index.ts";

type PushJob = typeof notificationPushJobs.$inferSelect;

export type ProcessingLease = {
  jobId: string;
  processingToken: string;
};

export function loadPushJob(
  db: Database,
  reference: { readonly jobId: string },
) {
  return db
    .select()
    .from(notificationPushJobs)
    .where(eq(notificationPushJobs.id, reference.jobId))
    .get();
}

/** Compare and requeue the processing snapshot that the caller judged stale. */
export function requeueStalePushJob(
  db: Database,
  job: Pick<PushJob, "id" | "updatedAt">,
  reclaimedAt: string,
) {
  return db
    .update(notificationPushJobs)
    .set({
      status: "queued",
      processingToken: null,
      updatedAt: reclaimedAt,
    })
    .where(
      and(
        eq(notificationPushJobs.id, job.id),
        eq(notificationPushJobs.status, "processing"),
        eq(notificationPushJobs.updatedAt, job.updatedAt),
      ),
    );
}

export function claimPushJob(
  db: Database,
  job: Pick<PushJob, "id" | "status" | "updatedAt">,
  processingToken: string,
  now: string,
) {
  return db
    .update(notificationPushJobs)
    .set({ status: "processing", processingToken, updatedAt: now })
    .where(
      and(
        eq(notificationPushJobs.id, job.id),
        eq(notificationPushJobs.status, job.status),
        eq(notificationPushJobs.updatedAt, job.updatedAt),
        // Honor the backoff schedule: a duplicate message that survived a
        // double-enqueue race must not claim a retry_wait row before its
        // nextAttemptAt, which would bypass exponential backoff / Retry-After
        // and hammer a gateway that is actively rate-limiting us.
        lte(notificationPushJobs.nextAttemptAt, now),
      ),
    );
}

export function savePendingPusherIds(
  db: Database,
  lease: ProcessingLease,
  pendingIds: string[],
  now: string,
) {
  return db
    .update(notificationPushJobs)
    .set({
      pendingPusherIdsJson: JSON.stringify(pendingIds),
      updatedAt: now,
    })
    .where(processingLeaseWhere(lease));
}

export function recordPushFailure(
  db: Database,
  lease: ProcessingLease,
  attempts: number,
  detailsForUpdate: () => {
    pendingPusherIdsJson?: string;
    nextAttemptAt?: string;
    lastError: string;
  },
) {
  const update = db.update(notificationPushJobs);
  const details = detailsForUpdate();
  return update
    .set({
      status: details.nextAttemptAt === undefined ? "failed" : "retry_wait",
      processingToken: null,
      attempts,
      ...details,
      updatedAt: new Date().toISOString(),
    })
    .where(processingLeaseWhere(lease));
}

export async function finishJob(
  db: Database,
  lease: ProcessingLease,
  lastError: string | null,
): Promise<boolean> {
  const now = new Date().toISOString();
  const finished = await db
    .update(notificationPushJobs)
    .set({
      status: "delivered",
      processingToken: null,
      pendingPusherIdsJson: "[]",
      lastError,
      deliveredAt: now,
      updatedAt: now,
    })
    .where(processingLeaseWhere(lease));
  return affectedRowCount(finished) > 0;
}

function processingLeaseWhere(lease: ProcessingLease) {
  return and(
    eq(notificationPushJobs.id, lease.jobId),
    eq(notificationPushJobs.status, "processing"),
    eq(notificationPushJobs.processingToken, lease.processingToken),
  );
}

export async function refreshProcessingLease(
  db: Database,
  lease: ProcessingLease,
): Promise<boolean> {
  const refreshed = await db
    .update(notificationPushJobs)
    .set({ updatedAt: new Date().toISOString() })
    .where(processingLeaseWhere(lease));
  return affectedRowCount(refreshed) > 0;
}
