import {
  getOidcClientCredentials,
  getOidcIssuerUrl,
} from "../lib/oauth-providers.ts";
import type { Env } from "../types.ts";

/**
 * Report missing bindings in wire order. Readiness gates on the required scope;
 * the full report also shows optional media and delivery capabilities. Media
 * uploads can be unavailable on a serving instance, and outbound delivery can
 * remain durably buffered until queue bindings are present.
 */
export function collectMissingRuntimeBindings(
  env: Env,
  scope: "required" | "all",
): string[] {
  const includeOptional = scope === "all";
  const missing: string[] = [];
  const hasValue = (value: string | undefined): boolean => !!value?.trim();
  if (!env.DB_INSTANCE) missing.push("DB");
  if (includeOptional && !env.MEDIA) missing.push("MEDIA");
  if (!env.KV) missing.push("KV");
  if (includeOptional && !env.DELIVERY_QUEUE) missing.push("DELIVERY_QUEUE");
  if (includeOptional && !env.DELIVERY_DLQ) missing.push("DELIVERY_DLQ");
  if (!hasValue(env.APP_URL)) missing.push("APP_URL");
  if (!hasValue(env.ENCRYPTION_KEY)) missing.push("ENCRYPTION_KEY");
  const hasPassword = hasValue(env.AUTH_PASSWORD_HASH);
  const hasGoogle =
    hasValue(env.GOOGLE_CLIENT_ID) && hasValue(env.GOOGLE_CLIENT_SECRET);
  const hasX = hasValue(env.X_CLIENT_ID) && hasValue(env.X_CLIENT_SECRET);
  const oidcCredentials = getOidcClientCredentials(env);
  // Issuer and client ID also work for public, PKCE-only Capsule clients.
  const hasAccountsOidc =
    hasValue(getOidcIssuerUrl(env) ?? undefined) &&
    hasValue(oidcCredentials.clientId);
  if (!hasPassword && !hasGoogle && !hasX && !hasAccountsOidc) {
    missing.push("AUTH_METHOD");
  }
  return missing;
}
