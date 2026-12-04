import { and, count, eq, inArray, sql } from "drizzle-orm";
import { storyVotes, type Database } from "../../db/index.ts";
import { generateId } from "./ap-ids.ts";
import { operatorActorNotBlockedSql } from "./blocklist.ts";

export interface VoteResults {
  [optionIndex: number]: number;
}

/** Save an authorized ballot, retaining the existing row identity on re-vote. */
export function upsertStoryVote(
  db: Database,
  apId: string,
  actor: { readonly ap_id: string },
  body: { readonly option_index: number },
  now: string,
) {
  return db
    .insert(storyVotes)
    .values({
      id: generateId(),
      storyApId: apId,
      actorApId: actor.ap_id,
      optionIndex: body.option_index,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [storyVotes.storyApId, storyVotes.actorApId],
      set: { optionIndex: body.option_index, createdAt: now },
    });
}

/** Read the viewer's own retained ballot after the caller's story reach gate. */
export function selectOwnStoryVote(
  db: Database,
  apId: string,
  actor: { readonly ap_id: string },
) {
  return db
    .select({ optionIndex: storyVotes.optionIndex })
    .from(storyVotes)
    .where(
      and(
        eq(storyVotes.storyApId, apId),
        eq(storyVotes.actorApId, actor.ap_id),
      ),
    )
    .get();
}

// ---------------------------------------------------------------------------
// Vote helpers
// ---------------------------------------------------------------------------

/** Get vote counts for a single story, keyed by option index. */
export async function getVoteCounts(
  db: Database,
  storyApId: string,
): Promise<VoteResults> {
  const votes = await db
    .select({
      optionIndex: storyVotes.optionIndex,
      count: count(),
    })
    .from(storyVotes)
    .where(
      and(
        eq(storyVotes.storyApId, storyApId),
        operatorActorNotBlockedSql(sql`${storyVotes.actorApId}`),
      ),
    )
    .groupBy(storyVotes.optionIndex);

  return Object.fromEntries(votes.map((v) => [v.optionIndex, v.count]));
}

/** Sum all vote counts in a VoteResults record. */
export function sumVotes(votes: VoteResults): number {
  return Object.values(votes).reduce((sum, count) => sum + count, 0);
}

/**
 * Batch-fetch vote counts and (optionally) the current user's votes
 * for a list of story ap_ids.
 */
export async function fetchBatchVotes(
  db: Database,
  storyApIds: string[],
  actorApId?: string,
): Promise<{
  allVotes: Record<string, VoteResults>;
  userVotes: Record<string, number>;
}> {
  if (storyApIds.length === 0) {
    return { allVotes: {}, userVotes: {} };
  }

  const voteCounts = await db
    .select({
      storyApId: storyVotes.storyApId,
      optionIndex: storyVotes.optionIndex,
      count: count(),
    })
    .from(storyVotes)
    .where(
      and(
        inArray(storyVotes.storyApId, storyApIds),
        operatorActorNotBlockedSql(sql`${storyVotes.actorApId}`),
      ),
    )
    .groupBy(storyVotes.storyApId, storyVotes.optionIndex);

  const allVotes: Record<string, VoteResults> = {};
  for (const v of voteCounts) {
    if (!allVotes[v.storyApId]) allVotes[v.storyApId] = {};
    allVotes[v.storyApId][v.optionIndex] = v.count;
  }

  let userVotes: Record<string, number> = {};
  if (actorApId) {
    const rows = await db
      .select({
        storyApId: storyVotes.storyApId,
        optionIndex: storyVotes.optionIndex,
      })
      .from(storyVotes)
      .where(
        and(
          inArray(storyVotes.storyApId, storyApIds),
          eq(storyVotes.actorApId, actorApId),
          operatorActorNotBlockedSql(sql`${storyVotes.actorApId}`),
        ),
      );
    userVotes = Object.fromEntries(
      rows.map((r) => [r.storyApId, r.optionIndex]),
    );
  }

  return { allVotes, userVotes };
}
