import type { Database } from "../../db/index.ts";
import type { Env } from "../types.ts";
import type { NotificationPushAttemptResult } from "./delivery/types.ts";
import {
  normalizeGatewayUrl,
  type JsonObject,
} from "./notification-pusher-contract.ts";
import {
  deletePusherRow,
  isNotificationGatewayAllowed,
  parseNotificationPushTimeoutMs,
  parseStoredPusherData,
  publicStoredPusherData,
  pusherSessionIsLive,
  type StoredPusher,
} from "./notification-pushers.ts";

const MAX_GATEWAY_RESPONSE_BYTES = 64 * 1024;

type NotificationPushFormat = "event_id_only" | "full";

type GatewayDispatchGroup = {
  gatewayUrl: string;
  format: NotificationPushFormat;
  pushers: StoredPusher[];
};

interface GatewayPushEvent {
  readonly activityApId: string;
  readonly type: string;
  readonly actorApId: string;
  readonly objectApId: string | null;
  readonly visibility: string | null;
}

export function groupGatewayPushers(
  pushers: StoredPusher[],
): Iterable<GatewayDispatchGroup> {
  const result = new Map<string, GatewayDispatchGroup>();
  for (const row of pushers) {
    const format = notificationPushFormat(parseStoredPusherData(row.dataJson));
    const key = JSON.stringify([row.gatewayUrl, format]);
    const group = result.get(key) ?? {
      gatewayUrl: row.gatewayUrl,
      format,
      pushers: [],
    };
    group.pushers.push(row);
    result.set(key, group);
  }
  return result.values();
}

export async function deliverGatewayGroup(
  env: Env,
  db: Database,
  { gatewayUrl, pushers, format }: GatewayDispatchGroup,
  activity: GatewayPushEvent,
  unread: number,
): Promise<NotificationPushAttemptResult> {
  const event = {
    id: activity.activityApId,
    type: activity.visibility === "direct" ? "dm" : activity.type.toLowerCase(),
    sender: activity.actorApId,
    scopeId: activity.objectApId,
    unread,
  };
  if (!isNotificationGatewayAllowed(env, gatewayUrl)) {
    return {
      retryIds: [],
      retryAfterSeconds: 0,
      error: "gateway is no longer operator-allowed",
    };
  }
  const livePushers: StoredPusher[] = [];
  for (const row of pushers) {
    const stored = parseStoredPusherData(row.dataJson);
    if (
      "session" in stored &&
      !(await pusherSessionIsLive(db, row.actorApId, stored))
    ) {
      await deletePusherRow(db, row);
    } else {
      livePushers.push(row);
    }
  }
  pushers = livePushers;
  if (pushers.length === 0) {
    return { retryIds: [], retryAfterSeconds: 0, error: null };
  }
  const data = pushers.map((row) => normalizedStoredData(row.dataJson));
  const eventIdOnly = format === "event_id_only";
  const payload = {
    notification: {
      event_id: event.id,
      room_id: event.scopeId ?? undefined,
      counts: { unread: event.unread },
      ...(!eventIdOnly
        ? {
            type: event.type,
            sender: event.sender,
            user_is_target: true,
            prio: "high",
          }
        : {}),
      devices: pushers.map((row, index) => ({
        app_id: row.appId,
        pushkey: row.pushkey,
        pushkey_ts: Math.floor(Date.now() / 1000),
        data: data[index],
      })),
    },
  };

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    parseNotificationPushTimeoutMs(
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TIMEOUT_MS,
    ),
  );
  let response: Response;
  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    const canonical = normalizeGatewayUrl(
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_URL,
    );
    if (
      canonical === normalizeGatewayUrl(gatewayUrl) &&
      env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN &&
      new URL(gatewayUrl).protocol === "https:"
    ) {
      headers.set(
        "Authorization",
        `Bearer ${env.YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN}`,
      );
    }
    response = await fetch(gatewayUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 429 || response.status >= 500) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: parseRetryAfter(response.headers.get("Retry-After")),
      error: `gateway HTTP ${response.status}`,
    };
  }
  if (!response.ok) {
    return {
      retryIds: [],
      retryAfterSeconds: 0,
      error: `gateway HTTP ${response.status}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readResponseText(response, MAX_GATEWAY_RESPONSE_BYTES),
    );
  } catch (error) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error:
        error instanceof Error ? error.message : "invalid gateway response",
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: "invalid gateway response",
    };
  }
  const responseBody = parsed as Record<string, unknown>;
  const rejected = stringArray(responseBody.rejected);
  const retryable = stringArray(responseBody.retryable);
  const failed = stringArray(responseBody.failed);
  if (!rejected || !retryable || !failed) {
    return {
      retryIds: pushers.map((row) => row.id),
      retryAfterSeconds: 0,
      error: "invalid gateway result arrays",
    };
  }

  const byPushkey = new Map(pushers.map((row) => [row.pushkey, row]));
  for (const pushkey of rejected) {
    const row = byPushkey.get(pushkey);
    if (!row) continue;
    await deletePusherRow(db, row);
  }
  const terminal = new Set([...rejected, ...failed]);
  const retrySet = new Set(retryable);
  return {
    retryIds: pushers
      .filter((row) => retrySet.has(row.pushkey) && !terminal.has(row.pushkey))
      .map((row) => row.id),
    retryAfterSeconds: parseRetryAfter(response.headers.get("Retry-After")),
    error: failed.length > 0 ? "gateway reported permanent failures" : null,
  };
}

function notificationPushFormat(data: JsonObject): NotificationPushFormat {
  return data.format === "full" ? "full" : "event_id_only";
}

function normalizedStoredData(value: string): JsonObject {
  const data = publicStoredPusherData(value);
  return { ...data, format: notificationPushFormat(data) };
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return null;
  }
  return value;
}

function parseRetryAfter(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(12 * 60 * 60, Math.ceil(seconds));
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 0;
  return Math.min(
    12 * 60 * 60,
    Math.max(0, Math.ceil((timestamp - Date.now()) / 1000)),
  );
}

async function readResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("gateway response is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
