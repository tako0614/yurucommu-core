import { inArray } from "drizzle-orm";
import type { Database } from "../../db/database.ts";
import { actorCache, actors } from "../../db/schema.ts";
import { chunkForInClause } from "./chunk.ts";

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

  const selectLocalBase = {
    apId: actors.apId,
    preferredUsername: actors.preferredUsername,
    name: actors.name,
    iconUrl: actors.iconUrl,
  } as const;
  const selectCachedBase = {
    apId: actorCache.apId,
    preferredUsername: actorCache.preferredUsername,
    name: actorCache.name,
    iconUrl: actorCache.iconUrl,
  } as const;

  // Keep each IN(...) under D1's 100-bind limit. Within each chunk, loading
  // cache rows into the map first lets local rows replace their values without
  // changing the key's insertion order, including when the input repeats IDs.
  const map = new Map<string, ActorInfo>();
  for (const ids of chunkForInClause(apIds)) {
    const [localActors, cachedActors] = await Promise.all([
      db.select(selectLocalBase).from(actors).where(inArray(actors.apId, ids)),
      db
        .select(selectCachedBase)
        .from(actorCache)
        .where(inArray(actorCache.apId, ids)),
    ]);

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
