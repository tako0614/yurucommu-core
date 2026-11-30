import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";

import {
  affectedRowCount,
  notificationPushers,
  sessions,
  type Database,
} from "../../db/index.ts";
import type { Actor, Env } from "../types.ts";
import {
  isLoopbackGatewayUrl,
  normalizeGatewayUrl,
  type JsonObject,
  type ParsedNotificationPusherDeleteRequest,
  type ParsedNotificationPusherSetRequest,
  type SocialNotificationProduct,
} from "./notification-pusher-contract.ts";
import { generateId } from "./oauth-utils.ts";

export const MAX_NOTIFICATION_PUSHERS_PER_PRODUCT = 16;
export const MAX_NOTIFICATION_PUSHERS_PER_APP = 8;
export const NOTIFICATION_PUSHER_RETENTION_DAYS = 90;
export const MAX_NOTIFICATION_PUSHER_PURGE = 50;

const DEFAULT_GATEWAY_TIMEOUT_MS = 10_000;

export type StoredPusher = {
  id: string;
  actorApId: string;
  product: string;
  kind: string;
  appId: string;
  pushkey: string;
  pushkeyHash: string;
  lang: string | null;
  dataJson: string;
  gatewayUrl: string;
};

interface NotificationPusherRegistrationCommon {
  readonly id: string;
  readonly app_id: string;
  readonly app_display_name?: string;
  readonly device_display_name?: string;
  readonly profile_tag?: string;
  readonly lang?: string;
  readonly product: SocialNotificationProduct;
  readonly scope: string | null;
  readonly registered_at: string;
  readonly last_seen_at: string;
}

export type NotificationPusherRegistrationResponse =
  | (NotificationPusherRegistrationCommon & {
      readonly kind: "http";
      readonly data: JsonObject;
      readonly gateway_url: string;
    })
  | (NotificationPusherRegistrationCommon & {
      readonly kind: "webpush";
      /** The endpoint only; the auth secret is never echoed. */
      readonly data: { readonly url: string };
    });

export function isNotificationGatewayAllowed(env: Env, value: string): boolean {
  const normalized = normalizeGatewayUrl(value);
  if (!normalized) return false;
  if (isLoopbackGatewayUrl(normalized)) {
    return isTruthy(env.YURUCOMMU_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK);
  }
  const host = new URL(normalized).hostname.toLowerCase();
  const allowed = new Set(
    (env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  return allowed.has(host);
}

/**
 * A `webpush` endpoint is any public HTTPS push service (FCM, Mozilla, Apple,
 * a relay) — the gateway host allowlist does not apply. The URL rule is the
 * gateway one (no IP literals or private/loopback names, port 443); plain
 * HTTP loopback is accepted only behind the explicit development flag.
 */
export function isWebPushEndpointAllowed(env: Env, value: string): boolean {
  const normalized = normalizeGatewayUrl(value);
  if (!normalized) return false;
  if (isLoopbackGatewayUrl(normalized)) {
    return isTruthy(env.YURUCOMMU_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK);
  }
  return new URL(normalized).protocol === "https:";
}

export function parseNotificationPushTimeoutMs(
  value: string | undefined,
): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_GATEWAY_TIMEOUT_MS;
  return Math.max(250, Math.min(30_000, Math.floor(parsed)));
}

/**
 * A `webpush` registration names a subscription (p256dh) already registered
 * to another account, without presenting that subscription's endpoint and
 * auth secret. The route answers 409.
 */
export class NotificationPusherConflictError extends Error {
  override name = "NotificationPusherConflictError";
  constructor() {
    super("This push subscription is registered to another account");
  }
}

export interface NotificationPusherRegistrationContext {
  /**
   * Stored key of the session making the request (`sessions.id`). Required
   * for `webpush`: the subscription stops receiving when that session ends.
   */
  readonly sessionKey?: string | null;
}

export async function registerNotificationPusher(
  db: Database,
  actor: Actor,
  input: ParsedNotificationPusherSetRequest,
  context: NotificationPusherRegistrationContext = {},
): Promise<NotificationPusherRegistrationResponse> {
  const now = new Date().toISOString();
  const pushkeyHash = await sha256Hex(input.pusher.pushkey);
  const webPush = input.pusher.kind === "webpush";
  const webPushAuth =
    input.pusher.kind === "webpush" ? input.pusher.data.auth : null;
  if (webPush && !context.sessionKey) {
    throw new Error("A webpush pusher must be registered from a session");
  }
  // The binding is server-owned, never supplied by a client or echoed to one.
  // Older actor-only gateway integrations without a host session stay unbound.
  const storedData: JsonObject = { ...input.storedData };
  delete storedData.session;
  if (context.sessionKey) storedData.session = context.sessionKey;

  // The device key is globally unique inside product+app. Reassigning that row
  // is one atomic upsert, so concurrent logins cannot leave duplicate owners.
  const existing = await db
    .select({
      id: notificationPushers.id,
      actorApId: notificationPushers.actorApId,
      kind: notificationPushers.kind,
      gatewayUrl: notificationPushers.gatewayUrl,
      dataJson: notificationPushers.dataJson,
    })
    .from(notificationPushers)
    .where(
      and(
        eq(notificationPushers.product, input.product),
        eq(notificationPushers.appId, input.pusher.app_id),
        eq(notificationPushers.pushkeyHash, pushkeyHash),
      ),
    )
    .get();

  const sameActor = existing?.actorApId === actor.ap_id;
  // For `webpush` the pushkey is the subscription's p256dh, which is not a
  // bearer secret the way a native device token is. Another account may take
  // the row over only by presenting the same subscription — its endpoint and
  // auth secret — which is what the same browser signing in to a different
  // account does. Anything else would let one account silence another's
  // device by registering its p256dh.
  if (
    webPush &&
    existing &&
    !sameActor &&
    !(
      existing.kind === "webpush" &&
      existing.gatewayUrl === input.gatewayUrl &&
      parseStoredPusherData(existing.dataJson).auth === webPushAuth
    )
  ) {
    throw new NotificationPusherConflictError();
  }
  if (!sameActor) {
    await enforcePusherQuota(
      db,
      actor.ap_id,
      input.product,
      input.pusher.app_id,
    );
  }
  const registrationId = sameActor ? existing.id : generateId(16);

  await db
    .insert(notificationPushers)
    .values({
      id: registrationId,
      actorApId: actor.ap_id,
      product: input.product,
      scope: input.scope,
      kind: input.pusher.kind,
      appId: input.pusher.app_id,
      pushkey: input.pusher.pushkey,
      pushkeyHash,
      appDisplayName: input.pusher.app_display_name ?? null,
      deviceDisplayName: input.pusher.device_display_name ?? null,
      profileTag: input.pusher.profile_tag ?? null,
      lang: input.pusher.lang ?? null,
      dataJson: JSON.stringify(storedData),
      gatewayUrl: input.gatewayUrl,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
    })
    .onConflictDoUpdate({
      target: [
        notificationPushers.product,
        notificationPushers.appId,
        notificationPushers.pushkeyHash,
      ],
      // The same rule inside the upsert, so a concurrent registration cannot
      // slip a different subscription under the check above.
      ...(webPush
        ? {
            setWhere: or(
              eq(notificationPushers.actorApId, actor.ap_id),
              and(
                eq(notificationPushers.kind, "webpush"),
                eq(notificationPushers.gatewayUrl, input.gatewayUrl),
                sql`CASE WHEN json_valid(${notificationPushers.dataJson}) THEN json_extract(${notificationPushers.dataJson}, '$.auth') ELSE NULL END = ${webPushAuth}`,
              ),
            ),
          }
        : {}),
      set: {
        id: registrationId,
        actorApId: actor.ap_id,
        kind: input.pusher.kind,
        pushkey: input.pusher.pushkey,
        scope: input.scope,
        appDisplayName: input.pusher.app_display_name ?? null,
        deviceDisplayName: input.pusher.device_display_name ?? null,
        profileTag: input.pusher.profile_tag ?? null,
        lang: input.pusher.lang ?? null,
        dataJson: JSON.stringify(storedData),
        gatewayUrl: input.gatewayUrl,
        ...(sameActor ? {} : { createdAt: now }),
        updatedAt: now,
        lastSeenAt: now,
      },
    });

  const row = await db
    .select()
    .from(notificationPushers)
    .where(
      and(
        eq(notificationPushers.actorApId, actor.ap_id),
        eq(notificationPushers.product, input.product),
        eq(notificationPushers.appId, input.pusher.app_id),
        eq(notificationPushers.pushkeyHash, pushkeyHash),
      ),
    )
    .get();
  if (!row) {
    if (webPush) throw new NotificationPusherConflictError();
    throw new Error("Failed to register notification pusher");
  }
  const common: NotificationPusherRegistrationCommon = {
    id: row.id,
    app_id: row.appId,
    ...(row.appDisplayName ? { app_display_name: row.appDisplayName } : {}),
    ...(row.deviceDisplayName
      ? { device_display_name: row.deviceDisplayName }
      : {}),
    ...(row.profileTag ? { profile_tag: row.profileTag } : {}),
    ...(row.lang ? { lang: row.lang } : {}),
    product: input.product,
    scope: row.scope,
    registered_at: row.createdAt,
    last_seen_at: row.lastSeenAt,
  };
  if (row.kind === "webpush") {
    return { ...common, kind: "webpush", data: { url: row.gatewayUrl } };
  }
  return {
    ...common,
    kind: "http",
    data: publicStoredPusherData(row.dataJson),
    gateway_url: row.gatewayUrl,
  };
}

/**
 * Remove the `webpush` subscriptions one session registered. Logout calls it
 * so the device stops at once; delivery independently skips and removes rows
 * whose session has ended (rotation, revocation, expiry, teardown).
 */
export async function deleteSessionWebPushers(
  db: Database,
  actorApId: string,
  sessionKey: string,
): Promise<number> {
  const deleted = await db
    .delete(notificationPushers)
    .where(
      and(
        eq(notificationPushers.actorApId, actorApId),
        eq(notificationPushers.kind, "webpush"),
        sql`CASE WHEN json_valid(${notificationPushers.dataJson}) THEN json_extract(${notificationPushers.dataJson}, '$.session') ELSE NULL END = ${sessionKey}`,
      ),
    );
  return affectedRowCount(deleted);
}

export async function deleteNotificationPusher(
  db: Database,
  actor: Actor,
  input: ParsedNotificationPusherDeleteRequest,
): Promise<void> {
  const hash = await sha256Hex(input.pushkey);
  await db
    .delete(notificationPushers)
    .where(
      and(
        eq(notificationPushers.actorApId, actor.ap_id),
        eq(notificationPushers.product, input.product),
        eq(notificationPushers.appId, input.appId),
        eq(notificationPushers.pushkeyHash, hash),
        eq(notificationPushers.pushkey, input.pushkey),
        input.scope === null
          ? undefined
          : eq(notificationPushers.scope, input.scope),
      ),
    );
}

/** Delete only while the observed owner, route, and session binding match. */
export async function deletePusherRow(
  db: Database,
  row: StoredPusher,
): Promise<void> {
  await db
    .delete(notificationPushers)
    .where(
      and(
        eq(notificationPushers.id, row.id),
        eq(notificationPushers.actorApId, row.actorApId),
        eq(notificationPushers.product, row.product),
        eq(notificationPushers.pushkeyHash, row.pushkeyHash),
        eq(notificationPushers.pushkey, row.pushkey),
        eq(notificationPushers.dataJson, row.dataJson),
        eq(notificationPushers.kind, row.kind),
        eq(notificationPushers.gatewayUrl, row.gatewayUrl),
      ),
    );
}

async function enforcePusherQuota(
  db: Database,
  actorApId: string,
  product: SocialNotificationProduct,
  appId: string,
): Promise<void> {
  const [sameApp, sameProduct] = await Promise.all([
    db
      .select({ id: notificationPushers.id })
      .from(notificationPushers)
      .where(
        and(
          eq(notificationPushers.actorApId, actorApId),
          eq(notificationPushers.product, product),
          eq(notificationPushers.appId, appId),
        ),
      )
      .orderBy(asc(notificationPushers.createdAt)),
    db
      .select({ id: notificationPushers.id })
      .from(notificationPushers)
      .where(
        and(
          eq(notificationPushers.actorApId, actorApId),
          eq(notificationPushers.product, product),
        ),
      )
      .orderBy(asc(notificationPushers.createdAt)),
  ]);
  const evict = new Set<string>();
  for (const row of sameApp.slice(
    0,
    Math.max(0, sameApp.length + 1 - MAX_NOTIFICATION_PUSHERS_PER_APP),
  )) {
    evict.add(row.id);
  }
  const remainingProduct = sameProduct.filter((row) => !evict.has(row.id));
  for (const row of remainingProduct.slice(
    0,
    Math.max(
      0,
      remainingProduct.length + 1 - MAX_NOTIFICATION_PUSHERS_PER_PRODUCT,
    ),
  )) {
    evict.add(row.id);
  }
  if (evict.size > 0) {
    await db
      .delete(notificationPushers)
      .where(inArray(notificationPushers.id, [...evict]));
  }
}

/** Remove at most one bounded batch of pushers idle past the retention window. */
export async function purgeExpiredNotificationPushers(
  db: Database,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(
    now.getTime() - NOTIFICATION_PUSHER_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  const stale = await db
    .select({ id: notificationPushers.id })
    .from(notificationPushers)
    .where(lte(notificationPushers.lastSeenAt, cutoff))
    .orderBy(asc(notificationPushers.lastSeenAt), asc(notificationPushers.id))
    .limit(MAX_NOTIFICATION_PUSHER_PURGE);
  if (stale.length === 0) return 0;
  const deleted = await db.delete(notificationPushers).where(
    and(
      inArray(
        notificationPushers.id,
        stale.map((row) => row.id),
      ),
      lte(notificationPushers.lastSeenAt, cutoff),
    ),
  );
  return affectedRowCount(deleted);
}

/**
 * The session a pusher row is bound to (`data_json.session`, the session's
 * stored key) still exists for the same member and has not expired. A row
 * without a binding is treated as ended. Web Push always requires this check;
 * the gateway path calls it only for bound rows, preserving legacy HTTP rows.
 */
export async function pusherSessionIsLive(
  db: Database,
  actorApId: string,
  stored: JsonObject,
): Promise<boolean> {
  const sessionKey = typeof stored.session === "string" ? stored.session : "";
  if (!sessionKey) return false;
  const session = await db
    .select({ expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(and(eq(sessions.id, sessionKey), eq(sessions.memberId, actorApId)))
    .get();
  if (!session) return false;
  const expiresMs = Date.parse(session.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}

export function parseStoredPusherData(value: string): JsonObject {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : {};
  } catch {
    return {};
  }
}

export function publicStoredPusherData(value: string): JsonObject {
  const data = parseStoredPusherData(value);
  delete data.session;
  return data;
}

function isTruthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
