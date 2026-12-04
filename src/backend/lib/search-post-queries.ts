import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { objects, type Database } from "../../db/index.ts";
import { excludeModeratedActors } from "./feed-exclude.ts";
import { postContentSearchPredicate } from "./post-content-search.ts";

export const ALLOWED_POST_SORTS = ["recent", "popular"] as const;
type PostSort = (typeof ALLOWED_POST_SORTS)[number];

// Ceiling on the trending post scan. Hashtags are extracted from post CONTENT
// in JS (D1/SQLite has no REGEXP, and tags_json is only populated by local
// posts — federated inbound posts would be missed by a tags_json aggregation),
// so this bounds memory on a cache miss. It is a memory bound, NOT a silent
// window truncation: if a scan returns exactly this many rows we log that older
// in-window posts went uncounted. The scalable fix (an FTS / normalized-tags
// index aggregated in SQL) is tracked as deferred search work.
export const TRENDING_SCAN_LIMIT = 2000;

// Ceiling on the hashtag-search candidate scan. The substring prefilter returns
// a superset; the route's exact whole-token filter then runs
// in JS (SQLite has no REGEXP). This bounds memory; if a scan hits the ceiling we
// log so deep results on a busy instance aren't silently dropped.
export const HASHTAG_SEARCH_SCAN_CAP = 1000;

const searchPostFields = {
  apId: objects.apId,
  attributedTo: objects.attributedTo,
  content: objects.content,
  summary: objects.summary,
  published: objects.published,
  likeCount: objects.likeCount,
};

/**
 * Public-searchability guard shared by every anonymous-reachable post search
 * (/posts, /hashtag, /hashtags/trending).
 *
 * Community-scoped Notes are persisted as visibility="public" but carry a
 * non-"[]" audienceJson (the community read-gate). Filtering on visibility
 * alone would leak private-community post content (and, via trending, tag
 * names/counts) to anonymous or non-member callers. Both guards MUST be
 * applied together; centralizing them here prevents the two conditions from
 * drifting apart across the three search routes.
 *
 * Pass content/recency predicates as extra args; they are AND-ed with the
 * public-scope guard.
 */
function publicSearchableWhere(...extra: Parameters<typeof and>) {
  return and(
    // Search/trending surface POSTS only. Stories are stored as type='Story'
    // with visibility='public' (their text lives in attachmentsJson, so content
    // is empty today and they don't currently match), but gating on type keeps
    // search consistent with the timeline + outbox and stops any non-Note object
    // that ever carries content from leaking in.
    eq(objects.type, "Note"),
    eq(objects.visibility, "public"),
    eq(objects.audienceJson, "[]"),
    // Exclude soft-deleted/tombstoned objects, matching the takos-tools search
    // path (which already filters isNull(deletedAt)). Objects are hard-deleted
    // today so this is currently a no-op, but it keeps the two search surfaces
    // consistent and future-proofs against any object soft-delete.
    isNull(objects.deletedAt),
    ...extra,
  );
}

/** Build orderBy for post queries. A unique tiebreaker (`apId`) makes the sort
 * TOTAL: `published` is a non-unique ISO-timestamp text (imported AP posts often
 * share a whole second) and `likeCount` ties trivially, so without it SQLite
 * gives no stable order for equal-key rows — across two independent OFFSET
 * queries a tied row could shift into the already-consumed window and never be
 * returned (the notifications keyset cursor uses a composite for the same
 * reason). `apId` is the objects PK, so the ordering is unambiguous. */
function postOrderByDrizzle(sort: PostSort) {
  if (sort === "popular") {
    return [
      desc(objects.likeCount),
      desc(objects.published),
      desc(objects.apId),
    ];
  }
  return [desc(objects.published), desc(objects.apId)];
}

export function selectKeywordSearchPostPage(
  db: Database,
  query: string,
  sort: PostSort,
  limit: number,
  offset: number,
  actor: { ap_id: string } | null,
) {
  // Fetch one extra past the page to report has_more without a COUNT.
  return db
    .select(searchPostFields)
    .from(objects)
    .where(
      publicSearchableWhere(
        postContentSearchPredicate(query),
        // Operator moderation applies to everyone; personal block/mute requires a viewer.
        excludeModeratedActors(actor?.ap_id ?? ""),
      ),
    )
    .orderBy(...postOrderByDrizzle(sort))
    .limit(limit + 1)
    .offset(offset);
}

export function selectHashtagPostCandidates(
  db: Database,
  tag: string,
  sort: PostSort,
  actor: { ap_id: string } | null,
) {
  const hashtagPattern = `#${tag}`;

  // instr() (literal, lowercased for case-insensitivity), NOT `LIKE '%...%'`: a
  // long #tag would trip D1's LIKE pattern-complexity limit (SQLITE_ERROR 7500).
  // The route narrows this superset with the exact #tag check.
  const postWhere = publicSearchableWhere(
    sql`instr(lower(${objects.content}), lower(${hashtagPattern})) > 0`,
    // Same block/mute moderation filter as the feeds (see /search/posts).
    excludeModeratedActors(actor?.ap_id ?? ""),
  );

  // The substring prefilter also matches longer tags that
  // share the prefix (searching "#deploy" would otherwise return "#deployed").
  // SQLite has no REGEXP, so fetch the ordered candidates and keep only those
  // whose content carries the tag as a WHOLE token (matching trending + the
  // client linkifier). Filtering after the DB sort preserves recent/popular
  // order; pagination + total are computed on the exact-matched set so they stay
  // consistent. Content-based, so federated posts (no tags_json) are covered.
  return db
    .select(searchPostFields)
    .from(objects)
    .where(postWhere)
    .orderBy(...postOrderByDrizzle(sort))
    .limit(HASHTAG_SEARCH_SCAN_CAP);
}

export function selectTrendingPostContents(db: Database, sinceDate: string) {
  return db
    .select({ content: objects.content })
    .from(objects)
    .where(publicSearchableWhere(gt(objects.published, sinceDate)))
    .orderBy(desc(objects.published))
    .limit(TRENDING_SCAN_LIMIT);
}
