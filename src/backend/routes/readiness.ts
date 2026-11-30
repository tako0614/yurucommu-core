import type { Context, Hono } from "hono";
import { MOBILE_PUSH_REGISTRATION_PATH } from "../lib/mobile-contract.ts";
import { NOTIFICATION_PUSHER_REGISTRATION_PATH } from "../lib/notification-pusher-contract.ts";
import {
  getMobileOidcAudience,
  getOidcClientCredentials,
  getOidcIssuerUrl,
} from "../lib/oauth-providers.ts";
import type { Env, Variables } from "../types.ts";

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

export function mountReadinessRoutes(
  app: Hono<{ Bindings: Env; Variables: Variables }>,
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
