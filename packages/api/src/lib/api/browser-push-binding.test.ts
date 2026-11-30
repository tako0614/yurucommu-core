import { expect, test } from "bun:test";
import { readBrowserPushBinding } from "./browser-push-binding.ts";

test("stored binding reads keep the v1 key, legacy fields, and length limit", () => {
  const identity = { product: "yurucommu", appId: "instance-a" } as const;
  const binding = {
    endpoint: "https://push.example/subscription",
    serverOrigin: "https://social.example",
    vapidPublicKey: "fixture-key",
  };
  let stored = JSON.stringify(binding).padEnd(4096);
  const runtime = {
    storage: {
      getItem(key: string) {
        expect(key).toBe("yurucommu.browser-push.v1.yurucommu.instance-a");
        return stored;
      },
      setItem() {},
      removeItem() {},
    },
  };

  expect(readBrowserPushBinding(identity, runtime)).toEqual(binding);

  stored += " ";
  expect(readBrowserPushBinding(identity, runtime)).toBeNull();

  stored = JSON.stringify({ ...binding, endpoint: null });
  expect(readBrowserPushBinding(identity, runtime)).toBeNull();

  stored = "{";
  expect(readBrowserPushBinding(identity, runtime)).toBeNull();
});
