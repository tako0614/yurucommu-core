import { expect, spyOn, test } from "bun:test";

import { CallClient } from "./rtc-client.ts";
import {
  clearYurucommuApiTransport,
  setYurucommuApiTransport,
} from "./transport.ts";

test("CallClient mints a bearer-authenticated ticket before opening its socket", async () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const requests: Array<{
    url: string;
    method: string;
    authorization: string | null;
    credentials: RequestCredentials | undefined;
  }> = [];
  const sockets: string[] = [];

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readonly readyState = FakeWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string | URL) {
      sockets.push(String(url));
    }

    send(): void {}
    close(): void {}
  }

  try {
    setYurucommuApiTransport({
      credentials: "omit",
      resolveUrl(path) {
        return new URL(path, "https://server.example/").toString();
      },
      getAuthHeaders() {
        return { authorization: "Bearer mobile-session" };
      },
    });
    globalThis.fetch = (async (input, init) => {
      const request = new Request(input, init);
      requests.push({
        url: request.url,
        method: request.method,
        authorization: request.headers.get("authorization"),
        credentials: init?.credentials,
      });
      return Response.json({
        ticket: "one-time-call-ticket",
        actor_ap_id: "https://server.example/ap/users/owner",
      });
    }) as typeof fetch;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const client = new CallClient();
    client.connect();
    for (let attempt = 0; attempt < 20 && sockets.length === 0; attempt++) {
      await Bun.sleep(1);
    }

    expect(requests).toEqual([
      {
        url: "https://server.example/api/rtc/ticket",
        method: "POST",
        authorization: "Bearer mobile-session",
        credentials: "omit",
      },
    ]);
    expect(sockets).toHaveLength(1);
    const socket = new URL(sockets[0]!);
    expect(socket.origin).toBe("wss://server.example");
    expect(socket.pathname).toBe("/api/rtc/socket");
    expect(socket.searchParams.get("actor")).toBe(
      "https://server.example/ap/users/owner",
    );
    expect(socket.searchParams.get("ticket")).toBe("one-time-call-ticket");

    client.disconnect();
  } finally {
    clearYurucommuApiTransport();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  }
});

test.each([
  ["actor ID", { actor_ap_id: 1, ticket: "fixture-ticket" }],
  [
    "ticket",
    { actor_ap_id: "https://server.example/ap/users/owner", ticket: 1 },
  ],
])(
  "CallClient rejects a non-string %s and cancels its retry on disconnect",
  async (_field, body) => {
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const requests: Request[] = [];
    const sockets: string[] = [];
    const errors: [string, string?][] = [];
    const timers = new Map<number, number | undefined>();
    let nextTimer = 0;

    class FakeWebSocket {
      constructor(url: string | URL) {
        sockets.push(String(url));
      }

      close(): void {}
    }

    const scheduleTimer = (_callback: () => void, delay?: number) => {
      const timer = ++nextTimer;
      timers.set(timer, delay);
      return timer;
    };
    const client = new CallClient({ maxBackoffMs: 100 });
    let restoreSetTimer: (() => void) | undefined;
    let restoreClearTimer: (() => void) | undefined;
    try {
      setYurucommuApiTransport({
        credentials: "omit",
        resolveUrl: (path) =>
          new URL(path, "https://server.example/").toString(),
        getAuthHeaders: () => ({}),
      });
      const setTimer = spyOn(globalThis, "setTimeout");
      restoreSetTimer = () => setTimer.mockRestore();
      setTimer.mockImplementation(
        scheduleTimer as unknown as typeof setTimeout,
      );
      const clearTimer = spyOn(globalThis, "clearTimeout");
      restoreClearTimer = () => clearTimer.mockRestore();
      clearTimer.mockImplementation((timer) => {
        timers.delete(Number(timer));
      });
      globalThis.fetch = (async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json(body);
      }) as typeof fetch;
      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      client.on("error", (...args) => errors.push(args));

      client.connect();
      await Bun.sleep(0);

      expect(requests.map(({ method, url }) => [method, url])).toEqual([
        ["POST", "https://server.example/api/rtc/ticket"],
      ]);
      expect(sockets).toEqual([]);
      expect(errors).toEqual([
        ["socket_ticket_failed", "Error: bad ticket response"],
      ]);

      const retryTimers = [...timers].filter(([, delay]) => delay === 100);
      expect(retryTimers).toHaveLength(1);
      const [retryTimer] = retryTimers[0]!;
      client.disconnect();
      expect(timers.has(retryTimer)).toBe(false);
    } finally {
      try {
        client.disconnect();
      } finally {
        clearYurucommuApiTransport();
        globalThis.fetch = originalFetch;
        globalThis.WebSocket = originalWebSocket;
        restoreClearTimer?.();
        restoreSetTimer?.();
      }
    }
  },
);

test("CallClient preserves the initial invite and offer until the ticket socket opens", async () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const originalNavigator = globalThis.navigator;
  const originalPeerConnection = globalThis.RTCPeerConnection;
  const sockets: FakeCallSocket[] = [];

  class FakeCallSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = FakeCallSocket.CONNECTING;
    readonly sent: unknown[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      sockets.push(this);
    }

    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }

    open(): void {
      this.readyState = FakeCallSocket.OPEN;
      this.onopen?.();
    }

    close(): void {}
  }

  class FakePeerConnection {
    connectionState = "new";
    onicecandidate: ((event: { candidate: null }) => void) | null = null;
    ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;

    addTrack(): void {}
    async createOffer(): Promise<RTCSessionDescriptionInit> {
      return { type: "offer", sdp: "offer-sdp" };
    }
    async setLocalDescription(): Promise<void> {}
    getSenders(): RTCRtpSender[] {
      return [];
    }
    close(): void {}
  }

  try {
    setYurucommuApiTransport({
      credentials: "include",
      resolveUrl(path) {
        return new URL(path, "https://server.example/").toString();
      },
      getAuthHeaders() {
        return {};
      },
    });
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/rtc/calls") {
        return Response.json({ callId: "call-1", iceServers: [] });
      }
      if (url.pathname === "/api/rtc/ticket") {
        return Response.json({
          ticket: "ticket-1",
          actor_ap_id: "https://server.example/ap/users/owner",
        });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch;
    globalThis.WebSocket = FakeCallSocket as unknown as typeof WebSocket;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          async getUserMedia() {
            return {
              getTracks: () => [],
              getAudioTracks: () => [],
              getVideoTracks: () => [],
            };
          },
        },
      },
    });
    globalThis.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;

    const client = new CallClient();
    await client.startCall("https://peer.example/ap/users/alice", {
      audio: true,
      video: false,
    });
    for (let attempt = 0; attempt < 20 && sockets.length === 0; attempt++) {
      await Bun.sleep(1);
    }
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent).toEqual([]);

    sockets[0]!.open();
    expect(sockets[0]!.sent.map((frame) => (frame as { t: string }).t)).toEqual(
      ["hello", "invite", "offer"],
    );
    client.disconnect();
  } finally {
    clearYurucommuApiTransport();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
    globalThis.RTCPeerConnection = originalPeerConnection;
  }
});

test("CallClient stops late media and sends no offer after hangup during permission", async () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const originalNavigator = globalThis.navigator;
  const originalPeerConnection = globalThis.RTCPeerConnection;
  const sockets: FakeCallSocket[] = [];
  let mediaRequested = false;
  let resolveMedia!: (stream: MediaStream) => void;
  let stoppedTracks = 0;

  class FakeCallSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = FakeCallSocket.CONNECTING;
    readonly sent: unknown[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = FakeCallSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }

    close(): void {}
  }

  class FakePeerConnection {
    connectionState = "new";
    onicecandidate: ((event: { candidate: null }) => void) | null = null;
    ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;

    addTrack(): void {}
    async createOffer(): Promise<RTCSessionDescriptionInit> {
      return { type: "offer", sdp: "stale-offer" };
    }
    async setLocalDescription(): Promise<void> {}
    getSenders(): RTCRtpSender[] {
      return [];
    }
    close(): void {}
  }

  try {
    setYurucommuApiTransport({
      credentials: "include",
      resolveUrl(path) {
        return new URL(path, "https://server.example/").toString();
      },
      getAuthHeaders() {
        return {};
      },
    });
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/rtc/calls") {
        return Response.json({ callId: "call-late-media", iceServers: [] });
      }
      if (url.pathname === "/api/rtc/ticket") {
        return Response.json({
          ticket: "ticket-late-media",
          actor_ap_id: "https://server.example/ap/users/owner",
        });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch;
    globalThis.WebSocket = FakeCallSocket as unknown as typeof WebSocket;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia() {
            mediaRequested = true;
            return new Promise<MediaStream>((resolve) => {
              resolveMedia = resolve;
            });
          },
        },
      },
    });
    globalThis.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;

    const client = new CallClient();
    const starting = client.startCall("https://peer.example/ap/users/alice", {
      audio: true,
      video: true,
    });
    for (let attempt = 0; attempt < 20 && !mediaRequested; attempt++) {
      await Bun.sleep(1);
    }
    expect(mediaRequested).toBe(true);

    client.hangup("cancelled_during_permission");
    resolveMedia({
      getTracks: () => [
        {
          stop() {
            stoppedTracks += 1;
          },
        },
      ],
      getAudioTracks: () => [],
      getVideoTracks: () => [],
    } as unknown as MediaStream);
    await starting;
    for (let attempt = 0; attempt < 20 && sockets.length === 0; attempt++) {
      await Bun.sleep(1);
    }

    expect(stoppedTracks).toBe(1);
    expect(
      sockets.flatMap((socket) =>
        socket.sent.map((frame) => (frame as { t: string }).t),
      ),
    ).not.toContain("offer");
    client.disconnect();
  } finally {
    clearYurucommuApiTransport();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
    globalThis.RTCPeerConnection = originalPeerConnection;
  }
});
