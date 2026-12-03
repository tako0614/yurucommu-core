import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import {
  actorCache,
  actors,
  announces,
  bookmarks,
  likes,
  objects,
  type Database,
} from "../../db/index.ts";
import { formatUsername, safeJsonParse } from "./ap-ids.ts";
import { chunkForInClause } from "./chunk.ts";

// Explicit column projection for timeline feeds. Selecting `*` pulls the large
// `raw_json` blob (plus other unused columns like to_json/cc_json/audience_json/
// conversation/end_time) on every row only for the formatter to discard them.
const POST_FEED_COLUMNS = {
  apId: objects.apId,
  type: objects.type,
  attributedTo: objects.attributedTo,
  content: objects.content,
  summary: objects.summary,
  attachmentsJson: objects.attachmentsJson,
  inReplyTo: objects.inReplyTo,
  visibility: objects.visibility,
  communityApId: objects.communityApId,
  likeCount: objects.likeCount,
  replyCount: objects.replyCount,
  announceCount: objects.announceCount,
  published: objects.published,
  updated: objects.updated,
} as const;

type TimelinePostRow = Pick<
  typeof objects.$inferSelect,
  keyof typeof POST_FEED_COLUMNS
>;

// Keep the builder lazy: each feed awaits this same Drizzle thenable after
// constructing its audience, moderation, and cursor predicates.
export function selectTimelineRows(
  db: Database,
  conditions: readonly (SQL | undefined)[],
  limit: number,
  offset: number,
) {
  return db
    .select(POST_FEED_COLUMNS)
    .from(objects)
    .where(and(...conditions))
    .orderBy(desc(objects.published), desc(objects.apId))
    .limit(limit + 1)
    .offset(offset);
}

type Attachment = {
  type?: string;
  mediaType?: string;
  url?: string;
  [key: string]: unknown;
};

type AuthorInfo = {
  preferredUsername: string | null;
  name: string | null;
  iconUrl: string | null;
};
const NULL_AUTHOR: AuthorInfo = {
  preferredUsername: null,
  name: null,
  iconUrl: null,
};

// Batch helper to get author info from either local actors or actor cache
// This avoids N+1 queries by fetching all authors at once
async function batchGetAuthorInfo(
  db: Database,
  apIds: string[],
): Promise<Map<string, AuthorInfo>> {
  if (apIds.length === 0) return new Map();

  const uniqueApIds = [...new Set(apIds)];

  const [localActors, cachedActors] = await Promise.all([
    db
      .select({
        apId: actors.apId,
        preferredUsername: actors.preferredUsername,
        name: actors.name,
        iconUrl: actors.iconUrl,
      })
      .from(actors)
      .where(inArray(actors.apId, uniqueApIds)),
    db
      .select({
        apId: actorCache.apId,
        preferredUsername: actorCache.preferredUsername,
        name: actorCache.name,
        iconUrl: actorCache.iconUrl,
      })
      .from(actorCache)
      .where(inArray(actorCache.apId, uniqueApIds)),
  ]);

  const result = new Map<string, AuthorInfo>();

  // Cached actors first; local actors override
  for (const a of cachedActors) {
    result.set(a.apId, {
      preferredUsername: a.preferredUsername,
      name: a.name,
      iconUrl: a.iconUrl,
    });
  }
  for (const a of localActors) {
    result.set(a.apId, {
      preferredUsername: a.preferredUsername,
      name: a.name,
      iconUrl: a.iconUrl,
    });
  }

  return result;
}

// Batch helper to check interaction status for multiple objects
// This avoids N+1 queries by fetching all interactions at once
async function batchGetInteractionStatus(
  db: Database,
  viewerApId: string,
  objectApIds: string[],
): Promise<{
  likedSet: Set<string>;
  bookmarkedSet: Set<string>;
  repostedSet: Set<string>;
}> {
  if (!viewerApId || objectApIds.length === 0) {
    return {
      likedSet: new Set(),
      bookmarkedSet: new Set(),
      repostedSet: new Set(),
    };
  }

  // Chunk the IN() lists: `eq(actorApId) + inArray(objectApIds)` is 1 + N bound
  // params, and a full page of N=100 ids would exceed D1's 100-param ceiling
  // (libsql tests don't enforce it, so this only 500'd in prod). Chunking by 90
  // makes the batch robust to any page size, independent of the caller's clamp.
  const collect = async (
    sel: (ids: string[]) => Promise<{ objectApId: string }[]>,
  ): Promise<Set<string>> => {
    const out = new Set<string>();
    for (const chunk of chunkForInClause(objectApIds)) {
      for (const r of await sel(chunk)) out.add(r.objectApId);
    }
    return out;
  };

  const [likedSet, bookmarkedSet, repostedSet] = await Promise.all([
    collect((ids) =>
      db
        .select({ objectApId: likes.objectApId })
        .from(likes)
        .where(
          and(eq(likes.actorApId, viewerApId), inArray(likes.objectApId, ids)),
        ),
    ),
    collect((ids) =>
      db
        .select({ objectApId: bookmarks.objectApId })
        .from(bookmarks)
        .where(
          and(
            eq(bookmarks.actorApId, viewerApId),
            inArray(bookmarks.objectApId, ids),
          ),
        ),
    ),
    collect((ids) =>
      db
        .select({ objectApId: announces.objectApId })
        .from(announces)
        .where(
          and(
            eq(announces.actorApId, viewerApId),
            inArray(announces.objectApId, ids),
          ),
        ),
    ),
  ]);

  return { likedSet, bookmarkedSet, repostedSet };
}

// Format a post row and its resolved author/interaction data into the API response shape
function formatPost(
  p: TimelinePostRow,
  authorMap: Map<string, AuthorInfo>,
  interactions: {
    likedSet: Set<string>;
    bookmarkedSet: Set<string>;
    repostedSet: Set<string>;
  },
): Record<string, unknown> {
  const author = authorMap.get(p.attributedTo) || NULL_AUTHOR;
  return {
    ap_id: p.apId,
    type: p.type,
    author: {
      ap_id: p.attributedTo,
      username: formatUsername(p.attributedTo, author.preferredUsername),
      preferred_username: author.preferredUsername,
      name: author.name,
      icon_url: author.iconUrl,
    },
    content: p.content,
    summary: p.summary,
    attachments: safeJsonParse<Attachment[]>(p.attachmentsJson, []),
    in_reply_to: p.inReplyTo,
    visibility: p.visibility,
    community_ap_id: p.communityApId,
    like_count: p.likeCount,
    reply_count: p.replyCount,
    announce_count: p.announceCount,
    published: p.published,
    // `edited_at` is the post's `updated` timestamp, surfaced only when it
    // differs from `published` (create leaves `updated` NULL; an edit sets it).
    // The client renders an "編集済み" marker, matching the `updated` that
    // federation peers already receive on the Update(Note).
    edited_at: p.updated && p.updated !== p.published ? p.updated : null,
    liked: interactions.likedSet.has(p.apId),
    bookmarked: interactions.bookmarkedSet.has(p.apId),
    reposted: interactions.repostedSet.has(p.apId),
  };
}

// Batch-resolve authors and interactions, then format posts for API response
export async function resolveAndFormatPosts(
  db: Database,
  posts: TimelinePostRow[],
  viewerApId: string,
): Promise<Record<string, unknown>[]> {
  const authorApIds = posts.map((p) => p.attributedTo);
  const postApIds = posts.map((p) => p.apId);

  const [authorMap, interactions] = await Promise.all([
    batchGetAuthorInfo(db, authorApIds),
    batchGetInteractionStatus(db, viewerApId, postApIds),
  ]);

  return posts.map((p) => formatPost(p, authorMap, interactions));
}
