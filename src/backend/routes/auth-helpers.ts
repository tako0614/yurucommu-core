import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Env, Variables } from "../types.ts";
import { actorApId, generateId } from "../lib/ap-ids.ts";
import { generateKeyPair } from "../lib/ap-signing.ts";
import { encrypt, hashSessionIdForEnv } from "../lib/crypto.ts";
import { getClientCredentials } from "../lib/oauth-providers.ts";
import type { Database } from "../../db/index.ts";
import {
  and,
  count,
  eq,
  exists,
  getTableColumns,
  isNotNull,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import {
  activities,
  actors,
  notDeleted,
  nowIso,
  runBatch,
  sessions,
} from "../../db/index.ts";
import {
  isRecord,
  isUniqueConstraintError,
  parseJsonObject,
  parseNonEmptyString,
} from "../lib/parse-helpers.ts";
import { createGuardedDatabase } from "../../db/guarded-writes.ts";
import {
  admissionGuard,
  actorNotReservedSql,
  assertActorNotReserved,
} from "../lib/account-deletion-admission.ts";
import {
  isValidProfileImageUrl,
  MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILE_URL_LENGTH,
} from "./actors-helpers.ts";
import { logger } from "../lib/logger.ts";
import {
  OwnerClaimConflictError,
  ActorIdentityConflictError,
  OwnerStateConflictError,
  SessionRevocationError,
  AccountDeletionConflictError,
  isAccountDeletionWriteConflict,
} from "../lib/errors.ts";
import { activityDeleteCascadeStatements } from "../lib/activity-delete-cascade.ts";
import {
  takosumiGrantIsAppOwner,
  type VerifiedTakosumiAppGrant,
} from "../lib/oidc-id-token.ts";

export type { VerifiedTakosumiAppGrant } from "../lib/oidc-id-token.ts";

/**
 * Bound + validate an OAuth/OIDC provider's `name` / `picture` before they are
 * written to the local `actors` row. The provider is the operator's trust anchor
 * but is still attacker-influenceable (a malicious / compromised / multi-tenant
 * issuer), and these values are served verbatim in the actor document and
 * federated out in Update(Person). Every OTHER write path to actors.name/iconUrl
 * is capped + validated (POST /accounts, PUT /me); this is the one path that
 * escaped them. Mirror the PUT /me bounds: name slice 50, icon must pass
 * isValidProfileImageUrl + the URL length cap.
 */
function sanitizeOAuthProfile(userInfo: { name?: string; picture?: string }): {
  name: string;
  iconUrl: string | null;
} {
  const name =
    typeof userInfo.name === "string"
      ? userInfo.name.trim().slice(0, MAX_PROFILE_NAME_LENGTH)
      : "";
  const picture =
    typeof userInfo.picture === "string" ? userInfo.picture.trim() : "";
  const iconUrl =
    picture.length > 0 &&
    picture.length <= MAX_PROFILE_URL_LENGTH &&
    isValidProfileImageUrl(picture)
      ? picture
      : null;
  return { name, iconUrl };
}

const log = logger.child({ component: "auth.helpers" });

function isExplicitlyEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(
    (value ?? "").trim().toLowerCase(),
  );
}

/**
 * OAuth identities are persisted as `<provider>:<subject>`, while an operator
 * may only know the issuer's bare subject when configuring the first login.
 * Accept either spelling without broadening the match to another subject.
 */
function configuredSubjectMatches(
  configuredSubject: string,
  providerUserId: string,
): boolean {
  if (configuredSubject === providerUserId) return true;
  const namespaceSeparator = providerUserId.indexOf(":");
  return (
    namespaceSeparator >= 0 &&
    configuredSubject === providerUserId.slice(namespaceSeparator + 1)
  );
}

// Upper bound for the OAuth token-exchange / userinfo fetches so a hung provider
// can't stall the login request (the self-host runtime has no wall-clock cap).
export const OAUTH_FETCH_TIMEOUT_MS = 10_000;

/** Classify HTTP status into a coarse error kind safe to log. */
function classifyOAuthErrorKind(status: number): string {
  if (status === 400) return "invalid_request";
  if (status === 401) return "invalid_client";
  if (status === 403) return "forbidden";
  if (status === 404) return "endpoint_not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "upstream_error";
  return "client_error";
}

/** Session lifetime: 30 days in seconds. */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export type OAuthTokens = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  // OIDC ID Token (a signed JWT). For an OIDC provider (Takosumi Accounts) this
  // is the primary identity assertion and carries `name`/`email`/`sub` that the
  // minimal userinfo endpoint may omit; the callback verifies + reads it.
  id_token?: string;
};

export type HonoContext = Context<{ Bindings: Env; Variables: Variables }>;

export { parseJsonObject, parseNonEmptyString };

export function formatAccountResponse(a: {
  apId: string;
  preferredUsername: string;
  name: string | null;
  iconUrl: string | null;
}): {
  ap_id: string;
  preferred_username: string;
  name: string | null;
  icon_url: string | null;
} {
  return {
    ap_id: a.apId,
    preferred_username: a.preferredUsername,
    name: a.name,
    icon_url: a.iconUrl,
  };
}

/**
 * Delete a session row by its raw (cookie) id. The raw id is hashed before
 * the lookup because the stored key is `sha256:<salt:rawId>`, never the raw id.
 * An already-absent row is successfully revoked. Hashing/storage failures
 * reject so logout and rotation stop before clearing or replacing the cookie.
 */
export async function deleteSessionSafely(
  db: Database,
  env: Env,
  rawSessionId: string,
  context: string,
): Promise<void> {
  try {
    const sessionKey = await hashSessionIdForEnv(env, rawSessionId);
    await db.delete(sessions).where(eq(sessions.id, sessionKey));
  } catch (error) {
    if (isAccountDeletionWriteConflict(error))
      throw new AccountDeletionConflictError();
    log.warn("Failed to delete session", {
      event: "auth.session.delete_failed",
      context,
    });
    // Neither credential-bearing query diagnostics nor the raw id belong in
    // the public error. A failed/indeterminate write is never a success ACK.
    throw new SessionRevocationError();
  }
}

/**
 * Invalidates any existing session, creates a fresh one, and sets the cookie.
 * Centralises session-rotation logic used by both password and OAuth login.
 */
export async function rotateSession(
  c: HonoContext,
  memberApId: string,
  provider: string | null,
  tokens: OAuthTokens | null,
  encryptionKey: string | undefined,
  rotationContext: string,
  options: {
    setCookie?: boolean;
    expectedActor?: { publicKeyPem: string; takosUserId: string | null };
    expectedSourceActor?: {
      apId: string;
      publicKeyPem: string;
      takosUserId: string | null;
    };
  } = {},
): Promise<string> {
  let db = c.get("db");
  if (c.env.singleOwner === true && !options.expectedActor) {
    throw new ActorIdentityConflictError();
  }

  const expected =
    options.expectedActor ??
    (await db
      .select({
        publicKeyPem: actors.publicKeyPem,
        takosUserId: actors.takosUserId,
      })
      .from(actors)
      .where(eq(actors.apId, memberApId))
      .get());
  if (!expected) throw new ActorIdentityConflictError();
  await assertActorNotReserved(db, memberApId);
  const identity = and(
    exists(
      db
        .select({ apId: actors.apId })
        .from(actors)
        .where(actorIdentityMatches(memberApId, expected)),
    ),
    options.expectedSourceActor
      ? exists(
          db
            .select({ apId: actors.apId })
            .from(actors)
            .where(
              actorIdentityMatches(
                options.expectedSourceActor.apId,
                options.expectedSourceActor,
              ),
            ),
        )
      : undefined,
  )!;
  const rotationDb = db;
  db = createGuardedDatabase(rotationDb, () =>
    admissionGuard(
      rotationDb,
      identity,
      () => new ActorIdentityConflictError(),
    ),
  );

  // Invalidate existing session
  const existingSessionId = getCookie(c, "session");
  if (existingSessionId) {
    await deleteSessionSafely(db, c.env, existingSessionId, rotationContext);
    deleteCookie(c, "session");
  }

  // Create new session with encrypted tokens.
  //
  // SECURITY: the raw session id is a bearer credential and only ever lives in
  // the client cookie. We persist SHA-256(salt:rawId) as the row key so a
  // read-only leak of the sessions table cannot be replayed. `accessToken`
  // mirrors the same hashed key (it was a duplicate of the lookup id).
  const sessionId = generateId();
  const sessionKey = await hashSessionIdForEnv(c.env, sessionId);
  const expiresAt = new Date(
    Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
  ).toISOString();

  const session = {
    id: sessionKey,
    memberId: memberApId,
    accessToken: sessionKey,
    expiresAt,
    provider,
    providerAccessToken: tokens?.access_token
      ? await encrypt(tokens.access_token, encryptionKey)
      : null,
    providerRefreshToken: tokens?.refresh_token
      ? await encrypt(tokens.refresh_token, encryptionKey)
      : null,
    providerTokenExpiresAt: tokens?.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
      : null,
  };
  if (c.env.singleOwner === true) {
    const time = nowIso();
    const row: Record<keyof typeof sessions.$inferSelect, unknown> = {
      ...session,
      refreshToken: null,
      createdAt: time,
    };
    const values = Object.keys(getTableColumns(sessions)).map(
      (key) => sql`${row[key as keyof typeof row]}`,
    );
    const unchanged = and(
      exists(
        db
          .select({ apId: actors.apId })
          .from(actors)
          .where(actorIdentityMatches(memberApId, options.expectedActor!)),
      ),
      options.expectedSourceActor
        ? exists(
            db
              .select({ apId: actors.apId })
              .from(actors)
              .where(
                actorIdentityMatches(
                  options.expectedSourceActor.apId,
                  options.expectedSourceActor,
                ),
              ),
          )
        : undefined,
    );
    const inserted = await db
      .insert(sessions)
      .select(sql`select ${sql.join(values, sql`, `)} where ${unchanged}`)
      .returning({ id: sessions.id })
      .get();
    if (!inserted) throw new ActorIdentityConflictError();
  } else {
    await db.insert(sessions).values(session);
  }

  // Set cookie. The cookie carries the RAW session id (the only place it
  // exists); the DB stores only its salted hash. SameSite=Strict to reduce
  // CSRF / cross-site leakage surface. Secure unless the instance is explicitly
  // served over plain http:// — a hardcoded Secure made an http self-host
  // un-loginnable (the browser never sends a Secure cookie over http), so honour
  // the operator's APP_URL protocol while defaulting to Secure for https/unknown.
  if (options.setCookie !== false) {
    setCookie(c, "session", sessionId, {
      httpOnly: true,
      secure: !(c.env.APP_URL ?? "").startsWith("http://"),
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
  }

  return sessionId;
}

export function actorEndpoints(apId: string) {
  return {
    inbox: `${apId}/inbox`,
    outbox: `${apId}/outbox`,
    followersUrl: `${apId}/followers`,
    followingUrl: `${apId}/following`,
  };
}

/** Resolves a unique username by appending a counter on collision. */
export async function resolveUniqueUsername(
  db: Database,
  baseUrl: string,
  baseUsername: string,
): Promise<string> {
  let username = baseUsername;
  let counter = 1;
  // Exclude tombstoned rows from the collision probe: a deleted account's row
  // lingers (renamed handle, `deletedAt` set) only until the reaper drains it,
  // and createActor revives that row on re-registration. Treating a tombstone
  // as a live collision would needlessly force a freed handle onto a suffixed
  // alias until the reaper runs (#9).
  while (
    await db
      .select({ apId: actors.apId })
      .from(actors)
      .where(
        and(eq(actors.apId, actorApId(baseUrl, username)), notDeleted(actors)),
      )
      .get()
  ) {
    username = `${baseUsername}${counter}`;
    counter++;
  }
  return username;
}

export async function createActor(
  db: Database,
  env: Env,
  opts: {
    username: string;
    name: string;
    iconUrl?: string | null;
    takosUserId: string;
    role: string;
    ownerActorApId?: string | null;
  },
) {
  const apId = actorApId(env.APP_URL, opts.username);
  const { publicKeyPem, privateKeyPem } = await generateKeyPair();

  // `apId` is deterministic from the username and is the PRIMARY KEY, so
  // re-registering a freed handle resolves to the SAME apId that a tombstone
  // row may still hold (account deletion renames `preferredUsername` to a
  // sentinel and sets `deletedAt`, but keeps `apId` for the federation Delete
  // signer). A plain insert would PK-collide while that tombstone lingers, so
  // we first REVIVE any tombstone on this apId: clear `deletedAt`, restore the
  // requested handle, and rotate to fresh signing keys + identity so no
  // scrubbed data or stale key material from the deleted account survives the
  // re-registration (#9). Only a tombstoned (deletedAt IS NOT NULL) row is ever
  // revived; a LIVE collision is impossible here because every caller probes
  // for a live collision (notDeleted) before reaching createActor.
  const tombstone = await db
    .select({
      apId: actors.apId,
      publicKeyPem: actors.publicKeyPem,
      takosUserId: actors.takosUserId,
    })
    .from(actors)
    .where(and(eq(actors.apId, apId), isNotNull(actors.deletedAt)))
    .get();

  await assertActorNotReserved(db, apId);
  if (opts.ownerActorApId)
    await assertActorNotReserved(db, opts.ownerActorApId);

  if (tombstone) {
    // Cleanup and revival share an aborting assertion for the observed old
    // incarnation. A losing revival cannot cancel the winner's Delete ledger.
    const guard = and(
      env.singleOwner === true && opts.role === "owner"
        ? noLiveOwner(db)
        : undefined,
      actorNotReservedSql(apId),
      exists(
        db
          .select({ apId: actors.apId })
          .from(actors)
          .where(
            and(
              eq(actors.apId, apId),
              eq(actors.publicKeyPem, tombstone.publicKeyPem),
              tombstone.takosUserId === null
                ? isNull(actors.takosUserId)
                : eq(actors.takosUserId, tombstone.takosUserId),
              isNotNull(actors.deletedAt),
            ),
          ),
      ),
    )!;
    const revivalDb = db;
    const guarded = createGuardedDatabase(revivalDb, () =>
      admissionGuard(revivalDb, guard, () => new OwnerClaimConflictError()),
    );
    await runBatch(guarded, [
      ...activityDeleteCascadeStatements(
        guarded,
        and(eq(activities.actorApId, apId), eq(activities.type, "Delete"))!,
      ),
      guarded.delete(sessions).where(eq(sessions.memberId, apId)),
      guarded
        .update(actors)
        .set({
          type: "Person",
          preferredUsername: opts.username,
          name: opts.name,
          summary: null,
          iconUrl: opts.iconUrl ?? null,
          headerUrl: null,
          ...actorEndpoints(apId),
          publicKeyPem,
          privateKeyPem,
          takosUserId: opts.takosUserId,
          followerCount: 0,
          followingCount: 0,
          postCount: 0,
          isPrivate: 0,
          role: opts.role,
          fieldsJson: "[]",
          alsoKnownAsJson: "[]",
          movedTo: null,
          ownerActorApId: opts.ownerActorApId ?? null,
          deletedAt: null,
        })
        .where(eq(actors.apId, apId)),
    ]);
    const revived = await db
      .select()
      .from(actors)
      .where(
        and(
          eq(actors.apId, apId),
          eq(actors.publicKeyPem, publicKeyPem),
          eq(actors.takosUserId, opts.takosUserId),
          notDeleted(actors),
        ),
      )
      .get();
    if (!revived) throw new OwnerClaimConflictError();
    return revived;
  }

  if (env.singleOwner === true && opts.role === "owner") {
    // Drizzle INSERT SELECT requires every column in schema order, including
    // defaults. One statement checks and writes under SQLite/D1 serialization;
    // no isolate lock, transaction round-trip, schema constraint or data repair.
    const time = nowIso();
    const row: Record<keyof typeof actors.$inferSelect, unknown> = {
      apId,
      type: "Person",
      preferredUsername: opts.username,
      name: opts.name,
      summary: null,
      iconUrl: opts.iconUrl ?? null,
      headerUrl: null,
      ...actorEndpoints(apId),
      publicKeyPem,
      privateKeyPem,
      takosUserId: opts.takosUserId,
      followerCount: 0,
      followingCount: 0,
      postCount: 0,
      isPrivate: 0,
      role: opts.role,
      fieldsJson: "[]",
      alsoKnownAsJson: "[]",
      movedTo: null,
      createdAt: time,
      updatedAt: time,
      deletedAt: null,
      ownerActorApId: opts.ownerActorApId ?? null,
    };
    const values = Object.keys(getTableColumns(actors)).map(
      (key) => sql`${row[key as keyof typeof row]}`,
    );
    const claimed = await db
      .insert(actors)
      .select(sql`select ${sql.join(values, sql`, `)} where ${noLiveOwner(db)}`)
      .returning()
      .get();
    if (!claimed) throw new OwnerClaimConflictError();
    return claimed;
  }

  return await db
    .insert(actors)
    .values({
      apId,
      type: "Person",
      preferredUsername: opts.username,
      name: opts.name,
      iconUrl: opts.iconUrl ?? null,
      ...actorEndpoints(apId),
      publicKeyPem,
      privateKeyPem,
      takosUserId: opts.takosUserId,
      role: opts.role,
      ownerActorApId: opts.ownerActorApId ?? null,
    })
    .returning()
    .get();
}

function noLiveOwner(db: Database) {
  return notExists(
    db
      .select({ apId: actors.apId })
      .from(actors)
      .where(and(eq(actors.role, "owner"), notDeleted(actors))),
  );
}

function actorIdentityMatches(
  apId: string,
  expected: { publicKeyPem: string; takosUserId: string | null },
) {
  return and(
    eq(actors.apId, apId),
    eq(actors.publicKeyPem, expected.publicKeyPem),
    expected.takosUserId === null
      ? isNull(actors.takosUserId)
      : eq(actors.takosUserId, expected.takosUserId),
    notDeleted(actors),
    actorNotReservedSql(apId),
  );
}

/** Drizzle wraps the driver's constraint in a query error with a cause. */
function isActorUniqueConflict(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 5; depth++) {
    if (isUniqueConstraintError(cause)) return true;
    if (typeof cause !== "object" || cause === null || !("cause" in cause))
      return false;
    cause = cause.cause;
  }
  return false;
}

/** A verified instance password resolves one owner, never an arbitrary legacy row. */
export async function getPasswordOwner(db: Database, env: Env) {
  if (env.singleOwner !== true) {
    const existing = await db
      .select()
      .from(actors)
      .where(and(eq(actors.role, "owner"), notDeleted(actors)))
      .get();
    if (existing) {
      await assertActorNotReserved(db, existing.apId);
      return existing;
    }
    return createActor(db, env, {
      username: "tako",
      name: "tako",
      takosUserId: "password:owner",
      role: "owner",
    });
  }
  const readOwner = async () => {
    const rows = await db
      .select()
      .from(actors)
      .where(and(eq(actors.role, "owner"), notDeleted(actors)))
      .limit(env.singleOwner === true ? 2 : 1)
      .all();
    if (env.singleOwner === true && rows.length > 1)
      throw new OwnerStateConflictError();
    return rows[0];
  };
  const existing = await readOwner();
  if (existing) {
    await assertActorNotReserved(db, existing.apId);
    return existing;
  }
  try {
    const username = await resolveUniqueUsername(db, env.APP_URL, "tako");
    return await createActor(db, env, {
      username,
      name: "tako",
      takosUserId: "password:owner",
      role: "owner",
    });
  } catch (error) {
    if (
      !(error instanceof OwnerClaimConflictError) &&
      !isActorUniqueConflict(error)
    )
      throw error;
    const winner = await readOwner();
    if (!winner) throw error;
    return winner;
  }
}

export async function createActorFromOAuth(
  db: Database,
  env: Env,
  userInfo: {
    id: string;
    name: string;
    email?: string;
    picture?: string;
    username?: string;
  },
  providerUserId: string,
  verifiedTakosumiGrant?: VerifiedTakosumiAppGrant,
) {
  const baseUsername =
    userInfo.username ||
    userInfo.name.toLowerCase().replace(/[^a-z0-9]/g, "") ||
    "user";
  const username = await resolveUniqueUsername(db, env.APP_URL, baseUsername);
  const result = await db
    .select({ count: count() })
    .from(actors)
    .where(
      env.singleOwner === true
        ? and(eq(actors.role, "owner"), notDeleted(actors))
        : undefined,
    )
    .get();
  const actorCount = result?.count ?? 0;

  // Owner-slot protection. yurucommu is single-tenant: the FIRST actor becomes
  // `owner` and controls the instance. Without a pin, whoever completes the OAuth
  // flow first wins that slot — on an OIDC-seeded Capsule a third party who can
  // obtain a valid token for the materialized client could race the operator.
  // When `OIDC_OWNER_SUB` (the operator's pinned Takosumi subject) is configured,
  // ONLY that subject may take the owner slot; any other first-login is REFUSED
  // (not downgraded to member — that would consume the owner slot and lock the
  // real operator out forever). An unpinned bootstrap must be explicitly enabled
  // because otherwise any valid issuer subject could win this authority race.
  if (actorCount === 0) {
    const ownerSub =
      parseNonEmptyString(env.OIDC_OWNER_SUB) ??
      parseNonEmptyString(env.TAKOSUMI_ACCOUNTS_OWNER_SUB);
    // Only a Takosumi Accounts subject can carry a Takosumi app grant. The
    // grant is the signed `takosumi` claim: `app_role === "owner"`, or (compat,
    // no app_role) the legacy Workspace owner role.
    const verifiedTakosumiOwner =
      providerUserId.startsWith("takos:") &&
      takosumiGrantIsAppOwner(verifiedTakosumiGrant);
    if (ownerSub) {
      if (!configuredSubjectMatches(ownerSub, providerUserId)) {
        log.warn(
          "refused OAuth owner creation: subject does not match OIDC_OWNER_SUB pin",
        );
        return null;
      }
    } else if (
      !verifiedTakosumiOwner &&
      !isExplicitlyEnabled(env.ALLOW_UNPINNED_OWNER_CLAIM)
    ) {
      log.warn(
        "refused OAuth owner creation: no owner subject pin, verified " +
          "Takosumi app owner grant, or explicit " +
          "ALLOW_UNPINNED_OWNER_CLAIM bootstrap opt-in is configured",
        {
          event: "auth.oauth.owner_bootstrap_refused",
          takosumiGrant: verifiedTakosumiGrant ? "present_not_owner" : "absent",
        },
      );
      return null;
    } else if (!verifiedTakosumiOwner) {
      log.warn(
        "explicit unpinned OAuth bootstrap is taking the owner slot; " +
          "pin OIDC_OWNER_SUB and clear ALLOW_UNPINNED_OWNER_CLAIM after login",
      );
    }
  }

  // Member auto-provisioning is CLOSED by default on this single-user instance
  // (nodeinfo advertises openRegistrations:false / singleUser:true). Once the
  // owner exists, a brand-new external subject must NOT be able to self-provision
  // a member account + session just by completing the issuer's OAuth flow — on a
  // shared issuer (Google / X / a multi-tenant Takosumi Accounts) that would let
  // the entire issuer population log into someone else's private instance and
  // post/DM/federate under the operator's domain. Allow a non-first create ONLY
  // for the pinned owner subject (defensive re-bind) or an explicitly allowlisted
  // subject. Owner re-login never reaches here (resolved by takosUserId first),
  // and out-of-band sub-accounts use POST /accounts (takosUserId "local:<name>").
  if (actorCount > 0) {
    const ownerSub =
      parseNonEmptyString(env.OIDC_OWNER_SUB) ??
      parseNonEmptyString(env.TAKOSUMI_ACCOUNTS_OWNER_SUB);
    const allowed = new Set(
      (parseNonEmptyString(env.OIDC_ALLOWED_SUBS) ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const matchesOwner =
      ownerSub != null && configuredSubjectMatches(ownerSub, providerUserId);
    if (!matchesOwner && !allowed.has(providerUserId)) {
      log.warn(
        "refused OAuth member auto-provisioning: registration is closed " +
          "(subject not the owner pin and not in OIDC_ALLOWED_SUBS)",
      );
      return null;
    }
  }

  const { name, iconUrl } = sanitizeOAuthProfile(userInfo);
  return await createActor(db, env, {
    username,
    name,
    iconUrl: iconUrl ?? undefined,
    takosUserId: providerUserId,
    role: actorCount === 0 ? "owner" : "member",
  });
}

export function lockoutErrorResponse(retryAfterSeconds: number): {
  error: string;
  retry_after: number;
} {
  return {
    error: "Too many failed login attempts. Please try again later.",
    retry_after: retryAfterSeconds,
  };
}

/** Exchange an OAuth authorization code for tokens. Returns null on failure. */
export async function exchangeOAuthToken(
  providerId: string,
  code: string,
  codeVerifier: string | undefined,
  env: Env,
  provider: { tokenUrl: string; supportsPkce: boolean },
): Promise<OAuthTokens | null> {
  const { clientId, clientSecret } = getClientCredentials(env, providerId);
  const redirectUri = `${env.APP_URL}/api/auth/callback/${providerId}`;

  const tokenBody: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
  };
  // A PUBLIC client (Takosumi's auto-materialized OIDC client: auth method
  // "none", no secret) authenticates with PKCE alone — sending an empty
  // client_secret would be rejected as malformed client auth. Only include it
  // for a confidential client (secret configured).
  if (clientSecret) {
    tokenBody.client_secret = clientSecret;
  }

  if (provider.supportsPkce && codeVerifier) {
    tokenBody.code_verifier = codeVerifier;
  }

  const tokenHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  if (providerId === "x") {
    tokenHeaders["Authorization"] = `Basic ${btoa(
      `${clientId}:${clientSecret}`,
    )}`;
    delete tokenBody.client_secret;
  }

  const tokenUrl = provider.tokenUrl;
  const requestInit: RequestInit = {
    method: "POST",
    headers: tokenHeaders,
    body: new URLSearchParams(tokenBody),
  };

  // Bound the upstream token exchange (and its body read) so a hung or
  // trickling provider can't stall the login request forever — the self-host
  // runtime has no wall-clock cap. Mirrors fetchJwks' AbortController pattern;
  // the timer stays armed through res.json() so a slow body also aborts.
  const controller = new AbortController();
  const startedAt = performance.now();
  const timer = setTimeout(() => controller.abort(), OAUTH_FETCH_TIMEOUT_MS);
  let phase: "request" | "response-body" = "request";
  try {
    const res = await fetch(tokenUrl, {
      ...requestInit,
      signal: controller.signal,
    });

    if (!res.ok) {
      // Upstream responses can echo credentials in the body or status text.
      // Record only the numeric status and locally determined diagnostics.
      log.error("Token exchange failed", {
        event: "auth.oauth.token_exchange_failed",
        provider: providerId,
        phase: "response-status",
        elapsed_ms: Math.round(performance.now() - startedAt),
        status: res.status,
        error_kind: classifyOAuthErrorKind(res.status),
      });
      return null;
    }

    phase = "response-body";
    const tokens: unknown = await res.json();
    if (!isRecord(tokens) || !parseNonEmptyString(tokens.access_token)) {
      log.error("Token exchange returned no usable access token", {
        event: "auth.oauth.token_exchange_failed",
        provider: providerId,
        phase,
        elapsed_ms: Math.round(performance.now() - startedAt),
        error_kind: "invalid_token_response",
      });
      return null;
    }
    return tokens as OAuthTokens;
  } catch {
    log.error("Token exchange did not return a usable response", {
      event: "auth.oauth.token_exchange_failed",
      provider: providerId,
      phase,
      elapsed_ms: Math.round(performance.now() - startedAt),
      error_kind: controller.signal.aborted
        ? "timeout"
        : "upstream_response_error",
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Look up an existing actor by provider user ID, or create a new one. */
export async function findOrCreateOAuthActor(
  db: Database,
  env: Env,
  providerId: string,
  userInfo: {
    id: string;
    name: string;
    email?: string;
    picture?: string;
    username?: string;
  },
  verifiedTakosumiGrant?: VerifiedTakosumiAppGrant,
) {
  // Namespace EVERY provider's subject by its provider id (`takos:<sub>`,
  // `google:<id>`, `x:<id>`). Previously the `takos` subject was stored verbatim
  // — the only un-namespaced source — so a trusted-but-misconfigured/compromised
  // issuer that emitted sub="password:owner" or "local:tako" would resolve the
  // get-or-create (keyed solely on takosUserId) to the reserved, higher-privileged
  // password-owner / local sub-account row instead of provisioning a fresh actor,
  // bypassing the owner-pin guard (which only runs on the CREATE path). Prefixing
  // it confines the takos subject space so it can never overlap the reserved
  // password:/local:/google:/x: keys. (Migration 0016 prefixes existing rows.)
  const providerUserId = `${providerId}:${userInfo.id}`;

  let actorData = await db
    .select()
    .from(actors)
    .where(eq(actors.takosUserId, providerUserId))
    .get();

  if (!actorData) {
    // createActorFromOAuth returns null when the owner-slot pin refuses this
    // subject; normalize to undefined so the caller's `if (!actorData)` guard
    // (-> actor_creation_failed) covers both the refusal and a missing row.
    try {
      actorData =
        (await createActorFromOAuth(
          db,
          env,
          userInfo,
          providerUserId,
          verifiedTakosumiGrant,
        )) ?? undefined;
    } catch (e) {
      // Lost a concurrent first-login race for the same subject: the UNIQUE on
      // takosUserId fired because the other request already created the actor.
      // Re-resolve the winner's row instead of 500ing the loser (idempotent
      // get-or-create). Re-throw anything that isn't the unique conflict.
      if (!(e instanceof OwnerClaimConflictError) && !isActorUniqueConflict(e))
        throw e;
      actorData = await db
        .select()
        .from(actors)
        .where(and(eq(actors.takosUserId, providerUserId), notDeleted(actors)))
        .get();
    }
  } else {
    await assertActorNotReserved(db, actorData.apId);
    const { name, iconUrl } = sanitizeOAuthProfile(userInfo);
    actorData = await db
      .update(actors)
      .set({
        name,
        ...(iconUrl ? { iconUrl } : {}),
      })
      .where(actorIdentityMatches(actorData.apId, actorData))
      .returning()
      .get();
    return actorData;
  }

  return actorData;
}
