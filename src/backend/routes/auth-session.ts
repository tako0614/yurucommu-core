import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { and, eq, exists, getTableColumns, sql } from "drizzle-orm";
import { actors, nowIso, sessions, type Database } from "../../db/index.ts";
import { createGuardedDatabase } from "../../db/guarded-writes.ts";
import {
  actorIdentityMatches,
  admissionGuard,
  assertActorNotReserved,
} from "../lib/account-deletion-admission.ts";
import { generateId } from "../lib/ap-ids.ts";
import { encrypt, hashSessionIdForEnv } from "../lib/crypto.ts";
import {
  AccountDeletionConflictError,
  ActorIdentityConflictError,
  isAccountDeletionWriteConflict,
  SessionRevocationError,
} from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import type { Env } from "../types.ts";
import type { HonoContext, OAuthTokens } from "./auth-helpers.ts";

const log = logger.child({ component: "auth.helpers" });

/** Session lifetime: 30 days in seconds. */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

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
