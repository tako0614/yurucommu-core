import { and, eq, sql } from "drizzle-orm";
import {
  actorCache,
  actors,
  notDeleted,
  type Database,
} from "../../db/index.ts";
import { actorApId } from "./ap-ids.ts";
import { isSameActivityPubActor } from "./activitypub-actor-identity.ts";

// The cache has no unique (username, host) key. Bound the inspected set and
// refuse ambiguity instead of letting insertion/query order choose an actor.
const MAX_CACHED_HANDLE_CANDIDATES = 100;

function handleHost(domain: string, protocol: string): string | null {
  if (protocol !== "https:" && protocol !== "http:") return null;
  // A handle's domain is an authority, never a URL/path/query or userinfo.
  if (!domain || /[\s\\\/?#@%]/u.test(domain) || domain.endsWith(":"))
    return null;
  try {
    const parsed = new URL(`${protocol}//${domain}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      !parsed.hostname
    )
      return null;
    return parsed.host;
  } catch {
    return null;
  }
}

/**
 * Resolve an identifier (AP ID, @user@domain, or bare username) to an AP ID string.
 * Returns null when the identifier cannot be resolved.
 */
export async function resolveActorApId(
  db: Database,
  baseUrl: string,
  identifier: string,
): Promise<string | null> {
  if (identifier.startsWith("http")) return identifier;

  if (!identifier.includes("@")) return actorApId(baseUrl, identifier);

  const stripped = identifier.replace(/^@/, "");
  const parts = stripped.split("@");
  const username = parts[0];
  if (!username) return null;

  if (parts.length === 1) return actorApId(baseUrl, username);

  const domain = parts.slice(1).join("@");
  if (handleHost(domain, "https:") === null) return null;
  const localUrl = new URL(baseUrl);
  if (handleHost(domain, localUrl.protocol) === localUrl.host) {
    return actorApId(baseUrl, username);
  }

  const cached = await db
    .select({ apId: actorCache.apId })
    .from(actorCache)
    .where(eq(actorCache.preferredUsername, username))
    .limit(MAX_CACHED_HANDLE_CANDIDATES + 1);
  if (cached.length > MAX_CACHED_HANDLE_CANDIDATES) return null;

  let resolved: string | null = null;
  for (const candidate of cached) {
    try {
      const url = new URL(candidate.apId);
      if (url.username || url.password) continue;
      // URL parsing supplies case/IDNA/IPv6/default-port normalization. Use
      // the candidate's actual scheme so HTTP and HTTPS default ports stay
      // distinct from non-default ports. Path/query text never selects host.
      const host = handleHost(domain, url.protocol);
      if (host === null || url.host !== host) continue;
      if (
        resolved &&
        (new URL(resolved).search !== url.search ||
          !isSameActivityPubActor(resolved, candidate.apId))
      ) {
        return null;
      }
      resolved ??= candidate.apId;
    } catch {
      // A malformed legacy cache row cannot satisfy a valid handle.
    }
  }
  return resolved;
}

/**
 * Check that an actor exists in either the local or cached table.
 */
export async function actorExists(
  db: Database,
  apId: string,
): Promise<boolean> {
  const [local, cached] = await Promise.all([
    db
      .select({ apId: actors.apId })
      .from(actors)
      .where(and(eq(actors.apId, apId), sql`${actors.deletedAt} IS NULL`))
      .get(),
    db
      .select({ apId: actorCache.apId })
      .from(actorCache)
      .where(eq(actorCache.apId, apId))
      .get(),
  ]);
  return !!(local || cached);
}

export function selectLocalActorProfile(db: Database, apId: string) {
  return (
    db
      .select({
        apId: actors.apId,
        preferredUsername: actors.preferredUsername,
        name: actors.name,
        summary: actors.summary,
        iconUrl: actors.iconUrl,
        headerUrl: actors.headerUrl,
        role: actors.role,
        followerCount: actors.followerCount,
        followingCount: actors.followingCount,
        postCount: actors.postCount,
        isPrivate: actors.isPrivate,
        createdAt: actors.createdAt,
        fieldsJson: actors.fieldsJson,
        alsoKnownAsJson: actors.alsoKnownAsJson,
        movedTo: actors.movedTo,
      })
      .from(actors)
      // Exclude tombstoned local actors so a deleted handle is not served as a
      // live profile (consistent with the notDeleted filter used by the actor
      // list and federation-serving queries).
      .where(and(eq(actors.apId, apId), notDeleted(actors)))
      .get()
  );
}

export function selectCachedActorProfile(db: Database, apId: string) {
  return db.select().from(actorCache).where(eq(actorCache.apId, apId)).get();
}
