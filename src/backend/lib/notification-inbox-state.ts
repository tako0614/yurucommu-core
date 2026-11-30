// Actor-scoped notification inbox mutations and archive retention.
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import {
  activities,
  affectedRowCount,
  inbox as inboxTable,
  notificationArchived,
  objects,
  type Database,
} from "../../db/index.ts";
import { chunkForInClause } from "./chunk.ts";
import { notificationEligibilityWhere } from "./notification-eligibility.ts";

// Keep the HTTP caps below D1's 100 binds per statement. Unarchive binds the
// actor plus one parameter per ID, and explicit read also binds the read flag.
export const MAX_ARCHIVE_BATCH_SIZE = 90;
export const MAX_READ_BATCH_SIZE = 90;
// Each INSERT ... SELECT also binds the actor and the archive timestamp.
const ARCHIVE_CREATE_BATCH_SIZE = 30;
const ARCHIVE_RETENTION_DAYS = 90;
const ARCHIVED_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
// Bound each opportunistic cleanup so large backlogs drain over multiple runs.
const ARCHIVE_CLEANUP_BATCH = 200;

/**
 * Select only the actor's retained inbox rows in the same statement that
 * inserts markers. The archive primary key keeps retries idempotent.
 */
async function insertArchiveMarkers(
  db: Database,
  actorApId: string,
  archivedAt: string,
  activityApIds?: string[],
): Promise<number> {
  const ownInbox = eq(inboxTable.actorApId, actorApId);
  const candidates = db
    .select({
      actorApId: inboxTable.actorApId,
      activityApId: inboxTable.activityApId,
      archivedAt: sql<string>`${archivedAt}`.as("archived_at"),
    })
    .from(inboxTable)
    .where(
      activityApIds === undefined
        ? ownInbox
        : and(ownInbox, inArray(inboxTable.activityApId, activityApIds)),
    );
  const result = await db
    .insert(notificationArchived)
    .select(candidates)
    .onConflictDoNothing();
  return affectedRowCount(result);
}

/** Archive selected inbox rows in D1-sized chunks with one timestamp. */
export async function archiveInboxNotifications(
  db: Database,
  actorApId: string,
  activityApIds: string[],
): Promise<number> {
  const archivedAt = new Date().toISOString();
  let inserted = 0;
  for (const batch of chunkForInClause(
    activityApIds,
    ARCHIVE_CREATE_BATCH_SIZE,
  )) {
    inserted += await insertArchiveMarkers(db, actorApId, archivedAt, batch);
  }
  return inserted;
}

/**
 * Archive the entire retained inbox in one atomic statement. Only the actor
 * and timestamp are bound, regardless of the number of inbox rows.
 */
export function archiveAllInboxRows(
  db: Database,
  actorApId: string,
): Promise<number> {
  return insertArchiveMarkers(db, actorApId, new Date().toISOString());
}

/** Remove just the selected archive markers in the actor's partition. */
export async function unarchiveInboxNotifications(
  db: Database,
  actorApId: string,
  activityApIds: string[],
): Promise<void> {
  await db
    .delete(notificationArchived)
    .where(
      and(
        eq(notificationArchived.actorApId, actorApId),
        inArray(notificationArchived.activityApId, activityApIds),
      ),
    );
}

/** Mark explicitly selected inbox rows read for this actor. */
export async function markInboxNotificationsRead(
  db: Database,
  actorApId: string,
  activityApIds: string[],
): Promise<void> {
  await db
    .update(inboxTable)
    .set({ read: 1 })
    .where(
      and(
        eq(inboxTable.actorApId, actorApId),
        inArray(inboxTable.activityApId, activityApIds),
      ),
    );
}

/**
 * Mark every currently visible social notification read using the same
 * authority predicate as the list and unread badge. Inbox also retains rows
 * for DMs, archived history, self activity, and non-user-facing ActivityPub
 * types; a broad actor-only UPDATE would silently mutate those other domains.
 */
export async function markAllEligibleNotificationsRead(
  db: Database,
  actorApId: string,
): Promise<void> {
  const eligibleActivityIds = db
    .select({ activityApId: inboxTable.activityApId })
    .from(inboxTable)
    .innerJoin(activities, eq(inboxTable.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inboxTable.actorApId, actorApId),
        eq(inboxTable.read, 0),
        ...notificationEligibilityWhere(db, actorApId, {
          direct: "exclude",
        }),
      ),
    );

  await db
    .update(inboxTable)
    .set({ read: 1 })
    .where(
      and(
        eq(inboxTable.actorApId, actorApId),
        eq(inboxTable.read, 0),
        inArray(inboxTable.activityApId, eligibleActivityIds),
      ),
    );
}

/**
 * Tracks the last cleanup timestamp per actor so cleanup is throttled to one
 * run per `ARCHIVED_CLEANUP_INTERVAL_MS`. Entries older than the interval no
 * longer gate work and can be evicted. A hard cap also bounds worst-case
 * growth when many unique actors hit notifications in a single window.
 */
const ARCHIVED_CLEANUP_TIMESTAMPS_MAX = 10_000;
const archivedCleanupTimestamps = new Map<string, number>();

function pruneArchivedCleanupTimestamps(now: number): void {
  for (const [actor, lastRun] of archivedCleanupTimestamps) {
    if (now - lastRun >= ARCHIVED_CLEANUP_INTERVAL_MS) {
      archivedCleanupTimestamps.delete(actor);
    }
  }
  if (archivedCleanupTimestamps.size >= ARCHIVED_CLEANUP_TIMESTAMPS_MAX) {
    // Last-resort: every entry is still fresh but cap is hit. Clear to bound
    // memory; the worst that happens is duplicate cleanup work within the
    // window for actors evicted here.
    archivedCleanupTimestamps.clear();
  }
}

/** @internal Test-only inspector for the cleanup-timestamps bookkeeping. */
export const __archivedCleanupInternals = {
  size: () => archivedCleanupTimestamps.size,
  clear: () => archivedCleanupTimestamps.clear(),
  set: (key: string, value: number) =>
    archivedCleanupTimestamps.set(key, value),
  prune: pruneArchivedCleanupTimestamps,
  maxEntries: ARCHIVED_CLEANUP_TIMESTAMPS_MAX,
  intervalMs: ARCHIVED_CLEANUP_INTERVAL_MS,
};

async function cleanupArchivedNotifications(
  db: Database,
  actorApId: string,
): Promise<void> {
  const retentionDate = new Date();
  retentionDate.setDate(retentionDate.getDate() - ARCHIVE_RETENTION_DAYS);
  const retentionDateStr = retentionDate.toISOString();

  const archivedToDelete = await db
    .select({ activityApId: notificationArchived.activityApId })
    .from(notificationArchived)
    .where(
      and(
        eq(notificationArchived.actorApId, actorApId),
        lt(notificationArchived.archivedAt, retentionDateStr),
      ),
    )
    .limit(ARCHIVE_CLEANUP_BATCH);

  if (archivedToDelete.length === 0) return;

  const activityApIds = archivedToDelete.map((a) => a.activityApId);

  // Delete the inbox rows AND the archived markers for EXACTLY the bounded set,
  // chunked for D1's 100-bound-parameter cap. Both target the same activity ids
  // (not a broad `archivedAt < retentionDate`): with the per-run limit, a broad
  // archived-marker delete would drop markers for rows whose inbox entry wasn't
  // deleted this run, re-surfacing an expired-archived notification as active.
  // The inbox delete runs first so a crash can't leave a notification visible
  // with its retention marker already gone.
  for (const ids of chunkForInClause(activityApIds)) {
    await db
      .delete(inboxTable)
      .where(
        and(
          eq(inboxTable.actorApId, actorApId),
          inArray(inboxTable.activityApId, ids),
        ),
      );
    await unarchiveInboxNotifications(db, actorApId, ids);
  }
}

export async function maybeCleanupArchivedNotifications(
  db: Database,
  actorApId: string,
): Promise<void> {
  const now = Date.now();
  const lastRun = archivedCleanupTimestamps.get(actorApId) ?? 0;
  if (now - lastRun < ARCHIVED_CLEANUP_INTERVAL_MS) return;

  pruneArchivedCleanupTimestamps(now);
  archivedCleanupTimestamps.set(actorApId, now);
  await cleanupArchivedNotifications(db, actorApId);
}
