import { and, desc, eq, inArray, or } from "drizzle-orm";
import {
  actorCache,
  actors,
  objects,
  type Database,
} from "../../../db/index.ts";
import { formatUsername, safeJsonParse } from "../../lib/ap-ids.ts";
import { feedCursorWhere } from "../../lib/feed-cursor.ts";
import { recipientObjectIds } from "./conversations-helpers.ts";

export type Attachment = {
  type?: string;
  mediaType?: string;
  url?: string;
  [key: string]: unknown;
};

type ActorInfo = {
  apId: string;
  preferredUsername: string | null;
  name: string | null;
  iconUrl: string | null;
};

export type SenderInfo = {
  ap_id: string;
  username: string;
  preferred_username: string | null;
  name: string | null;
  icon_url: string | null;
};

// Only the columns the authorization filter + formatter touch (the fetch query
// projects exactly these — see fetchAuthorizedMessages; avoids pulling raw_json
// on the 4s-polled endpoint).
type DmMessageRow = Pick<
  typeof objects.$inferSelect,
  "apId" | "attributedTo" | "content" | "attachmentsJson" | "published"
>;

type DmMessageResponse = {
  id: string;
  sender: SenderInfo;
  content: string | null;
  attachments?: Attachment[];
  created_at: string | null;
};

/**
 * Fetch direct messages the actor is authorized to see, filtered by
 * conversation. Returns one page (newest-first, capped at `limit`) plus
 * `hasMore` — whether an OLDER page exists — so the thread can offer a "load
 * older" affordance. `before` is the `published` of the oldest message already
 * shown (older messages are fetched with `published < before`).
 */
async function fetchAuthorizedMessages(
  db: Database,
  actorApId: string,
  otherApId: string,
  conversationId: string,
  limit: number,
  before: string | undefined,
): Promise<{ rows: DmMessageRow[]; hasMore: boolean }> {
  // Authorization is part of the SQL set, not a post-query to_json filter.
  // Hidden bto/bcc recipients intentionally do not appear in to_json; their
  // indexed object_recipients link is the read authority used everywhere else
  // in the DM subsystem. Keeping the predicate inside the query also makes the
  // limit+1 pagination signal exact after authorization.
  const baseCondition = and(
    eq(objects.visibility, "direct"),
    eq(objects.type, "Note"),
    eq(objects.conversation, conversationId),
    or(
      and(
        eq(objects.attributedTo, actorApId),
        inArray(objects.apId, recipientObjectIds(db, otherApId)),
      ),
      and(
        eq(objects.attributedTo, otherApId),
        inArray(objects.apId, recipientObjectIds(db, actorApId)),
      ),
    ),
  );

  // Composite (published, apId) cursor so two messages sharing a published
  // millisecond aren't skipped on a load-older that straddles that ms (see
  // lib/feed-cursor.ts). The client builds the cursor from the oldest shown
  // message; a published-only value from an older client is still accepted.
  const cursor = feedCursorWhere(objects.published, objects.apId, before);
  const whereClause = cursor ? and(baseCondition!, cursor) : baseCondition;

  // Fetch one extra row to detect whether an older page exists. Project only the
  // 6 columns the formatter/authorization touch — a bare select() pulled every
  // column incl. the large raw_json blob on a 4s-polled endpoint (mirrors the
  // POST_FEED_COLUMNS projection already used by the timeline).
  const messages = await db
    .select({
      apId: objects.apId,
      attributedTo: objects.attributedTo,
      content: objects.content,
      attachmentsJson: objects.attachmentsJson,
      published: objects.published,
    })
    .from(objects)
    .where(whereClause!)
    .orderBy(desc(objects.published), desc(objects.apId))
    .limit(limit + 1);

  const hasMore = messages.length > limit;
  return { rows: hasMore ? messages.slice(0, limit) : messages, hasMore };
}

/** Build a map from ap_id -> actor info, checking local actors then cached actors. */
async function resolveAuthorInfoMap(
  db: Database,
  authorApIds: string[],
): Promise<Map<string, ActorInfo>> {
  const localActors = await db
    .select({
      apId: actors.apId,
      preferredUsername: actors.preferredUsername,
      name: actors.name,
      iconUrl: actors.iconUrl,
    })
    .from(actors)
    .where(inArray(actors.apId, authorApIds));

  const localMap = new Map<string, ActorInfo>(
    localActors.map((a) => [a.apId, a]),
  );

  const remoteApIds = authorApIds.filter((id) => !localMap.has(id));
  if (remoteApIds.length > 0) {
    const cached = await db
      .select({
        apId: actorCache.apId,
        preferredUsername: actorCache.preferredUsername,
        name: actorCache.name,
        iconUrl: actorCache.iconUrl,
      })
      .from(actorCache)
      .where(inArray(actorCache.apId, remoteApIds));

    for (const a of cached) {
      localMap.set(a.apId, a);
    }
  }

  return localMap;
}

/** Map raw DB message rows to the API response shape (chronological order). */
function formatMessages(
  messages: DmMessageRow[],
  authorMap: Map<string, ActorInfo>,
): DmMessageResponse[] {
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

/** Fetch messages for a conversation, resolve authors, and format for API response. */
export async function fetchAndFormatMessages(
  db: Database,
  actorApId: string,
  otherApId: string,
  conversationId: string,
  limit: number,
  before: string | undefined,
): Promise<{ messages: DmMessageResponse[]; hasMore: boolean }> {
  const { rows, hasMore } = await fetchAuthorizedMessages(
    db,
    actorApId,
    otherApId,
    conversationId,
    limit,
    before,
  );
  const authorApIds = [...new Set(rows.map((m) => m.attributedTo))];
  const authorMap = await resolveAuthorInfoMap(db, authorApIds);
  return { messages: formatMessages(rows, authorMap), hasMore };
}
