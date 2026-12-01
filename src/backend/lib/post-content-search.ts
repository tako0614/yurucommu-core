import { type like, sql } from "drizzle-orm";
import { objects } from "../../db/schema/posts.ts";

const FTS_MIN_QUERY_LEN = 3;

export function literalSearchContains(
  column: Parameters<typeof like>[0],
  value: string,
) {
  // instr() treats '%' and '_' literally and avoids D1's LIKE complexity limit.
  // SQLite lower() preserves the existing ASCII case-insensitive matching.
  return sql`instr(lower(${column}), lower(${value})) > 0`;
}

/** Match post content. Callers apply their own visibility and audience filters. */
export function postContentSearchPredicate(query: string) {
  // The trigram index (migration 0012) needs three code points. A string with
  // two emoji spans four UTF-16 code units but still needs the instr() fallback.
  if ([...query].length < FTS_MIN_QUERY_LEN) {
    return literalSearchContains(objects.content, query);
  }
  // Escape quotes inside the FTS5 phrase so user text is matched literally.
  const phrase = '"' + query.replace(/"/g, '""') + '"';
  return sql`objects.rowid IN (SELECT rowid FROM objects_fts WHERE objects_fts MATCH ${phrase})`;
}
