import type { Context } from "hono";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  communities,
  communityMembers,
  dmCommunityReadStatus,
  objectRecipients,
  objects,
} from "../../../db/index.ts";
import type { Env, Variables } from "../../types.ts";
import { formatUsername, safeJsonParse } from "../../lib/ap-ids.ts";
import { feedCursorWhere } from "../../lib/feed-cursor.ts";
import type { ChatAttachment } from "../../lib/attachments.ts";
import { communityRequiresMembership } from "../../lib/community-visibility.ts";
import { batchLoadActorInfo } from "../../lib/actor-display-info.ts";
import {
  communityWhere,
  memberWhere,
  resolveCommunityApId,
} from "./membership-shared.ts";
import { excludeModeratedActors } from "../../lib/feed-exclude.ts";

const MAX_COMMUNITY_MESSAGES_LIMIT = 100;
// Cap the per-member read receipts returned alongside a page so a very large
// community's chat reader stays bounded regardless of local-member count.
const MAX_COMMUNITY_READ_STATES = 200;

/**
 * Authorize READING community messages based on `visibility` and membership,
 * independent of who may post. Public communities are readable by anyone;
 * private communities require membership. Returns an error message string if
 * denied, or null if allowed.
 */
function checkReadAccess(
  visibility: string,
  membership: { role: string } | null,
): string | null {
  if (!communityRequiresMembership(visibility)) return null;
  if (!membership) return "Not a community member";
  return null;
}

// GET /api/communities/:name/messages - Get chat messages
export async function getCommunityMessagePage(
  c: Context<{ Bindings: Env; Variables: Variables }>,
): Promise<Response> {
  const actor = c.get("actor");
  if (!actor) return c.json({ error: "Unauthorized" }, 401);

  const identifier = c.req.param("identifier")!;
  const db = c.get("db");
  const baseUrl = c.env.APP_URL;
  const apId = resolveCommunityApId(baseUrl, identifier);
  const rawLimit = parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), MAX_COMMUNITY_MESSAGES_LIMIT)
    : 50;
  const before = c.req.query("before");

  const community = await db
    .select()
    .from(communities)
    .where(communityWhere(apId, identifier))
    .get();
  if (!community) {
    return c.json({ error: "Community not found" }, 404);
  }

  const membership = await db
    .select()
    .from(communityMembers)
    .where(memberWhere(community.apId, actor.ap_id))
    .get();

  // Read access is governed by community visibility + membership, NOT by the
  // post policy (which only controls who may write).
  const readError = checkReadAccess(
    community.visibility || "public",
    membership ?? null,
  );
  if (readError) {
    return c.json({ error: readError }, 403);
  }

  // Query objects addressed to this community (via object_recipients) with a
  // single INNER JOIN, NOT a two-step "load every recipient id then IN (...)".
  // The old shape materialized the community's ENTIRE chat history into an
  // `objectApIds` array and an `inArray` bound-parameter list every request:
  // memory O(all messages) and — past SQLite's bound-variable ceiling — a hard
  // error on a busy channel. The join filters on the indexed `recipient_ap_id`
  // and pages with LIMIT, so the work is bounded by the page size.
  //
  // The group-chat reader must return CHAT messages only, not community feed
  // posts. Feed posts are stored with `communityApId` set (and are surfaced by
  // the community-scoped feed), whereas chat messages are addressed purely via
  // object_recipients and leave `communityApId` NULL. Filtering on
  // `communityApId IS NULL` keeps the chat object-set disjoint from the feed
  // object-set, matching the unread count in GET /dm/contacts.
  const whereConditions = [
    eq(objectRecipients.recipientApId, community.apId),
    eq(objectRecipients.type, "audience"),
    eq(objects.type, "Note"),
    isNull(objects.communityApId),
    // Apply operator and viewer moderation before cursor/limit so retained
    // hidden messages cannot consume a page or make allowed history unreachable.
    excludeModeratedActors(actor.ap_id, objects.attributedTo),
  ];
  // Composite (published, apId) cursor so same-millisecond messages aren't
  // skipped on a load-older boundary (see lib/feed-cursor.ts).
  const chatCursor = feedCursorWhere(objects.published, objects.apId, before);
  if (chatCursor) whereConditions.push(chatCursor);

  // Fetch one extra to detect whether an OLDER page exists (powers the thread's
  // "load older" affordance; `before` is the oldest shown message's cursor).
  const fetched = await db
    .select({
      apId: objects.apId,
      attributedTo: objects.attributedTo,
      content: objects.content,
      attachmentsJson: objects.attachmentsJson,
      published: objects.published,
    })
    .from(objectRecipients)
    .innerJoin(objects, eq(objectRecipients.objectApId, objects.apId))
    .where(and(...whereConditions))
    .orderBy(desc(objects.published), desc(objects.apId))
    .limit(limit + 1);
  const hasMore = fetched.length > limit;
  const messages = hasMore ? fetched.slice(0, limit) : fetched;

  const senderApIds = [...new Set(messages.map((msg) => msg.attributedTo))];
  const actorInfoMap = await batchLoadActorInfo(db, senderApIds);

  const result = messages.reverse().map((msg) => {
    const senderInfo = actorInfoMap.get(msg.attributedTo);
    return {
      id: msg.apId,
      sender: {
        ap_id: msg.attributedTo,
        username: formatUsername(
          msg.attributedTo,
          senderInfo?.preferredUsername,
        ),
        preferred_username: senderInfo?.preferredUsername || null,
        name: senderInfo?.name || null,
        icon_url: senderInfo?.iconUrl || null,
      },
      content: msg.content,
      attachments: safeJsonParse<ChatAttachment[]>(msg.attachmentsJson, []),
      created_at: msg.published,
    };
  });

  // Per-member read positions (LOCAL-ONLY read receipts): rows exist only for
  // local members that marked the chat read — read state is never federated,
  // so remote members simply never appear here. Restricted to CURRENT members
  // so a kicked member's stale row doesn't leak into the read count, and capped
  // (most-recently-read first) so a huge community can't return an unbounded
  // receipt list on every page fetch.
  const readStates = await db
    .select({
      actorApId: dmCommunityReadStatus.actorApId,
      lastReadAt: dmCommunityReadStatus.lastReadAt,
    })
    .from(dmCommunityReadStatus)
    .innerJoin(
      communityMembers,
      and(
        eq(communityMembers.communityApId, dmCommunityReadStatus.communityApId),
        eq(communityMembers.actorApId, dmCommunityReadStatus.actorApId),
      ),
    )
    .where(
      and(
        eq(dmCommunityReadStatus.communityApId, community.apId),
        sql`NOT EXISTS (
      SELECT 1 FROM talk_read_modes mode WHERE mode.actor_ap_id = ${dmCommunityReadStatus.actorApId}
        AND mode.kind = 'community' AND mode.target_ap_id = ${community.apId}
        AND mode.thread_id = ${community.apId} AND mode.epoch = ${communityMembers.joinedAt})`,
      ),
    )
    .orderBy(desc(dmCommunityReadStatus.lastReadAt))
    .limit(MAX_COMMUNITY_READ_STATES);

  return c.json({
    messages: result,
    has_more: hasMore,
    read_observed: { version: 1, max_ids: 50 },
    read_states: readStates.map((r) => ({
      actor_ap_id: r.actorApId,
      last_read_at: r.lastReadAt,
    })),
  });
}
