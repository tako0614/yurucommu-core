import { formatUsername } from "../../lib/ap-ids.ts";
import { toApAttachments } from "../../lib/activitypub-helpers.ts";

function resolveRecipientHandle(
  preferredUsername: string | null,
  apId: string,
): string {
  if (preferredUsername) {
    try {
      return `${preferredUsername}@${new URL(apId).host}`;
    } catch {
      // Fall through to the handle derived from the actor ID.
    }
  }
  return formatUsername(apId);
}

export function buildDmCreateActivity({
  baseUrl,
  isRecipientLocal,
  deliveryActivityId,
  actor,
  recipientApId,
  recipientPreferredUsername,
  apId,
  content,
  attachments,
  published,
  conversationId,
}: {
  baseUrl: string;
  isRecipientLocal: boolean;
  deliveryActivityId: string;
  actor: { ap_id: string };
  recipientApId: string;
  recipientPreferredUsername: string | null;
  apId: string;
  content: string;
  attachments: unknown[];
  published: string;
  conversationId: string;
}) {
  // Remote servers use the Mention to surface the DM as a notification.
  const recipientName = `@${resolveRecipientHandle(recipientPreferredUsername, recipientApId)}`;
  const mentionTag = [
    { type: "Mention", href: recipientApId, name: recipientName },
  ];
  // Federation needs absolute media URLs with the internal storage key removed.
  const apAttachments = toApAttachments(attachments, baseUrl);
  return !isRecipientLocal
    ? {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: deliveryActivityId,
        type: "Create",
        actor: actor.ap_id,
        to: [recipientApId],
        tag: mentionTag,
        object: {
          id: apId,
          type: "Note",
          attributedTo: actor.ap_id,
          to: [recipientApId],
          content,
          ...(apAttachments.length > 0 ? { attachment: apAttachments } : {}),
          published,
          conversation: conversationId,
          tag: mentionTag,
        },
      }
    : null;
}
