import { Hono, type Context, type Next } from "hono";
import { MOBILE_PUSH_REGISTRATION_PATH } from "./lib/mobile-contract.ts";
import { NOTIFICATION_PUSHER_REGISTRATION_PATH } from "./lib/notification-pusher-contract.ts";
import type { Env, EnvVars, Variables } from "./types.ts";
import { extractActorFromSession } from "./lib/session-actor.ts";
import { admitSessionRequest } from "./lib/account-deletion-admission.ts";
import { isBackendPath } from "./lib/backend-paths.ts";
import {
  resolveRuntimeLane,
  wrapRuntimeBindings,
  wrapRuntimeMessageBatch,
  type PortableWorkerBindings,
} from "./runtime/lane.ts";
import {
  configuredAppUrl,
  establishRequestPublicOrigin,
  withRequiredBackgroundPublicOrigin,
} from "./runtime/public-origin.ts";
import type { EdgeQueueBatch } from "./runtime/edge-facades.ts";
import {
  getMobileOidcAudience,
  getOidcClientCredentials,
  getOidcIssuerUrl,
} from "./lib/oauth-providers.ts";

import authRoutes from "./routes/auth.ts";
import actorsRoutes from "./routes/actors.ts";
import followRoutes from "./routes/follow.ts";
import timelineRoutes from "./routes/timeline.ts";
import postsRoutes from "./routes/posts.ts";
import notesRoutes from "./routes/notes.ts";
import notificationsRoutes from "./routes/notifications.ts";
import storiesRoutes from "./routes/stories.ts";
import searchRoutes from "./routes/search.ts";
import communitiesRoutes from "./routes/communities.ts";
import dmRoutes from "./routes/dm.ts";
import mediaRoutes from "./routes/media.ts";
import activitypubRoutes from "./routes/activitypub.ts";
import takosToolsRoutes from "./routes/takos-tools.ts";
import recommendationsRoutes from "./routes/recommendations.ts";
import { moderationRoutes } from "./routes/moderation.ts";
import { appsApiRoutes, appsServeRoutes } from "./routes/apps.ts";
import mobileRoutes from "./routes/mobile.ts";
import notificationPusherRoutes from "./routes/notification-pushers.ts";
import rtcRoutes from "./routes/rtc/index.ts";
import realtimeRoutes from "./routes/realtime/index.ts";
import { sweepRealtimeNotifications } from "./runtime/realtime-hub.ts";

import { rateLimit, RateLimitConfigs } from "./middleware/rate-limit.ts";
import { csrfProtection } from "./middleware/csrf.ts";
import { createErrorMiddleware } from "./middleware/error-handler.ts";
import {
  bodyLimit,
  DEFAULT_BODY_LIMIT_BYTES,
} from "./middleware/body-limit.ts";
import { logger } from "./lib/logger.ts";

const log = logger.child({ component: "backend.index" });
let lastOutboxRecoverySweep = 0;
import type { IQueueBatch } from "./runtime/queue.ts";
import type {
  D1Database,
  Fetcher,
  KVNamespace,
  MessageBatch,
  Queue,
  R2Bucket,
  ScheduledController,
} from "@cloudflare/workers-types";
import type {
  DeliveryDlqMessageV1,
  DeliveryQueueMessageV1,
} from "./lib/delivery/types.ts";
import { enqueuePendingDeliveryEndpointJobs } from "./lib/delivery/queue.ts";
import {
  handleDeliveryDlqBatch,
  handleDeliveryQueueBatch,
} from "./lib/delivery/queue-consumer.ts";
import { enqueuePendingDeliveryResolutionJobs } from "./lib/delivery/resolution-outbox.ts";
import { enqueuePendingDeliveryFanoutJobs } from "./lib/delivery/fanout-outbox.ts";
import { enqueuePendingNotificationPushJobs } from "./lib/notification-push.ts";
import { runYurucommuRetention } from "./retention.ts";

type OutboxSweepState = {
  rerun: boolean;
  promise: Promise<void>;
};

const outboxSweeps = new WeakMap<object, OutboxSweepState>();

async function runOutboxSweep(env: Env): Promise<void> {
  try {
    await enqueuePendingDeliveryFanoutJobs(env);
    await enqueuePendingDeliveryEndpointJobs(env);
    await enqueuePendingDeliveryResolutionJobs(env);
  } catch (error) {
    log.error("Failed to enqueue durable federation outbox", {
      event: "delivery.outbox.enqueue_failed",
      error,
    });
  }
  try {
    await enqueuePendingNotificationPushJobs(env);
  } catch (error) {
    log.error("Failed to enqueue notification push outbox", {
      event: "notification.push.enqueue_failed",
      error,
    });
  }
  await sweepRealtimeNotifications(env);
}

function requestOutboxSweep(env: Env): Promise<void> {
  const key = env.DB_INSTANCE;
  const existing = outboxSweeps.get(key);
  if (existing) {
    // A completed mutation may have created rows after the current scan.
    // Share its lifetime, but request another pass before that lifetime ends.
    existing.rerun = true;
    return existing.promise;
  }

  const state: OutboxSweepState = {
    rerun: false,
    promise: Promise.resolve(),
  };
  outboxSweeps.set(key, state);
  state.promise = (async () => {
    try {
      do {
        state.rerun = false;
        await runOutboxSweep(env);
      } while (state.rerun);
    } finally {
      // Release in the same continuation that decides to stop. A separate
      // Promise.finally would leave a window accepting an unconsumed rerun.
      if (outboxSweeps.get(key) === state) outboxSweeps.delete(key);
    }
  })();
  return state.promise;
}

type YurucommuApp = Hono<{ Bindings: Env; Variables: Variables }>;

export const YURUCOMMU_BACKEND_PLUGIN_API_VERSION = 1 as const;

export interface BackendPluginContextV1 {
  app: YurucommuApp;
}

export interface YurucommuBackendPluginV1 {
  apiVersion: typeof YURUCOMMU_BACKEND_PLUGIN_API_VERSION;
  name: string;
  setup?: (ctx: BackendPluginContextV1) => void;
  beforeRoutes?: (ctx: BackendPluginContextV1) => void;
  afterRoutes?: (ctx: BackendPluginContextV1) => void;
}

export interface CreateYurucommuBackendAppOptionsV1 {
  /** Atomically fence new live instance-owner claims. Default: false. */
  singleOwner?: boolean;
  plugins?: YurucommuBackendPluginV1[];
  discovery?: YurucommuBackendDiscoveryOptionsV1;
  /**
   * Browser capture capabilities required by this product shell. Both default
   * to denied; a product must opt in to each capability it actually uses.
   */
  browserMedia?: {
    camera?: boolean;
    microphone?: boolean;
  };
}

export interface YurucommuBackendDiscoveryClientV1 {
  id: string;
  name: string;
  defaultEntry: string;
}

export interface YurucommuBackendDiscoveryOptionsV1 {
  product?: string;
  name?: string;
  serverId?: string;
  serverName?: string;
  clients?: YurucommuBackendDiscoveryClientV1[];
  capabilities?: string[];
}

const DEFAULT_DISCOVERY_OPTIONS = {
  product: "yurucommu",
  name: "Yurucommu",
  serverId: "yurucommu-server",
  serverName: "Yurucommu Server",
  clients: [
    {
      id: "yurucommu",
      name: "Yurucommu",
      defaultEntry: "feed",
    },
    {
      id: "yurume",
      name: "Yurumeet",
      defaultEntry: "messages",
    },
  ],
  capabilities: [
    "api.social.v1",
    "activitypub.server.v1",
    "client.yurucommu.feed.v1",
    "client.yurume.messages.v1",
    "notification.pushers.v1",
  ],
} satisfies Required<YurucommuBackendDiscoveryOptionsV1>;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
};

function getMimeType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

// Hard runtime preconditions: without these the worker cannot serve a request
// correctly, so /readyz must 503 when any is missing. A correctly-provisioned
// fresh install (Capsule supplies APP_URL + ENCRYPTION_KEY + an auth method,
// platform supplies DB + KV) satisfies all of these and is therefore ready.
function collectMissingRequiredBindings(env: Env): string[] {
  const missing: string[] = [];
  const hasValue = (value: string | undefined): boolean => !!value?.trim();
  if (!env.DB_INSTANCE) missing.push("DB");
  if (!env.KV) missing.push("KV");
  if (!hasValue(env.APP_URL)) missing.push("APP_URL");
  if (!hasValue(env.ENCRYPTION_KEY)) missing.push("ENCRYPTION_KEY");
  const hasPassword = hasValue(env.AUTH_PASSWORD_HASH);
  const hasGoogle =
    hasValue(env.GOOGLE_CLIENT_ID) && hasValue(env.GOOGLE_CLIENT_SECRET);
  const hasX = hasValue(env.X_CLIENT_ID) && hasValue(env.X_CLIENT_SECRET);
  const oidcCredentials = getOidcClientCredentials(env);
  // The client SECRET is optional — Takosumi materializes a PUBLIC (PKCE-only,
  // no-secret) OIDC client for auto-provisioned Capsules. issuer + client_id is
  // a usable auth method (mirrors getAuthConfig's provider gate).
  const hasAccountsOidc =
    hasValue(getOidcIssuerUrl(env) ?? undefined) &&
    hasValue(oidcCredentials.clientId);
  if (!hasPassword && !hasGoogle && !hasX && !hasAccountsOidc) {
    missing.push("AUTH_METHOD");
  }
  return missing;
}

// Optional capabilities the worker can run WITHOUT and still be "ready":
//   - MEDIA: media storage; uploads are unavailable but the rest of the app
//     (timeline, posts, federation reads) serves normally. MEDIA is optional in
//     the Env type and may be replaced by a STORAGE-backed asset path.
//   - DELIVERY_QUEUE / DELIVERY_DLQ: outbound federation delivery. When unbound,
//     enqueued activities are buffered/persisted and re-fire once the bindings
//     appear (see lib/delivery/queue.ts); local dev only attaches them behind
//     YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE. Treating these as hard-required
//     would 503 a perfectly serviceable install, so they are reported as
//     degraded info on /healthz but do not fail /readyz.
function collectMissingOptionalBindings(env: Env): string[] {
  const missing: string[] = [];
  if (!env.MEDIA) missing.push("MEDIA");
  if (!env.DELIVERY_QUEUE) missing.push("DELIVERY_QUEUE");
  if (!env.DELIVERY_DLQ) missing.push("DELIVERY_DLQ");
  return missing;
}

// Full binding report in the original declaration order (DB, MEDIA, KV,
// DELIVERY_QUEUE, DELIVERY_DLQ, APP_URL, ENCRYPTION_KEY, AUTH_METHOD). Used by
// /healthz and surfaced in /readyz's missingBindings for visibility; /readyz's
// status/code is driven by the required subset only (see collectMissingRequiredBindings).
function collectMissingRuntimeBindings(env: Env): string[] {
  const missing: string[] = [];
  const hasValue = (value: string | undefined): boolean => !!value?.trim();
  if (!env.DB_INSTANCE) missing.push("DB");
  if (!env.MEDIA) missing.push("MEDIA");
  if (!env.KV) missing.push("KV");
  if (!env.DELIVERY_QUEUE) missing.push("DELIVERY_QUEUE");
  if (!env.DELIVERY_DLQ) missing.push("DELIVERY_DLQ");
  if (!hasValue(env.APP_URL)) missing.push("APP_URL");
  if (!hasValue(env.ENCRYPTION_KEY)) missing.push("ENCRYPTION_KEY");
  const hasPassword = hasValue(env.AUTH_PASSWORD_HASH);
  const hasGoogle =
    hasValue(env.GOOGLE_CLIENT_ID) && hasValue(env.GOOGLE_CLIENT_SECRET);
  const hasX = hasValue(env.X_CLIENT_ID) && hasValue(env.X_CLIENT_SECRET);
  const oidcCredentials = getOidcClientCredentials(env);
  // The client SECRET is optional — Takosumi materializes a PUBLIC (PKCE-only,
  // no-secret) OIDC client for auto-provisioned Capsules. issuer + client_id is
  // a usable auth method (mirrors getAuthConfig's provider gate).
  const hasAccountsOidc =
    hasValue(getOidcIssuerUrl(env) ?? undefined) &&
    hasValue(oidcCredentials.clientId);
  if (!hasPassword && !hasGoogle && !hasX && !hasAccountsOidc) {
    missing.push("AUTH_METHOD");
  }
  return missing;
}

function buildSocialServerDiscovery(
  appUrl: string,
  issuer: string,
  options: YurucommuBackendDiscoveryOptionsV1 = {},
  auth: { oidcClientId?: string; passwordEnabled?: boolean } = {},
) {
  const discovery = {
    ...DEFAULT_DISCOVERY_OPTIONS,
    ...options,
    clients: options.clients ?? DEFAULT_DISCOVERY_OPTIONS.clients,
    capabilities:
      options.capabilities ?? DEFAULT_DISCOVERY_OPTIONS.capabilities,
  };
  return {
    product: discovery.product,
    name: discovery.name,
    server: {
      id: discovery.serverId,
      name: discovery.serverName,
      canonicalOrigin: appUrl,
      activitypubOrigin: appUrl,
    },
    clients: discovery.clients,
    issuer,
    oidcClientId: auth.oidcClientId,
    auth: {
      oidc: Boolean(auth.oidcClientId),
      password: Boolean(auth.passwordEnabled),
    },
    apiBaseUrl: appUrl,
    activitypubOrigin: appUrl,
    mediaOrigin: `${appUrl}/media`,
    socialServerCapabilitiesUrl: `${appUrl}/.well-known/social-server`,
    capabilities: discovery.capabilities,
    endpoints: {
      api: `${appUrl}/api`,
      authProviders: `${appUrl}/api/auth/providers`,
      mobilePasswordLogin: `${appUrl}/api/auth/mobile/login`,
      mobileOidcExchange: `${appUrl}/api/auth/mobile/oidc`,
      mobileLogout: `${appUrl}/api/auth/logout`,
      currentUser: `${appUrl}/api/auth/me`,
      timeline: `${appUrl}/api/timeline`,
      conversations: `${appUrl}/api/dm/contacts`,
      notifications: `${appUrl}/api/notifications`,
      notificationPushers: `${appUrl}${NOTIFICATION_PUSHER_REGISTRATION_PATH}`,
      // Retained for older mobile clients. New clients use notificationPushers.
      mobilePushRegistrations: `${appUrl}${MOBILE_PUSH_REGISTRATION_PATH}`,
    },
  };
}

function isStrictReadinessEnabled(env: Env): boolean {
  const value = env.YURUCOMMU_STRICT_READINESS?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function mountReadinessRoutes(
  app: YurucommuApp,
  discovery: YurucommuBackendDiscoveryOptionsV1 = {},
): void {
  app.get("/healthz", (c) => {
    // /healthz reports the full picture (required + optional capabilities) so
    // operators can see degraded-but-serving states. The 503 gate stays opt-in
    // via YURUCOMMU_STRICT_READINESS for a hard all-or-nothing health check.
    const missing = collectMissingRuntimeBindings(c.env);
    const strict = isStrictReadinessEnabled(c.env);
    return c.json(
      {
        status:
          missing.length === 0 ? "ok" : strict ? "misconfigured" : "degraded",
        service: "yurucommu",
        missingBindings: missing,
      },
      strict && missing.length > 0 ? 503 : 200,
    );
  });

  app.get("/readyz", (c) => {
    // Readiness keys off the HARD preconditions only. Optional capabilities
    // (MEDIA, DELIVERY_QUEUE, DELIVERY_DLQ) are still reported in
    // missingBindings for visibility, but their absence does NOT flip the
    // worker to not-ready: a correctly-provisioned fresh install with
    // APP_URL + ENCRYPTION_KEY + an auth method (and DB + KV) is ready even
    // before media storage / federation delivery queues are bound. The status
    // and HTTP code are therefore driven solely by the required set, while
    // missingBindings still surfaces every gap.
    const missingRequired = collectMissingRequiredBindings(c.env);
    const missing = collectMissingRuntimeBindings(c.env);
    return c.json(
      {
        status: missingRequired.length === 0 ? "ok" : "misconfigured",
        service: "yurucommu",
        missingBindings: missing,
      },
      missingRequired.length === 0 ? 200 : 503,
    );
  });

  // Operator-sensible crawler defaults. Allow the public landing / actor
  // profile HTML to be indexed, but keep the JSON API and the machine-only
  // ActivityPub federation surface out of search crawlers. Mounted alongside
  // the readiness probes so they answer BEFORE body-size / payload validation
  // middleware and stay reachable in any runtime mode.
  app.get("/robots.txt", (c) => {
    const body = [
      "User-agent: *",
      "Disallow: /api/",
      "Disallow: /ap/",
      "Disallow: /.takos/",
      "Disallow: /hosted/",
      "Disallow: /media/",
      "Allow: /",
      "",
    ].join("\n");
    return c.body(body, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    });
  });

  const wellKnownSocialServer = (
    c: Context<{ Bindings: Env; Variables: Variables }>,
  ) => {
    const appUrl = normalizeOrigin(c.env.APP_URL, c.req.url);
    const issuer = getOidcIssuerUrl(c.env) ?? appUrl;
    const clientId = getMobileOidcAudience(c.env);
    return c.json(
      buildSocialServerDiscovery(appUrl, issuer, discovery, {
        oidcClientId: getOidcIssuerUrl(c.env)
          ? clientId || undefined
          : undefined,
        passwordEnabled: Boolean(c.env.AUTH_PASSWORD_HASH?.trim()),
      }),
      200,
      {
        "Cache-Control": "public, max-age=300",
      },
    );
  };

  app.get("/.well-known/yurucommu", wellKnownSocialServer);
  app.get("/.well-known/social-server", wellKnownSocialServer);

  // Minimal RFC 9116 security.txt. The contact points operators at the
  // instance admin; APP_URL (when configured) makes the policy line concrete.
  app.get("/.well-known/security.txt", (c) => {
    // RFC 9116: `Contact` and `Expires` are REQUIRED. The previous file used a
    // placeholder `mailto:security@yurucommu.invalid` (the .invalid TLD is
    // non-routable, so vulnerabilities could not actually be reported), pointed
    // `Policy` circularly at this very file, and omitted `Expires` entirely —
    // making the document non-compliant (scanners reject it). Default `Contact`
    // to the upstream project's working security-advisory channel, overridable
    // by an operator via the SECURITY_CONTACT env (their own mailto:/https
    // report path), and always emit a future `Expires`.
    const contact =
      (c.env as { SECURITY_CONTACT?: string }).SECURITY_CONTACT?.trim() ||
      "https://github.com/tako0614/yurucommu/security/advisories/new";
    // Kept ~1 year out (recomputed per request, cached 1h) — well within the
    // RFC's "less than a year" recommendation and never stale.
    const expires = new Date(
      Date.now() + 365 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const lines = [
      `Contact: ${contact}`,
      `Expires: ${expires}`,
      "Policy: https://github.com/tako0614/yurucommu/security/policy",
      "Preferred-Languages: en, ja",
      "",
    ];
    return c.body(lines.join("\n"), 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    });
  });
}

function normalizeOrigin(
  appUrl: string | undefined,
  requestUrl: string,
): string {
  const raw = appUrl?.trim() || new URL(requestUrl).origin;
  const url = new URL(raw);
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/g, "");
}

// media.ts advertises MAX_VIDEO_SIZE = 40MB (and MAX_IMAGE_SIZE = 20MB) and
// returns a friendly 413 citing those numbers. The pre-route body cap MUST sit
// at or above the largest advertised media size, otherwise an upload between
// the body cap and the advertised limit is rejected by the cap FIRST with a
// generic error, making the advertised limit unreachable and the friendly 413
// dead. media.ts buffers the whole file in Worker memory (formData() +
// arrayBuffer(), ~2x the file size), so the cap is also the memory ceiling:
// it is sized to just cover MAX_VIDEO_SIZE = 40MB (40 * 1024 * 1024) plus
// multipart/form-data envelope overhead (= 48 MiB), keeping peak buffering
// well under the Workers ~128MB per-request memory budget while leaving the
// friendly per-size 413 in media.ts reachable.
const MEDIA_UPLOAD_BODY_LIMIT_BYTES = 48 * 1024 * 1024; // 48 MiB
const INBOX_BODY_LIMIT_BYTES = 512 * 1024; // 512 KiB

// Every ActivityPub inbox handler (inbox.ts): the shared inbox `/ap/inbox`, the
// per-actor singleton `/ap/actor/inbox`, and the two-segment per-recipient
// inboxes `/ap/users/:username/inbox` + `/ap/groups/:name/inbox`. Hono's single
// `*` matches EXACTLY ONE path segment, so `/ap/*/inbox` covers `/ap/actor/inbox`
// but NOT the two-segment user/group inboxes — those must be listed explicitly,
// or they silently fall through to the lax global default cap + miss the per-IP
// inbox rate limit. Every inbox is unauthenticated and verifies an HTTP
// signature + touches the DB *before* any throttle runs, so each one needs BOTH
// the strict pre-auth body cap AND the dedicated per-IP `inbox` rate limit; this
// single list is the source of truth for both (applyBodyLimits +
// applyGlobalMiddleware) so they can never drift out of coverage.
const INBOX_PATH_PATTERNS = [
  "/ap/inbox",
  "/ap/*/inbox",
  "/ap/users/*/inbox",
  "/ap/groups/*/inbox",
] as const;

function applyBodyLimits(app: YurucommuApp): void {
  // Per-route caps are registered BEFORE the global default cap. The stricter
  // inbox cap (512 KiB) wins for /ap/*/inbox; the LARGER media-upload cap
  // (48 MiB) wins for /api/media/*. ActivityPub inbox is unauthenticated and
  // federation peers can hammer it, so its cap matches the rate-limit
  // assumption (small JSON activities).
  //
  // IMPORTANT: Hono runs every matching `use()` middleware in registration
  // order, and bodyLimit always calls next() when the request is within its
  // own cap. That means the trailing default `*` cap below ALSO runs on
  // /api/media/* and /ap/*/inbox. For the inbox routes that is harmless — the
  // stricter 512 KiB cap already rejected anything the 1 MiB default would,
  // and a body that passed 512 KiB trivially passes 1 MiB. For media it is
  // NOT harmless: a 30 MB upload that passes the 48 MiB media cap would then
  // be rejected by the 1 MiB default cap with a generic `body_too_large`,
  // making the friendly per-size 413 in routes/media.ts (which advertises
  // MAX_VIDEO_SIZE = 40MB / MAX_IMAGE_SIZE = 20MB) unreachable. So the default
  // cap is registered with a path guard that SKIPS the media prefix, leaving
  // /api/media/* governed solely by its own 48 MiB cap.
  //
  // The inbox cap runs pre-auth, so a chunked body with no `Content-Length`
  // could otherwise bypass the declared-length check entirely. We require
  // `Content-Length` there and reject with 411 when it is missing — a
  // conformant ActivityPub delivery always sets it, so this only refuses
  // chunked-only senders (which are the DoS vector). Legitimate authenticated
  // upload routes keep the default streaming cap instead so chunked uploads
  // are not broken.
  // Apply the strict pre-auth body cap to EVERY inbox route (shared, per-actor,
  // and the two-segment user/group inboxes). See INBOX_PATH_PATTERNS: a single
  // `*` only matches one segment, so the user/group inboxes must be listed
  // explicitly or they fall through to the lax 1 MiB default cap (which also
  // omits requireContentLength).
  for (const pattern of INBOX_PATH_PATTERNS) {
    app.use(
      pattern,
      bodyLimit({
        maxBytes: INBOX_BODY_LIMIT_BYTES,
        requireContentLength: true,
      }),
    );
  }
  // Media uploads carry binary payloads (images, short videos). The cap covers
  // the largest advertised media size so routes/media.ts owns the friendly,
  // per-size 413; see the MEDIA_UPLOAD_BODY_LIMIT_BYTES note above.
  // mediaRoutes is mounted at BOTH /api/media and the bare /media prefix
  // (the latter is the public serve path used by AP/HTML), but media.ts also
  // registers POST /upload. That means /media/upload exists too and MUST get
  // the same large media cap — otherwise an advertised-size upload posted to
  // /media/upload would be rejected by the 1 MiB default cap with a generic
  // 413, a dead path. Apply the identical 48 MiB cap to /media/* so the cap
  // is consistent across both mounts.
  for (const prefix of ["/api/media/*", "/media/*"]) {
    app.use(prefix, bodyLimit({ maxBytes: MEDIA_UPLOAD_BODY_LIMIT_BYTES }));
  }
  // Default global cap: 1 MiB covers JSON-shaped API traffic. It must NOT also
  // clamp the media prefixes (whose intended cap is larger), so guard both.
  const defaultCap = bodyLimit({ maxBytes: DEFAULT_BODY_LIMIT_BYTES });
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (path.startsWith("/api/media/") || path.startsWith("/media/")) {
      return next();
    }
    return defaultCap(c, next);
  });
}

function applyGlobalMiddleware(
  app: YurucommuApp,
  browserMedia: NonNullable<
    CreateYurucommuBackendAppOptionsV1["browserMedia"]
  > = {},
): void {
  app.onError(createErrorMiddleware());

  app.use("*", async (c, next) => {
    await next();

    // A 101 Switching Protocols response carries a WebSocket and immutable
    // headers (the /api/rtc/socket call upgrade). Mutating it throws and breaks
    // the upgrade, so skip the security-header pass for it.
    if (c.res.status === 101) return;

    const preserveRouteSecurityHeaders = c.req.path.startsWith("/hosted/");
    const setSecurityHeader = (name: string, value: string) => {
      if (preserveRouteSecurityHeaders && c.res.headers.has(name)) {
        return;
      }
      c.header(name, value);
    };

    setSecurityHeader("Cross-Origin-Opener-Policy", "same-origin");
    setSecurityHeader("Cross-Origin-Embedder-Policy", "credentialless");

    const takosUrl = c.env.TAKOS_URL?.trim();
    const oidcIssuer = getOidcIssuerUrl(c.env);
    // unpkg.com is only used by the official client to fetch @ffmpeg/core
    // assets (JS + WASM). The fetched body is wrapped in a blob: URL via
    // toBlobURL before being imported, so script-src does NOT need unpkg —
    // only connect-src (for fetch) and blob: in script-src (for the wrapped
    // worker script). Pinning unpkg in script-src would make any compromised
    // npm package directly executable on this origin.
    const connectSrc = ["'self'", "https://unpkg.com", "wss:"];
    const formAction = ["'self'"];
    if (takosUrl) {
      connectSrc.push(takosUrl);
      formAction.push(takosUrl);
    }
    if (oidcIssuer) {
      connectSrc.push(oidcIssuer);
      formAction.push(oidcIssuer);
    }
    const csp = [
      "default-src 'self'",
      "script-src 'self' blob: https://static.cloudflareinsights.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' data: blob:",
      "font-src 'self' data:",
      `connect-src ${connectSrc.join(" ")}`,
      "worker-src 'self' blob:",
      "frame-ancestors 'none'",
      `form-action ${formAction.join(" ")}`,
      "base-uri 'self'",
    ].join("; ");
    setSecurityHeader("Content-Security-Policy", csp);

    setSecurityHeader("X-Content-Type-Options", "nosniff");
    setSecurityHeader("X-Frame-Options", "DENY");
    setSecurityHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    // Browser capture is product-specific and denied by default. Even when a
    // capability is enabled, only this origin may use it; cross-origin frames
    // and geolocation remain denied.
    const camera = browserMedia.camera === true ? "(self)" : "()";
    const microphone = browserMedia.microphone === true ? "(self)" : "()";
    setSecurityHeader(
      "Permissions-Policy",
      `camera=${camera}, microphone=${microphone}, geolocation=()`,
    );
    // HSTS: once a client has reached this host over HTTPS, keep it on HTTPS
    // (defeats SSL-strip / downgrade). Sent unconditionally — browsers ignore it
    // when delivered over plain HTTP, so it is harmless for an HTTP-only
    // self-host, and correct behind a TLS-terminating proxy where the worker
    // sees HTTP but the client is on HTTPS. Deliberately NO includeSubDomains /
    // preload: this is a self-hostable app and must not force HTTPS onto sibling
    // subdomains the operator may serve over HTTP.
    setSecurityHeader("Strict-Transport-Security", "max-age=31536000");
  });

  app.use("*", async (c, next) => {
    const baseEnv = c.env;
    c.set("db", c.env.DB_INSTANCE);
    await next();

    // Every unread inbox insert is captured by the DB outbox trigger. Flush it
    // after the request instead of wiring every follow/like/story/DM write path
    // separately (which is both leak- and duplicate-prone). Queue binding is
    // optional; when absent this is an immediate no-op and the durable rows stay
    // pending until a correctly configured runtime handles later traffic.
    const method = c.req.method.toUpperCase();
    const now = Date.now();
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    const acceptedMutation =
      mutating && c.res.status >= 200 && c.res.status < 400;
    const recoveryDue = now - lastOutboxRecoverySweep >= 60_000;
    if (acceptedMutation || recoveryDue) {
      if (recoveryDue) lastOutboxRecoverySweep = now;
      const sweep = requestOutboxSweep(baseEnv);
      // Prefer to run the sweep AFTER the response is sent (waitUntil) so its
      // 2-4 D1 round-trips never add latency to the request. `executionCtx`
      // throws when no runtime context exists (tests / plain fetch); fall back
      // to awaiting inline there.
      let deferred = false;
      try {
        const ctx = c.executionCtx;
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(sweep);
          deferred = true;
        }
      } catch {
        // No execution context; await inline below.
      }
      if (!deferred) await sweep;
    }
  });

  app.use("/api/*", async (c, next) => {
    await extractActorFromSession(c);
    await admitSessionRequest(c, next);
  });

  // The bare /media/* serve path (the URL stored in every attachment + actor
  // icon/header, embedded in AP docs and rendered by the SPA) also needs the
  // session: media authorization gates non-public blobs (followers-only /
  // direct / private-community story) and must recognize an authenticated
  // in-app viewer. A federation peer or logged-out visitor sends no session
  // cookie, so `extractActorFromSession` early-returns and they stay anonymous —
  // seeing only public media, exactly as before. No CSRF (these are GET reads),
  // and public media still returns a public/cacheable response.
  app.use("/media/*", async (c, next) => {
    await extractActorFromSession(c);
    await admitSessionRequest(c, next);
  });

  // Takos tools endpoints may be called from the browser (same-origin) and rely on
  // the same session cookie auth as the rest of the API.
  app.use("/.takos/tools/*", async (c, next) => {
    await extractActorFromSession(c);
    await admitSessionRequest(c, next);
  });

  app.use("/api/*", csrfProtection());
  app.use("/.takos/tools/*", csrfProtection());
  // mediaRoutes is double-mounted at /api/media AND the bare /media, and it
  // registers POST /upload — so /media/upload is a session-cookie-authenticated
  // state-changing write (R2 + DB) that, without this, would bypass the CSRF
  // control its /api/media/upload alias enforces. csrfProtection only guards
  // POST/PUT/DELETE/PATCH, so the public GET /media/* serve path is unaffected.
  // (Inert today behind the SameSite=Strict session cookie, but this keeps the
  // two upload aliases under the same Origin/Referer check regardless of any
  // future cookie-policy change.)
  app.use("/media/*", csrfProtection());

  app.use("/api/*", rateLimit(RateLimitConfigs.general));
  app.use("/.takos/tools/*", rateLimit(RateLimitConfigs.general));
  app.use("/api/auth/*", rateLimit(RateLimitConfigs.auth));
  app.use("/api/search/*", rateLimit(RateLimitConfigs.search));
  // The remote resolver makes an attacker-controlled outbound fetch to an
  // arbitrary host; throttle it far tighter than the general search budget,
  // like the other federation-discovery endpoints.
  app.use(
    "/api/search/remote",
    rateLimit(RateLimitConfigs.federationDiscovery),
  );
  app.use("/api/media/*", rateLimit(RateLimitConfigs.mediaUpload));
  // The bare /media mount serves media and also exposes POST /media/upload;
  // throttle it with the same media budget as /api/media/* for consistency.
  app.use("/media/*", rateLimit(RateLimitConfigs.mediaUpload));
  app.use("/api/dm/*", rateLimit(RateLimitConfigs.dm));
  app.post("/api/posts", rateLimit(RateLimitConfigs.postCreate));
  app.post("/api/notes", rateLimit(RateLimitConfigs.postCreate));
  app.delete("/api/notes/me", rateLimit(RateLimitConfigs.postCreate));
  // Like/repost are federated WRITES (they sign + deliver activities to remote
  // inboxes), so bound them at the write budget rather than the general read
  // budget to limit mass-interaction delivery storms.
  app.post("/api/posts/:id/like", rateLimit(RateLimitConfigs.postCreate));
  app.post("/api/posts/:id/repost", rateLimit(RateLimitConfigs.postCreate));
  // Community creation generates an RSA keypair + actor; bound it at the write
  // budget rather than the general read budget.
  app.post("/api/communities", rateLimit(RateLimitConfigs.postCreate));
  // Follow / unfollow / accept / reject are federated WRITES (they sign + deliver
  // Follow / Undo / Accept / Reject to remote inboxes), so bound them at the
  // write budget like like/repost — a follow-toggle loop otherwise drives ~1000
  // signed remote deliveries/min at the general read budget.
  app.post("/api/follow", rateLimit(RateLimitConfigs.postCreate));
  app.delete("/api/follow", rateLimit(RateLimitConfigs.postCreate));
  app.post("/api/follow/accept", rateLimit(RateLimitConfigs.postCreate));
  app.post("/api/follow/reject", rateLimit(RateLimitConfigs.postCreate));
  // Apply the dedicated per-IP `inbox` budget (1k/min) to EVERY inbox route.
  // The two-segment user/group inboxes are NOT matched by `/ap/*/inbox` and the
  // user inbox would otherwise be throttled only by the much tighter 60/min
  // `/ap/users/*` discovery limiter below (wrongly 429'ing legitimate inbound
  // federation), while the group inbox would get NO per-IP throttle at all (an
  // unauthenticated per-IP DoS forcing an unthrottled DB lookup + signature
  // verify per request). See INBOX_PATH_PATTERNS.
  for (const pattern of INBOX_PATH_PATTERNS) {
    app.use(pattern, rateLimit(RateLimitConfigs.inbox));
  }

  // Cross-instance call signaling ingest is unauthenticated at the network edge
  // (it verifies an HTTP Signature inside the handler) and can be hit by any
  // remote instance, so throttle it per-IP like the other federation endpoints.
  app.use("/ap/rtc/signal", rateLimit(RateLimitConfigs.federationDiscovery));

  // Federation discovery endpoints are unauthenticated and can be probed by
  // any remote actor. Throttle them per-IP to mitigate enumeration / DoS.
  app.use(
    "/.well-known/webfinger",
    rateLimit(RateLimitConfigs.federationDiscovery),
  );
  app.use(
    "/.well-known/nodeinfo",
    rateLimit(RateLimitConfigs.federationDiscovery),
  );
  app.use("/nodeinfo/*", rateLimit(RateLimitConfigs.federationDiscovery));
  // `/ap/users/*` covers actor docs, outbox, followers, etc. — but NOT the user
  // inbox, which gets the dedicated 1k/min `inbox` budget above. Both limiters
  // use separate buckets (distinct keyPrefix), so without this skip an inbox
  // delivery would increment BOTH and stay capped at the stricter 60/min — the
  // exact over-throttling the dedicated inbox budget exists to avoid.
  const fedDiscoveryLimiter = rateLimit(RateLimitConfigs.federationDiscovery);
  app.use("/ap/users/*", async (c, next) => {
    if (c.req.path.endsWith("/inbox")) {
      return next();
    }
    return fedDiscoveryLimiter(c, next);
  });
  app.use("/ap/objects/*", rateLimit(RateLimitConfigs.federationDiscovery));
  app.use(
    "/ap/users/*/outbox",
    rateLimit(RateLimitConfigs.federationDiscovery),
  );
  // Parity for the structurally-identical Group + instance-actor collection
  // endpoints (/ap/groups/:name/{outbox,followers,moderators}, /ap/actor/{outbox,
  // followers}). Without this they were the only unauthenticated AP discovery
  // GETs with NO per-IP throttle, while /ap/users/*/outbox was capped at 60/min.
  // Skip the inbox sub-routes so the dedicated 1k/min inbox budget still governs
  // them (the same skip the /ap/users/* limiter uses), avoiding double-counting.
  app.use("/ap/groups/*", async (c, next) => {
    if (c.req.path.endsWith("/inbox")) return next();
    return fedDiscoveryLimiter(c, next);
  });
  app.use("/ap/actor/*", async (c, next) => {
    if (c.req.path.endsWith("/inbox")) return next();
    return fedDiscoveryLimiter(c, next);
  });
}

function mountCoreRoutes(app: YurucommuApp): void {
  app.route("/api/auth", authRoutes);
  app.route("/api/actors", actorsRoutes);
  app.route("/api/follow", followRoutes);
  app.route("/api/timeline", timelineRoutes);
  app.route("/api/posts", postsRoutes);
  app.route("/api/notes", notesRoutes);

  app.get("/api/bookmarks", async (c) => {
    const url = new URL(c.req.url);
    url.pathname = "/api/posts/bookmarks";
    const newReq = new Request(url.toString(), c.req.raw);
    return app.fetch(newReq, c.env, c.executionCtx);
  });

  app.route("/api/notifications", notificationsRoutes);
  app.route("/api/notifications/pushers", notificationPusherRoutes);
  app.route("/api/mobile", mobileRoutes);
  app.route("/api/stories", storiesRoutes);
  app.route("/api/search", searchRoutes);
  app.route("/api/communities", communitiesRoutes);
  app.route("/api/dm", dmRoutes);
  app.route("/api/media", mediaRoutes);
  app.route("/media", mediaRoutes);
  app.route("/.takos/tools", takosToolsRoutes);
  app.route("/api/recommendations", recommendationsRoutes);
  app.route("/api/moderation", moderationRoutes);
  app.route("/api/apps", appsApiRoutes);
  app.route("/hosted", appsServeRoutes);
  // Realtime stream: capability probe + WS ticket + per-user socket upgrade.
  app.route("/api/realtime", realtimeRoutes);
  // Call feature: /api/rtc/* (session) + /ap/rtc/signal (server-to-server).
  app.route("/", rtcRoutes);
  app.route("/", activitypubRoutes);
}

function mountStaticFallback(app: YurucommuApp): void {
  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    // A request that reaches the static fallback under a backend route prefix
    // means no API / AP / media route matched it — return a genuine JSON 404
    // instead of the SPA HTML shell. Without this, the Cloudflare ASSETS binding
    // (single-page-application mode) served index.html with a 200 for unmatched
    // /api/* paths, so an API client (or our own fetch) got HTML 200 instead of
    // a 404 — the Bun runtime already guarded this; share one source of truth.
    if (isBackendPath(url.pathname)) {
      return c.json({ error: "Not Found", code: "NOT_FOUND" }, 404);
    }

    if (c.env.ASSETS) {
      const response = await c.env.ASSETS.fetch(c.req.raw);
      const method = c.req.method.toUpperCase();
      if (
        response.status === 404 &&
        (method === "GET" || method === "HEAD") &&
        !url.pathname.includes(".")
      ) {
        const indexUrl = new URL(c.req.url);
        indexUrl.pathname = "/index.html";
        indexUrl.search = "";
        return c.env.ASSETS.fetch(new Request(indexUrl, c.req.raw));
      }
      return response;
    }

    const storage = (c.env as { STORAGE?: R2Bucket }).STORAGE;
    if (storage) {
      let assetPath = url.pathname;

      if (assetPath === "/" || assetPath === "") {
        assetPath = "/index.html";
      }

      const r2Key = `_assets${assetPath}`;

      try {
        const object = await storage.get(r2Key);
        if (object) {
          const headers = new Headers();
          headers.set("Content-Type", getMimeType(assetPath));
          headers.set(
            "Cache-Control",
            assetPath.includes("/assets/")
              ? "public, max-age=31536000, immutable"
              : "public, max-age=3600",
          );
          if (object.httpEtag) {
            headers.set("ETag", object.httpEtag);
          }
          return new Response(object.body as unknown as BodyInit, { headers });
        }

        if (!assetPath.includes(".")) {
          const indexObject = await storage.get("_assets/index.html");
          if (indexObject) {
            const headers = new Headers();
            headers.set("Content-Type", "text/html; charset=utf-8");
            headers.set("Cache-Control", "no-cache");
            return new Response(indexObject.body as unknown as BodyInit, {
              headers,
            });
          }
        }
      } catch (err) {
        log.error("Failed to serve asset from R2", {
          event: "assets.r2.serve_failed",
          error: err,
        });
      }
    }

    return c.json(
      {
        error: "Static assets not configured",
        message:
          "This instance is running in API-only mode. Frontend assets are not available.",
        hint: "Access /api/* endpoints for API functionality.",
      },
      503,
    );
  });
}

/**
 * Give this request an `APP_URL` when the Host, not the deployer, chose it.
 *
 * Registered BEFORE every other route so `/readyz` and the `.well-known`
 * discovery documents see the same origin the rest of the app mints ids from —
 * a readiness probe that reported `APP_URL` missing on a Worker whose origin
 * only its own traffic can reveal would never go ready.
 *
 * It runs on EVERY lane, because the lane names the SHAPE OF THE BINDINGS and
 * not who chose the endpoint. A Takoform-hosted Worker on the production
 * Takoserver receives raw Cloudflare bindings — the `cloudflare` lane — and its
 * origin is still allocated by a `WorkerEndpoint` after the `WorkerVersion`
 * that would have carried `APP_URL` was sealed, and the Takoform module passes
 * no `APP_URL` either. Gating the inference on the lane left exactly that
 * install unable to ever name itself, and so never ready.
 *
 * What makes the request URL trustworthy is a property of the runtime rather
 * than of the binding shape: the origin on the request is the origin the
 * request actually arrived on, and no forwarded header is ever consulted (see
 * runtime/public-origin.ts). The remaining risk on a Worker deployed straight
 * to Cloudflare — it also answers on workers.dev and on every custom domain and
 * route pattern its account holds, so the first hostname to arrive would name
 * the instance for good — is answered the same way it always was: an operator
 * who owns more than one of those hostnames sets `APP_URL`, which always wins.
 *
 * It never fails a request. When no origin can be established — the request is
 * plain http on a routable host, KV is unbound, an operator hand-wrote the pin
 * — `APP_URL` simply stays unset, which `/readyz` already reports as a hard
 * missing binding. Turning that into a 500 would take the readiness probe down
 * with it and replace a precise answer with a generic one.
 */
function publicOriginMiddleware() {
  let warned = false;
  return async (
    c: Context<{ Bindings: Env; Variables: Variables }>,
    next: Next,
  ) => {
    if (configuredAppUrl(c.env) !== null) return next();
    try {
      const origin = await establishRequestPublicOrigin(c.env, c.req.raw);
      c.env = { ...c.env, APP_URL: origin };
      warned = false;
    } catch (error) {
      // Once per isolate: this condition is a property of the deployment, not
      // of the request, so it would otherwise repeat on every single one.
      if (!warned) {
        warned = true;
        log.warn("Could not establish this instance's public origin", {
          event: "runtime.public_origin.unestablished",
          error,
        });
      }
    }
    return next();
  };
}

export function createYurucommuBackendApp(
  options: CreateYurucommuBackendAppOptionsV1 = {},
): YurucommuApp {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  const cacheNamespace = {};
  const plugins = options.plugins ?? [];
  const pluginContext: BackendPluginContextV1 = { app };

  for (const plugin of plugins) {
    if (plugin.apiVersion !== YURUCOMMU_BACKEND_PLUGIN_API_VERSION) {
      throw new Error(
        `[yurucommu] backend plugin "${plugin.name}" uses unsupported apiVersion=${plugin.apiVersion}. ` +
          `Expected ${YURUCOMMU_BACKEND_PLUGIN_API_VERSION}.`,
      );
    }
  }

  // Before the readiness probes, because they report on APP_URL and the
  // `.well-known` discovery documents publish it. Reads no body and consults no
  // route, so it does not weaken the body-cap ordering below.
  app.use("*", (c, next) => {
    c.env = { ...c.env, singleOwner: options.singleOwner === true };
    c.set("cacheNamespace", cacheNamespace);
    return next();
  });
  app.use("*", publicOriginMiddleware());
  mountReadinessRoutes(app, options.discovery);
  // Body-size cap must run BEFORE any handler reads the body or executes
  // expensive auth / rate-limit logic. Mounted after readiness probes so
  // /healthz and /readyz stay reachable even when payload validation
  // misbehaves.
  applyBodyLimits(app);
  applyGlobalMiddleware(app, options.browserMedia);
  for (const plugin of plugins) {
    plugin.setup?.(pluginContext);
  }
  for (const plugin of plugins) {
    plugin.beforeRoutes?.(pluginContext);
  }

  mountCoreRoutes(app);
  for (const plugin of plugins) {
    plugin.afterRoutes?.(pluginContext);
  }

  mountStaticFallback(app);
  return app;
}

const app = createYurucommuBackendApp();

export const backendApp = app;

export async function handleYurucommuQueueBatch(
  batch: IQueueBatch<DeliveryQueueMessageV1 | DeliveryDlqMessageV1>,
  env: Env,
): Promise<void> {
  const deliveryQueueName = env.DELIVERY_QUEUE_NAME ?? "yurucommu-delivery";
  const deliveryDlqName = env.DELIVERY_DLQ_NAME ?? "yurucommu-delivery-dlq";

  if (batch.queue === deliveryQueueName) {
    return handleDeliveryQueueBatch(
      batch as IQueueBatch<DeliveryQueueMessageV1>,
      env,
    );
  }
  if (batch.queue === deliveryDlqName) {
    return handleDeliveryDlqBatch(
      batch as IQueueBatch<DeliveryDlqMessageV1>,
      env,
    );
  }

  log.warn("Unknown queue", {
    event: "queue.unknown",
    queue: batch.queue,
  });
  batch.ackAll();
}

/**
 * Bindings that are not the runtime ports, and so pass through whichever lane
 * wrapper runs. Durable Objects live here: Takoform's Worker Version form has
 * no Durable Object binding, so on the portable lane both are simply unbound
 * and the routes that need them answer 503, exactly as on a Cloudflare
 * deployment that did not declare them.
 */
type PassthroughBindings = EnvVars & {
  ASSETS?: Fetcher;
  // Signaling hub Durable Object namespace (call feature). The lane wrappers
  // spread it through untouched (it is not DB/MEDIA/KV/ASSETS) so app code and
  // the rtc routes read it as c.env.CALL_SIGNALING.
  CALL_SIGNALING?: DurableObjectNamespace;
  // Per-user realtime event stream Durable Object namespace. Same pass-through
  // as CALL_SIGNALING; optional — when unbound the realtime routes answer 503
  // and clients fall back to polling.
  REALTIME_STREAM?: DurableObjectNamespace;
};

/**
 * What this Worker may be handed.
 *
 * Raw Cloudflare bindings, or the portable facades a wrapper host projects.
 * `wrapRuntimeBindings` decides which by reading the deployment's declared
 * `YURUCOMMU_RUNTIME_LANE` and proving it against the bindings that actually
 * arrived; see runtime/lane.ts.
 */
type WorkerBindings = PassthroughBindings &
  (
    | {
        DB: D1Database;
        MEDIA?: R2Bucket;
        KV: KVNamespace;
        DELIVERY_QUEUE?: Queue<DeliveryQueueMessageV1>;
        DELIVERY_DLQ?: Queue<DeliveryDlqMessageV1>;
      }
    | PortableWorkerBindings
  );

function isMaterializedRuntimeEnv(
  bindings: WorkerBindings | Env,
): bindings is Env {
  return "DB_INSTANCE" in bindings && !!bindings.DB_INSTANCE;
}

export default {
  async fetch(
    request: Request,
    bindings: WorkerBindings,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return app.fetch(request, wrapRuntimeBindings(bindings), ctx);
  },

  async queue(
    batch:
      | MessageBatch<DeliveryQueueMessageV1 | DeliveryDlqMessageV1>
      | EdgeQueueBatch,
    bindings: WorkerBindings,
  ): Promise<void> {
    const lane = resolveRuntimeLane(bindings.YURUCOMMU_RUNTIME_LANE);
    // Federation delivery signs and addresses from this instance's own actor
    // ids, and a queue invocation has no request to learn the origin from. When
    // `APP_URL` is unset and no request has pinned one yet, this THROWS: the
    // batch is retried later, after traffic has established the origin, instead
    // of being delivered under `undefined/ap/users/…` to peers that would cache
    // it. See runtime/public-origin.ts.
    return handleYurucommuQueueBatch(
      wrapRuntimeMessageBatch(batch, lane),
      await withRequiredBackgroundPublicOrigin(wrapRuntimeBindings(bindings)),
    );
  },

  async scheduled(
    _controller: ScheduledController,
    bindings: WorkerBindings | Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const env = isMaterializedRuntimeEnv(bindings)
      ? bindings
      : wrapRuntimeBindings(bindings);
    await runYurucommuRetention(env);
  },
};
