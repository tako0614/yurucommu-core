import type { objects } from "../../db/schema.ts";
import { formatUsername, safeJsonParse } from "./ap-ids.ts";
import type { ChatAttachment } from "./attachments.ts";

export type ChatMessageRow = Pick<
  typeof objects.$inferSelect,
  "apId" | "attributedTo" | "content" | "attachmentsJson" | "published"
>;

type MessageAuthor = {
  preferredUsername: string | null;
  name: string | null;
  iconUrl?: string | null;
};

/** Reverse the fetched page in place and project the shared history response. */
export function formatChatMessagePage<Attachment extends ChatAttachment>(
  messages: ChatMessageRow[],
  authorMap: ReadonlyMap<string, MessageAuthor>,
) {
  return messages.reverse().map((msg) => {
    const info = authorMap.get(msg.attributedTo);
    return {
      id: msg.apId,
      sender: {
        ap_id: msg.attributedTo,
        username: formatUsername(msg.attributedTo, info?.preferredUsername),
        preferred_username: info?.preferredUsername || null,
        name: info?.name || null,
        icon_url: info?.iconUrl || null,
      },
      content: msg.content,
      attachments: safeJsonParse<Attachment[]>(msg.attachmentsJson, []),
      created_at: msg.published,
    };
  });
}
