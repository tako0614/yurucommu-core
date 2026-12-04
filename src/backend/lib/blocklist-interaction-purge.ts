import { and, asc, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  actors,
  announces,
  bookmarks,
  follows,
  likes,
  objects,
  runBatch,
  storyShares,
  storyViews,
  storyVotes,
  type Database,
} from "../../db/index.ts";
import { isSameActivityPubActor } from "./activitypub-actor-identity.ts";

// Actor identity equivalence cannot use a simple indexed equality lookup: the
// accepted cosmetic spellings include host case, default ports, fragments,
// and one trailing slash. Scan retained identity columns in fixed-size pages
// instead of re-materializing the whole table once per delete chunk.
export const ACTOR_IDENTITY_SCAN_PAGE = 512;

// An exact-actor purge can carry both a page of retained raw actor spellings
// and a page of affected object/counterpart ids in the same DELETE. Keep their
// combined bound parameters below D1's 100-variable ceiling with headroom for
// any fixed predicate values. Domain purges bind two additional host values.
const INTERACTION_EDGE_PAGE = 40;

type ActorEdgeWhere = (column: SQLiteColumn) => SQL;

type InteractionEdge = { actorApId: string; targetApId: string };

async function drainAffectedEdges(
  selectPage: () => Promise<InteractionEdge[]>,
  mutatePage: (edges: InteractionEdge[]) => Promise<void>,
): Promise<void> {
  while (true) {
    const rows = await selectPage();
    if (rows.length === 0) return;
    await mutatePage(rows);
  }
}

function exactEdgePairsWhere(
  actorColumn: SQLiteColumn,
  targetColumn: SQLiteColumn,
  edges: InteractionEdge[],
): SQL {
  return or(
    ...edges.map((edge) =>
      and(eq(actorColumn, edge.actorApId), eq(targetColumn, edge.targetApId)),
    ),
  )!;
}

function affectedTargetApIds(edges: InteractionEdge[]): string[] {
  return [...new Set(edges.map((edge) => edge.targetApId))];
}

/**
 * Remove every retained interaction performed by one actor predicate against
 * still-present content and reconcile denormalized counters from the surviving
 * edges. Each page is one atomic delete+recompute unit, so a 503 retry resumes
 * from remaining edges without leaving an already-deleted contribution in a
 * visible count.
 */
export async function purgeRetainedInteractionEdges(
  db: Database,
  actorWhere: ActorEdgeWhere,
): Promise<void> {
  await drainAffectedEdges(
    () =>
      db
        .select({ actorApId: likes.actorApId, targetApId: likes.objectApId })
        .from(likes)
        .where(actorWhere(likes.actorApId))
        .orderBy(asc(likes.actorApId), asc(likes.objectApId))
        .limit(INTERACTION_EDGE_PAGE),
    (edges) => {
      const targetApIds = affectedTargetApIds(edges);
      return runBatch(db, [
        db
          .delete(likes)
          .where(exactEdgePairsWhere(likes.actorApId, likes.objectApId, edges)),
        db
          .update(objects)
          .set({
            likeCount: sql`(SELECT COUNT(*) FROM ${likes} WHERE ${likes.objectApId} = ${objects.apId})`,
          })
          .where(inArray(objects.apId, targetApIds)),
      ]);
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: announces.actorApId,
          targetApId: announces.objectApId,
        })
        .from(announces)
        .where(actorWhere(announces.actorApId))
        .orderBy(asc(announces.actorApId), asc(announces.objectApId))
        .limit(INTERACTION_EDGE_PAGE),
    (edges) => {
      const targetApIds = affectedTargetApIds(edges);
      return runBatch(db, [
        db
          .delete(announces)
          .where(
            exactEdgePairsWhere(
              announces.actorApId,
              announces.objectApId,
              edges,
            ),
          ),
        db
          .update(objects)
          .set({
            announceCount: sql`(SELECT COUNT(*) FROM ${announces} WHERE ${announces.objectApId} = ${objects.apId})`,
          })
          .where(inArray(objects.apId, targetApIds)),
      ]);
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: storyShares.actorApId,
          targetApId: storyShares.storyApId,
        })
        .from(storyShares)
        .where(actorWhere(storyShares.actorApId))
        .orderBy(asc(storyShares.actorApId), asc(storyShares.storyApId))
        .limit(INTERACTION_EDGE_PAGE),
    (edges) => {
      const targetApIds = affectedTargetApIds(edges);
      return runBatch(db, [
        db
          .delete(storyShares)
          .where(
            exactEdgePairsWhere(
              storyShares.actorApId,
              storyShares.storyApId,
              edges,
            ),
          ),
        db
          .update(objects)
          .set({
            shareCount: sql`(SELECT COUNT(*) FROM ${storyShares} WHERE ${storyShares.storyApId} = ${objects.apId})`,
          })
          .where(inArray(objects.apId, targetApIds)),
      ]);
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: bookmarks.actorApId,
          targetApId: bookmarks.objectApId,
        })
        .from(bookmarks)
        .where(actorWhere(bookmarks.actorApId))
        .orderBy(asc(bookmarks.actorApId), asc(bookmarks.objectApId))
        .limit(INTERACTION_EDGE_PAGE),
    async (edges) => {
      await db
        .delete(bookmarks)
        .where(
          exactEdgePairsWhere(bookmarks.actorApId, bookmarks.objectApId, edges),
        );
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: storyViews.actorApId,
          targetApId: storyViews.storyApId,
        })
        .from(storyViews)
        .where(actorWhere(storyViews.actorApId))
        .orderBy(asc(storyViews.actorApId), asc(storyViews.storyApId))
        .limit(INTERACTION_EDGE_PAGE),
    async (edges) => {
      await db
        .delete(storyViews)
        .where(
          exactEdgePairsWhere(
            storyViews.actorApId,
            storyViews.storyApId,
            edges,
          ),
        );
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: storyVotes.actorApId,
          targetApId: storyVotes.storyApId,
        })
        .from(storyVotes)
        .where(actorWhere(storyVotes.actorApId))
        .orderBy(asc(storyVotes.actorApId), asc(storyVotes.storyApId))
        .limit(INTERACTION_EDGE_PAGE),
    async (edges) => {
      await db
        .delete(storyVotes)
        .where(
          exactEdgePairsWhere(
            storyVotes.actorApId,
            storyVotes.storyApId,
            edges,
          ),
        );
    },
  );

  // A blocked remote following a local actor contributes to follower_count;
  // a local actor following the blocked remote contributes to following_count.
  // Delete first, then recompute the local counterpart in the same batch.
  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: follows.followerApId,
          targetApId: follows.followingApId,
        })
        .from(follows)
        .where(actorWhere(follows.followerApId))
        .orderBy(asc(follows.followerApId), asc(follows.followingApId))
        .limit(INTERACTION_EDGE_PAGE),
    (edges) => {
      const targetApIds = affectedTargetApIds(edges);
      return runBatch(db, [
        db
          .delete(follows)
          .where(
            exactEdgePairsWhere(
              follows.followerApId,
              follows.followingApId,
              edges,
            ),
          ),
        db
          .update(actors)
          .set({
            followerCount: sql`(SELECT COUNT(*) FROM ${follows} WHERE ${follows.followingApId} = ${actors.apId} AND ${follows.status} = 'accepted')`,
          })
          .where(inArray(actors.apId, targetApIds)),
      ]);
    },
  );

  await drainAffectedEdges(
    () =>
      db
        .select({
          actorApId: follows.followingApId,
          targetApId: follows.followerApId,
        })
        .from(follows)
        .where(actorWhere(follows.followingApId))
        .orderBy(asc(follows.followingApId), asc(follows.followerApId))
        .limit(INTERACTION_EDGE_PAGE),
    (edges) => {
      const targetApIds = affectedTargetApIds(edges);
      return runBatch(db, [
        db
          .delete(follows)
          .where(
            exactEdgePairsWhere(
              follows.followingApId,
              follows.followerApId,
              edges,
            ),
          ),
        db
          .update(actors)
          .set({
            followingCount: sql`(SELECT COUNT(*) FROM ${follows} WHERE ${follows.followerApId} = ${actors.apId} AND ${follows.status} = 'accepted')`,
          })
          .where(inArray(actors.apId, targetApIds)),
      ]);
    },
  );
}

type ActorIdentityPage = (
  cursor: string | undefined,
) => Promise<{ actorApId: string }[]>;

async function purgeActorInteractionIdentityPages(
  db: Database,
  blockedApId: string,
  selectPage: ActorIdentityPage,
): Promise<void> {
  let cursor: string | undefined;
  while (true) {
    const rows = await selectPage(cursor);
    if (rows.length === 0) return;
    cursor = rows[rows.length - 1]!.actorApId;
    const aliases = rows
      .map((row) => row.actorApId)
      .filter((actorApId) => isSameActivityPubActor(actorApId, blockedApId));
    for (
      let index = 0;
      index < aliases.length;
      index += INTERACTION_EDGE_PAGE
    ) {
      const chunk = aliases.slice(index, index + INTERACTION_EDGE_PAGE);
      await purgeRetainedInteractionEdges(db, (column) =>
        inArray(column, chunk),
      );
    }
  }
}

/**
 * Scan each interaction identity column in bounded distinct pages. Keep these
 * as separate selects: Cloudflare D1 rejects the formerly convenient eight-way
 * UNION with `too many terms in compound SELECT`, even though libsql accepts it.
 * Purging a discovered alias across every table before scanning the next table
 * is safe and reduces later pages without losing aliases unique to that table.
 */
export async function purgeActorInteractionEdges(
  db: Database,
  blockedApId: string,
): Promise<void> {
  const scan = (selectPage: ActorIdentityPage) =>
    purgeActorInteractionIdentityPages(db, blockedApId, selectPage);

  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: likes.actorApId })
      .from(likes)
      .where(cursor === undefined ? undefined : gt(likes.actorApId, cursor))
      .orderBy(asc(likes.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: announces.actorApId })
      .from(announces)
      .where(cursor === undefined ? undefined : gt(announces.actorApId, cursor))
      .orderBy(asc(announces.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: bookmarks.actorApId })
      .from(bookmarks)
      .where(cursor === undefined ? undefined : gt(bookmarks.actorApId, cursor))
      .orderBy(asc(bookmarks.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: storyShares.actorApId })
      .from(storyShares)
      .where(
        cursor === undefined ? undefined : gt(storyShares.actorApId, cursor),
      )
      .orderBy(asc(storyShares.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: storyViews.actorApId })
      .from(storyViews)
      .where(
        cursor === undefined ? undefined : gt(storyViews.actorApId, cursor),
      )
      .orderBy(asc(storyViews.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: storyVotes.actorApId })
      .from(storyVotes)
      .where(
        cursor === undefined ? undefined : gt(storyVotes.actorApId, cursor),
      )
      .orderBy(asc(storyVotes.actorApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: follows.followerApId })
      .from(follows)
      .where(
        cursor === undefined ? undefined : gt(follows.followerApId, cursor),
      )
      .orderBy(asc(follows.followerApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
  await scan((cursor) =>
    db
      .selectDistinct({ actorApId: follows.followingApId })
      .from(follows)
      .where(
        cursor === undefined ? undefined : gt(follows.followingApId, cursor),
      )
      .orderBy(asc(follows.followingApId))
      .limit(ACTOR_IDENTITY_SCAN_PAGE),
  );
}
