import { and, eq, inArray } from "drizzle-orm";
import { announces, bookmarks, likes, type Database } from "../../db/index.ts";

const postInteractionTables = {
  like: likes,
  bookmark: bookmarks,
  announce: announces,
};

export function selectViewerPostInteractionRows(
  db: Database,
  kind: keyof typeof postInteractionTables,
  viewerApId: string,
  objectApIds: string[],
) {
  const table = postInteractionTables[kind];
  return db
    .select({ objectApId: table.objectApId })
    .from(table)
    .where(
      and(
        eq(table.actorApId, viewerApId),
        inArray(table.objectApId, objectApIds),
      ),
    );
}
