import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { objectRecipients, objects, type Database } from "../../db/index.ts";
import { operatorActorNotBlockedSql } from "./blocklist.ts";
import { getConversationId } from "./dm-conversation-id.ts";

/**
 * Indexed lookup of the object AP-IDs a given actor was addressed on as a DM
 * recipient.
 *
 * DM writes (dm/messages.ts, takos-tools/dm.ts, inbox-content-handlers.ts)
 * record every recipient in the `object_recipients` link table with
 * `type = 'to'` and `recipient_ap_id = <recipient>`, backed by the
 * `object_recipients_recipient_created_idx` index. Selecting object AP-IDs from
 * that table on an equality of `recipient_ap_id` is index-served, whereas the
 * equivalent `to_json LIKE '%"<apId>"%'` substring scan over the `objects`
 * table cannot use an index and degrades to a full-table scan.
 *
 * Returned as a Drizzle subquery so callers can use it inside `inArray(
 * objects.apId, ...)` — the same recipient-membership semantics (the `to`
 * audience contains the actor) without an unindexable `to_json` substring scan.
 */
export function recipientObjectIds(db: Database, recipientApId: string) {
  return db
    .select({ objectApId: objectRecipients.objectApId })
    .from(objectRecipients)
    .where(
      and(
        eq(objectRecipients.recipientApId, recipientApId),
        eq(objectRecipients.type, "to"),
      ),
    );
}

/** Match either sender/recipient direction through indexed `to` membership. */
export function dmPairMembershipWhere(
  db: Database,
  actorApId: string,
  otherApId: string,
) {
  return or(
    and(
      eq(objects.attributedTo, actorApId),
      inArray(objects.apId, recipientObjectIds(db, otherApId)),
    ),
    and(
      eq(objects.attributedTo, otherApId),
      inArray(objects.apId, recipientObjectIds(db, actorApId)),
    ),
  );
}

/**
 * Drizzle where clause for DM objects involving a given actor (author OR
 * recipient).
 *
 * Recipient membership is resolved through the indexed `object_recipients`
 * link via {@link recipientObjectIds} (`inArray(objects.apId, ...)`) instead of
 * an unindexable `to_json LIKE '%"<apId>"%'` substring scan. The semantics are
 * identical — a DM where the actor authored it (`attributed_to`) or was a `to`
 * recipient — but the query is index-served. `db` is required to build the
 * recipient subquery.
 */
export function dmWhereForActor(db: Database, actorApId: string) {
  return and(
    eq(objects.visibility, "direct"),
    eq(objects.type, "Note"),
    isNotNull(objects.conversation),
    or(
      eq(objects.attributedTo, actorApId),
      inArray(objects.apId, recipientObjectIds(db, actorApId)),
    ),
    operatorActorNotBlockedSql(sql`
      CASE
        WHEN ${objects.attributedTo} = ${actorApId}
          THEN json_extract(${objects.toJson}, '$[0]')
        ELSE ${objects.attributedTo}
      END
    `),
  );
}

export async function resolveConversationId(
  db: Database,
  baseUrl: string,
  actorApId: string,
  otherApId: string,
): Promise<string> {
  // Find existing conversation between these two actors
  const existing = await db
    .select({ conversation: objects.conversation })
    .from(objects)
    .where(
      and(
        eq(objects.visibility, "direct"),
        eq(objects.type, "Note"),
        isNotNull(objects.conversation),
        dmPairMembershipWhere(db, actorApId, otherApId),
      ),
    )
    .orderBy(desc(objects.published))
    .limit(1)
    .get();

  return (
    existing?.conversation || getConversationId(baseUrl, actorApId, otherApId)
  );
}
