import { eq } from "drizzle-orm";
import { actorCache, type Database } from "../../../../db/index.ts";
import { isSameActivityPubActor } from "../../../lib/activitypub-actor-identity.ts";
import type { Logger } from "../../../lib/logger.ts";

// The actor object types whose inbound Update represents a remote
// profile / avatar / public-key change that should refresh the actor cache.
const ACTOR_OBJECT_TYPES = new Set([
  "Person",
  "Service",
  "Group",
  "Organization",
  "Application",
]);

// Minimum interval between outbound actor re-fetches triggered by an inbound
// Update(actor). Within this window we rely on the existing cache row (and the
// normal actor-cache TTL) instead of re-fetching, so a flood of Update
// activities cannot amplify into a flood of outbound fetches.
const ACTOR_UPDATE_REFETCH_COOLDOWN_MS = 60_000;

function isActorTypeUpdate(type: string | string[] | undefined): boolean {
  if (!type) return false;
  return Array.isArray(type)
    ? type.some((t) => ACTOR_OBJECT_TYPES.has(t))
    : ACTOR_OBJECT_TYPES.has(type);
}

type CachedActorUpdate = { lastFetchedAt: string | null } | undefined;
type ActorUpdateLookup =
  "content" | "mismatch" | { readonly cached: Promise<CachedActorUpdate> };

/** Return the original cache lookup so dispatch can await it directly. */
export function beginInboundActorUpdate(
  db: Database,
  type: string | string[] | undefined,
  objectId: string,
  actor: string,
  log: Pick<Logger, "warn">,
): ActorUpdateLookup {
  // Update(Person/Service/Group) — an inbound actor-document update (remote
  // profile / avatar / public-key rotation). Apply it immediately by
  // re-fetching and upserting the actor through the same canonical actor-cache
  // path used by cacheRemoteActor, instead of waiting for the 24h actor-cache
  // TTL to expire. A signed actor may only update its own document, so the
  // updated object must be the actor itself (`object.id === activity.actor`,
  // mirroring the actor==object self-update contract). The remote document is
  // re-fetched from origin (never trusted from the wire) so a spoofed Update
  // body cannot poison the cache.
  if (!(isActorTypeUpdate(type) || isSameActivityPubActor(objectId, actor))) {
    return "content";
  }
  if (!isSameActivityPubActor(objectId, actor)) {
    log.warn("Update(actor) rejected: object id does not match actor", {
      event: "ap.update.actor_self_mismatch",
      actor,
      objectId,
    });
    return "mismatch";
  }
  return {
    cached: db
      .select({ lastFetchedAt: actorCache.lastFetchedAt })
      .from(actorCache)
      .where(eq(actorCache.apId, actor))
      .get(),
  };
}

export function isActorUpdateRefetchOnCooldown(
  cached: CachedActorUpdate,
  actor: string,
  log: Pick<Logger, "debug">,
): boolean {
  // Amplification guard: an inbound Update(actor) would otherwise trigger an
  // unconditional outbound re-fetch of the actor document on EVERY activity,
  // so a remote could flood us into hammering its origin (or a third party).
  // Skip the re-fetch when the cached row was fetched within a short cooldown
  // window; the normal actor-cache TTL refresh still picks up later changes.
  if (cached?.lastFetchedAt) {
    const age = Date.now() - new Date(cached.lastFetchedAt).getTime();
    if (
      Number.isFinite(age) &&
      age >= 0 &&
      age < ACTOR_UPDATE_REFETCH_COOLDOWN_MS
    ) {
      log.debug("Update(actor) re-fetch skipped: within cooldown", {
        event: "ap.update.actor_refetch_cooldown",
        actor,
        ageMs: age,
      });
      return true;
    }
  }
  return false;
}
