import { and, eq, sql } from "drizzle-orm";
import {
  communityBans,
  runBatch,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import { activityPubActorIdentityMatchesSql } from "./activitypub-actor-identity-sql.ts";

/**
 * Record a durable ban so a removed member cannot immediately re-join an OPEN
 * community (local re-join or a remote re-Follow). Idempotent.
 */
export async function banMember(
  db: Database,
  communityApIdVal: string,
  bannedApId: string,
): Promise<void> {
  const retainedBans = activityPubActorIdentityMatchesSql(
    sql`
      SELECT ${communityBans.bannedApId}
      FROM ${communityBans}
      WHERE ${communityBans.communityApId} = ${communityApIdVal}
    `,
    bannedApId,
  );
  await db
    .insert(communityBans)
    .select(
      sql`
    SELECT ${communityApIdVal}, ${bannedApId}, ${new Date().toISOString()}
    WHERE NOT EXISTS (
      SELECT 1 FROM ${communityBans}
      WHERE ${communityBans.communityApId} = ${communityApIdVal}
        AND ${communityBans.bannedApId} IN (${retainedBans})
    )
  `,
    )
    .onConflictDoNothing();
}

/**
 * Lift a ban on explicit re-admission (approve a join request / accept an
 * invite / add a member). No-op when no ban exists.
 */
export async function unbanMember(
  db: Database,
  communityApIdVal: string,
  bannedApId: string,
): Promise<void> {
  await runBatch(db, [
    prepareUnbanMemberStatement(db, communityApIdVal, bannedApId),
  ]);
}

/** Prepare explicit re-admission so callers can co-commit its authority state. */
export function prepareUnbanMemberStatement(
  db: Database,
  communityApIdVal: string,
  bannedApId: string,
): D1Statement {
  const retainedBans = activityPubActorIdentityMatchesSql(
    sql`
      SELECT ${communityBans.bannedApId}
      FROM ${communityBans}
      WHERE ${communityBans.communityApId} = ${communityApIdVal}
    `,
    bannedApId,
  );
  return db
    .delete(communityBans)
    .where(
      and(
        eq(communityBans.communityApId, communityApIdVal),
        sql`${communityBans.bannedApId} IN (${retainedBans})`,
      ),
    ) as D1Statement;
}

/** Whether `actorApId` is banned from the community. */
export async function isMemberBanned(
  db: Database,
  communityApIdVal: string,
  actorApId: string,
): Promise<boolean> {
  const row = await db
    .select({ bannedApId: communityBans.bannedApId })
    .from(communityBans)
    .where(
      and(
        eq(communityBans.communityApId, communityApIdVal),
        eq(communityBans.bannedApId, actorApId),
      ),
    )
    .get();
  if (row) return true;

  const retainedBans = activityPubActorIdentityMatchesSql(
    sql`
      SELECT ${communityBans.bannedApId}
      FROM ${communityBans}
      WHERE ${communityBans.communityApId} = ${communityApIdVal}
    `,
    actorApId,
  );
  const retained = await db
    .select({ bannedApId: communityBans.bannedApId })
    .from(communityBans)
    .where(
      and(
        eq(communityBans.communityApId, communityApIdVal),
        sql`${communityBans.bannedApId} IN (${retainedBans})`,
      ),
    )
    .limit(1)
    .get();
  return retained !== undefined;
}
