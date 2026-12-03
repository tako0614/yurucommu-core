/**
 * Post query helpers and shared utilities
 *
 * Extracted from base.ts to reduce file size. Contains:
 * - Type definitions
 * - Inline helpers (validation, author resolution, interaction flags)
 */

import type { Database } from "../../../db/index.ts";
import { actorCache, bookmarks, likes, objects } from "../../../db/index.ts";
import { and, eq, inArray, or } from "drizzle-orm";
import { objectApId } from "../../lib/ap-ids.ts";
import { isRecord, parseJsonObject } from "../../lib/parse-helpers.ts";
import type { PostAttachment, PostTag } from "../../lib/post-content-types.ts";
import type { PostRow } from "./transformers.ts";

export type {
  HashtagTag,
  MentionTag,
  PostAttachment,
  PostTag,
} from "../../lib/post-content-types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CreatePostBody = {
  content: string;
  summary?: string;
  attachments?: PostAttachment[];
  in_reply_to?: string;
  visibility?: string;
  community_ap_id?: string;
};

export type PostDetailRow = PostRow & {
  to_json?: string | null;
  bookmarked?: number;
};

export type MentionFailure = {
  mention: string;
  stage: "resolve" | "persist_activity" | "persist_inbox";
  reason: string;
};

/**
 * Result of resolving the @mentions in a post: per-mention failures, the
 * `Mention` tag array to attach to the outbound Note/Create, and the resolved
 * actor IRIs (local + remote) that must be added to `cc` and — for remote
 * actors — delivered to.
 */
export type ProcessMentionsResult = {
  failures: MentionFailure[];
  tags: PostTag[];
  /** All resolved mentioned actor IRIs (local + remote), de-duplicated. */
  mentionedActorApIds: string[];
  /** Resolved remote mentioned actor IRIs that need direct inbox delivery. */
  remoteMentionedActorApIds: string[];
};

export type AuthorInfo = {
  preferredUsername: string | null;
  name: string | null;
  iconUrl: string | null;
};

/** Shape returned by Drizzle relational query with author. */
export type PostWithAuthor = {
  apId: string;
  type: string;
  attributedTo: string;
  content: string;
  summary: string | null;
  attachmentsJson: string | null;
  inReplyTo: string | null;
  visibility: string;
  communityApId: string | null;
  likeCount: number;
  replyCount: number;
  announceCount: number;
  published: string;
  toJson?: string | null;
  author: AuthorInfo | null;
};

// ---------------------------------------------------------------------------
// Inline helpers
// ---------------------------------------------------------------------------

export { isRecord, parseJsonObject };

/**
 * Validate that a raw field is either absent, null, or a string.
 * Returns an error message string if invalid, or null if valid.
 */
export function validateOptionalString(
  raw: Record<string, unknown>,
  field: string,
): string | null {
  const value = raw[field];
  if (value !== undefined && value !== null && typeof value !== "string") {
    return `${field} must be a string`;
  }
  return null;
}

/** Shared Drizzle relational `with` for loading a post's local author info. */
export const AUTHOR_WITH = {
  author: {
    columns: {
      preferredUsername: true,
      name: true,
      iconUrl: true,
    },
  },
} as const;

/** Build an `or` condition that matches either the full apId or the raw postId. */
export function postWhereByIdOrApId(baseUrl: string, postId: string) {
  return or(
    eq(objects.apId, objectApId(baseUrl, postId)),
    eq(objects.apId, postId),
  );
}

/**
 * Resolve author info from a Drizzle post's local author or a cached-author map.
 * Returns { preferredUsername, name, iconUrl } with nulls as fallback.
 */
export function resolveAuthor(
  localAuthor: AuthorInfo | null | undefined,
  attributedTo: string,
  cachedAuthorMap?: Map<string, AuthorInfo>,
): AuthorInfo {
  if (localAuthor?.preferredUsername) return localAuthor;
  const cached = cachedAuthorMap?.get(attributedTo);
  if (cached) return cached;
  return { preferredUsername: null, name: null, iconUrl: null };
}

/**
 * Resolve author info with an async fallback to actorCache.
 * Used for single-post lookups where a batch-loaded map is unavailable.
 */
export async function resolveAuthorWithCache(
  localAuthor: AuthorInfo | null | undefined,
  attributedTo: string,
  db: Database,
): Promise<AuthorInfo> {
  if (localAuthor?.preferredUsername) return localAuthor;
  const cached = await db
    .select({
      preferredUsername: actorCache.preferredUsername,
      name: actorCache.name,
      iconUrl: actorCache.iconUrl,
    })
    .from(actorCache)
    .where(eq(actorCache.apId, attributedTo))
    .get();
  return cached ?? { preferredUsername: null, name: null, iconUrl: null };
}

/** Convert a Drizzle object row + resolved author into a PostRow for formatPost. */
export function toPostRow(
  post: {
    apId: string;
    type: string;
    attributedTo: string;
    content: string;
    summary: string | null;
    attachmentsJson: string | null;
    inReplyTo: string | null;
    visibility: string;
    communityApId: string | null;
    likeCount: number;
    replyCount: number;
    announceCount: number;
    published: string;
    updated?: string | null;
    toJson?: string | null;
  },
  author: AuthorInfo,
  flags: { liked: boolean; bookmarked?: boolean },
): PostRow & { to_json?: string | null; bookmarked?: number } {
  return {
    ap_id: post.apId,
    type: post.type,
    attributed_to: post.attributedTo,
    author_username: author.preferredUsername,
    author_name: author.name,
    author_icon_url: author.iconUrl,
    content: post.content,
    summary: post.summary,
    attachments_json: post.attachmentsJson,
    in_reply_to: post.inReplyTo,
    visibility: post.visibility,
    community_ap_id: post.communityApId,
    like_count: post.likeCount,
    reply_count: post.replyCount,
    announce_count: post.announceCount,
    published: post.published,
    updated: post.updated ?? null,
    liked: flags.liked ? 1 : 0,
    ...(flags.bookmarked !== undefined
      ? { bookmarked: flags.bookmarked ? 1 : 0 }
      : {}),
    ...(post.toJson !== undefined ? { to_json: post.toJson } : {}),
  };
}

/** Batch-load liked and bookmarked object IDs for a set of posts. */
export async function loadInteractionFlags(
  db: Database,
  actorApId: string | undefined,
  objectApIds: string[],
): Promise<{ likedIds: Set<string>; bookmarkedIds: Set<string> }> {
  if (!actorApId || objectApIds.length === 0) {
    return { likedIds: new Set(), bookmarkedIds: new Set() };
  }
  const [likeRows, bookmarkRows] = await Promise.all([
    db
      .select({ objectApId: likes.objectApId })
      .from(likes)
      .where(
        and(
          eq(likes.actorApId, actorApId),
          inArray(likes.objectApId, objectApIds),
        ),
      ),
    db
      .select({ objectApId: bookmarks.objectApId })
      .from(bookmarks)
      .where(
        and(
          eq(bookmarks.actorApId, actorApId),
          inArray(bookmarks.objectApId, objectApIds),
        ),
      ),
  ]);
  return {
    likedIds: new Set(likeRows.map((l) => l.objectApId)),
    bookmarkedIds: new Set(bookmarkRows.map((b) => b.objectApId)),
  };
}

/** Batch-load cached authors for posts without a local author join. */
export async function loadCachedAuthorMap(
  db: Database,
  posts: PostWithAuthor[],
): Promise<Map<string, AuthorInfo>> {
  const remoteAttributedTos = [
    ...new Set(posts.filter((p) => !p.author).map((p) => p.attributedTo)),
  ];
  if (remoteAttributedTos.length === 0) return new Map();
  const cachedAuthors = await db
    .select({
      apId: actorCache.apId,
      preferredUsername: actorCache.preferredUsername,
      name: actorCache.name,
      iconUrl: actorCache.iconUrl,
    })
    .from(actorCache)
    .where(inArray(actorCache.apId, remoteAttributedTos));
  return new Map(cachedAuthors.map((a) => [a.apId, a]));
}
