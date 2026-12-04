import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { actors, likes, storyViews } from "../../../db/index.ts";
import type { Actor } from "../../types.ts";
import {
  type StoryAuthor,
  sumVotes,
  transformStoryData,
} from "./query-helpers.ts";

export function selectStoryViewerRows(
  db: Database,
  actor: Pick<Actor, "ap_id"> | null,
  storyApIds: string[],
) {
  return [
    actor && storyApIds.length > 0
      ? db
          .select({ storyApId: storyViews.storyApId })
          .from(storyViews)
          .where(
            and(
              eq(storyViews.actorApId, actor.ap_id),
              inArray(storyViews.storyApId, storyApIds),
            ),
          )
      : [],
    actor && storyApIds.length > 0
      ? db
          .select({ objectApId: likes.objectApId })
          .from(likes)
          .where(
            and(
              eq(likes.actorApId, actor.ap_id),
              inArray(likes.objectApId, storyApIds),
            ),
          )
      : [],
  ] as const;
}

export function selectStoryAuthorRows(db: Database, authorApIds: string[]) {
  return db
    .select({
      apId: actors.apId,
      preferredUsername: actors.preferredUsername,
      name: actors.name,
      iconUrl: actors.iconUrl,
    })
    .from(actors)
    .where(inArray(actors.apId, authorApIds));
}

type VoteResults = Record<number, number>;

export type StoryResponse = {
  ap_id: string;
  author: StoryAuthor;
  attachment: ReturnType<typeof transformStoryData>["attachment"];
  caption?: string;
  displayDuration: string;
  overlays?: ReturnType<typeof transformStoryData>["overlays"];
  end_time: string;
  published: string;
  viewed: boolean;
  like_count: number;
  share_count: number;
  liked: boolean;
  votes?: VoteResults;
  votes_total?: number;
  user_vote?: number;
};

/** Build a StoryResponse from a story object row and pre-fetched data. */
export function buildStoryResponse(
  s: {
    apId: string;
    attributedTo: string;
    attachmentsJson: string;
    endTime: string | null;
    published: string;
    likeCount: number;
    shareCount: number | null;
    viewedByUser?: boolean;
    likedByUser?: boolean;
  },
  author: StoryAuthor,
  allVotes: Record<string, VoteResults>,
  userVotes: Record<string, number>,
): StoryResponse {
  const storyData = transformStoryData(s.attachmentsJson);
  const storyVotesData = allVotes[s.apId] || {};

  return {
    ap_id: s.apId,
    author,
    attachment: storyData.attachment,
    caption: storyData.caption,
    displayDuration: storyData.displayDuration,
    overlays: storyData.overlays,
    end_time: s.endTime || "",
    published: s.published,
    viewed: s.viewedByUser ?? false,
    like_count: s.likeCount,
    share_count: s.shareCount || 0,
    liked: s.likedByUser ?? false,
    votes: storyVotesData,
    votes_total: sumVotes(storyVotesData),
    user_vote: userVotes[s.apId],
  };
}
