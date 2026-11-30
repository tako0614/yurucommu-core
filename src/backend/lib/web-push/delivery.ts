import { eq } from "drizzle-orm";

import { actorCache, actors, type Database } from "../../../db/index.ts";
import type { Env } from "../../types.ts";
import type { NotificationPushAttemptResult } from "../delivery/types.ts";
import { logger } from "../logger.ts";
import {
  isLoopbackGatewayUrl,
  type SocialNotificationProduct,
} from "../notification-pusher-contract.ts";
import {
  deletePusherRow,
  isWebPushEndpointAllowed,
  parseNotificationPushTimeoutMs,
  parseStoredPusherData,
  pusherSessionIsLive,
  type StoredPusher,
} from "../notification-pushers.ts";
import { assertSafeRemoteUrlResolved, nodeLookupAll } from "../ssrf.ts";
import { base64UrlDecode } from "./bytes.ts";
import { buildDeclarativeWebPushMessage } from "./payload.ts";
import {
  DEFAULT_WEB_PUSH_TTL_SECONDS,
  sendWebPush,
  type WebPushUrgency,
} from "./send.ts";
import { instanceWebPushTopic } from "./topic.ts";
import { getInstanceVapidKeyPair } from "./vapid.ts";

const log = logger.child({ component: "notification.push" });

interface WebPushEvent {
  readonly activityApId: string;
  readonly type: string;
  readonly actorApId: string;
  readonly objectApId: string | null;
  readonly visibility: string | null;
  readonly conversation: string | null;
}

export type WebPushDelivery = (
  row: StoredPusher,
) => Promise<NotificationPushAttemptResult>;

interface WebPushContent {
  readonly appOrigin: string | null;
  readonly title: string;
  readonly navigate: string;
  readonly tag: string;
  readonly topic?: string;
  readonly urgency: WebPushUrgency;
  readonly ttlSeconds: number;
  readonly unread: number;
  /** Body per language family ("ja" | "en"). */
  readonly body: (lang: string | null) => string;
}

const WEB_PUSH_TITLES: Record<SocialNotificationProduct, string> = {
  yurucommu: "Yurucommu",
  yurume: "Yurumeet",
};

/**
 * Declarative Web Push content for one event. The message is end-to-end
 * encrypted to the subscribing device, so it may carry the sender's name; it
 * never carries the post or message text, which may be long or sensitive on a
 * lock screen.
 */
export async function prepareWebPushDelivery(
  db: Database,
  env: Env,
  recipientApId: string,
  product: SocialNotificationProduct,
  event: WebPushEvent,
  unread: number,
): Promise<WebPushDelivery> {
  const appOrigin = webPushAppOrigin(env);
  const sender = await senderDisplayName(db, event.actorApId);
  const direct = event.visibility === "direct";
  const talk = product === "yurume" && !direct;
  const conversation = direct
    ? (event.conversation ?? event.objectApId ?? event.activityApId)
    : null;
  // Topic is visible to the push service (and a relay's collapse key), so it
  // is a keyed MAC over (recipient, conversation), never a plain hash of the
  // guessable conversation id. See web-push/topic.ts.
  const topic = conversation
    ? ((await instanceWebPushTopic(env, recipientApId, conversation)) ??
      undefined)
    : undefined;
  const content: WebPushContent = {
    appOrigin,
    title: WEB_PUSH_TITLES[product],
    navigate: product === "yurume" ? "/" : "/notifications",
    tag: direct
      ? topic
        ? `dm-${topic}`
        : "dm"
      : product === "yurume"
        ? "talk"
        : "notifications",
    ...(topic ? { topic } : {}),
    urgency: direct || talk ? "high" : "normal",
    ttlSeconds: DEFAULT_WEB_PUSH_TTL_SECONDS,
    unread,
    body: (lang) =>
      webPushBody(event.type, direct, talk, sender, languageFamily(lang)),
  };
  return (row) => deliverWebPushPusher(env, db, row, content);
}

function webPushBody(
  activityType: string,
  direct: boolean,
  talk: boolean,
  sender: string | null,
  lang: "ja" | "en",
): string {
  const ja = lang === "ja";
  if (!sender) {
    if (direct || talk) {
      return ja ? "新しいメッセージがあります" : "You have a new message";
    }
    return ja ? "新しい通知があります" : "You have a new notification";
  }
  if (direct) {
    return ja ? `${sender}さんからメッセージ` : `Message from ${sender}`;
  }
  if (talk) {
    return ja
      ? `${sender}さんがトークに投稿しました`
      : `${sender} posted in a talk`;
  }
  switch (activityType) {
    case "Follow":
      return ja
        ? `${sender}さんがあなたをフォローしました`
        : `${sender} followed you`;
    case "Like":
      return ja
        ? `${sender}さんがあなたの投稿にいいねしました`
        : `${sender} liked your post`;
    case "Announce":
      return ja
        ? `${sender}さんがあなたの投稿をリポストしました`
        : `${sender} reposted your post`;
    default:
      return ja
        ? `${sender}さんがあなた宛てに投稿しました`
        : `${sender} posted to you`;
  }
}

function languageFamily(lang: string | null): "ja" | "en" {
  if (!lang) return "ja";
  return lang.trim().toLowerCase().startsWith("ja") ? "ja" : "en";
}

async function senderDisplayName(
  db: Database,
  actorApId: string,
): Promise<string | null> {
  const local = await db
    .select({ name: actors.name, username: actors.preferredUsername })
    .from(actors)
    .where(eq(actors.apId, actorApId))
    .get();
  const remote = local
    ? undefined
    : await db
        .select({
          name: actorCache.name,
          username: actorCache.preferredUsername,
        })
        .from(actorCache)
        .where(eq(actorCache.apId, actorApId))
        .get();
  const row = local ?? remote;
  const name = (row?.name ?? "").replace(/\s+/g, " ").trim();
  const username = (row?.username ?? "").trim();
  const display = name || username;
  return display ? [...display].slice(0, 64).join("") : null;
}

function webPushAppOrigin(env: Env): string | null {
  try {
    const url = new URL(env.APP_URL);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/**
 * Send one Declarative Web Push message to one `webpush` pusher and map the
 * push service's answer onto the outbox channels: 2xx done; 404/410 delete
 * the registration; timeout/408/429/5xx retry (Retry-After honored);
 * 3xx and other 4xx (403 included) recorded as failed, kept, not retried.
 */
async function deliverWebPushPusher(
  env: Env,
  db: Database,
  row: StoredPusher,
  content: WebPushContent,
): Promise<NotificationPushAttemptResult> {
  const failed = (error: string): NotificationPushAttemptResult => ({
    retryIds: [],
    retryAfterSeconds: 0,
    error,
  });
  if (!content.appOrigin) return failed("web push needs a valid APP_URL");
  const vapid = await getInstanceVapidKeyPair(env);
  if (!vapid) {
    return failed("web push is unavailable: ENCRYPTION_KEY is not valid");
  }
  if (!isWebPushEndpointAllowed(env, row.gatewayUrl)) {
    return failed("web push endpoint is no longer allowed");
  }
  const stored = parseStoredPusherData(row.dataJson);
  // A browser subscription belongs to the session that registered it: the
  // message names the sender on a lock screen, so a signed-out or expired
  // session must stop receiving. Logout, session rotation, revocation,
  // expiry and account teardown all end here without separate hooks.
  if (!(await pusherSessionIsLive(db, row.actorApId, stored))) {
    await deletePusherRow(db, row);
    log.info("Removed a web push subscription whose session has ended", {
      event: "notification.push.webpush_session_ended",
    });
    return { retryIds: [], retryAfterSeconds: 0, error: null };
  }
  const p256dh = base64UrlDecode(row.pushkey);
  const auth =
    typeof stored.auth === "string" ? base64UrlDecode(stored.auth) : null;
  if (!p256dh || !auth) return failed("web push subscription keys are invalid");
  const resolved = await checkWebPushEndpointResolved(env, row.gatewayUrl);
  if (!resolved.ok) {
    return resolved.retry
      ? { retryIds: [row.id], retryAfterSeconds: 0, error: resolved.error }
      : failed(resolved.error);
  }

  const { bytes } = buildDeclarativeWebPushMessage({
    appOrigin: content.appOrigin,
    title: content.title,
    body: content.body(row.lang),
    navigate: content.navigate,
    tag: content.tag,
    appBadge: content.unread,
    ...(row.lang ? { lang: row.lang } : {}),
  });
  const outcome = await sendWebPush(
    { endpoint: row.gatewayUrl, p256dh, auth },
    {
      payload: bytes,
      ttlSeconds: content.ttlSeconds,
      urgency: content.urgency,
      ...(content.topic ? { topic: content.topic } : {}),
    },
    {
      vapid,
      subject: content.appOrigin,
      timeoutMs: parseNotificationPushTimeoutMs(
        env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TIMEOUT_MS,
      ),
    },
  );
  switch (outcome.kind) {
    case "delivered":
      return { retryIds: [], retryAfterSeconds: 0, error: null };
    case "gone":
      await deletePusherRow(db, row);
      return { retryIds: [], retryAfterSeconds: 0, error: null };
    case "retry":
      return {
        retryIds: [row.id],
        retryAfterSeconds: outcome.retryAfterSeconds,
        error: `web push: ${outcome.error}`,
      };
    case "failed":
      log.warn("Web push delivery failed permanently for this attempt", {
        event: "notification.push.webpush_failed",
        status: outcome.status,
        endpointOrigin: new URL(row.gatewayUrl).origin,
      });
      return failed(`web push: ${outcome.error}`);
  }
}

type HostResolver = (hostname: string) => Promise<string[]>;

let webPushEndpointResolverOverride: HostResolver | null | undefined;

/**
 * Test hook for the send-time DNS check: a resolver to use instead of the
 * runtime's, null to skip the check, undefined to restore the default.
 */
export function setWebPushEndpointResolverForTests(
  resolver: HostResolver | null | undefined,
): void {
  webPushEndpointResolverOverride = resolver;
}

/**
 * The resolver the send-time check uses. On Bun/Node (self-host) it is the
 * host resolver that `fetch` itself uses, so a name such as
 * `127.0.0.1.nip.io` that points into private address space is refused. On
 * Cloudflare Workers there is no host resolver to compare with and `fetch`
 * cannot connect to private address space, so the check is skipped there.
 * The connection is not pinned to the checked addresses; a record that flips
 * between the check and the request is outside this check (as for federation).
 */
function webPushEndpointResolver(): HostResolver | null {
  if (webPushEndpointResolverOverride !== undefined) {
    return webPushEndpointResolverOverride;
  }
  if (
    (globalThis as { navigator?: { userAgent?: string } }).navigator
      ?.userAgent === "Cloudflare-Workers"
  ) {
    return null;
  }
  return (globalThis as { process?: unknown }).process ? nodeLookupAll : null;
}

class WebPushEndpointLookupError extends Error {
  override name = "WebPushEndpointLookupError";
}

type EndpointResolution =
  | { readonly ok: true }
  | { readonly ok: false; readonly retry: boolean; readonly error: string };

/**
 * Resolve the endpoint's host and refuse private, loopback, link-local and
 * other non-public addresses (`assertSafeRemoteUrlResolved`). A lookup that
 * fails or times out is retried later; a non-public answer is a permanent
 * failure for this attempt. Messages never include the endpoint URL, whose
 * path is the device's push token.
 */
async function checkWebPushEndpointResolved(
  env: Env,
  endpoint: string,
): Promise<EndpointResolution> {
  // Plain-HTTP loopback endpoints exist only behind the development flag,
  // which isWebPushEndpointAllowed has already checked.
  if (isLoopbackGatewayUrl(endpoint)) return { ok: true };
  const resolver = webPushEndpointResolver();
  if (!resolver) return { ok: true };
  const timeoutMs = parseNotificationPushTimeoutMs(
    env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TIMEOUT_MS,
  );
  try {
    await assertSafeRemoteUrlResolved(endpoint, {
      allowLocalSubstrateRemoteFetches: false,
      remoteResolver: async (hostname) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            resolver(hostname),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("DNS lookup timed out")),
                timeoutMs,
              );
            }),
          ]);
        } catch (error) {
          throw new WebPushEndpointLookupError(
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      },
    });
    return { ok: true };
  } catch (error) {
    if (
      error instanceof WebPushEndpointLookupError ||
      (error instanceof Error &&
        error.message.startsWith("Failed to resolve hostname"))
    ) {
      return {
        ok: false,
        retry: true,
        error: "web push endpoint DNS lookup failed",
      };
    }
    return {
      ok: false,
      retry: false,
      error: "web push endpoint resolves to a non-public address",
    };
  }
}
