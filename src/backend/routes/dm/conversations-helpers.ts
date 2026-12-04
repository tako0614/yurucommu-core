// Shared helpers for DM conversations

import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { objects } from "../../../db/index.ts";
import type { Env, Variables } from "../../types.ts";
import { safeJsonParse } from "../../lib/ap-ids.ts";
import { chunkForInClause } from "../../lib/chunk.ts";

export type HonoEnv = { Bindings: Env; Variables: Variables };

export {
  type ActorInfo,
  formatActorSummary as formatActorProfile,
  loadActorInfoMap as buildActorInfoMap,
} from "../actors-helpers.ts";

/** Extract the other participant's AP ID from a DM object. */
export function getOtherParticipant(
  obj: { attributedTo: string; toJson: string },
  actorApId: string,
): string {
  if (obj.attributedTo === actorApId) {
    return safeJsonParse<string[]>(obj.toJson, [])[0] || "";
  }
  return obj.attributedTo;
}

/** Sort comparator: descending by time string, with fallback. */
export function byTimeDesc(a: string | null, b: string | null): number {
  return (b || "").localeCompare(a || "");
}

/** Decode and validate the :encodedApId route param. Returns null on failure after sending 400. */
export function parseOtherApId(c: Context<HonoEnv>): string | null {
  const raw = c.req.param("encodedApId");
  if (!raw) {
    c.status(400);
    return null;
  }
  const apId = decodeURIComponent(raw);
  if (!apId) {
    c.status(400);
    return null;
  }
  return apId;
}

type DmObject = {
  conversation: string | null;
  attributedTo: string;
  toJson: string;
  published: string;
  content?: string | null;
};

/**
 * Group DM objects by conversation, keeping only the first (most recent) per conversation.
 * `filterFn` controls which conversations to include.
 */
export function groupConversations(
  dmObjects: DmObject[],
  actorApId: string,
  filterFn: (conversationId: string) => boolean,
  groupKey: (conversationId: string, otherApId: string) => string = (id) => id,
): Map<
  string,
  {
    conversation: string;
    otherApId: string;
    lastMessageAt: string;
    lastContent: string | null;
    lastSender: string;
  }
> {
  const map = new Map<
    string,
    {
      conversation: string;
      otherApId: string;
      lastMessageAt: string;
      lastContent: string | null;
      lastSender: string;
    }
  >();

  for (const obj of dmObjects) {
    if (!obj.conversation || !filterFn(obj.conversation)) continue;

    const otherApId = getOtherParticipant(obj, actorApId);
    if (!otherApId) continue;
    const key = groupKey(obj.conversation, otherApId);
    if (map.has(key)) continue;

    map.set(key, {
      conversation: obj.conversation,
      otherApId,
      lastMessageAt: obj.published,
      lastContent: obj.content ?? null,
      lastSender: obj.attributedTo,
    });
  }

  return map;
}

/** Find the set of conversation IDs where the actor has sent at least one message. */
export async function findRepliedConversations(
  db: Database,
  conversationIds: string[],
  actorApId: string,
): Promise<Set<string | null>> {
  if (conversationIds.length === 0) return new Set();

  // Chunk the IN(...) lookup: the caller passes every conversation in the
  // contact list (up to 2000) and D1 caps a query at 100 bound parameters.
  // Chunks are disjoint id slices, so unioning the replied-conversation sets is
  // collision-free.
  const result = new Set<string | null>();
  for (const ids of chunkForInClause(conversationIds)) {
    const replies = await db
      .selectDistinct({
        conversation: objects.conversation,
      })
      .from(objects)
      .where(
        and(
          inArray(objects.conversation, ids),
          eq(objects.attributedTo, actorApId),
        ),
      );
    for (const r of replies) result.add(r.conversation);
  }
  return result;
}

/** Collect unique values from a map's entries via accessor function. */
export function uniqueValues<V>(
  map: Map<string, V>,
  accessor: (v: V) => string,
): string[] {
  return [...new Set(Array.from(map.values()).map(accessor))];
}
