import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from "nostr-tools";
import { handleRequest } from "../worker/src/index";
import {
  createVapidHeaders,
  savePushSubscription, testOwnPush,
  encryptPushPayload,
  GENERIC_PUSH_PAYLOAD,
  MESSAGE_PUSH_PAYLOAD,
  PUSH_SUBSCRIPTION_STALE_SECONDS,
  pushPayloadForType,
  replacePushAuthorizationPolicy,
  sanitizePushRecipients,
  triggerGenericPush,
} from "../worker/src/push";
import {
  enablePushNotifications,
  disablePushNotifications, testPushNotification,
  pushEnabledForAccount,
  pushServiceErrorMessage,
  resolvePushWorkerBaseUrl,
  syncPushAuthorizationPolicy,
  triggerGenericPush as triggerFrontendPush,
} from "@/services/pushNotifications";
import { accountBadgeCount, syncAppBadge } from "@/utils/appBadge";
import { pushCategoryForMessage, shouldTriggerGenericPush } from "@/nostr/messaging/service";
import { signWorkerRequest } from "@/services/workerAuth";
import { resolveHaiNeiWorkerBaseUrl } from "@/services/workerUrl";

const ACCOUNT = "a".repeat(64);
const OTHER = "b".repeat(64);
const MESSAGE_ID = "1".repeat(64);
const SECOND_MESSAGE_ID = "2".repeat(64);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let vapidPublicKey = "";
let vapidPrivateKey = "";
let subscriptionPublicKey = "";
let subscriptionPrivateKey: CryptoKey;
let subscriptionAuth = "";

function toArrayBuffer(value: Uint8Array) {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function base64UrlEncode(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string) {
  const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(decoded, character => character.charCodeAt(0));
}

async function testHkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", toArrayBuffer(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF",
    hash: "SHA-256",
    salt: toArrayBuffer(salt),
    info: toArrayBuffer(info),
  }, key, length * 8));
}

class MemoryStorage implements Storage {
  data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, value); }
}

class PushD1 {
  challenges = new Map<string, { expires_at: number; used_at: number | null; pubkey: string | null }>();
  subscriptions = new Map<string, { account_pubkey: string; endpoint: string; p256dh: string; auth: string; created_at?: number; updated_at?: number }>();
  authorizations = new Map<string, { recipient_pubkey: string; sender_pubkey: string; expires_at: number; updated_at: number }>();
  deliveries = new Map<string, { status: "sending" | "sent"; updated_at: number }>();
  rateLimits = new Map<string, number>();

  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    const previous = new Map(this.authorizations);
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    } catch (error) { this.authorizations = previous; throw error; }
  }

  prepare(sql: string) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    return this.bound(normalized, []);
  }

  private bound(sql: string, values: unknown[]): any {
    return {
      bind: (...next: unknown[]) => this.bound(sql, next),
      first: async () => {
        if (sql.includes("FROM hainei_auth_challenges")) return this.challenges.get(String(values[0])) || null;
        if (sql.startsWith("SELECT account_pubkey, endpoint, p256dh, auth FROM hainei_push_subscriptions")) {
          return this.subscriptions.get(`${values[0]}|${values[1]}`) || null;
        }
        if (sql.startsWith("SELECT endpoint FROM hainei_push_subscriptions")) {
          const row = this.subscriptions.get(`${values[0]}|${values[1]}`);
          return row ? { endpoint: row.endpoint } : null;
        }
        if (sql.startsWith("SELECT COUNT(*) AS count FROM hainei_push_subscriptions")) {
          return { count: [...this.subscriptions.values()].filter(row => row.account_pubkey === values[0]).length };
        }
        return null;
      },
      all: async () => {
        if (sql.includes("FROM hainei_push_subscriptions AS s")) {
          const sender = String(values[0]);
          const now = Number(values[1]);
          const recipients = values.slice(2).map(String);
          return {
            results: [...this.subscriptions.values()].filter(row => {
              if (!recipients.includes(row.account_pubkey)) return false;
              const grant = this.authorizations.get(`${row.account_pubkey}|${sender}`);
              return !!grant && grant.expires_at > now;
            }),
          };
        }
        if (sql.includes("FROM hainei_push_subscriptions")) {
          return { results: [...this.subscriptions.values()].filter(row => values.includes(row.account_pubkey)) };
        }
        return { results: [] };
      },
      run: async () => {
        if (sql.startsWith("INSERT INTO hainei_rate_limits")) {
          const bucket = String(values[0]);
          const limit = Number(values[3]);
          const count = this.rateLimits.get(bucket) || 0;
          if (count >= limit) return { meta: { changes: 0 } };
          this.rateLimits.set(bucket, count + 1);
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM hainei_rate_limits")) {
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM hainei_auth_challenges")) {
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO hainei_auth_challenges")) {
          this.challenges.set(String(values[0]), { expires_at: Number(values[2]), used_at: null, pubkey: null });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE hainei_auth_challenges")) {
          const row = this.challenges.get(String(values[2]));
          if (!row || row.used_at !== null || row.expires_at <= Number(values[3])) return { meta: { changes: 0 } };
          row.used_at = Number(values[0]);
          row.pubkey = String(values[1]);
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO hainei_push_subscriptions")) {
          const account = String(values[0]);
          const endpoint = String(values[1]);
          const key = `${account}|${endpoint}`;
          const current = this.subscriptions.get(key);
          this.subscriptions.set(key, {
            account_pubkey: account,
            endpoint,
            p256dh: String(values[2]),
            auth: String(values[3]),
            created_at: current?.created_at ?? Number(values[4]),
            updated_at: Number(values[5]),
          });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_subscriptions") && sql.includes("endpoint NOT IN")) {
          const account = String(values[0]);
          const limit = Number(values[2]);
          const rows = [...this.subscriptions.values()]
            .filter(row => row.account_pubkey === account)
            .sort((left, right) =>
              Number(right.updated_at || 0) - Number(left.updated_at || 0)
              || Number(right.created_at || 0) - Number(left.created_at || 0)
              || right.endpoint.localeCompare(left.endpoint)
            );
          const keep = new Set(rows.slice(0, limit).map(row => row.endpoint));
          let changes = 0;
          for (const [key, row] of [...this.subscriptions.entries()]) {
            if (row.account_pubkey === account && !keep.has(row.endpoint)) {
              this.subscriptions.delete(key);
              changes += 1;
            }
          }
          return { meta: { changes } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_subscriptions") && sql.includes("updated_at < ?")) {
          let changes = 0;
          for (const [key, row] of [...this.subscriptions.entries()]) {
            if (row.account_pubkey === values[0] && row.endpoint !== values[1] && Number(row.updated_at) < Number(values[2])) {
              this.subscriptions.delete(key);
              changes += 1;
            }
          }
          return { meta: { changes } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_subscriptions")) {
          const removed = this.subscriptions.delete(`${values[0]}|${values[1]}`);
          return { meta: { changes: removed ? 1 : 0 } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_authorizations")) {
          const recipient = String(values[0]);
          let changes = 0;
          for (const key of [...this.authorizations.keys()]) {
            if (key.startsWith(`${recipient}|`)) {
              this.authorizations.delete(key);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (sql.startsWith("INSERT INTO hainei_push_authorizations")) {
          const recipient = String(values[0]);
          const sender = String(values[1]);
          this.authorizations.set(`${recipient}|${sender}`, {
            recipient_pubkey: recipient,
            sender_pubkey: sender,
            expires_at: Number(values[2]),
            updated_at: Number(values[3]),
          });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO hainei_push_deliveries")) {
          const key = `${values[0]}|${values[1]}|${values[2]}|${values[3]}`;
          const current = this.deliveries.get(key);
          const now = Number(values[4]);
          const staleBefore = Number(values[5]);
          if (current?.status === "sent" || (current && current.updated_at > staleBefore)) return { meta: { changes: 0 } };
          this.deliveries.set(key, { status: "sending", updated_at: now });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE hainei_push_deliveries")) {
          const key = `${values[1]}|${values[2]}|${values[3]}|${values[4]}`;
          const current = this.deliveries.get(key);
          if (!current) return { meta: { changes: 0 } };
          this.deliveries.set(key, { status: "sent", updated_at: Number(values[0]) });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_deliveries WHERE sender_pubkey")) {
          const key = `${values[0]}|${values[1]}|${values[2]}|${values[3]}`;
          const removed = this.deliveries.delete(key);
          return { meta: { changes: removed ? 1 : 0 } };
        }
        if (sql.startsWith("DELETE FROM hainei_push_deliveries")) {
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
    };
  }
}

function pushEnv(db = new PushD1(), configured = true) {
  return {
    DB: db,
    BLOSSOM: { fetch: vi.fn() },
    BLOSSOM_SERVICE_TOKEN: "secret",
    ...(configured ? {
      VAPID_PUBLIC_KEY: vapidPublicKey,
      VAPID_PRIVATE_KEY: vapidPrivateKey,
      VAPID_SUBJECT: "mailto:admin@hainei.app",
    } : {}),
  } as any;
}

async function authenticatedBody(
  env: any,
  secret: Uint8Array,
  path: string,
  extra: Record<string, unknown>,
) {
  const challengeResponse = await handleRequest(new Request("https://worker.test/api/auth/challenge", {
    method: "POST",
    headers: { "CF-Connecting-IP": "203.0.113.10" },
  }), env);
  const { challenge, expiresAt } = await challengeResponse.json() as { challenge: string; expiresAt: number };
  const account = getPublicKey(secret);
  const event = await signWorkerRequest(
    async template => finalizeEvent(template, secret),
    account,
    {
      action: "hainei_push",
      challenge,
      expiresAt,
      url: `https://worker.test${path}`,
      method: "POST",
      payload: extra,
      content: "Authorize HaiNei push action",
    },
  );
  return { ...extra, challenge, event };
}

beforeAll(async () => {
  const vapidKeys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const vapidPublic = new Uint8Array(await crypto.subtle.exportKey("raw", vapidKeys.publicKey));
  const vapidPrivate = await crypto.subtle.exportKey("jwk", vapidKeys.privateKey);
  vapidPublicKey = base64UrlEncode(vapidPublic);
  vapidPrivateKey = vapidPrivate.d!;

  const subscriptionKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  subscriptionPrivateKey = subscriptionKeys.privateKey;
  subscriptionPublicKey = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", subscriptionKeys.publicKey)));
  subscriptionAuth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
});

beforeEach(() => vi.stubGlobal("localStorage", new MemoryStorage()));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("privacy-preserving push and badge", () => {
  it("routes only a generic type to the recipient's Android channel", async () => {
    const db = new PushD1();
    const env = pushEnv(db, false);
    const endpoint = "android:" + "c".repeat(64);
    const send = vi.fn(async () => new Response(null, { status: 202 }));
    env.ANDROID_PUSH = { getByName: vi.fn(() => ({ fetch: send })) };
    await savePushSubscription(env, OTHER, { endpoint });
    authorize(db);
    expect((await triggerGenericPush(env, ACCOUNT, [OTHER], "message", MESSAGE_ID)).sent).toBe(1);
    expect(env.ANDROID_PUSH.getByName).toHaveBeenCalledWith(OTHER + ":" + endpoint);
    expect(await send.mock.calls[0][0].text()).toBe("message");
    const denied = await handleRequest(new Request("https://app.test/api/push/android", {
      headers: { Upgrade: "websocket", "X-Device": endpoint },
    }), env);
    expect(denied.status).toBe(401);
    expect(send).toHaveBeenCalledOnce();
  });

  it("delivers generic Android notifications without VAPID and expires only unregistered tokens", async () => {
    const db = new PushD1();
    const env = pushEnv(db, false);
    const token = "a".repeat(22) + ":" + "b".repeat(140);
    const endpoint = "fcm:" + token;
    await expect(savePushSubscription(env, OTHER, { endpoint })).rejects.toThrow("fcm_not_configured");
    const pair = await crypto.subtle.generateKey({
      name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
    }, true, ["sign", "verify"]);
    const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    env.FCM_SERVICE_ACCOUNT = JSON.stringify({
      client_email: "worker@example.test", project_id: "hainei-test",
      private_key: "-----BEGIN PRIVATE KEY-----\n" + btoa(String.fromCharCode(...bytes)) + "\n-----END PRIVATE KEY-----",
    });
    await expect(savePushSubscription(env, OTHER, { endpoint: "fcm:https://example.test" })).rejects.toThrow();
    await savePushSubscription(env, OTHER, { endpoint });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "access", expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ name: "sent" }))
      .mockResolvedValueOnce(Response.json({ error: {} }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    await triggerGenericPush(env, ACCOUNT, [OTHER], "message", MESSAGE_ID);
    expect(fetchMock).not.toHaveBeenCalled();
    authorize(db);
    const result = await triggerGenericPush(env, ACCOUNT, [OTHER], "message", MESSAGE_ID,
      [{ recipient: OTHER, eventId: SECOND_MESSAGE_ID, relays: ["wss://relay.test"] }]);
    expect(result.sent).toBe(1);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("https://fcm.googleapis.com/v1/projects/hainei-test/messages:send");
    expect(init.headers.Authorization).toBe("Bearer access");
    expect(JSON.parse(init.body).message).toEqual({
      token, notification: { title: "HaiNei", body: "你有新的私信消息" },
      android: { priority: "HIGH", ttl: "60s", notification: { channel_id: "hainei_message", default_sound: true } },
    });
    expect((await testOwnPush(env, OTHER, endpoint)).failed).toBe(1);
    expect(db.subscriptions.size).toBe(1);
    expect((await testOwnPush(env, OTHER, endpoint)).expired).toBe(1);
    expect(db.subscriptions.size).toBe(0);
  });

  it("registers, tests and detaches a native device without browser notification APIs", async () => {
    vi.stubEnv("VITE_ANDROID_FCM", "true");
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, Capacitor: {
      isNativePlatform: () => true, getPlatform: () => "android", isPluginAvailable: () => true,
    } });
    const listeners = new Map();
    const token = "a".repeat(22) + ":" + "b".repeat(140);
    const plugin = {
      addListener: async (name, cb) => { listeners.set(name, cb); return { remove: () => listeners.delete(name) }; },
      checkPermissions: async () => ({ receive: "prompt" }),
      requestPermissions: vi.fn(async () => ({ receive: "granted" })),
      register: async () => listeners.get("registration")({ value: token }),
      createChannel: vi.fn(),
    };
    vi.doMock("@capacitor/push-notifications", () => ({ PushNotifications: plugin }));
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({ presenceToken: "t".repeat(43) }))
      .mockResolvedValueOnce(Response.json({ subscriptionsFound: 1, sent: 1 }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", post);
    const sign = async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any;
    try {
      await enablePushNotifications(ACCOUNT, sign, [OTHER]);
      expect(listeners.size).toBe(0);
      expect(plugin.requestPermissions).toHaveBeenCalledOnce();
      expect(plugin.createChannel).toHaveBeenCalledTimes(2);
      expect(JSON.parse(post.mock.calls[0][1].body).subscription).toEqual({ endpoint: "fcm:" + token });
      await testPushNotification(ACCOUNT, sign);
      await disablePushNotifications(ACCOUNT, sign);
      expect(post.mock.calls.map(call => new URL(call[0]).pathname)).toEqual(["/api/push/sync", "/api/push/test", "/api/push/unsubscribe"]);
      expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
    } finally {
      vi.doUnmock("@capacitor/push-notifications");
      vi.unstubAllEnvs();
    }
  });

  it("does not send a push request after its Android signing deadline", async () => {
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, Capacitor: {
      isNativePlatform: () => true, getPlatform: () => "android", isPluginAvailable: () => true,
    } });
    localStorage.setItem(`hainei_push_endpoint_${ACCOUNT}`, "android:" + "c".repeat(64));
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    vi.useFakeTimers();
    let finishSigning!: () => void;
    const sign = vi.fn((event: EventTemplate) =>
      new Promise<VerifiedEvent>(resolve => {
        finishSigning = () => resolve({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" } as any);
      }));
    const result = expect(testPushNotification(ACCOUNT, sign)).rejects.toThrow("等待推送授权签名超时");
    await vi.waitFor(() => expect(sign).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    finishSigning();
    await vi.advanceTimersByTimeAsync(0);
    expect(post).not.toHaveBeenCalled();
  });

  it("times out an Android push response that stalls after headers", async () => {
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, Capacitor: {
      isNativePlatform: () => true, getPlatform: () => "android", isPluginAvailable: () => true,
    } });
    localStorage.setItem(`hainei_push_endpoint_${ACCOUNT}`, "android:" + "c".repeat(64));
    const post = vi.fn((_url: string, init: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true });
      },
    }))));
    vi.stubGlobal("fetch", post);
    vi.useFakeTimers();
    const result = expect(testPushNotification(ACCOUNT,
      async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any))
      .rejects.toThrow("推送服务请求超时");
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(post.mock.calls[0][1].signal?.aborted).toBe(true);
  });

  function addSubscription(db: PushD1, endpoint = "https://web.push.apple.com/QWxhZGRpbjpvcGVuIHNlc2FtZQ") {
    const row = { account_pubkey: OTHER, endpoint, p256dh: subscriptionPublicKey, auth: subscriptionAuth };
    db.subscriptions.set(`${OTHER}|${endpoint}`, row);
    return row;
  }

  function authorize(db: PushD1, sender = ACCOUNT, recipient = OTHER) {
    db.authorizations.set(`${recipient}|${sender}`, {
      recipient_pubkey: recipient,
      sender_pubkey: sender,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      updated_at: Math.floor(Date.now() / 1000),
    });
  }

  it("uses one Worker URL policy for push, account state, and media sessions", () => {
    expect(resolvePushWorkerBaseUrl(undefined, "https://app.example", true))
      .toBe("https://hainei-media.noster.workers.dev");
    expect(resolveHaiNeiWorkerBaseUrl(undefined, "https://app.example", true))
      .toBe("https://hainei-media.noster.workers.dev");
    expect(resolvePushWorkerBaseUrl("", "https://app.example", false))
      .toBe("https://app.example");
    expect(resolvePushWorkerBaseUrl("https://custom.worker.dev/", "https://app.example", true))
      .toBe("https://custom.worker.dev");

    for (const file of ["src/services/pushNotifications.ts", "src/services/accountStateSync.ts", "src/services/mediaSession.ts"]) {
      expect(readFileSync(file, "utf8")).toContain("haineiWorkerBaseUrl");
    }
  });

  it("serves the POST public-key route and reports missing VAPID config explicitly", async () => {
    const configured = await handleRequest(new Request("https://worker.test/api/push/public-key", { method: "POST" }), pushEnv());
    expect(configured.status).toBe(200);
    expect(await configured.json()).toEqual({ publicKey: vapidPublicKey });

    const missing = await handleRequest(new Request("https://worker.test/api/push/public-key", { method: "POST" }), pushEnv(new PushD1(), false));
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: "push_not_configured" });
  });

  it("requires a signed request for subscriptions", async () => {
    const env = pushEnv();
    const response = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: { endpoint: "https://push.test", keys: { p256dh: "x", auth: "y" } } })
    }), env);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_nostr_signature" });
  });

  it("persists and removes a subscription through authenticated routes", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const account = getPublicKey(secret);
    const subscription = { endpoint: "https://web.push.apple.com/test-subscription", keys: { p256dh: subscriptionPublicKey, auth: subscriptionAuth } };
    const subscribeBody = await authenticatedBody(env, secret, "/api/push/subscribe", { subscription });
    const subscribed = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(subscribeBody),
    }), env);
    expect(subscribed.status).toBe(201);
    expect(db.subscriptions.get(`${account}|${subscription.endpoint}`)).toMatchObject({ account_pubkey: account });

    const unsubscribeBody = await authenticatedBody(env, secret, "/api/push/unsubscribe", { endpoint: subscription.endpoint });
    const unsubscribed = await handleRequest(new Request("https://worker.test/api/push/unsubscribe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(unsubscribeBody),
    }), env);
    expect(unsubscribed.status).toBe(200);
    expect(db.subscriptions.size).toBe(0);
  });

  it("recycles the oldest stale push subscription when the device limit is reached", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const account = getPublicKey(secret);
    const recent = Math.floor(Date.now() / 1000) - 3_600;

    for (let index = 0; index < 8; index += 1) {
      const endpoint = `https://web.push.apple.com/old-${index}`;
      db.subscriptions.set(`${account}|${endpoint}`, {
        account_pubkey: account,
        endpoint,
        p256dh: subscriptionPublicKey,
        auth: subscriptionAuth,
        created_at: recent + index,
        updated_at: recent + index,
      });
    }

    const subscription = {
      endpoint: "https://web.push.apple.com/current-device",
      keys: { p256dh: subscriptionPublicKey, auth: subscriptionAuth },
    };
    const subscribeBody = await authenticatedBody(env, secret, "/api/push/subscribe", { subscription });
    const subscribed = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(subscribeBody),
    }), env);

    expect(subscribed.status).toBe(201);
    const accountRows = [...db.subscriptions.values()].filter(row => row.account_pubkey === account);
    expect(accountRows).toHaveLength(8);
    expect(accountRows.some(row => row.endpoint.endsWith("/old-0"))).toBe(false);
    expect(accountRows.some(row => row.endpoint.endsWith("/old-7"))).toBe(true);
    expect(accountRows.some(row => row.endpoint.endsWith("/current-device"))).toBe(true);
  });

  it("drops the endpoint a device replaced and subscriptions not refreshed for 30 days", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const account = getPublicKey(secret);
    const now = Math.floor(Date.now() / 1000);
    const row = (endpoint: string, updatedAt: number, owner = account) => db.subscriptions.set(`${owner}|${endpoint}`, {
      account_pubkey: owner, endpoint, p256dh: subscriptionPublicKey, auth: subscriptionAuth, created_at: updatedAt, updated_at: updatedAt,
    });
    row("https://web.push.apple.com/replaced", now - 60);
    row("https://web.push.apple.com/other-phone", now - 86_400);
    row("https://web.push.apple.com/long-gone", now - PUSH_SUBSCRIPTION_STALE_SECONDS - 60);
    row("https://web.push.apple.com/someone-else", now - PUSH_SUBSCRIPTION_STALE_SECONDS - 60, "f".repeat(64));

    const subscription = { endpoint: "https://web.push.apple.com/new", keys: { p256dh: subscriptionPublicKey, auth: subscriptionAuth } };
    const subscribeBody = await authenticatedBody(env, secret, "/api/push/subscribe", {
      subscription, previousEndpoint: "https://web.push.apple.com/replaced",
    });
    const response = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(subscribeBody),
    }), env);
    expect(response.status).toBe(201);
    expect([...db.subscriptions.values()].map(item => item.endpoint.split("/").pop()).sort())
      .toEqual(["new", "other-phone", "someone-else"]);
  });

  it("tells the worker which endpoint this device registered before", () => {
    const source = readFileSync("src/services/pushNotifications.ts", "utf8");
    expect(source).toContain("previousEndpoint: previous");
    expect(source).toContain('authenticatedPost("/api/push/sync"');
    expect(source).toContain("deviceStorage.removeItem(endpointKey(pubkey))");
  });

  it("uses only the fixed privacy-safe private-message payload", () => {
    expect(MESSAGE_PUSH_PAYLOAD).toEqual({ type: "message", title: "HaiNei", body: "你有新的私信消息", url: "/#/conversations" });
    expect(GENERIC_PUSH_PAYLOAD).toBe(MESSAGE_PUSH_PAYLOAD);
    expect(pushPayloadForType("unknown")).toBeNull();
    expect(pushPayloadForType(undefined)).toBeNull();
    expect(JSON.stringify(MESSAGE_PUSH_PAYLOAD)).not.toContain("private post text");
    expect(sanitizePushRecipients([OTHER, "private post text", ACCOUNT], ACCOUNT)).toEqual([OTHER]);
    expect(pushCategoryForMessage([["t", "hainei-dm"]])).toBe("message");
    expect(pushCategoryForMessage([["l", "hainei-interaction"], ["t", "like"]])).toBeNull();
    expect(pushCategoryForMessage([["l", "hainei-interaction"], ["t", "comment"]])).toBeNull();
    expect(pushCategoryForMessage([["l", "hainei-friendship"], ["t", "request"]])).toBeNull();
    expect(shouldTriggerGenericPush([["l", "hainei-interaction"], ["t", "like"]])).toBe(false);
    expect(shouldTriggerGenericPush([["l", "hainei-interaction"], ["t", "comment"]])).toBe(false);
    expect(shouldTriggerGenericPush([["hainei-mention", OTHER]])).toBe(false);
    expect(shouldTriggerGenericPush([["l", "hainei-friendship"], ["t", "request"]])).toBe(false);
    expect(shouldTriggerGenericPush([["t", "hainei-profile-request"]])).toBe(false);
    expect(shouldTriggerGenericPush([["t", "hainei-tombstone"]])).toBe(false);
    expect(shouldTriggerGenericPush([["t", "like"], ["liked", "false"]])).toBe(false);
  });

  it("encrypts a valid non-empty RFC 8291 aes128gcm payload", async () => {
    const payload = JSON.stringify(GENERIC_PUSH_PAYLOAD);
    const body = await encryptPushPayload(payload, subscriptionPublicKey, subscriptionAuth);
    expect(body.byteLength).toBeGreaterThan(86 + 16);
    expect(new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false)).toBe(4096);
    expect(body[20]).toBe(65);

    const salt = body.slice(0, 16);
    const applicationPublicKeyBytes = body.slice(21, 86);
    const applicationPublicKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(applicationPublicKeyBytes),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "ECDH", public: applicationPublicKey },
      subscriptionPrivateKey,
      256,
    ));
    const keyInfo = new Uint8Array([
      ...encoder.encode("WebPush: info\0"),
      ...base64UrlDecode(subscriptionPublicKey),
      ...applicationPublicKeyBytes,
    ]);
    const inputKeyMaterial = await testHkdf(sharedSecret, base64UrlDecode(subscriptionAuth), keyInfo, 32);
    const contentEncryptionKey = await testHkdf(
      inputKeyMaterial,
      salt,
      encoder.encode("Content-Encoding: aes128gcm\0"),
      16,
    );
    const nonce = await testHkdf(inputKeyMaterial, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
    const aesKey = await crypto.subtle.importKey("raw", toArrayBuffer(contentEncryptionKey), "AES-GCM", false, ["decrypt"]);
    const record = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce) },
      aesKey,
      toArrayBuffer(body.slice(86)),
    ));
    expect(record.at(-1)).toBe(2);
    expect(decoder.decode(record.slice(0, -1))).toBe(payload);
  });

  it("creates a verifiable VAPID JWT and headers for the endpoint origin", async () => {
    const now = 1_800_000_000;
    const headers = await createVapidHeaders({
      publicKey: vapidPublicKey,
      privateKey: vapidPrivateKey,
      subject: "mailto:admin@hainei.app",
    }, "https://web.push.apple.com/path/token", now);
    const token = headers.Authorization.match(/^vapid t=([^,]+), k=/)?.[1];
    expect(token).toBeTruthy();
    expect(headers["Crypto-Key"]).toBe(`p256ecdsa=${vapidPublicKey}`);

    const [encodedHeader, encodedPayload, encodedSignature] = token!.split(".");
    expect(JSON.parse(decoder.decode(base64UrlDecode(encodedHeader)))).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(decoder.decode(base64UrlDecode(encodedPayload)))).toEqual({
      aud: "https://web.push.apple.com",
      exp: now + 12 * 60 * 60,
      sub: "mailto:admin@hainei.app",
    });
    const verificationKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(base64UrlDecode(vapidPublicKey)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    await expect(crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verificationKey,
      toArrayBuffer(base64UrlDecode(encodedSignature)),
      toArrayBuffer(encoder.encode(`${encodedHeader}.${encodedPayload}`)),
    )).resolves.toBe(true);
  });

  it("reports a successful push as sent", async () => {
    const db = new PushD1();
    addSubscription(db);
    authorize(db);
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});

    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID)).resolves.toEqual({
      requested: 1, subscriptionsFound: 1, sent: 1, failed: 0, expired: 0,
    });
    expect(log).toHaveBeenCalledWith({
      endpointHost: "web.push.apple.com",
      status: 201,
      message: "push sent",
    });
    const [, request] = send.mock.calls[0] as [string, RequestInit];
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("manual");
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.headers).toMatchObject({
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "60",
    });
    expect((request.headers as Record<string, string>).Authorization).toMatch(/^vapid t=.+, k=/);
    expect((request.body as ArrayBuffer).byteLength).toBeGreaterThan(0);
  });

  it("blocks an otherwise valid sender until the recipient authorizes push", async () => {
    const db = new PushD1();
    addSubscription(db);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);

    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID)).resolves.toEqual({
      requested: 1, subscriptionsFound: 0, sent: 0, failed: 0, expired: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("lets the recipient revoke a previously authorized sender immediately", async () => {
    const db = new PushD1();
    addSubscription(db);
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    vi.spyOn(console, "info").mockImplementation(() => {});

    await replacePushAuthorizationPolicy(pushEnv(db), OTHER, [ACCOUNT]);
    await triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID);
    expect(send).toHaveBeenCalledTimes(1);

    await replacePushAuthorizationPolicy(pushEnv(db), OTHER, []);
    await triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", SECOND_MESSAGE_ID);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("deduplicates the same canonical message push", async () => {
    const db = new PushD1();
    addSubscription(db);
    authorize(db);
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    vi.spyOn(console, "info").mockImplementation(() => {});

    await triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", SECOND_MESSAGE_ID);
    await triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", SECOND_MESSAGE_ID);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("counts one message once against the recipient limit, whatever the device count", async () => {
    const db = new PushD1();
    for (const device of ["one", "two", "three"]) addSubscription(db, `https://web.push.apple.com/${device}`);
    authorize(db);
    const send = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const env = { ...pushEnv(db), PUSH_TRIGGER_PER_MINUTE_PER_RECIPIENT: "5" };

    for (let index = 0; index < 5; index++) {
      await expect(triggerGenericPush(env, ACCOUNT, [OTHER], "message", String(index).repeat(64))).resolves.toMatchObject({ sent: 3, failed: 0 });
    }
    // A retry of a delivered message is deduplicated without using budget.
    await expect(triggerGenericPush(env, ACCOUNT, [OTHER], "message", "0".repeat(64))).resolves.toMatchObject({ sent: 0, failed: 0 });
    expect(send).toHaveBeenCalledTimes(15);
    expect([...db.rateLimits.entries()].find(([bucket]) => bucket.startsWith(`push:recipient:${OTHER}`))?.[1]).toBe(5);
  });

  it("rejects custom push origins and malformed subscription keys", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const custom = {
      subscription: {
        endpoint: "https://attacker.example/push",
        keys: { p256dh: subscriptionPublicKey, auth: subscriptionAuth },
      },
    };
    const customBody = await authenticatedBody(env, secret, "/api/push/subscribe", custom);
    const customResponse = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(customBody),
    }), env);
    expect(customResponse.status).toBe(400);
    expect(await customResponse.json()).toEqual({ error: "unsupported_push_endpoint" });

    const malformed = {
      subscription: {
        endpoint: "https://web.push.apple.com/bad-key",
        keys: { p256dh: "AQ", auth: "AQ" },
      },
    };
    const malformedBody = await authenticatedBody(env, secret, "/api/push/subscribe", malformed);
    const malformedResponse = await handleRequest(new Request("https://worker.test/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(malformedBody),
    }), env);
    expect(malformedResponse.status).toBe(400);
    expect(await malformedResponse.json()).toEqual({ error: "invalid_push_subscription" });
  });

  it("does not deliver activity or unknown push categories", async () => {
    const db = new PushD1();
    addSubscription(db);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);

    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "activity")).resolves.toEqual({
      requested: 1, subscriptionsFound: 0, sent: 0, failed: 0, expired: 0,
    });
    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "unknown")).resolves.toEqual({
      requested: 1, subscriptionsFound: 0, sent: 0, failed: 0, expired: 0,
    });
    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER])).resolves.toEqual({
      requested: 1, subscriptionsFound: 0, sent: 0, failed: 0, expired: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not call the Worker trigger route for frontend activity pushes", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await triggerFrontendPush([OTHER], ACCOUNT, vi.fn(), "activity");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([404, 410])("removes and reports an expired subscription for status %i", async statusCode => {
    const db = new PushD1();
    const row = addSubscription(db);
    authorize(db);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: statusCode })));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID)).resolves.toEqual({
      requested: 1, subscriptionsFound: 1, sent: 0, failed: 0, expired: 1,
    });
    expect(db.subscriptions.has(`${OTHER}|${row.endpoint}`)).toBe(false);
  });

  it("reports other delivery failures and retains the subscription", async () => {
    const db = new PushD1();
    const row = addSubscription(db);
    authorize(db);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID)).resolves.toEqual({
      requested: 1, subscriptionsFound: 1, sent: 0, failed: 1, expired: 0, undelivered: 1,
    });
    expect(db.subscriptions.has(`${OTHER}|${row.endpoint}`)).toBe(true);
  });

  it("returns only an accepted acknowledgement from the public trigger route", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const sender = getPublicKey(secret);
    const payload = { recipientPubkeys: [OTHER], type: "message", messageId: MESSAGE_ID };
    const signedBody = await authenticatedBody(env, secret, "/api/push/trigger", payload);
    const response = await handleRequest(new Request("https://worker.test/api/push/trigger", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody),
    }), env);
    expect(sender).not.toBe(OTHER);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
  });

  it("returns a retryable error when a provider rejects a private-message push", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    addSubscription(db);
    authorize(db, getPublicKey(secret));
    const payload = { recipientPubkeys: [OTHER], type: "message", messageId: MESSAGE_ID };
    const signedBody = await authenticatedBody(env, secret, "/api/push/trigger", payload);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    const response = await handleRequest(new Request("https://worker.test/api/push/trigger", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody),
    }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "push_delivery_failed" });
  });

  it("accepts the trigger when one of the recipient's devices was reached", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    addSubscription(db, "https://web.push.apple.com/phone");
    addSubscription(db, "https://web.push.apple.com/broken-tablet");
    authorize(db, getPublicKey(secret));
    const payload = { recipientPubkeys: [OTHER], type: "message", messageId: MESSAGE_ID };
    const signedBody = await authenticatedBody(env, secret, "/api/push/trigger", payload);
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => new Response(null, { status: String(url).includes("broken") ? 503 : 201 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const response = await handleRequest(new Request("https://worker.test/api/push/trigger", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody),
    }), env);
    expect(response.status).toBe(202);
    expect(db.subscriptions.size).toBe(2);
  });

  it("tests only an authenticated account's own endpoint without requiring self-authorization", async () => {
    const db = new PushD1();
    const env = pushEnv(db);
    const secret = generateSecretKey();
    const account = getPublicKey(secret);
    const otherRow = addSubscription(db);
    const ownRow = { ...otherRow, account_pubkey: account, endpoint: "https://web.push.apple.com/own-test" };
    db.subscriptions.set(`${account}|${ownRow.endpoint}`, ownRow);
    const request = async (endpoint: string) => {
      const signedBody = await authenticatedBody(env, secret, "/api/push/test", { endpoint });
      return handleRequest(new Request("https://worker.test/api/push/test", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signedBody),
      }), env);
    };
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    expect(await (await request(otherRow.endpoint)).json()).toMatchObject({ subscriptionsFound: 0, sent: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await (await request(ownRow.endpoint)).json()).toEqual({ requested: 1, subscriptionsFound: 1, sent: 1, failed: 0, expired: 0 });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toBe(ownRow.endpoint);
    send.mockResolvedValueOnce(new Response(null, { status: 410 }));
    expect(await (await request(ownRow.endpoint)).json()).toMatchObject({ sent: 0, expired: 1 });
    expect(db.subscriptions.has(`${account}|${ownRow.endpoint}`)).toBe(false);
  });

  it("rejects unauthenticated push tests", async () => {
    const response = await handleRequest(new Request("https://worker.test/api/push/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://web.push.apple.com/test" }),
    }), pushEnv());
    expect(response.status).toBe(401);
  });

  it("reports no subscription without attempting delivery", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);

    await expect(triggerGenericPush(pushEnv(), ACCOUNT, [OTHER], "message", MESSAGE_ID)).resolves.toEqual({
      requested: 1, subscriptionsFound: 0, sent: 0, failed: 0, expired: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not expose push secrets or full endpoint URLs in diagnostics", async () => {
    const db = new PushD1();
    const row = addSubscription(db);
    authorize(db);
    const privateKey = vapidPrivateKey;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(
      new Error(`failed ${row.endpoint} ${row.p256dh} ${row.auth} ${privateKey}`),
    ));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await triggerGenericPush(pushEnv(db), ACCOUNT, [OTHER], "message", MESSAGE_ID);

    const diagnostics = JSON.stringify(log.mock.calls);
    expect(diagnostics).not.toContain(OTHER.slice(0, 12));
    expect(diagnostics).not.toContain(OTHER);
    expect(diagnostics).toContain("web.push.apple.com");
    expect(diagnostics).not.toContain(row.endpoint);
    expect(diagnostics).not.toContain(row.p256dh);
    expect(diagnostics).not.toContain(row.auth);
    expect(diagnostics).not.toContain(privateKey);
  });

  it("keeps Node createECDH and web-push out of the Worker push path", () => {
    const source = readFileSync(new URL("../worker/src/push.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/createECDH/);
    expect(source).not.toMatch(/(?:from|require\s*\()\s*["'](?:node:)?web-push["']/);
  });

  it("keeps service-worker notification wording generic (message or call) and private", () => {
    const source = readFileSync(new URL("../public/service-worker.js", import.meta.url), "utf8");
    expect(source).toContain("body: isCall ? '你有一个语音来电' : '你有新的私信消息'");
    expect(source).toContain("JSON.parse(event.data?.text() || '{}')");
    expect(source).toContain("const path = '/#/conversations'");
    expect(source).not.toMatch(/sender|pubkey|private-message content|post content/);
  });


  it("keeps foreground badge ownership in App instead of navigation chrome", () => {
    const app = readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
    const header = readFileSync(new URL("../src/components/HeaderBar.vue", import.meta.url), "utf8");
    expect(app).toContain("accountBadgeCount(");
    expect(app).toContain("syncAppBadge(");
    expect(app).toContain("directMessages.unreadCount");
    expect(app).toContain("notifications.unreadCount");
    expect(header).not.toContain("syncAppBadge(");
    expect(header).not.toContain("accountBadgeCount(");
  });

  it("sets and clears the app badge from unread count", async () => {
    const postMessage = vi.fn();
    const target = {
      setAppBadge: vi.fn(),
      clearAppBadge: vi.fn(),
      serviceWorker: {
        controller: { postMessage },
        ready: Promise.resolve({ active: { postMessage } }),
      },
    } as any;
    await syncAppBadge(3, target);
    await syncAppBadge(0, target);
    expect(target.setAppBadge).toHaveBeenCalledWith(3);
    expect(target.clearAppBadge).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenNthCalledWith(1, { type: "SYNC_APP_BADGE", count: 3, accountScope: "" });
    expect(postMessage).toHaveBeenNthCalledWith(2, { type: "SYNC_APP_BADGE", count: 0, accountScope: "" });
    expect(accountBadgeCount(OTHER, ACCOUNT, 3)).toBe(0);
    expect(accountBadgeCount(ACCOUNT, ACCOUNT, 3)).toBe(3);
    expect(accountBadgeCount(ACCOUNT, ACCOUNT, 3, ACCOUNT, 2)).toBe(5);
    expect(accountBadgeCount(ACCOUNT, OTHER, 9, ACCOUNT, 2)).toBe(2);
    expect(accountBadgeCount(ACCOUNT, ACCOUNT, 3, OTHER, 9)).toBe(3);
  });

  it("clears foreground DM unread before read-state persistence can delay the icon badge", () => {
    const source = readFileSync(new URL("../src/stores/directMessages.ts", import.meta.url), "utf8");
    const methodStart = source.indexOf("async markPeerRead(peerPubkey: string,");
    const methodEnd = source.indexOf("async hideConversation(peerPubkey: string)", methodStart);
    const method = source.slice(methodStart, methodEnd);
    const memoryClear = method.indexOf("this.unreadByConversation = { ...this.unreadByConversation");
    const badgeSync = method.indexOf("void syncAppBadge(accountBadgeCount(");
    const persistence = method.indexOf("await syncedMessageRepository.advanceReadStateResult(");
    expect(methodStart).toBeGreaterThan(-1);
    expect(memoryClear).toBeGreaterThan(-1);
    expect(badgeSync).toBeGreaterThan(memoryClear);
    expect(persistence).toBeGreaterThan(badgeSync);
    expect(method).toContain('console.warn("[dm] durable read-state persistence failed"');
  });

  it("keeps push opt-in state isolated across account switches", () => {
    localStorage.setItem(`hainei_push_enabled_${ACCOUNT}`, "1");
    expect(pushEnabledForAccount(ACCOUNT)).toBe(true);
    expect(pushEnabledForAccount(OTHER)).toBe(false);
  });

  it("maps deployment and VAPID failures to safe actionable messages", () => {
    expect(pushServiceErrorMessage(404, "not_found", "fallback")).toBe("推送服务尚未部署，请更新 HaiNei Worker");
    expect(pushServiceErrorMessage(503, "push_not_configured", "fallback")).toBe("推送服务尚未配置 VAPID");
    expect(pushServiceErrorMessage(503, "push_queue_unavailable", "fallback"))
      .toBe("推送延迟队列尚未部署，请更新 HaiNei Worker");
    expect(pushServiceErrorMessage(500, "push_storage_unavailable", "fallback"))
      .toBe("推送服务数据库尚未准备好，请检查 Worker 部署和 D1 迁移");
  });

  it("rejects when serviceWorker.ready exceeds 10 seconds", async () => {
    vi.useFakeTimers();
    const notification = { permission: "granted", requestPermission: vi.fn() };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: new Promise(() => {}) } });
    vi.stubGlobal("Notification", notification);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }),
    ));

    const result = expect(enablePushNotifications(ACCOUNT, vi.fn())).rejects.toThrow("service worker 未就绪");
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
  });

  it("rejects when pushManager.subscribe exceeds 15 seconds", async () => {
    vi.useFakeTimers();
    const notification = { permission: "granted", requestPermission: vi.fn() };
    const subscribe = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => null), subscribe } }) } });
    vi.stubGlobal("Notification", notification);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }),
    ));

    const result = expect(enablePushNotifications(ACCOUNT, vi.fn())).rejects.toThrow("push subscription 创建超时");
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
  });

  it("reuses an existing valid subscription", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    const existing = {
      endpoint: "https://push.test/existing",
      options: { applicationServerKey: new Uint8Array([1]).buffer },
      toJSON: () => ({ endpoint: "https://push.test/existing", keys: { p256dh: "x", auth: "y" } }),
      unsubscribe: vi.fn(),
    };
    const subscribe = vi.fn();
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => existing), subscribe } }) } });
    vi.stubGlobal("Notification", notification);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ subscribed: true, accepted: true, presenceToken: "t".repeat(43) }), { status: 201 })));

    await enablePushNotifications(ACCOUNT, async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any);

    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("unsubscribes and replaces an incompatible existing subscription", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    const replacement = { toJSON: () => ({ endpoint: "https://push.test/new", keys: { p256dh: "x", auth: "y" } }) };
    const existing = {
      endpoint: "https://push.test/stale",
      options: { applicationServerKey: new Uint8Array([2]).buffer },
      toJSON: () => ({ endpoint: "https://push.test/stale", keys: { p256dh: "old", auth: "old" } }),
      unsubscribe: vi.fn(async () => true),
    };
    const subscribe = vi.fn(async () => replacement);
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => existing), subscribe } }) } });
    vi.stubGlobal("Notification", notification);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ subscribed: true, accepted: true, presenceToken: "t".repeat(43) }), { status: 201 })));

    await enablePushNotifications(ACCOUNT, async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any);

    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(existing.unsubscribe.mock.invocationCallOrder[0]).toBeLessThan(subscribe.mock.invocationCallOrder[0]);
  });

  it("sends the signed subscription after browser subscription succeeds", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    const subscription = { toJSON: () => ({ endpoint: "https://push.test/new", keys: { p256dh: "x", auth: "y" } }) };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => subscription) } }) } });
    vi.stubGlobal("Notification", notification);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ subscribed: true, accepted: true, presenceToken: "t".repeat(43) }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    await enablePushNotifications(ACCOUNT, async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any);

    // Single-trip auth: no separate challenge request.
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://app.test/api/push/sync");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({ event: expect.any(Object) });
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith("/api/auth/challenge"))).toBe(false);
  });

  it("sets the local enabled flag only after subscribe succeeds", async () => {
    const subscription = { endpoint: "https://push.test/subscription", toJSON: () => ({ endpoint: "https://push.test/subscription", keys: { p256dh: "x", auth: "y" } }) };
    const subscribe = vi.fn(async () => subscription);
    const notification = { permission: "granted", requestPermission: vi.fn() };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => null), subscribe } }) } });
    vi.stubGlobal("Notification", notification);

    let finishSubscribe!: (response: Response) => void;
    const subscribeResponse = new Promise<Response>(resolve => { finishSubscribe = resolve; });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }))
      .mockImplementationOnce(() => subscribeResponse);
    vi.stubGlobal("fetch", fetchMock);

    const enabling = enablePushNotifications(ACCOUNT, async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
    finishSubscribe(new Response(JSON.stringify({ subscribed: true, accepted: true, presenceToken: "t".repeat(43) }), { status: 201 }));
    await enabling;
    expect(pushEnabledForAccount(ACCOUNT)).toBe(true);
  });

  it("re-registers an existing browser subscription and policy in one request", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    const subscription = {
      endpoint: "https://push.test/existing",
      toJSON: () => ({ endpoint: "https://push.test/existing", keys: { p256dh: "x", auth: "y" } }),
    };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => subscription) } }) } });
    vi.stubGlobal("Notification", notification);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ subscribed: true, accepted: true, presenceToken: "t".repeat(43) }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(`hainei_push_enabled_${ACCOUNT}`, "1");

    await expect(syncPushAuthorizationPolicy(
      ACCOUNT,
      [OTHER],
      async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any,
    )).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://app.test/api/push/sync");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ senderPubkeys: [OTHER] });
  });

  it("clears a stale local opt-in when the browser subscription disappeared", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => null) } }) } });
    vi.stubGlobal("Notification", notification);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(`hainei_push_enabled_${ACCOUNT}`, "1");

    await expect(syncPushAuthorizationPolicy(ACCOUNT, [OTHER], vi.fn())).resolves.toBe(false);
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not leave push enabled when authenticated subscribe fails", async () => {
    const notification = { permission: "granted", requestPermission: vi.fn() };
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, PushManager: function PushManager() {}, Notification: notification });
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => ({ toJSON: () => ({ endpoint: "https://push.test", keys: { p256dh: "x", auth: "y" } }) })) } }) } });
    vi.stubGlobal("Notification", notification);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: "AQ" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "push_storage_unavailable" }), { status: 500 })));
    localStorage.setItem(`hainei_push_enabled_${ACCOUNT}`, "1");

    await expect(enablePushNotifications(ACCOUNT, async event => ({ ...event, pubkey: ACCOUNT, id: "id", sig: "sig" }) as any))
      .rejects.toThrow("推送服务数据库尚未准备好");
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
  });
});

it("replaces recipient authorization through one atomic D1 batch", async () => {
  const db = new PushD1();
  await replacePushAuthorizationPolicy(pushEnv(db), OTHER, [ACCOUNT]);
  const batch = vi.spyOn(db, "batch");
  await replacePushAuthorizationPolicy(pushEnv(db), OTHER, []);
  expect(batch).toHaveBeenCalledOnce();
  expect(batch.mock.calls[0][0]).toHaveLength(1);
  expect(db.authorizations.has(`${OTHER}|${ACCOUNT}`)).toBe(false);
});
