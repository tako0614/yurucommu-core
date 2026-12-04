import { inArray } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/sqlite-core";
import type { Database } from "../../db/database.ts";
import { actorCache, actors } from "../../db/schema.ts";
import { chunkForInClause } from "./chunk.ts";

export type ActorInfo = {
  apId: string;
  preferredUsername: string | null;
  name: string | null;
  iconUrl: string | null;
  summary?: string | null;
};

function actorDisplayColumns(table: typeof actors | typeof actorCache) {
  return {
    apId: table.apId,
    preferredUsername: table.preferredUsername,
    name: table.name,
    iconUrl: table.iconUrl,
  };
}

function selectActorRowsByApIds<Fields extends SelectedFields>(
  db: Database,
  table: typeof actors | typeof actorCache,
  apIds: string[],
  fields: Fields,
) {
  return db.select(fields).from(table).where(inArray(table.apId, apIds));
}

/** Select display rows without starting the query or choosing a fallback. */
export function selectActorDisplayRows(
  db: Database,
  source: "local" | "cached",
  apIds: string[],
) {
  const table = source === "local" ? actors : actorCache;
  return selectActorRowsByApIds(db, table, apIds, actorDisplayColumns(table));
}

function actorDisplayReads<
  LocalFields extends SelectedFields,
  CachedFields extends SelectedFields,
>(db: Database, ids: string[], local: LocalFields, cached: CachedFields) {
  return [
    selectActorRowsByApIds(db, actors, ids, local),
    selectActorRowsByApIds(db, actorCache, ids, cached),
  ] as const;
}

/**
 * Batch-load actor info from both local and cached tables, returning a
 * single lookup map keyed by apId.  Local actors take precedence.
 */
export async function loadActorInfoMap(
  db: Database,
  apIds: string[],
  mode: "full" | "author" = "full",
): Promise<Map<string, ActorInfo>> {
  if (apIds.length === 0) return new Map();

  const selectFull = {
    ...actorDisplayColumns(actors),
    summary: actors.summary,
  };
  const selectAuthor = actorDisplayColumns(actors);
  const selectCacheFull = {
    ...actorDisplayColumns(actorCache),
    summary: actorCache.summary,
  };
  const selectCacheAuthor = actorDisplayColumns(actorCache);

  const localSelect = mode === "full" ? selectFull : selectAuthor;
  const cacheSelect = mode === "full" ? selectCacheFull : selectCacheAuthor;

  // Chunk the IN(...) lookups: callers may pass a whole page of author ids
  // (up to ~90) and D1 caps a query at 100 bound parameters. Chunks are
  // disjoint id slices, so merging their maps is collision-free; cached-then-
  // local ordering still gives local-wins within each chunk.
  const map = new Map<string, ActorInfo>();
  for (const ids of chunkForInClause(apIds)) {
    const [local, cached] = await Promise.all(
      actorDisplayReads(db, ids, localSelect, cacheSelect),
    );
    for (const a of cached) map.set(a.apId, a);
    for (const a of local) map.set(a.apId, a); // local wins
  }
  return map;
}

/**
 * Batch load actor display info from both local actors and cached actors.
 * Returns a single Map keyed by apId with the merged results (local takes priority).
 */
export async function batchLoadActorInfo(
  db: Database,
  apIds: string[],
  includeIcon = true,
) {
  if (apIds.length === 0) {
    return new Map<
      string,
      {
        preferredUsername: string | null;
        name: string | null;
        iconUrl?: string | null;
      }
    >();
  }

  type ActorInfo = {
    preferredUsername: string | null;
    name: string | null;
    iconUrl?: string | null;
  };

  const selectLocalBase = actorDisplayColumns(actors);
  const selectCachedBase = actorDisplayColumns(actorCache);

  // Keep each IN(...) under D1's 100-bind limit. Within each chunk, loading
  // cache rows into the map first lets local rows replace their values without
  // changing the key's insertion order, including when the input repeats IDs.
  const map = new Map<string, ActorInfo>();
  for (const ids of chunkForInClause(apIds)) {
    const [localActors, cachedActors] = await Promise.all(
      actorDisplayReads(db, ids, selectLocalBase, selectCachedBase),
    );

    // Cached first so local overrides
    for (const a of cachedActors) {
      const info: ActorInfo = {
        preferredUsername: a.preferredUsername,
        name: a.name,
      };
      if (includeIcon) info.iconUrl = a.iconUrl;
      map.set(a.apId, info);
    }
    for (const a of localActors) {
      const info: ActorInfo = {
        preferredUsername: a.preferredUsername,
        name: a.name,
      };
      if (includeIcon) info.iconUrl = a.iconUrl;
      map.set(a.apId, info);
    }
  }
  return map;
}
