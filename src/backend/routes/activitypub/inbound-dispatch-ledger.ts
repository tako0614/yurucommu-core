import type { Context } from "hono";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import {
  activities,
  affectedRowCount,
  inboundActivityClaims,
} from "../../../db/index.ts";
import { generateId } from "../../lib/ap-ids.ts";
import type { Logger } from "../../lib/logger.ts";
import type { Env, Variables } from "../../types.ts";

const INBOUND_DISPATCH_LEASE_MS = 2 * 60 * 1000;

type LedgerContext = Pick<
  Context<{ Bindings: Env; Variables: Variables }>,
  "get" | "body"
>;

export type InboundActivityLedgerEntry = {
  /** Origin-bound, fixed-size internal ledger identifier. */
  activityId: string;
  activityType: string;
  actor: string;
  activityObjectId: string | null;
  /** Original, request-size-bounded envelope retained for audit/debugging. */
  rawActivityJson: string;
};

// `processed` ledger values for an inbound activity row:
//   0 = stored, dispatch not yet committed (newly inserted, or a prior dispatch
//       threw — such a row is RE-DISPATCHABLE so a peer retry completes it)
//   1 = dispatch effects committed successfully (terminal; suppresses re-dispatch)
//   2 = UNDELIVERABLE: the activity named no local recipient we could resolve.
//       Terminal for dedup purposes, but distinguished from 1 so this class of
//       failure is countable (`SELECT count(*) FROM activities WHERE
//       processed = 2`) instead of being indistinguishable from a successful
//       no-op — which is exactly how "every DM from a non-follower is dropped"
//       stayed invisible. The route answers 422 for these so the peer learns
//       the delivery failed rather than reading a 202.
// The column is INTEGER with no CHECK constraint and no value-keyed index, so
// adding the third value needs no migration.
const PROCESSED_UNPROCESSED = 0;
export const PROCESSED_DONE = 1;
export const PROCESSED_UNDELIVERABLE = 2;

/**
 * A request's fenced ownership of an inbound activity. The inbox dispatch
 * controller uses this token to commit a terminal outcome or release the claim
 * after a dispatch failure.
 */
export type ActivityDispatchClaim = {
  activityId: string;
  activityType: string;
  actor: string;
  processingToken: string;
};

/**
 * Retain the inbound row and claim its dispatch if still unprocessed.
 * Each insert is idempotent. The fenced update decides ownership, including
 * retry after a released or expired claim. A terminal row or an active
 * competing claim is acknowledged with the inbox's existing 202 response.
 */
export async function claimActivityForDispatch(
  c: LedgerContext,
  {
    activityId,
    activityType,
    actor,
    activityObjectId,
    rawActivityJson,
  }: InboundActivityLedgerEntry,
  log: Pick<Logger, "info">,
): Promise<Response | ActivityDispatchClaim> {
  const db = c.get("db");

  // Persist the dedup ledger and ensure its claim row exists. A crash between
  // these idempotent inserts is harmless: the next delivery creates whichever
  // row is absent before attempting the fenced claim.
  await db
    .insert(activities)
    .values({
      apId: activityId,
      type: activityType,
      actorApId: actor,
      objectApId: activityObjectId,
      rawJson: rawActivityJson,
      direction: "inbound",
      processed: PROCESSED_UNPROCESSED,
    })
    .onConflictDoNothing();
  await db
    .insert(inboundActivityClaims)
    .values({ activityApId: activityId })
    .onConflictDoNothing();

  const existing = await db.query.activities.findFirst({
    where: eq(activities.apId, activityId),
    columns: { processed: true },
  });

  if (!existing || existing.processed !== PROCESSED_UNPROCESSED) {
    log.info("Duplicate activity skipped", {
      event: "ap.activity.duplicate_skipped",
      activityId,
      activityType,
      actor,
    });
    return c.body(null, 202);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const processingToken = generateId();
  const leaseExpiresAt = new Date(
    now.getTime() + INBOUND_DISPATCH_LEASE_MS,
  ).toISOString();
  const claimed = await db
    .update(inboundActivityClaims)
    .set({
      processingToken,
      leaseExpiresAt,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(inboundActivityClaims.activityApId, activityId),
        or(
          isNull(inboundActivityClaims.processingToken),
          lte(inboundActivityClaims.leaseExpiresAt, nowIso),
        ),
      ),
    );

  if (affectedRowCount(claimed) === 0) {
    // Another delivery is actively dispatching this activity. ACK the duplicate
    // rather than running the handler concurrently; the owner returns 5xx and
    // releases the claim if its dispatch fails.
    return c.body(null, 202);
  }

  return { activityId, activityType, actor, processingToken };
}

/**
 * Mark a claimed activity's dispatch as terminally complete. Called after the
 * handler effects commit successfully so any subsequent (re)delivery is
 * suppressed by `claimActivityForDispatch`.
 */
export async function commitActivityDispatch(
  c: Pick<LedgerContext, "get">,
  claim: ActivityDispatchClaim,
  state:
    typeof PROCESSED_DONE | typeof PROCESSED_UNDELIVERABLE = PROCESSED_DONE,
): Promise<void> {
  const db = c.get("db");
  const committed = await db
    .update(activities)
    .set({ processed: state })
    .where(
      and(
        eq(activities.apId, claim.activityId),
        sql`EXISTS (
          SELECT 1 FROM ${inboundActivityClaims}
          WHERE ${inboundActivityClaims.activityApId} = ${claim.activityId}
            AND ${inboundActivityClaims.processingToken} = ${claim.processingToken}
        )`,
      ),
    );
  if (affectedRowCount(committed) === 0) {
    throw new Error("Inbound activity dispatch lease was lost before commit");
  }
  await db
    .update(inboundActivityClaims)
    .set({
      processingToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(inboundActivityClaims.activityApId, claim.activityId),
        eq(inboundActivityClaims.processingToken, claim.processingToken),
      ),
    );
}

export async function releaseActivityDispatch(
  c: Pick<LedgerContext, "get">,
  claim: ActivityDispatchClaim,
): Promise<void> {
  await c
    .get("db")
    .update(inboundActivityClaims)
    .set({
      processingToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(inboundActivityClaims.activityApId, claim.activityId),
        eq(inboundActivityClaims.processingToken, claim.processingToken),
      ),
    );
}
