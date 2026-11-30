import { expect, test } from "bun:test";
import { normalizePushGatewayUrl } from "../../types/notification-push-url.ts";
import { normalizeBrowserPushGatewayUrl } from "./browser-push.ts";
import { GATEWAY_URL_CASES } from "./gateway-url-fixtures.ts";

test("browser-push gateway validator matches the shared acceptance table", () => {
  for (const { url, valid, note } of GATEWAY_URL_CASES) {
    const accepted = normalizeBrowserPushGatewayUrl(url) !== null;
    expect(accepted, `${note} (${url})`).toBe(valid);
  }
});

test("push destinations serialize to the existing canonical URL", () => {
  const url = " \tHTTPS://PUSH.Example:443/a b?label=c d ";
  const expected = "https://push.example/a%20b?label=c%20d";

  expect(normalizePushGatewayUrl(url)).toBe(expected);
  expect(normalizeBrowserPushGatewayUrl(url)).toBe(expected);
});
