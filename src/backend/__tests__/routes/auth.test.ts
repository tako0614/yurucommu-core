import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";

import { FakeTime } from "#test/time";
import authRoutes from "../../routes/auth.ts";
import { LOGIN_LOCKOUT_CONFIG } from "../../lib/auth-lockout.ts";
import { hashPassword } from "../../lib/crypto.ts";
import { actors, sessions } from "../../../db/index.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";

class MockKVNamespace {
  private store = new Map<string, { value: string; expiration?: number }>();

  async get(key: string): Promise<string | null> {
    const record = this.store.get(key);
    if (!record) return null;
    if (record.expiration && record.expiration <= Date.now() / 1000) {
      this.store.delete(key);
      return null;
    }
    return record.value;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void> {
    const expiration = options?.expirationTtl
      ? Math.floor(Date.now() / 1000) + options.expirationTtl
      : undefined;
    this.store.set(key, { value, expiration });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

async function request(
  app: Hono,
  env: Record<string, unknown>,
  path: string,
  body: unknown,
  headers: Record<string, string>,
) {
  const res = await app.fetch(
    new Request(`https://test.local${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    env,
  );

  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { res, body: json };
}

async function createAuthTestApp(
  hashedPassword: string,
  envOverrides: Record<string, unknown> = {},
  options: { existingOwner?: boolean } = {},
) {
  const env = {
    KV: new MockKVNamespace(),
    AUTH_PASSWORD_HASH: hashedPassword,
    APP_URL: "https://test.yurucommu.com",
    ...envOverrides,
  };

  const { db } = await createTestDb();
  if (options.existingOwner !== false) {
    const apId = "https://test.yurucommu.com/ap/users/tako";
    await db.insert(actors).values({
      apId,
      type: "Person",
      preferredUsername: "tako",
      name: "tako",
      inbox: `${apId}/inbox`,
      outbox: `${apId}/outbox`,
      followersUrl: `${apId}/followers`,
      followingUrl: `${apId}/following`,
      publicKeyPem: "test-public-key",
      privateKeyPem: "test-private-key",
      role: "owner",
      takosUserId: "password:owner",
    });
  }
  const app = new Hono();
  app.use("/api/auth/*", async (c, next) => {
    (c as unknown as { set: (key: string, value: unknown) => void }).set(
      "db",
      db,
    );
    await next();
  });
  app.route("/api/auth", authRoutes);

  return { app, env, db };
}

test("auth login lockout - locks out after 5 failed login attempts", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const time = new FakeTime(new Date("2026-02-18T00:00:00.000Z"));
  try {
    const { app, env } = await createAuthTestApp(hashedPassword);
    const headers = { "CF-Connecting-IP": "198.51.100.24" };

    for (let i = 0; i < 4; i++) {
      const { res } = await request(
        app,
        env,
        "/api/auth/login",
        {
          password: "wrong-password",
        },
        headers,
      );
      expect(res.status).toEqual(401);
    }

    const { res: lockoutRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "wrong-password",
      },
      headers,
    );
    expect(lockoutRes.status).toEqual(429);
    assert_not_null(lockoutRes.headers.get("Retry-After"));

    const { res: blockedRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "correct-password",
      },
      headers,
    );
    expect(blockedRes.status).toEqual(429);
  } finally {
    time.restore();
  }
});

test("auth login lockout - clears lockout state after successful login", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const time = new FakeTime(new Date("2026-02-18T00:00:00.000Z"));
  try {
    const { app, env } = await createAuthTestApp(hashedPassword);
    const headers = { "CF-Connecting-IP": "198.51.100.25" };

    for (let i = 0; i < 4; i++) {
      const { res } = await request(
        app,
        env,
        "/api/auth/login",
        {
          password: "wrong-password",
        },
        headers,
      );
      expect(res.status).toEqual(401);
    }

    const { res: successRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "correct-password",
      },
      headers,
    );
    expect(successRes.status).toEqual(200);

    const { res: retryRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "wrong-password",
      },
      headers,
    );
    expect(retryRes.status).toEqual(401);
  } finally {
    time.restore();
  }
});

test("auth login lockout - allows retries again after lockout window passes", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const time = new FakeTime(new Date("2026-02-18T00:00:00.000Z"));
  try {
    const { app, env } = await createAuthTestApp(hashedPassword);
    const headers = { "CF-Connecting-IP": "198.51.100.26" };

    for (let i = 0; i < LOGIN_LOCKOUT_CONFIG.maxFailedAttempts; i++) {
      await request(
        app,
        env,
        "/api/auth/login",
        { password: "wrong-password" },
        headers,
      );
    }

    const { res: lockedRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "wrong-password",
      },
      headers,
    );
    expect(lockedRes.status).toEqual(429);

    time.tick(LOGIN_LOCKOUT_CONFIG.lockoutMs + 1_000);

    const { res: postWindowRes } = await request(
      app,
      env,
      "/api/auth/login",
      {
        password: "wrong-password",
      },
      headers,
    );
    expect(postWindowRes.status).toEqual(401);
  } finally {
    time.restore();
  }
});

test("password login first run creates the fixed owner actor", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const { app, env, db } = await createAuthTestApp(
    hashedPassword,
    {},
    {
      existingOwner: false,
    },
  );

  const { res, body } = await request(
    app,
    env,
    "/api/auth/login",
    {
      password: "correct-password",
    },
    { "CF-Connecting-IP": "198.51.100.27" },
  );

  expect(res.status).toEqual(200);
  expect(body).toEqual({ success: true });
  expect(await db.select().from(actors)).toHaveLength(1);
});

test("password login - stores a hashed session id and sets SameSite=Strict cookie", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const { app, env, db } = await createAuthTestApp(hashedPassword, {
    YURUCOMMU_SESSION_HASH_SALT: "test-salt",
  });

  const { res } = await request(
    app,
    env,
    "/api/auth/login",
    {
      password: "correct-password",
    },
    { "CF-Connecting-IP": "198.51.100.40" },
  );

  expect(res.status).toEqual(200);

  // The persisted session-row key must be the salted SHA-256, never the raw id.
  const inserted = await db.select().from(sessions);
  expect(inserted.length).toEqual(1);
  const storedId = inserted[0].id;
  if (typeof storedId !== "string") {
    throw new Error("expected stored session id to be a string");
  }
  expect(storedId.startsWith("sha256:")).toEqual(true);
  // accessToken mirrors the same hashed key.
  expect(inserted[0].accessToken).toEqual(storedId);

  const setCookie = res.headers.get("set-cookie") ?? "";
  // The cookie carries the raw id (not the hashed key) with Strict flags.
  expect(/(^|[^a-z])session=/i.test(setCookie)).toEqual(true);
  expect(setCookie.includes(storedId)).toEqual(false);
  expect(/SameSite=Strict/i.test(setCookie)).toEqual(true);
  expect(/HttpOnly/i.test(setCookie)).toEqual(true);
  expect(/Secure/i.test(setCookie)).toEqual(true);
});

test("mobile password login returns a host bearer and does not set a cookie", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const { app, env, db } = await createAuthTestApp(hashedPassword, {
    YURUCOMMU_SESSION_HASH_SALT: "test-salt",
  });

  const { res, body } = await request(
    app,
    env,
    "/api/auth/mobile/login",
    { password: "correct-password" },
    { "CF-Connecting-IP": "198.51.100.41" },
  );

  expect(res.status).toEqual(200);
  expect(res.headers.get("set-cookie")).toBeNull();
  expect(body).toMatchObject({
    token_type: "Bearer",
    expires_in: 30 * 24 * 60 * 60,
  });
  const token = (body as { access_token?: unknown }).access_token;
  expect(typeof token).toEqual("string");
  expect((token as string).startsWith("sha256:")).toEqual(false);
  expect((await db.select().from(sessions))[0]?.id).not.toEqual(token);
});

test("mobile password login preserves leading and trailing whitespace", async () => {
  const password = " correct password ";
  const hashedPassword = await hashPassword(password);
  const { app, env } = await createAuthTestApp(hashedPassword);

  const { res } = await request(
    app,
    env,
    "/api/auth/mobile/login",
    { password },
    { "CF-Connecting-IP": "198.51.100.42" },
  );

  expect(res.status).toEqual(200);
});

test("mobile bearer logout revokes the host session", async () => {
  const hashedPassword = await hashPassword("correct-password");
  const { app, env, db } = await createAuthTestApp(hashedPassword);
  const login = await request(
    app,
    env,
    "/api/auth/mobile/login",
    { password: "correct-password" },
    { "CF-Connecting-IP": "198.51.100.43" },
  );
  const token = (login.body as { access_token: string }).access_token;
  expect(await db.select().from(sessions)).toHaveLength(1);

  const logout = await request(
    app,
    env,
    "/api/auth/logout",
    {},
    { Authorization: `Bearer ${token}` },
  );

  expect(logout.res.status).toBe(200);
  expect(logout.body).toEqual({ success: true });
  expect(await db.select().from(sessions)).toHaveLength(0);
});

test.each([
  [
    "request failure",
    {
      phase: "request",
      kind: "upstream_response_error",
    },
  ],
  [
    "HTTP refusal",
    {
      response: new Response("private-upstream-marker", {
        status: 502,
        statusText: "private-upstream-marker",
      }),
      phase: "response-status",
      kind: "upstream_error",
      status: 502,
    },
  ],
  [
    "malformed response body",
    {
      response: new Response("{private-upstream-marker"),
      phase: "response-body",
      kind: "upstream_response_error",
    },
  ],
  [
    "successful response without an access token",
    {
      response: Response.json({
        access_token: null,
        id_token: "private-upstream-marker",
      }),
      phase: "response-body",
      kind: "invalid_token_response",
    },
  ],
])(
  "OAuth token %s returns to login without creating a session or reusing the code",
  async (_name, { phase, kind, ...http }) => {
    const origin = "https://yuru.test";
    const issuer = "https://accounts.test";
    const { app, env, db } = await createAuthTestApp(
      "",
      {
        APP_URL: origin,
        OIDC_ISSUER_URL: issuer,
        OIDC_CLIENT_ID: "client",
      },
      { existingOwner: false },
    );
    const login = await app.fetch(
      new Request(`${origin}/api/auth/login/takos`),
      env,
    );
    expect(login.status).toBe(302);
    const authorization = new URL(login.headers.get("location")!);
    expect(authorization.origin).toBe(issuer);
    const state = authorization.searchParams.get("state");
    const nonceCookie = login.headers.get("set-cookie")?.split(";")[0];
    expect(state).toBeTruthy();
    expect(nonceCookie).toStartWith("oauth_nonce=");
    const callback = new URL("/api/auth/callback/takos", origin);
    callback.search = new URLSearchParams({
      code: "test-code",
      state: state!,
    }).toString();
    const complete = () =>
      app.fetch(
        new Request(callback, { headers: { cookie: nonceCookie! } }),
        env,
      );
    const exchange = spyOn(globalThis, "fetch");
    if ("response" in http) {
      exchange.mockResolvedValue(http.response);
    } else {
      exchange.mockRejectedValue(
        new DOMException("private-upstream-marker", "AbortError"),
      );
    }
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await complete();
      expect(failed.status).toBe(302);
      expect(failed.headers.get("location")).toBe(
        "/?error=token_exchange_failed",
      );
      expect(
        failed.headers
          .getSetCookie()
          .some((cookie) => cookie.startsWith("session=")),
      ).toBe(false);
      const diagnostic = log.mock.calls
        .map(([line]) => String(line))
        .find((line) => line.includes("auth.oauth.token_exchange_failed"));
      expect(diagnostic).toContain(`"phase":"${phase}"`);
      expect(diagnostic).toContain(`"error_kind":"${kind}"`);
      expect(diagnostic).toMatch(/"elapsed_ms":\d+/);
      if ("status" in http) {
        expect(diagnostic).toContain(`"status":${http.status}`);
      }
      expect(diagnostic).not.toContain("private-upstream-marker");
      expect(diagnostic).not.toContain(issuer);
      expect(diagnostic).not.toContain("test-code");
      const replayed = await complete();
      expect(replayed.headers.get("location")).toBe("/?error=invalid_state");
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(exchange).toHaveBeenCalledWith(
        `${issuer}/oauth/token`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(await db.select().from(actors)).toHaveLength(0);
      expect(await db.select().from(sessions)).toHaveLength(0);
    } finally {
      exchange.mockRestore();
      log.mockRestore();
    }
  },
);

test.each(["put", "get", "delete"] as const)(
  "an OAuth state %s failure returns to sign-in without exchanging the code",
  async (operation) => {
    const origin = "https://yuru.test";
    const issuer = "https://accounts.test";
    const kv = new MockKVNamespace();
    const { app, env, db } = await createAuthTestApp(
      "",
      {
        KV: kv,
        APP_URL: origin,
        OIDC_ISSUER_URL: issuer,
        OIDC_CLIENT_ID: "client",
      },
      { existingOwner: false },
    );
    const start = () =>
      app.fetch(new Request(`${origin}/api/auth/login/takos`), env);
    const started = operation === "put" ? undefined : await start();
    const exchange = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("unexpected outside request"),
    );
    const storage = spyOn(kv, operation).mockRejectedValue(
      new Error("private storage diagnostic"),
    );
    try {
      let result: Response;
      if (started) {
        expect(started.status).toBe(302);
        const authorize = new URL(started.headers.get("location")!);
        const nonce = started.headers.get("set-cookie")?.split(";")[0];
        expect(nonce).toStartWith("oauth_nonce=");
        const callback = new URL("/api/auth/callback/takos", origin);
        callback.search = new URLSearchParams({
          code: "test-code",
          state: authorize.searchParams.get("state")!,
        }).toString();
        result = await app.fetch(
          new Request(callback, { headers: { cookie: nonce! } }),
          env,
        );
      } else {
        result = await start();
      }
      expect(result.status).toBe(302);
      expect(result.headers.get("location")).toBe(
        "/?error=temporarily_unavailable",
      );
      expect(result.headers.getSetCookie()).toHaveLength(0);
      expect(await result.text()).not.toContain("private storage diagnostic");
      expect(exchange).not.toHaveBeenCalled();
      expect(await db.select().from(actors)).toHaveLength(0);
      expect(await db.select().from(sessions)).toHaveLength(0);
    } finally {
      storage.mockRestore();
      exchange.mockRestore();
    }
    const fresh = await start();
    expect(fresh.status).toBe(302);
    expect(new URL(fresh.headers.get("location")!).origin).toBe(issuer);
    expect(fresh.headers.get("set-cookie")).toStartWith("oauth_nonce=");
  },
);

/** Helper: assert value is not null */
function assert_not_null<T>(value: T | null): asserts value is T {
  if (value === null) {
    throw new Error("Expected value to not be null");
  }
}
