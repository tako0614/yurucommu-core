import { and, count, desc, eq, sql } from "drizzle-orm";
import { actorCache, actors, follows } from "../../db/index.ts";
import { parseLimit, parseOffset } from "../lib/ap-ids.ts";
import { operatorActorNotBlockedSql } from "../lib/blocklist.ts";
import {
  type AppContext,
  formatActorSummary,
  loadActorInfoMap,
} from "./actors-helpers.ts";
import { resolveActorApId } from "../lib/actor-profile-queries.ts";

/**
 * Shared handler for followers / following lists.
 */
export async function listFollowRelation(
  c: AppContext,
  direction: "followers" | "following",
): Promise<Response> {
  const identifier = c.req.param("identifier");
  if (!identifier) return c.json({ error: "Actor not found" }, 404);
  const apId = await resolveActorApId(c.get("db"), c.env.APP_URL, identifier);
  if (!apId) return c.json({ error: "Actor not found" }, 404);

  const limit = parseLimit(c.req.query("limit"), 50, 100);
  const offset = parseOffset(c.req.query("offset"), 0, 10000);
  const db = c.get("db");

  const isFollowers = direction === "followers";
  const whereCondition = isFollowers
    ? and(
        eq(follows.followingApId, apId),
        eq(follows.status, "accepted"),
        operatorActorNotBlockedSql(sql`${follows.followerApId}`),
      )
    : and(
        eq(follows.followerApId, apId),
        eq(follows.status, "accepted"),
        operatorActorNotBlockedSql(sql`${follows.followingApId}`),
      );

  // A private (locked) account's follower/following LIST is owner-only — mirror
  // the ActivityPub collection gate (canViewPrivateActorCollections), which this
  // API path was missing, so a locked account's social graph (who follows it /
  // who it follows) is not exposed to non-owners. The count stays (it is shown on
  // the profile); only the member list (the sensitive WHO) is withheld.
  const viewer = c.get("actor");
  const targetRow = await db
    .select({ isPrivate: actors.isPrivate })
    .from(actors)
    .where(eq(actors.apId, apId))
    .get();
  // Local policy takes precedence; otherwise use the cached remote boolean.
  // Project only the flag so the entire remote document is not transferred.
  const remoteRow = targetRow
    ? undefined
    : await db
        .select({
          isPrivate: sql<number>`CASE
            WHEN json_valid(${actorCache.rawJson})
              THEN json_type(${actorCache.rawJson}, '$.manuallyApprovesFollowers') = 'true'
            ELSE 0
          END`,
        })
        .from(actorCache)
        .where(eq(actorCache.apId, apId))
        .get();
  if (
    (targetRow?.isPrivate || remoteRow?.isPrivate) &&
    viewer?.ap_id !== apId
  ) {
    const total =
      (
        await db
          .select({ count: count() })
          .from(follows)
          .where(whereCondition)
          .get()
      )?.count ?? 0;
    return c.json({ [direction]: [], total, limit, offset, has_more: false });
  }

  const [followRows, totalResult] = await Promise.all([
    db
      .select()
      .from(follows)
      .where(whereCondition)
      // createdAt (nowIso millisecond text) is NOT unique, so OFFSET paging over
      // it alone has undefined order among same-millisecond ties — a tied row can
      // shift across a page boundary and be skipped or duplicated. Append the
      // composite-PK columns as a unique tiebreaker for a deterministic order
      // (mirrors the federated /ap/.../followers keyset paging).
      .orderBy(
        desc(follows.createdAt),
        desc(follows.followerApId),
        desc(follows.followingApId),
      )
      .offset(offset)
      .limit(limit),
    db.select({ count: count() }).from(follows).where(whereCondition).get(),
  ]);

  const total = totalResult?.count ?? 0;

  const extractApId = isFollowers
    ? (f: { followerApId: string }) => f.followerApId
    : (f: { followingApId: string }) => f.followingApId;
  const targetApIds = followRows.map(extractApId);
  const infoMap = await loadActorInfoMap(db, targetApIds);
  const items = followRows.map((f) => {
    const id = extractApId(f);
    return formatActorSummary(id, infoMap.get(id));
  });

  return c.json({
    [direction]: items,
    total,
    limit,
    offset,
    has_more: offset + items.length < total,
  });
}
