/**
 * Takos Tools - Search handlers
 *
 * Handles: yurucommu_search_users, yurucommu_search_posts,
 *          yurucommu_get_trending, yurucommu_get_user_profile
 */

import { and, desc, eq, isNull, or } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { actors, objects } from "../../../db/index.ts";

import { NO_AUDIENCE_PREDICATE } from "../../lib/community-visibility.ts";
import { excludeModeratedActors } from "../../lib/feed-exclude.ts";
import { operatorActorNotBlockedSql } from "../../lib/blocklist.ts";
import { extractHashtags } from "../posts/transformers.ts";
import { postContentSearchPredicate } from "../../lib/post-content-search.ts";
import {
  ACTOR_SUMMARY_COLUMNS,
  errNotFound,
  errRequired,
  formatActorSummary,
  ok,
  requireString,
  toolLimit,
} from "../takos-tools-response.ts";
import type { Input, ToolContext } from "./types.ts";

export function handleSearchUsers(
  c: ToolContext,
  input: Input,
  _actor: { ap_id: string } | null,
) {
  return searchUsers(c, input);
}

export function handleSearchPosts(
  c: ToolContext,
  input: Input,
  actor: { ap_id: string } | null,
) {
  return searchPosts(c, input, actor);
}

export function handleGetTrending(
  c: ToolContext,
  input: Input,
  _actor: { ap_id: string } | null,
) {
  return getTrending(c, input);
}

export function handleGetUserProfile(
  c: ToolContext,
  input: Input,
  actor: { ap_id: string } | null,
) {
  return getUserProfile(c, input, actor);
}

// ---------------------------------------------------------------------------

async function searchUsers(c: ToolContext, input: Input) {
  const db = c.get("db");
  const query = requireString(input, "query");
  const limit = toolLimit(input.limit, 20, 50);

  if (!query) return c.json(ok({ actors: [] }));

  const results = await db
    .select({
      ...ACTOR_SUMMARY_COLUMNS,
      summary: actors.summary,
      followerCount: actors.followerCount,
    })
    .from(actors)
    .where(
      and(
        // Exclude soft-deleted tombstones (matches the web /search/actors
        // notDeleted filter + the sibling searchPosts/getTrending handlers);
        // otherwise a scrubbed `deleted-<id>` tombstone can surface here.
        isNull(actors.deletedAt),
        eq(actors.isPrivate, 0),
        operatorActorNotBlockedSql(sql`${actors.apId}`),
        or(
          sql`instr(lower(${actors.preferredUsername}), lower(${query})) > 0`,
          sql`instr(lower(${actors.name}), lower(${query})) > 0`,
        ),
      ),
    )
    .orderBy(desc(actors.followerCount))
    .limit(limit);

  return c.json(
    ok({
      actors: results.map((a) => ({
        ...formatActorSummary(a),
        summary: a.summary,
        follower_count: a.followerCount,
      })),
    }),
  );
}

async function searchPosts(
  c: ToolContext,
  input: Input,
  actor: { ap_id: string } | null,
) {
  const db = c.get("db");
  const query = requireString(input, "query");
  const limit = toolLimit(input.limit, 20, 50);

  if (!query) return c.json(ok({ posts: [] }));

  const posts = await db
    .select()
    .from(objects)
    .where(
      and(
        // Match via the SAME predicate as the web GET /search/posts (FTS trigram
        // for >=3 codepoints, instr() fallback for shorter) so the agent and web
        // surfaces return identical results and the agent path uses the FTS index
        // instead of a full-table substring scan.
        postContentSearchPredicate(query),
        eq(objects.visibility, "public"),
        NO_AUDIENCE_PREDICATE,
        isNull(objects.deletedAt),
        // Honor the caller's block/mute filter, matching the web search +
        // feed surfaces, plus the global operator defederation boundary.
        excludeModeratedActors(actor?.ap_id ?? ""),
      ),
    )
    .orderBy(desc(objects.published), desc(objects.apId))
    .limit(limit);

  return c.json(
    ok({
      posts: posts.map((p) => ({
        ap_id: p.apId,
        content: p.content,
        published: p.published,
        like_count: p.likeCount,
      })),
    }),
  );
}

async function getTrending(c: ToolContext, input: Input) {
  const db = c.get("db");
  const limit = toolLimit(input.limit, 10, 50);
  const sinceDate = new Date(
    Date.now() - 7 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const posts = await db
    .select({ content: objects.content })
    .from(objects)
    .where(
      and(
        eq(objects.visibility, "public"),
        NO_AUDIENCE_PREDICATE,
        isNull(objects.deletedAt),
        operatorActorNotBlockedSql(sql`${objects.attributedTo}`),
        sql`${objects.published} > ${sinceDate}`,
      ),
    )
    .orderBy(desc(objects.published))
    .limit(1000);

  const hashtagCounts: Record<string, number> = {};

  for (const post of posts) {
    // Use the SHARED full-Unicode tokenizer (extractHashtags) so the agent
    // trending list tokenizes hashtags identically to storage + web search/
    // trending. The old inline ASCII+Hiragana+Katakana+BMP-CJK class silently
    // dropped Korean/Cyrillic/Greek/accented-Latin/CJK-ext tags and mis-segmented
    // #caf\u00E9 \u2192 #caf. (extractHashtags de-dupes within a post, so a tag spammed in
    // one post counts once for that post \u2014 desirable for trending.)
    for (const tag of extractHashtags(post.content || "")) {
      const tagName = tag.toLowerCase();
      hashtagCounts[tagName] = (hashtagCounts[tagName] || 0) + 1;
    }
  }

  const trending = Object.entries(hashtagCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }));

  return c.json(ok({ trending }));
}

async function getUserProfile(
  c: ToolContext,
  input: Input,
  actor: { ap_id: string } | null,
) {
  const db = c.get("db");
  const username = requireString(input, "username");
  if (!username) return c.json(errRequired("Username"), 400);

  const actorRecord = await db
    .select({
      ...ACTOR_SUMMARY_COLUMNS,
      summary: actors.summary,
      followerCount: actors.followerCount,
      followingCount: actors.followingCount,
      postCount: actors.postCount,
      isPrivate: actors.isPrivate,
    })
    .from(actors)
    .where(
      and(
        eq(actors.preferredUsername, username),
        isNull(actors.deletedAt),
        operatorActorNotBlockedSql(sql`${actors.apId}`),
      ),
    )
    .get();

  if (!actorRecord) return c.json(errNotFound("User"), 404);

  // Fail-close for private accounts (allow self lookup only).
  if (actorRecord.isPrivate && actor?.ap_id !== actorRecord.apId) {
    return c.json(errNotFound("User"), 404);
  }

  return c.json(
    ok({
      ...formatActorSummary(actorRecord),
      summary: actorRecord.summary,
      follower_count: actorRecord.followerCount,
      following_count: actorRecord.followingCount,
      post_count: actorRecord.postCount,
    }),
  );
}
