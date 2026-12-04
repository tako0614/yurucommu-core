import type { Context } from "hono";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../db/index.ts";
import { actorCache, actors } from "../../db/index.ts";
import { selectViewerPostInteractionRows } from "../lib/post-interaction-rows.ts";
import type { ActorInfo } from "../lib/actor-display-info.ts";
import type { Actor, Env, Variables } from "../types.ts";
import { actorApId, formatUsername } from "../lib/ap-ids.ts";
import { isSameActivityPubActor } from "../lib/activitypub-actor-identity.ts";

export { loadActorInfoMap, type ActorInfo } from "../lib/actor-display-info.ts";

// Hono context with our app's bindings and variables
export type AppContext = Context<
  { Bindings: Env; Variables: Variables },
  string
>;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Capped at 90 (not 100): a profile page's post ids are re-queried via
// `inArray(col, postApIds)` for like/bookmark/announce enrichment, and
// Cloudflare D1 allows at most 100 bound parameters per query. (libsql, which
// the tests run on, allows ~32k and hides this.)
export const MAX_ACTOR_POSTS_LIMIT = 90;
export const MAX_PROFILE_NAME_LENGTH = 50;
export const MAX_PROFILE_SUMMARY_LENGTH = 500;
export const MAX_PROFILE_URL_LENGTH = 2000;

// Mastodon-parity profile metadata limits. Mastodon caps profile fields at 4
// rows with bounded name/value lengths; we mirror that to keep the served
// actor document and federated Update(Person) bounded.
const MAX_PROFILE_FIELDS = 4;
const MAX_PROFILE_FIELD_NAME_LENGTH = 255;
const MAX_PROFILE_FIELD_VALUE_LENGTH = 255;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export type ProfileField = { name: string; value: string };

/**
 * Sanitize a structured profile fields payload into a bounded array of
 * { name, value } rows. Non-string / empty rows are dropped; the result is
 * capped at MAX_PROFILE_FIELDS with trimmed, length-bounded values.
 */
export function sanitizeProfileFields(input: unknown): ProfileField[] {
  if (!Array.isArray(input)) return [];
  const out: ProfileField[] = [];
  for (const row of input) {
    if (out.length >= MAX_PROFILE_FIELDS) break;
    if (!row || typeof row !== "object") continue;
    const name = (row as { name?: unknown }).name;
    const value = (row as { value?: unknown }).value;
    if (typeof name !== "string" || typeof value !== "string") continue;
    const trimmedName = name.trim().slice(0, MAX_PROFILE_FIELD_NAME_LENGTH);
    const trimmedValue = value.trim().slice(0, MAX_PROFILE_FIELD_VALUE_LENGTH);
    if (trimmedName.length === 0 && trimmedValue.length === 0) continue;
    out.push({ name: trimmedName, value: trimmedValue });
  }
  return out;
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate a profile image URL (icon / header). Accepts either an app-relative
 * upload path (`/media/<hash>.<ext>` produced by POST /api/media/upload) or an
 * absolute http(s) URL. Relative upload paths are stored verbatim and
 * absolutized against APP_URL only when serialized for federation, mirroring
 * how community icons and story attachments are handled.
 */
export function isValidProfileImageUrl(value: string): boolean {
  if (value.startsWith("/media/")) return true;
  return isValidHttpUrl(value);
}

/**
 * Format a looked-up actor into the common JSON shape used by blocked/muted/followers/following lists.
 */
export function formatActorSummary(
  apId: string,
  info: ActorInfo | undefined,
): {
  ap_id: string;
  username: string;
  preferred_username: string | null;
  name: string | null;
  icon_url: string | null;
  summary: string | null;
} {
  return {
    ap_id: apId,
    username: formatUsername(apId, info?.preferredUsername),
    preferred_username: info?.preferredUsername || null,
    name: info?.name || null,
    icon_url: info?.iconUrl || null,
    summary: info?.summary ?? null,
  };
}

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

/**
 * Require the current actor from context.  Returns the actor or a 401 Response.
 */
export function requireActor(c: AppContext): Actor | Response {
  const actor = c.get("actor");
  if (!actor) return c.json({ error: "Unauthorized" }, 401);
  return actor;
}

/**
 * Batch-load interaction status (liked, bookmarked, reposted) for the given
 * post AP IDs.  Returns empty sets when the actor is not logged in.
 */
export async function loadPostInteractions(
  db: Database,
  actorApIdVal: string | null,
  postApIds: string[],
): Promise<{
  likedIds: Set<string>;
  bookmarkedIds: Set<string>;
  repostedIds: Set<string>;
}> {
  if (!actorApIdVal || postApIds.length === 0) {
    return {
      likedIds: new Set(),
      bookmarkedIds: new Set(),
      repostedIds: new Set(),
    };
  }

  const [likeRows, bookmarkRows, announceRows] = await Promise.all([
    selectViewerPostInteractionRows(db, "like", actorApIdVal, postApIds),
    selectViewerPostInteractionRows(db, "bookmark", actorApIdVal, postApIds),
    selectViewerPostInteractionRows(db, "announce", actorApIdVal, postApIds),
  ]);

  return {
    likedIds: new Set(likeRows.map((l) => l.objectApId)),
    bookmarkedIds: new Set(bookmarkRows.map((b) => b.objectApId)),
    repostedIds: new Set(announceRows.map((a) => a.objectApId)),
  };
}
