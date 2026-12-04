import { objects } from "../../db/schema.ts";
import { safeJsonParse } from "./ap-ids.ts";

/** Fields shared by the timeline and profile post cards. */
export function postFeedColumns() {
  return {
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
}

export type PostFeedRow = Pick<
  typeof objects.$inferSelect,
  keyof ReturnType<typeof postFeedColumns>
>;

type Attachment = {
  type?: string;
  mediaType?: string;
  url?: string;
  [key: string]: unknown;
};

/** Serialize the post data shared by both feeds. */
export function formatPostFeedFields(p: PostFeedRow) {
  return {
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
  };
}
