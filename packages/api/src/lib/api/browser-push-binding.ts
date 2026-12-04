/** Browser push binding persistence, identity matching, and server registration. */

import type {
  NotificationPusherProduct,
  NotificationPusherRegistration,
} from "../../types/index.ts";
import type * as notificationPushers from "./notification-pushers.ts";

const MAX_STORED_BINDING_LENGTH = 4096;

type BrowserPushBindingIdentity = {
  readonly product: NotificationPusherProduct;
  readonly appId: string;
};

type BrowserPushBindingConfig = BrowserPushBindingIdentity & {
  readonly serverOrigin: string;
  readonly vapidPublicKey: string;
};

type BrowserPushMatchConfig = BrowserPushBindingConfig & {
  readonly applicationServerKey: BufferSource;
};

type BrowserPushBindingRuntime = {
  readonly storage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
};

type BrowserPushSubscriptionIdentity = {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey: ArrayBuffer | null };
};

export type StoredBrowserPushBinding = {
  readonly endpoint: string;
  readonly serverOrigin: string;
  readonly vapidPublicKey: string;
  /** Absent on bindings written before Web Push moved into the instance. */
  readonly kind?: "webpush";
  /** p256dh: the server-side pushkey of a `webpush` registration. */
  readonly pushkey?: string;
};

function browserPushBindingKey(identity: BrowserPushBindingIdentity): string {
  return `yurucommu.browser-push.v1.${identity.product}.${identity.appId}`;
}

export function readBrowserPushBinding(
  config: BrowserPushBindingIdentity,
  runtime: BrowserPushBindingRuntime,
): StoredBrowserPushBinding | null {
  try {
    const value = runtime.storage?.getItem(browserPushBindingKey(config));
    if (!value || value.length > MAX_STORED_BINDING_LENGTH) return null;
    const parsed = JSON.parse(value) as Partial<StoredBrowserPushBinding>;
    if (
      typeof parsed.endpoint !== "string" ||
      typeof parsed.serverOrigin !== "string" ||
      typeof parsed.vapidPublicKey !== "string"
    ) {
      return null;
    }
    return {
      endpoint: parsed.endpoint,
      serverOrigin: parsed.serverOrigin,
      vapidPublicKey: parsed.vapidPublicKey,
      ...(parsed.kind === "webpush" && typeof parsed.pushkey === "string"
        ? { kind: "webpush" as const, pushkey: parsed.pushkey }
        : {}),
    };
  } catch {
    return null;
  }
}

function storeBrowserPushBinding(
  config: BrowserPushBindingConfig,
  subscription: { readonly endpoint: string },
  pushkey: string,
  runtime: BrowserPushBindingRuntime,
): void {
  try {
    runtime.storage?.setItem(
      browserPushBindingKey(config),
      JSON.stringify({
        endpoint: subscription.endpoint,
        serverOrigin: config.serverOrigin,
        vapidPublicKey: config.vapidPublicKey,
        kind: "webpush",
        pushkey,
      } satisfies StoredBrowserPushBinding),
    );
  } catch {
    // Storage can be disabled independently of Push. The subscription's own
    // applicationServerKey still protects key rotation in that case.
  }
}

export function clearBrowserPushBinding(
  config: BrowserPushBindingIdentity,
  runtime: BrowserPushBindingRuntime,
): void {
  clearBrowserPushBindingForIdentity(config, runtime);
}

export function clearBrowserPushBindingForIdentity(
  identity: BrowserPushBindingIdentity,
  runtime: BrowserPushBindingRuntime,
): void {
  try {
    runtime.storage?.removeItem(browserPushBindingKey(identity));
  } catch {
    // Best-effort metadata cleanup; the Push endpoint itself is authoritative.
  }
}

export function subscriptionMatchesConfig(
  config: BrowserPushMatchConfig,
  subscription: BrowserPushSubscriptionIdentity,
  runtime: BrowserPushBindingRuntime,
): boolean {
  const binding = readBrowserPushBinding(config, runtime);
  if (
    binding &&
    (binding.endpoint !== subscription.endpoint ||
      binding.serverOrigin !== config.serverOrigin ||
      binding.vapidPublicKey !== config.vapidPublicKey)
  ) {
    return false;
  }

  const existingKey = subscription.options?.applicationServerKey;
  if (!existingKey) return binding !== null;
  return equalBufferSources(existingKey, config.applicationServerKey);
}

function equalBufferSources(left: BufferSource, right: BufferSource): boolean {
  const leftBytes = bufferSourceBytes(left);
  const rightBytes = bufferSourceBytes(right);
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  for (let index = 0; index < leftBytes.byteLength; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) return false;
  }
  return true;
}

function bufferSourceBytes(value: BufferSource): Uint8Array {
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
}

type BrowserPushRegistryConfig = BrowserPushBindingConfig & {
  readonly appDisplayName: string;
  readonly scope?: string;
  readonly lang?: string;
};

type BrowserPushRegistrySubscription = Pick<
  PushSubscription,
  "endpoint" | "unsubscribe"
> & {
  getKey?: PushSubscription["getKey"];
  toJSON?(): Pick<PushSubscriptionJSON, "keys">;
};

export function decodeBase64Url(
  value: string,
  maxLength = 256,
): Uint8Array<ArrayBuffer> | null {
  const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || normalized.length > maxLength) return null;
  const unpadded = normalized.replace(/=+$/, "");
  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "=");
  try {
    const binary = globalThis.atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

type SubscriptionKeys = { readonly p256dh: string; readonly auth: string };

/**
 * The subscription's p256dh and auth in canonical unpadded base64url, from
 * `toJSON()` or `getKey()`. Null when the runtime exposes neither.
 */
function readSubscriptionKeys(
  subscription: BrowserPushRegistrySubscription,
): SubscriptionKeys | null {
  let p256dh: Uint8Array | null = null;
  let auth: Uint8Array | null = null;
  try {
    const keys = subscription.toJSON?.()?.keys;
    if (typeof keys?.p256dh === "string") p256dh = decodeBase64Url(keys.p256dh);
    if (typeof keys?.auth === "string") auth = decodeBase64Url(keys.auth);
  } catch {
    // fall back to getKey
  }
  try {
    if (!p256dh) {
      const raw = subscription.getKey?.("p256dh");
      if (raw) p256dh = new Uint8Array(raw);
    }
    if (!auth) {
      const raw = subscription.getKey?.("auth");
      if (raw) auth = new Uint8Array(raw);
    }
  } catch {
    // treated as missing below
  }
  if (
    !p256dh ||
    p256dh.byteLength !== 65 ||
    p256dh[0] !== 0x04 ||
    !auth ||
    auth.byteLength !== 16
  ) {
    return null;
  }
  return { p256dh: encodeBase64Url(p256dh), auth: encodeBase64Url(auth) };
}

export function createBrowserPushRegistration(
  registerNotificationPusher: typeof notificationPushers.registerNotificationPusher,
  unregisterNotificationPusher: typeof notificationPushers.unregisterNotificationPusher,
) {
  async function registerAndBind(
    config: BrowserPushRegistryConfig,
    subscription: BrowserPushRegistrySubscription,
    runtime: BrowserPushBindingRuntime,
    previous: StoredBrowserPushBinding | null = readBrowserPushBinding(
      config,
      runtime,
    ),
  ): Promise<NotificationPusherRegistration> {
    const keys = readSubscriptionKeys(subscription);
    if (!keys) {
      throw new Error(
        "This browser's push subscription does not expose its p256dh/auth keys.",
      );
    }
    const registration = await registerNotificationPusher({
      product: config.product,
      ...(config.scope ? { scope: config.scope } : {}),
      pusher: {
        kind: "webpush",
        app_id: config.appId,
        app_display_name: config.appDisplayName,
        pushkey: keys.p256dh,
        ...(config.lang ? { lang: config.lang } : {}),
        data: { url: subscription.endpoint, auth: keys.auth },
      },
    });
    storeBrowserPushBinding(config, subscription, keys.p256dh, runtime);
    // A subscription registered before Web Push moved into the instance is an
    // `http` pusher keyed by its endpoint. Remove that row so the same browser
    // is not notified twice once a gateway is configured again.
    if (
      previous &&
      previous.kind !== "webpush" &&
      previous.serverOrigin === config.serverOrigin
    ) {
      await unregisterQuietly(config, previous.endpoint);
    }
    return registration;
  }

  async function unregisterQuietly(
    config: BrowserPushRegistryConfig,
    pushkey: string,
  ): Promise<void> {
    try {
      await unregisterNotificationPusher({
        product: config.product,
        ...(config.scope ? { scope: config.scope } : {}),
        app_id: config.appId,
        pushkey,
      });
    } catch {
      // Local invalidation is the privacy boundary. A 404/410 from the push
      // service lets the server remove a stale row when it next delivers.
    }
  }

  async function retireBrowserSubscription(
    config: BrowserPushRegistryConfig,
    subscription: BrowserPushRegistrySubscription,
    runtime: BrowserPushBindingRuntime,
    unregisterCurrentServer = false,
  ): Promise<void> {
    const binding = readBrowserPushBinding(config, runtime);
    const canUnregisterCurrentServer =
      unregisterCurrentServer ||
      !binding ||
      binding.serverOrigin === config.serverOrigin;
    if (canUnregisterCurrentServer) {
      // The server row is keyed by p256dh for `webpush` and by the endpoint for
      // a registration from before Web Push moved into the instance. Remove
      // whichever this browser may have; deleting a missing row is a no-op.
      const pushkeys = new Set<string>();
      if (binding?.kind === "webpush" && binding.pushkey) {
        pushkeys.add(binding.pushkey);
      } else {
        pushkeys.add(subscription.endpoint);
      }
      const keys = readSubscriptionKeys(subscription);
      if (keys) pushkeys.add(keys.p256dh);
      for (const pushkey of pushkeys) await unregisterQuietly(config, pushkey);
    }
    try {
      await subscription.unsubscribe();
    } finally {
      clearBrowserPushBinding(config, runtime);
    }
  }

  return { registerAndBind, retireBrowserSubscription };
}
