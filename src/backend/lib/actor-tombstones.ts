import { and, eq, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import {
  accountDeletionTargets,
  activities,
  actors,
  communities,
  runBatch,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import {
  activityDeleteCascadeStatements,
  activityDeliveryDrainedGuard,
  deleteActivitiesCascade,
} from "./activity-delete-cascade.ts";
import { chunkForInClause } from "./chunk.ts";
import { logger } from "./logger.ts";

const log = logger.child({ component: "actors" });

// Tombstone reaper horizon. A deleted account's row is kept as a tombstone so
// the queued Delete(actor) deliver_endpoint jobs can sign with the actor's
// private key when they drain. Once those jobs have drained AND enough time has
// passed that no further delivery attempts are possible, the tombstone (and its
// signing material) can be hard-deleted. The horizon is comfortably past the
// delivery backoff series (~4.3h total) so a still-retrying Delete is never
// reaped out from under the signer; the no-pending-jobs check below is the
// primary guard and this is a belt-and-braces lower bound.
const TOMBSTONE_REAP_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Reap signing material for tombstoned local actors and communities whose
 * federation work has drained.
 *
 * A tombstone is only reaped when (a) its `deletedAt` is older than
 * TOMBSTONE_REAP_AFTER_MS and (b) it has NO non-terminal endpoint-delivery or
 * actor-resolution rows for any of its Delete activities — i.e. nothing can
 * still resolve into a delivery that needs the private key to sign a retry.
 * The preserved Delete activity rows are removed alongside the actor so they
 * do not accumulate forever.
 *
 * Actor rows are hard-deleted as before. Community rows remain as permanent
 * lifecycle tombstones so their scoped objects keep failing the read gate, but
 * their private signing key is scrubbed after every Group activity projection
 * is terminal. Returns the total number of actor rows deleted + community keys
 * scrubbed.
 */
export async function reapDrainedTombstones(db: Database): Promise<number> {
  const cutoff = new Date(Date.now() - TOMBSTONE_REAP_AFTER_MS).toISOString();

  const candidates = await db
    .select({
      apId: actors.apId,
      publicKeyPem: actors.publicKeyPem,
      deletedAt: actors.deletedAt,
    })
    .from(actors)
    .where(
      and(
        sql`${actors.deletedAt} IS NOT NULL`,
        lt(actors.deletedAt, cutoff),
        sql`NOT EXISTS (SELECT 1 FROM ${accountDeletionTargets}
          WHERE ${accountDeletionTargets.actorApId} = ${actors.apId})`,
      ),
    )
    .limit(100);

  let reaped = 0;
  for (const { apId, publicKeyPem, deletedAt } of candidates) {
    // Check the delivery authority on every statement in ONE batch. A
    // resolution worker can materialize an endpoint while cleanup is starting;
    // an unguarded cascade would delete that new job and then the signing key.
    // D1 serializes this batch, so any active row that appears before or during
    // it fences all subsequent cleanup statements.
    const deleteActivityWhere = and(
      eq(activities.actorApId, apId),
      eq(activities.type, "Delete"),
    )!;
    const incarnationStillReapable = sql`EXISTS (
      SELECT 1 FROM actors AS current_actor
      WHERE current_actor.ap_id = ${apId}
        AND current_actor.public_key_pem = ${publicKeyPem}
        AND current_actor.deleted_at = ${deletedAt}
        AND current_actor.deleted_at < ${cutoff}
        AND NOT EXISTS (
          SELECT 1 FROM account_deletion_targets AS reserved
          WHERE reserved.actor_ap_id = current_actor.ap_id
        )
    )`;
    const drainedGuard = and(
      activityDeliveryDrainedGuard(db, deleteActivityWhere),
      incarnationStillReapable,
    )!;
    const actorDelete = db
      .delete(actors)
      .where(
        and(
          eq(actors.apId, apId),
          eq(actors.publicKeyPem, publicKeyPem),
          eq(actors.deletedAt, deletedAt!),
          isNotNull(actors.deletedAt),
          lt(actors.deletedAt, cutoff),
          drainedGuard,
        ),
      )
      .returning({ apId: actors.apId }) as D1Statement;
    const statements = [
      ...activityDeleteCascadeStatements(db, deleteActivityWhere, {
        guard: drainedGuard,
      }),
      actorDelete,
    ] as [D1Statement, ...D1Statement[]];
    const results = await (
      db as unknown as {
        batch(
          items: readonly [D1Statement, ...D1Statement[]],
        ): Promise<unknown[]>;
      }
    ).batch(statements);
    const deletedRows = results[results.length - 1];
    if (Array.isArray(deletedRows)) reaped += deletedRows.length;
  }

  // A retired Group cannot be hard-deleted: its community row is the durable
  // negative lifecycle fact used by direct object reads. Once all Group-authored
  // activity projections have drained, remove those ledgers/projections and
  // scrub only the private signing key.
  const communityCandidates = await db
    .select({ apId: communities.apId })
    .from(communities)
    .where(
      and(
        isNotNull(communities.deletedAt),
        lt(communities.deletedAt, cutoff),
        ne(communities.privateKeyPem, ""),
      ),
    )
    .limit(100);
  for (const { apId } of communityCandidates) {
    const groupActivityWhere = eq(activities.actorApId, apId);
    const drainedGuard = activityDeliveryDrainedGuard(db, groupActivityWhere);
    await runBatch(db, [
      ...activityDeleteCascadeStatements(db, groupActivityWhere, {
        guard: drainedGuard,
      }),
      db
        .update(communities)
        .set({ privateKeyPem: "" })
        .where(
          and(
            eq(communities.apId, apId),
            isNotNull(communities.deletedAt),
            lt(communities.deletedAt, cutoff),
            ne(communities.privateKeyPem, ""),
            drainedGuard,
          ),
        ) as D1Statement,
    ]);
    const communityAfter = await db
      .select({ privateKeyPem: communities.privateKeyPem })
      .from(communities)
      .where(eq(communities.apId, apId))
      .get();
    if (communityAfter?.privateKeyPem === "") reaped += 1;
  }

  return reaped;
}

/**
 * Cancel the stranded outbound Delete(actor) for a tombstone that is about to be
 * REVIVED (a freed handle re-registered onto the same deterministic apId).
 *
 * A tombstone keeps its OLD signing key precisely so the queued Delete(actor)
 * delivery jobs can sign with it at send time (read live from the actor row).
 * Re-registration rotates that row to a FRESH key + identity, which would make
 * any still-pending Delete job sign with the wrong key (invalid signature) or
 * target a now-live actor. So before reviving we cancel the stranded Delete:
 * remove its non-terminal (pending / processing / failed / retry_wait)
 * delivery_queue rows AND the preserved Delete activity rows, so re-registration
 * starts clean and no half-signed Delete is sent.
 *
 * Mirrors the activity/projection cleanup `reapDrainedTombstones` performs,
 * but is unconditional because the revive supersedes the Delete.
 * Returns the number of Delete activities cancelled.
 */
export async function cancelTombstoneDelete(
  db: Database,
  apId: string,
): Promise<number> {
  const deleteActivities = await db
    .select({ apId: activities.apId })
    .from(activities)
    .where(and(eq(activities.actorApId, apId), eq(activities.type, "Delete")));
  const deleteActivityIds = deleteActivities.map((a) => a.apId);
  if (deleteActivityIds.length === 0) return 0;

  // Drop every durable projection for those Delete activities (any queue status
  // — the Delete is superseded, including in-flight retry_wait jobs) together
  // with the activity rows, so no signer can pick up work referencing an
  // activity whose actor row has been rotated. Each chunk stays in one atomic
  // batch; chunking keeps the predicate below D1's 100-bound-param ceiling.
  for (const chunk of chunkForInClause(deleteActivityIds)) {
    await deleteActivitiesCascade(db, inArray(activities.apId, chunk));
  }

  return deleteActivityIds.length;
}

// Best-effort, opportunistic tombstone reaping on the read path. The public
// Worker has a scheduled retention handler too; this remains as a fallback for
// self-hosted runtimes without cron. It is guarded so at most one pass runs per
// isolate. Tombstones are already excluded from every serving query, so a
// missed sweep only delays storage/key-material reclamation.
let tombstoneReapInFlight = false;

export function maybeReapDrainedTombstones(db: Database): void {
  if (tombstoneReapInFlight) return;
  if (Math.random() >= 0.01) return; // ~1% of eligible requests per isolate

  tombstoneReapInFlight = true;
  reapDrainedTombstones(db)
    .catch((err) => {
      log.warn("Failed to reap drained tombstones", {
        event: "actors.tombstone.reap_failed",
        error: err,
      });
    })
    .finally(() => {
      tombstoneReapInFlight = false;
    });
}
