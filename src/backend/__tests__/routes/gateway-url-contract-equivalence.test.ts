import { expect, test } from "bun:test";

import { normalizeGatewayUrl } from "../../lib/notification-pusher-contract.ts";
import { normalizeBrowserPushGatewayUrl } from "../../../../packages/api/src/lib/api/browser-push.ts";
import { GATEWAY_URL_CASES } from "../../../../packages/api/src/lib/api/gateway-url-fixtures.ts";

test("server + browser-push gateway validators agree with the shared table", () => {
  for (const { url, valid, note } of GATEWAY_URL_CASES) {
    const server = normalizeGatewayUrl(url);
    const client = normalizeBrowserPushGatewayUrl(url);
    expect(server !== null, `server: ${note} (${url})`).toBe(valid);
    expect(client, `client normalization: ${note} (${url})`).toBe(server);
  }
});

test("the server bounds trimmed registration input to 2,048 characters", () => {
  const prefix = "https://push.example/";
  const maximum = prefix.padEnd(2048, "a");
  const oversized = maximum + "a";

  expect(normalizeGatewayUrl(` ${maximum} `)).toBe(maximum);
  expect(normalizeGatewayUrl(oversized)).toBeNull();
  expect(normalizeGatewayUrl({ url: maximum })).toBeNull();
  expect(normalizeBrowserPushGatewayUrl(oversized)).toBe(oversized);
});
