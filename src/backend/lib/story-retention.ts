import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { actors, objects, type Database } from "../../db/index.ts";
import type { ObjectStore } from "../runtime/types.ts";
import { chunkForInClause } from "./chunk.ts";
import {
  deleteObjectsCascade,
  purgeMediaBlobs,
} from "./object-delete-cascade.ts";

// Bound the per-run expired-story reap. The cleanup is opportunistic (fired,
// unawaited, from the hot story-read path), so a hostile followed host that
// accumulated thousands of now-expired stories must not make a single run load
// and sequentially cascade the whole backlog. Each run drains up to this many;
// the rest are reaped on subsequent runs.
const STORY_CLEANUP_BATCH = 200;

export async function cleanupExpiredStories(
  db: Database,
  media?: ObjectStore,
): Promise<number> {
  const now = new Date().toISOString();

  const expiredStories = await db
    .select({ apId: objects.apId, attributedTo: objects.attributedTo })
    .from(objects)
    .where(
      and(
        eq(objects.type, "Story"),
        lt(objects.endTime, now),
        sql`NOT EXISTS (SELECT 1 FROM account_deletion_targets WHERE actor_ap_id = ${objects.attributedTo})`,
      ),
    )
    .limit(STORY_CLEANUP_BATCH);

  if (expiredStories.length === 0) return 0;

  const expiredApIds = expiredStories.map((s) => s.apId);

  // Reap every child edge for the expired set through the shared batched object
  // cascade (likes / announces / bookmarks / object_recipients / story_views /
  // story_votes / story_shares + attached media_uploads), so expiry can't
  // orphan rows the hand-rolled list previously missed or make one D1 round
  // trip per child table per story. The helper reads the object rows, so run it
  // before deleting them. When a `media` binding is threaded in, the backing R2
  // blobs are best-effort purged too so expired-story storage does not leak.
  const mediaKeys = await deleteObjectsCascade(db, expiredApIds, media);

  // Delete EXACTLY the cascaded set (chunked for D1's 100-bound-param cap), not a
  // broad `endTime < now` — with the per-run limit a broad delete could remove a
  // story whose children weren't reaped this run, orphaning them. Capture the
  // rows THIS sweep actually removed via RETURNING so the postCount decrement
  // below is keyed on the real delete, not the earlier SELECT.
  const deletedAuthors: (string | null)[] = [];
  for (const chunk of chunkForInClause(expiredApIds)) {
    const removed = await db
      .delete(objects)
      .where(inArray(objects.apId, chunk))
      .returning({ attributedTo: objects.attributedTo });
    for (const row of removed) deletedAuthors.push(row.attributedTo);
  }

  // Mirror story CREATION's postCount +1 (routes.ts) at expiry — the DOMINANT
  // end-of-life path. Without this, every story a user posts permanently inflates
  // their profile post_count by 1 once it expires (create bumps, explicit delete
  // decrements, but expiry forgot to). Decrement each LOCAL author by the number
  // of THEIR stories THIS sweep actually DELETED (from RETURNING), not the
  // pre-delete SELECT: D1 serializes writes, so when concurrent isolates race the
  // same expiry batch only the winning DELETE returns a given row and a losing
  // isolate's DELETE matches 0 rows — so each story is counted exactly once and
  // postCount never double-decrements. (The per-isolate in-flight boolean in
  // routes.ts cannot serialize across Workers isolates.) MAX(0, …) guards
  // underflow; remote authors have no `actors` row so the update is a no-op.
  const perAuthor = new Map<string, number>();
  for (const author of deletedAuthors) {
    if (author) perAuthor.set(author, (perAuthor.get(author) ?? 0) + 1);
  }
  for (const [author, n] of perAuthor) {
    await db
      .update(actors)
      .set({ postCount: sql`MAX(0, ${actors.postCount} - ${n})` })
      .where(eq(actors.apId, author));
  }

  // Irreversible R2 purge LAST — after the objects rows are gone.
  await purgeMediaBlobs(db, media, mediaKeys);

  return expiredApIds.length;
}
