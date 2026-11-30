import { and, desc, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { objects } from "../../../db/index.ts";
import { recipientObjectIds } from "./conversations-helpers.ts";
import { getConversationId } from "../../lib/dm-conversation-id.ts";

export { getConversationId } from "../../lib/dm-conversation-id.ts";

export const MAX_DM_CONTENT_LENGTH = 5000;
// Capped at 90 (not 100): a page of DM ids is re-queried via `inArray` for
// author/recipient enrichment, and Cloudflare D1 allows at most 100 bound
// parameters per query. (Tests run on libsql's ~32k ceiling, which hides this.)
export const MAX_DM_PAGE_LIMIT = 90;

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
        // A DM between this pair = a Note authored by one and addressed to the
        // other. Recipient membership is resolved via the indexed
        // object_recipients link (see recipientObjectIds) instead of an
        // unindexable `to_json LIKE '%"<apId>"%'` scan; same semantics.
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
      ),
    )
    .orderBy(desc(objects.published))
    .limit(1)
    .get();

  return (
    existing?.conversation || getConversationId(baseUrl, actorApId, otherApId)
  );
}
