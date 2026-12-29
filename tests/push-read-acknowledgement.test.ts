import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportReadPushMessages, reportPushForeground } from "@/services/pushNotifications";

const ACCOUNT = "a".repeat(64);
const PEER = "b".repeat(64);
const MESSAGE = "c".repeat(64);
const key = `hainei_push_pending_reads_${ACCOUNT}`;
let storage: Map<string, string>;
let postMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  storage = new Map([
    [`hainei_push_enabled_${ACCOUNT}`, "1"],
    [`hainei_push_endpoint_${ACCOUNT}`, "https://web.push.apple.com/device"],
    [`hainei_push_presence_token_${ACCOUNT}`, "t".repeat(43)],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  postMessage = vi.fn();
  const subscription = { toJSON: () => ({ keys: { auth: "device-auth" } }) };
  vi.stubGlobal("window", { PushManager: function () {}, Notification: {}, location: { origin: "https://app.test" } });
  vi.stubGlobal("navigator", { serviceWorker: { controller: { postMessage }, ready: Promise.resolve({
    pushManager: { getSubscription: async () => subscription },
  }) } });
});

afterEach(() => vi.unstubAllGlobals());

describe("local push read acknowledgements", () => {
  it("persists failed acknowledgements and retries before releasing deferred pushes", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Response(JSON.stringify({ acknowledged: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    reportReadPushMessages(ACCOUNT, [{ senderPubkey: PEER, messageId: MESSAGE }]);
    expect(JSON.parse(storage.get(key)!)).toEqual([{ senderPubkey: PEER, messageId: MESSAGE }]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 0));
    await reportPushForeground(ACCOUNT, false);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/push/read", "/api/push/read", "/api/push/presence",
    ]);
    expect(fetchMock.mock.calls[1][1].keepalive).toBe(true);
    expect(storage.has(key)).toBe(false);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "READ_PUSH_MESSAGES", ids: [expect.stringMatching(/^[a-f0-9]{64}$/)],
    })));
  });

  it("retains pending reads if the server does not confirm them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ acknowledged: false }), { status: 200 })));
    reportReadPushMessages(ACCOUNT, [{ senderPubkey: PEER, messageId: MESSAGE }]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(storage.has(key)).toBe(true);
    await expect(reportPushForeground(ACCOUNT, false)).rejects.toThrow("推送已读状态未确认");
    expect(storage.has(key)).toBe(true);
  });

  it("restores local suppression from persisted reads before retrying server acknowledgement", async () => {
    storage.set(key, JSON.stringify([{ senderPubkey: PEER, messageId: MESSAGE }]));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(reportPushForeground(ACCOUNT, true)).rejects.toThrow("offline");
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "READ_PUSH_MESSAGES", ids: [expect.stringMatching(/^[a-f0-9]{64}$/)],
    })));
    expect(storage.has(key)).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("sends a large backlog in bounded batches before releasing unread pushes", async () => {
    const messages = Array.from({ length: 45 }, (_, index) => ({
      senderPubkey: PEER, messageId: index.toString(16).padStart(64, "0"),
    }));
    storage.set(key, JSON.stringify(messages));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ acknowledged: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await reportPushForeground(ACCOUNT, false);
    const requests = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(requests.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/push/read", "/api/push/read", "/api/push/read", "/api/push/presence",
    ]);
    expect(requests.slice(0, 3).map(([, init]) => JSON.parse(init.body as string).messages.length)).toEqual([20, 20, 5]);
    expect(storage.has(key)).toBe(false);
  });

  it("keeps reads that arrive during an in-flight acknowledgement", async () => {
    let finishFirst!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finishFirst = resolve; }))
      .mockImplementation(async () => new Response(JSON.stringify({ acknowledged: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    reportReadPushMessages(ACCOUNT, [{ senderPubkey: PEER, messageId: MESSAGE }]);
    const nextMessage = "d".repeat(64);
    reportReadPushMessages(ACCOUNT, [{ senderPubkey: PEER, messageId: nextMessage }]);
    expect(fetchMock).toHaveBeenCalledOnce();
    finishFirst(new Response(JSON.stringify({ acknowledged: true }), { status: 200 }));
    await reportPushForeground(ACCOUNT, false);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).messages).toEqual([{ senderPubkey: PEER, messageId: nextMessage }]);
    expect(storage.has(key)).toBe(false);
    expect(new URL(fetchMock.mock.calls[2][0]).pathname).toBe("/api/push/presence");
  });
});
