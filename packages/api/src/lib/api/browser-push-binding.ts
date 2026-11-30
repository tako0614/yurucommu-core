/** Browser push binding persistence and subscription identity matching. */

import type { NotificationPusherProduct } from "../../types/index.ts";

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

export function storeBrowserPushBinding(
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
