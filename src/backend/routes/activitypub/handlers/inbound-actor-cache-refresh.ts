import type { Database } from "../../../../db/index.ts";
import type { Logger } from "../../../lib/logger.ts";
import {
  fetchAndUpsertActorCache,
  getInstanceFetchSignerByDb,
} from "../../../lib/activitypub-actor-cache.ts";

/** Refresh a remote actor document. A failed fetch is logged and keeps the current cache row. */
export async function refreshActorCache(
  db: Database,
  actorApIdValue: string,
  log: Pick<Logger, "warn">,
): Promise<void> {
  const result = await fetchAndUpsertActorCache(db, actorApIdValue, {
    timeout: 15000,
    mode: "upsert",
    // Sign as the instance actor so a secure-mode remote serves its doc.
    signer: (await getInstanceFetchSignerByDb(db)) ?? undefined,
  });
  if (!result.ok && result.reason === "fetch_failed") {
    // Shared by Move (refresh the migration target) and Update(actor)
    // (apply a remote profile / key rotation immediately). Best-effort: a
    // failed refresh simply leaves the existing cache row in place until the
    // normal TTL refresh, so it is logged rather than thrown.
    log.warn("Failed to refresh remote actor cache", {
      event: "ap.actor.cache_refresh_failed",
      actor: actorApIdValue,
    });
  }
}
