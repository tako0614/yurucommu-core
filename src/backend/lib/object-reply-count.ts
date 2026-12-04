import { eq, sql } from "drizzle-orm";
import type { Database } from "../../db/database.ts";
import { objects } from "../../db/schema/posts.ts";

/** Count retained child edges, for a parent insert or a reply-count repair. */
export function replyCountForObject(objectId: string) {
  return sql`(SELECT COUNT(*) FROM ${objects} WHERE ${objects.inReplyTo} = ${objectId})`;
}

/** Build the existing parent count update for the caller's write or batch. */
export function recomputeObjectReplyCount(db: Database, objectId: string) {
  return db
    .update(objects)
    .set({ replyCount: replyCountForObject(objectId) })
    .where(eq(objects.apId, objectId));
}
