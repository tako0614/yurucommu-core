import { and, eq } from "drizzle-orm";
import {
  actorCache,
  deliveryEndpointRecipients,
  deliveryQueue,
  type Database,
} from "../../../db/index.ts";
import type { Env } from "../../types.ts";
import { isRemoteActorTombstoned } from "../activitypub-actor-cache.ts";
import { signRequest } from "../ap-signing.ts";
import { isActorBlockedStrict } from "../blocklist.ts";
import type { fetchWithTimeout } from "../federation-fetch.ts";
import { isSafeRemoteUrl } from "../ssrf.ts";
import { emitMetric } from "./metrics.ts";
import { safeEndpointHost } from "./transformers.ts";

export {
  DELIVERY_HTTP_TIMEOUT_MS,
  maybeShadowProbeInbox,
  timedFetch,
  type DeliveryFetch,
};

const DELIVERY_HTTP_TIMEOUT_MS = 8000;

type TimedFetchResult = {
  response: Response | null;
  error: unknown;
  latencyMs: number;
};

type DeliveryFetch = typeof fetchWithTimeout;

async function timedFetch(
  url: string,
  init: RequestInit & { timeout: number },
  deliveryFetch: DeliveryFetch,
): Promise<TimedFetchResult> {
  const startedAt = Date.now();
  let response: Response | null = null;
  let error: unknown = null;
  try {
    response = await deliveryFetch(url, init);
  } catch (e) {
    error = e;
  }
  return { response, error, latencyMs: Date.now() - startedAt };
}

function parseCommaSeparated(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function parseSampleRate(value: string | undefined): number {
  if (!value) return 1.0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 1.0;
  return Math.max(0, Math.min(1, n));
}

async function maybeShadowProbeInbox(
  db: Database,
  env: Env,
  params: {
    jobId: string;
    activityId: string;
    sharedInboxEndpoint: string;
    endpointHost: string;
    sender: { apId: string; privateKeyPem: string };
    body: string;
  },
  deliveryFetch: DeliveryFetch,
): Promise<void> {
  const allowedHosts = parseCommaSeparated(env.DELIVERY_SHADOW_PROBE_HOSTS);
  if (allowedHosts.length === 0) return;
  if (!allowedHosts.includes(params.endpointHost)) return;

  const sampleRate = parseSampleRate(env.DELIVERY_SHADOW_PROBE_SAMPLE_RATE);
  if (sampleRate <= 0) return;
  if (sampleRate < 1 && Math.random() > sampleRate) return;

  // Cache proximity is not recipient authority. Only the positive ledger for
  // this exact job/Activity/endpoint may authorize a secondary request.
  const rep = await db
    .select({
      apId: actorCache.apId,
      inbox: actorCache.inbox,
    })
    .from(actorCache)
    .innerJoin(
      deliveryEndpointRecipients,
      eq(deliveryEndpointRecipients.recipientActorApId, actorCache.apId),
    )
    .innerJoin(
      deliveryQueue,
      and(
        eq(deliveryQueue.id, deliveryEndpointRecipients.deliveryJobId),
        eq(deliveryQueue.id, params.jobId),
        eq(deliveryQueue.activityApId, params.activityId),
        eq(deliveryQueue.inboxUrl, params.sharedInboxEndpoint),
      ),
    )
    .where(eq(actorCache.sharedInbox, params.sharedInboxEndpoint))
    .limit(1)
    .get();
  const inbox = rep?.inbox;
  if (!inbox || !isSafeRemoteUrl(inbox)) return;
  // Reuse current lifecycle/moderation authority. Unavailable authority throws
  // into the caller's best-effort probe catch, preserving primary success.
  if (
    (await isRemoteActorTombstoned(db, rep.apId)) ||
    (await isActorBlockedStrict(db, rep.apId))
  )
    return;

  const inboxHost = safeEndpointHost(inbox);
  if (!inboxHost) return;
  const keyId = `${params.sender.apId}#main-key`;
  const headers = await signRequest(
    params.sender.privateKeyPem,
    keyId,
    "POST",
    inbox,
    params.body,
  );

  const { response, error, latencyMs } = await timedFetch(
    inbox,
    {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/activity+json",
        "X-Yurucommu-Shadow-Probe": "1",
      },
      body: params.body,
      timeout: DELIVERY_HTTP_TIMEOUT_MS,
    },
    deliveryFetch,
  );

  emitMetric("delivery_shadow_probe_inbox_latency_ms", latencyMs, {
    endpoint_host: params.endpointHost,
    inbox_host: inboxHost ?? "unknown",
    ok: response?.ok ?? false,
    status: response?.status ?? null,
  });
  emitMetric("delivery_shadow_probe_inbox_ok", response?.ok ? 1 : 0, {
    endpoint_host: params.endpointHost,
    inbox_host: inboxHost ?? "unknown",
    status: response?.status ?? null,
    error: error instanceof Error ? error.message : null,
  });
}
