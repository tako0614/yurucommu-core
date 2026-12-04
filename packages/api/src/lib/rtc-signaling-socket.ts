import type { ClientToHubFrame } from "../types/call.ts";
import { apiPost } from "./api/fetch.ts";
import type { CallClientOptions } from "./rtc-client.ts";
import { getYurucommuApiTransport } from "./transport.ts";

interface RtcSignalingClient {
  apiUrl(path: string): string;
  currentCall(): { readonly callId: string } | null;
  onFrame(raw: unknown): void;
  onError(...args: [code: string, message?: string]): void;
}

const MAX_PENDING_SOCKET_FRAMES = 64;

/** The call client's socket, reconnect timer, and outbound signaling queue. */
export class RtcSignalingSocket {
  private ws: WebSocket | null = null;
  private wantConnected = false;
  private backoff = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openingSocket = false;
  private readonly pendingFrames: ClientToHubFrame[] = [];

  constructor(
    private readonly options: CallClientOptions,
    private readonly client: RtcSignalingClient,
  ) {}

  private socketUrl(actorApId: string, ticket: string): string {
    const transport = getYurucommuApiTransport();
    const resolved = transport.resolveUrl(
      this.client.apiUrl("/api/rtc/socket"),
    );
    const base =
      this.options.origin ??
      (typeof location !== "undefined" ? location.origin : "http://localhost");
    const url = new URL(resolved, base);
    if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol === "https:") url.protocol = "wss:";
    else throw new Error("call socket URL must use HTTP(S)");
    url.searchParams.set("actor", actorApId);
    url.searchParams.set("ticket", ticket);
    return url.toString();
  }

  connect(): void {
    this.wantConnected = true;
    this.openSocket();
  }

  disconnect(): void {
    this.wantConnected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
    this.pendingFrames.length = 0;
  }

  private openSocket(): void {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    if (this.openingSocket) return;
    this.openingSocket = true;
    void this.openSocketWithTicket().finally(() => {
      this.openingSocket = false;
    });
  }

  private async openSocketWithTicket(): Promise<void> {
    let actorApId: string;
    let ticket: string;
    try {
      const response = await apiPost(this.client.apiUrl("/api/rtc/ticket"));
      if (!response.ok) throw new Error(`ticket ${response.status}`);
      const body = (await response.json()) as {
        actor_ap_id?: unknown;
        ticket?: unknown;
      };
      if (
        typeof body.actor_ap_id !== "string" ||
        typeof body.ticket !== "string"
      ) {
        throw new Error("bad ticket response");
      }
      actorApId = body.actor_ap_id;
      ticket = body.ticket;
    } catch (err) {
      this.client.onError("socket_ticket_failed", String(err));
      this.scheduleReconnect();
      return;
    }
    if (!this.wantConnected) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.socketUrl(actorApId, ticket));
    } catch (err) {
      this.client.onError("socket_open_failed", String(err));
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    socket.onopen = () => {
      this.backoff = 500;
      socket.send(JSON.stringify({ t: "hello" } satisfies ClientToHubFrame));
      const pending = this.pendingFrames.splice(0);
      const hasInitialInvite =
        this.client.currentCall() !== null &&
        pending.some(
          (frame) =>
            frame.t === "invite" &&
            frame.callId === this.client.currentCall()?.callId,
        );
      if (this.client.currentCall() && !hasInitialInvite) {
        socket.send(
          JSON.stringify({
            t: "resume",
            callId: this.client.currentCall()!.callId,
          } satisfies ClientToHubFrame),
        );
      }
      for (const frame of pending) socket.send(JSON.stringify(frame));
    };
    socket.onmessage = (ev) => {
      this.client.onFrame(ev.data);
    };
    socket.onclose = () => {
      if (this.ws === socket) this.ws = null;
      if (this.wantConnected) this.scheduleReconnect();
    };
    socket.onerror = () => {
      socket.close();
    };
  }

  private scheduleReconnect(): void {
    if (!this.wantConnected || this.reconnectTimer) return;
    const max = this.options.maxBackoffMs ?? 15_000;
    const delay = Math.min(this.backoff, max);
    this.backoff = Math.min(this.backoff * 2, max);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  send(frame: ClientToHubFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
      return;
    }
    if (!this.wantConnected) return;
    if (this.pendingFrames.length >= MAX_PENDING_SOCKET_FRAMES) {
      this.client.onError("socket_queue_full");
      return;
    }
    this.pendingFrames.push(frame);
  }
}
