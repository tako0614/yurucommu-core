import type { Database } from "../../../../db/index.ts";
import { upsertActivityAndNotify } from "./inbox-shared-helpers.ts";
import { activityApId, generateId, isLocal } from "../../../lib/ap-ids.ts";
import { chunkForInClause } from "../../../lib/chunk.ts";
import { type Activity, typeIncludes } from "../inbox-types.ts";
import type {
  commitNoteProjection,
  NoteProjection,
} from "./inbound-note-update-projection.ts";

type InboundNoteCreateNotification = {
  readonly db: Database;
  readonly activity: Activity;
  readonly activityId: string;
  readonly actor: string;
  readonly objectId: string;
};

type DirectNotification = InboundNoteCreateNotification & {
  readonly kind: "direct";
  readonly recipient: { readonly apId: string };
};

type ReplyMentionNotification = InboundNoteCreateNotification & {
  readonly kind: "reply-or-mention";
  readonly baseUrl: string;
  readonly projection: Pick<NoteProjection, "tagsJson">;
};

export function planInboundNoteCreateNotifications(
  committed: Awaited<ReturnType<typeof commitNoteProjection>>,
  delivery: {
    activity: Activity;
    actor: string;
    recipient: { readonly apId: string };
    baseUrl: string;
  },
): DirectNotification | ReplyMentionNotification | null {
  const { activity, actor, recipient, baseUrl } = delivery;
  const { projection } = committed;
  const notification: InboundNoteCreateNotification = {
    db: committed.db,
    activity,
    activityId: activity.id || activityApId(baseUrl, generateId()),
    actor,
    objectId: projection.apId,
  };
  if (projection.visibility === "direct") {
    if (
      !projection.recipients.some(
        (r) => r.recipientApId === recipient.apId && r.type === "to",
      )
    ) {
      return null;
    }
    return { ...notification, kind: "direct", recipient };
  }
  if (projection.visibility === "group") return null;
  // The committed creator can repair a notification after a later write fails.
  if (
    !committed.created &&
    (!activity.id || committed.window.creationActivityId !== activity.id)
  ) {
    return null;
  }
  return {
    ...notification,
    kind: "reply-or-mention",
    baseUrl,
    projection,
  };
}

// Bound the number of distinct local recipients contributed by a single Note.
const MAX_INBOUND_MENTIONS = 50;

/** AS2 permits a tag array, a single object, or an absent tag. */
function extractMentionHrefs(tag: unknown): string[] {
  const arr = Array.isArray(tag) ? tag : tag ? [tag] : [];
  const hrefs: string[] = [];
  for (const t of arr) {
    if (
      t &&
      typeof t === "object" &&
      typeIncludes((t as { type?: string | string[] }).type, "Mention")
    ) {
      const href = (t as { href?: unknown }).href;
      if (typeof href === "string" && href) hrefs.push(href);
    }
  }
  return hrefs;
}

export function chunkInboundNoteNotificationRecipients(
  { actor, baseUrl, projection }: ReplyMentionNotification,
  finalParent: { attributedTo: string } | null | undefined,
): string[][] {
  const notify = new Set<string>();
  if (finalParent && isLocal(finalParent.attributedTo, baseUrl))
    notify.add(finalParent.attributedTo);
  for (const href of extractMentionHrefs(JSON.parse(projection.tagsJson))) {
    if (isLocal(href, baseUrl) && href !== actor) notify.add(href);
    if (notify.size >= MAX_INBOUND_MENTIONS) break;
  }
  return chunkForInClause([...notify]);
}

export function writeInboundNoteCreateNotification(
  notification: InboundNoteCreateNotification,
  recipientApId: string,
): Promise<void> {
  return upsertActivityAndNotify(
    notification.db,
    notification.activityId,
    "Create",
    notification.actor,
    notification.objectId,
    notification.activity,
    recipientApId,
  );
}
