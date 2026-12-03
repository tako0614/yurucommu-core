/**
 * Fetch wrapper with consistent configuration.
 * All API calls should use this wrapper so frontend plugins can override
 * transport behavior (URL resolution, auth headers, credentials mode).
 */

import {
  fetchWithTimeout,
  type FetchWithTimeoutInit,
} from "../fetch-with-timeout.ts";
import { getYurucommuApiTransport } from "../transport.ts";

export { ApiError, assertOk, extractErrorMessage } from "./response.ts";

export interface ApiRequestInit extends FetchWithTimeoutInit {}

export type ApiReadOptions = Pick<ApiRequestInit, "signal" | "timeoutMs">;

export function apiFetch(
  url: string,
  options: ApiRequestInit = {},
): Promise<Response> {
  const transport = getYurucommuApiTransport();
  const apiUrl = transport.resolveUrl(url);
  const headers = new Headers(options.headers);

  const authHeaders = transport.getAuthHeaders(url);
  for (const [key, value] of Object.entries(authHeaders)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }

  return fetchWithTimeout(apiUrl, {
    ...options,
    headers,
    credentials: options.credentials ?? transport.credentials,
  });
}

function createApiMethod(method: string) {
  return async (
    url: string,
    body?: unknown,
    options: Omit<ApiRequestInit, "method" | "body"> = {},
  ): Promise<Response> => {
    const headers = new Headers(options.headers);
    if (body) {
      headers.set("Content-Type", "application/json");
    }

    return await apiFetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      ...options,
    });
  };
}

export const apiPost = createApiMethod("POST");
export const apiPut = createApiMethod("PUT");
export const apiPatch = createApiMethod("PATCH");
export const apiDelete = createApiMethod("DELETE");
