// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventTemplate, VerifiedEvent } from "nostr-tools";

const { values } = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("@/services/deviceStorage", () => ({
  deviceStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  },
}));
vi.mock("@/repositories/friendRepository", () => ({
  friendRepository: { listMutedPeers: async () => [] },
}));
vi.mock("@/services/pushSenders", () => ({ loadPushSenders: async () => [] }));
vi.mock("@/services/appResumeCoordinator", () => ({ onAppResume: () => () => undefined }));
vi.mock("@/stores/keys", () => ({ useKeyStore: () => keys }));

import WebPushPrompt from "@/components/WebPushPrompt.vue";
import { defaultsApplyToWebPush, pushPreferenceKey } from "@/services/pushPreference";

const ACCOUNT = "a".repeat(64);
const keys = reactive({
  pkHex: ACCOUNT, isUnlocked: true, sessionGeneration: 1,
  signEvent: (event: EventTemplate) => Promise.resolve({ ...event, pubkey: ACCOUNT } as VerifiedEvent),
});
const notification = { permission: "default", requestPermission: vi.fn() };
const serverKey = new Uint8Array([1]);
const subscription = {
  endpoint: "https://push.example.test/device",
  options: { applicationServerKey: serverKey.buffer },
  toJSON: () => ({
    endpoint: "https://push.example.test/device", keys: { p256dh: "pub", auth: "secret" },
  }),
};
const subscribe = vi.fn();
const getSubscription = vi.fn();
const fetchPush = vi.fn();
let view: VueWrapper | undefined;

function openPrompt() {
  view = mount(WebPushPrompt);
  return view;
}

beforeEach(() => {
  values.clear();
  keys.pkHex = ACCOUNT;
  keys.sessionGeneration = 1;
  notification.permission = "default";
  notification.requestPermission.mockReset();
  subscribe.mockReset();
  getSubscription.mockReset().mockResolvedValue(null);
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubGlobal("navigator", {
    serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription, subscribe } }) },
  });
  fetchPush.mockReset().mockImplementation(async (input: string) =>
    new URL(input).pathname.endsWith("/public-key")
      ? Response.json({ publicKey: "AQ" })
      : Response.json({ presenceToken: "t".repeat(43) }),
  );
  vi.stubGlobal("fetch", fetchPush);
});

afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.unstubAllGlobals();
});

describe("Web Push defaults", () => {
  it("makes a new browser subscription directly during the activation click", async () => {
    let inClick = false;
    subscribe.mockImplementation(async () => {
      expect(inClick).toBe(true);
      notification.permission = "granted";
      return subscription;
    });
    const prompt = openPrompt();
    await flushPromises();
    expect(subscribe).not.toHaveBeenCalled();
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(values.get(pushPreferenceKey(ACCOUNT))).toBeUndefined();

    const button = prompt.findAll("button").find(button => button.text() === "开启提醒");
    expect(button).toBeDefined();
    inClick = true;
    (button!.element as HTMLButtonElement).click();
    inClick = false;
    expect(subscribe).toHaveBeenCalledExactlyOnceWith({ userVisibleOnly: true, applicationServerKey: serverKey });
    await vi.waitFor(() => expect(values.get(pushPreferenceKey(ACCOUNT)), prompt.text()).toBe("1"));
    expect(fetchPush.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/push/public-key", "/api/push/sync"]);
  });

  it("reuses a granted browser subscription without asking for permission", async () => {
    notification.permission = "granted";
    getSubscription.mockResolvedValue(subscription);
    const prompt = openPrompt();
    await vi.waitFor(() => expect(values.get(pushPreferenceKey(ACCOUNT)), prompt.text()).toBe("1"));
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(fetchPush).toHaveBeenCalledTimes(2);
  });

  it("respects a browser notification refusal without registering the device", async () => {
    subscribe.mockImplementation(async () => {
      notification.permission = "denied";
      throw new DOMException("Permission denied", "NotAllowedError");
    });
    const prompt = openPrompt();
    await flushPromises();
    await prompt.findAll("button").find(button => button.text() === "开启提醒")!.trigger("click");
    await flushPromises();

    expect(subscribe).toHaveBeenCalledOnce();
    expect(fetchPush).toHaveBeenCalledOnce();
    expect(values.get(pushPreferenceKey(ACCOUNT))).toBeUndefined();
    expect(prompt.find("aside").exists()).toBe(false);
  });

  it("remembers dismissal and skips enrollment even if the browser later grants permission", async () => {
    const prompt = openPrompt();
    await flushPromises();
    await prompt.findAll("button").find(button => button.text() === "暂不开启")!.trigger("click");
    expect(defaultsApplyToWebPush(ACCOUNT)).toBe(false);
    expect(values.get(pushPreferenceKey(ACCOUNT))).toBe("0");
    prompt.unmount();
    notification.permission = "granted";
    getSubscription.mockResolvedValue(subscription);
    openPrompt();
    await flushPromises();
    expect(fetchPush).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
  });
});
