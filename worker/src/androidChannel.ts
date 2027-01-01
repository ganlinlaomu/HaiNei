import type { Env } from "./types";

type SocketState = {
  getWebSockets(): WebSocket[];
  acceptWebSocket(socket: WebSocket): void;
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
  };
};
declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket };

// One hibernating socket per signed account/device pair. Only the Worker
// binding can invoke the internal delivery method.
export class AndroidChannel {
  constructor(private state: SocketState) {}

  async fetch(request: Request) {
    if (request.method === "POST") {
      const type = await request.text();
      if (type !== "message" && type !== "call") return new Response(null, { status: 400 });
      for (const socket of this.state.getWebSockets()) {
        try {
          if (socket.readyState !== 1) continue;
          socket.send(type);
          return new Response(null, { status: 202 });
        } catch { /* reconnect will collect the pending reminder */ }
      }
      // Collapse offline reminders by category. Never store message content.
      await this.state.storage.put(type, Date.now() + (type === "call" ? 30000 : 86400000));
      return new Response(null, { status: 202 });
    }
    const pair = new WebSocketPair();
    for (const old of this.state.getWebSockets()) old.close(1000, "reconnected");
    this.state.acceptWebSocket(pair[1]);
    for (const type of ["call", "message"]) {
      const until = await this.state.storage.get<number>(type);
      if (until) {
        if (until > Date.now()) pair[1].send(type);
        await this.state.storage.delete(type);
      }
    }
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  webSocketMessage(socket: WebSocket) { socket.close(1008, "receive only"); }
  webSocketClose(socket: WebSocket) { socket.close(1000); }
  webSocketError(socket: WebSocket) { socket.close(1011); }
}

export function androidChannel(env: Env, account: string, endpoint: string) {
  if (!env.ANDROID_PUSH) throw new Error("Android channel unavailable");
  return env.ANDROID_PUSH.getByName(account + ":" + endpoint);
}

export async function connectAndroid(request: Request, env: Env) {
  const endpoint = request.headers.get("X-Device") || "";
  const auth = request.headers.get("Authorization") || "";
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
    || !/^android:[a-f0-9]{64}$/.test(endpoint) || !/^Bearer [A-Za-z0-9_-]{43}$/.test(auth)) {
    return new Response(null, { status: 401 });
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(auth.slice(7)));
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const row = await env.DB.prepare(`SELECT account_pubkey FROM hainei_push_subscriptions
    WHERE endpoint = ? AND presence_token_hash = ?`).bind(endpoint, hash).first<{ account_pubkey: string }>();
  if (!row) return new Response(null, { status: 401 });
  return androidChannel(env, row.account_pubkey, endpoint).fetch(new Request("https://internal/connect", {
    headers: { Upgrade: "websocket" },
  }));
}
