export { getConversationId } from "../../lib/dm-conversation-id.ts";

export const MAX_DM_CONTENT_LENGTH = 5000;
// Capped at 90 (not 100): a page of DM ids is re-queried via `inArray` for
// author/recipient enrichment, and Cloudflare D1 allows at most 100 bound
// parameters per query. (Tests run on libsql's ~32k ceiling, which hides this.)
export const MAX_DM_PAGE_LIMIT = 90;
