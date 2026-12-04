import type { Context, Hono } from "hono";
import type { YurucommuBackendDiscoveryOptionsV1 } from "../../plugin/contract.ts";
import { MOBILE_PUSH_REGISTRATION_PATH } from "../lib/mobile-contract.ts";
import { NOTIFICATION_PUSHER_REGISTRATION_PATH } from "../lib/notification-pusher-contract.ts";
import {
  getMobileOidcAudience,
  getOidcIssuerUrl,
} from "../lib/oauth-providers.ts";
import { collectMissingRuntimeBindings } from "../runtime/readiness-bindings.ts";
import type { Env, Variables } from "../types.ts";

export type {
  YurucommuBackendDiscoveryClientV1,
  YurucommuBackendDiscoveryOptionsV1,
} from "../../plugin/contract.ts";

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
    const missing = collectMissingRuntimeBindings(c.env, "all");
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
    const missingRequired = collectMissingRuntimeBindings(c.env, "required");
    const missing = collectMissingRuntimeBindings(c.env, "all");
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
