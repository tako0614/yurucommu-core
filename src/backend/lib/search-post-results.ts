import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../../db/index.ts";
import { likes, objects } from "../../db/index.ts";
import { formatUsername } from "./ap-ids.ts";
import { chunkForInClause } from "./chunk.ts";
import { type ActorInfo, loadActorInfoMap } from "./actor-display-info.ts";

// ActorInfo + the local-wins author lookup come from the canonical, D1-chunked
// loadActorInfoMap (actor-display-info). The previous file-local buildAuthorMap copy
// passed the (up to 100) author ids straight into inArray with no chunking — at
// D1's 100-bound-parameter ceiling with zero headroom — so it is removed in
// favour of the shared loader.

/** Load the set of post AP IDs that a given actor has liked. */
async function loadLikedPostIds(
  db: Database,
  actorApId: string | undefined,
  postApIds: string[],
): Promise<Set<string>> {
  if (!actorApId || postApIds.length === 0) return new Set();

  // Chunk the IN(...) lookup: a full hashtag-search page is up to 100 post ids
  // and D1 caps a query at 100 bound parameters (the extra eq() param pushes a
  // 100-id IN over the edge). Chunks are disjoint id slices, so unioning the
  // liked-id sets is collision-free.
  const liked = new Set<string>();
  for (const ids of chunkForInClause(postApIds)) {
    const likeRows = await db
      .select({ objectApId: likes.objectApId })
      .from(likes)
      .where(
        and(eq(likes.actorApId, actorApId), inArray(likes.objectApId, ids)),
      );
    for (const l of likeRows) liked.add(l.objectApId);
  }
  return liked;
}

export function createSearchPostFields() {
  return {
    apId: objects.apId,
    attributedTo: objects.attributedTo,
    content: objects.content,
    summary: objects.summary,
    published: objects.published,
    likeCount: objects.likeCount,
  };
}

type PostRow = {
  apId: string;
  attributedTo: string;
  content: string;
  summary: string | null;
  published: string | null;
  likeCount: number;
};

/** Map a raw post + author map + liked set into the API response shape. */
function formatPost(
  post: PostRow,
  authorMap: Map<string, ActorInfo>,
  likedPostIds: Set<string>,
): {
  ap_id: string;
  author: {
    ap_id: string;
    username: string;
    preferred_username: string | null;
    name: string | null;
    icon_url: string | null;
  };
  content: string;
  summary: string | null;
  published: string | null;
  like_count: number;
  liked: boolean;
} {
  const author = authorMap.get(post.attributedTo);
  return {
    ap_id: post.apId,
    author: {
      ap_id: post.attributedTo,
      username: formatUsername(post.attributedTo, author?.preferredUsername),
      preferred_username: author?.preferredUsername ?? null,
      name: author?.name ?? null,
      icon_url: author?.iconUrl ?? null,
    },
    content: post.content,
    summary: post.summary,
    published: post.published,
    like_count: post.likeCount,
    liked: likedPostIds.has(post.apId),
  };
}

/** Enrich posts with author info and like status, returning formatted API results. */
export async function enrichPosts(
  db: Database,
  posts: PostRow[],
  actorApId: string | undefined,
): Promise<ReturnType<typeof formatPost>[]> {
  if (posts.length === 0) return [];

  const authorApIds = [...new Set(posts.map((p) => p.attributedTo))];
  const [authorMap, likedPostIds] = await Promise.all([
    loadActorInfoMap(db, authorApIds, "author"),
    loadLikedPostIds(
      db,
      actorApId,
      posts.map((p) => p.apId),
    ),
  ]);

  return posts.map((p) => formatPost(p, authorMap, likedPostIds));
}
