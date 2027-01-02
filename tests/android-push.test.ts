import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { androidSubscription, listenForAndroidPush } from "@/services/androidPush";
import { supportsPushNotifications } from "@/services/pushNotifications";

const { notificationsEnabled } = vi.hoisted(() => ({ notificationsEnabled: vi.fn() }));
vi.mock("@capacitor/core", () => ({ registerPlugin: () => ({ notificationsEnabled }) }));

const events = new Map<string, (value?: unknown) => void>();
const plugin = {
  addListener: async (name: string, fn: () => void) => {
    events.set(name, fn);
    return { remove: async () => events.delete(name) };
  },
  checkPermissions: vi.fn(async () => ({ receive: "denied" })),
  requestPermissions: vi.fn(async () => ({ receive: "denied" })),
  register: vi.fn(),
  createChannel: vi.fn(),
};

beforeEach(() => {
  notificationsEnabled.mockResolvedValue({ enabled: true });
  plugin.checkPermissions.mockResolvedValue({ receive: "denied" });
  vi.stubEnv("VITE_ANDROID_FCM", "true");
  vi.stubGlobal("window", {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android", isPluginAvailable: () => true },
    PushManager: {}, Notification: {},
  });
  vi.stubGlobal("navigator", { serviceWorker: {} });
  vi.doMock("@capacitor/push-notifications", () => ({ PushNotifications: plugin }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("@capacitor/push-notifications");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  events.clear();
});

it("does not fall back to Web Push on unconfigured native builds", () => {
  expect(supportsPushNotifications()).toBe(true);
  vi.stubEnv("VITE_ANDROID_FCM", "");
  expect(supportsPushNotifications()).toBe(true);
  window.Capacitor.isPluginAvailable = name => name === "PushNotifications";
  expect(supportsPushNotifications()).toBe(false);
});

it("only requests permission on explicit opt-in and stops when denied", async () => {
  await expect(androidSubscription(false)).rejects.toThrow("系统设置");
  expect(plugin.requestPermissions).not.toHaveBeenCalled();
  await expect(androidSubscription(true)).rejects.toThrow("系统设置");
  expect(plugin.requestPermissions).toHaveBeenCalledOnce();
  expect(plugin.register).not.toHaveBeenCalled();
});

it("forwards notification taps and token rotation independently", async () => {
  const open = vi.fn();
  const refresh = vi.fn(async () => {});
  await listenForAndroidPush(open, refresh);
  events.get("registration")!({ value: "new-token" });
  expect(refresh).toHaveBeenCalledWith("fcm:new-token");
  expect(open).not.toHaveBeenCalled();
  events.get("pushNotificationActionPerformed")!();
  expect(open).toHaveBeenCalledOnce();
});

it("creates and reuses a direct endpoint without Firebase registration", async () => {
  vi.stubEnv("VITE_ANDROID_FCM", "");
  plugin.checkPermissions.mockResolvedValue({ receive: "granted" });
  const first = await androidSubscription(true);
  expect(first.endpoint).toMatch(/^android:[a-f0-9]{64}$/);
  expect((await androidSubscription(false, first.endpoint)).endpoint).toBe(first.endpoint);
  expect(plugin.register).not.toHaveBeenCalled();
});

it("honors Android's app notification block before registering a direct endpoint", async () => {
  vi.stubEnv("VITE_ANDROID_FCM", "");
  plugin.checkPermissions.mockResolvedValue({ receive: "granted" });
  notificationsEnabled.mockResolvedValue({ enabled: false });
  await expect(androidSubscription(false)).rejects.toThrow("系统设置");
  expect(plugin.createChannel).not.toHaveBeenCalled();
  expect(plugin.register).not.toHaveBeenCalled();
});


it("lets Android push be retried after a system permission check stalls", async () => {
  vi.stubEnv("VITE_ANDROID_FCM", "");
  vi.useFakeTimers();
  plugin.checkPermissions.mockResolvedValue({ receive: "granted" })
    .mockImplementationOnce(() => new Promise(() => {}));
  const subscription = androidSubscription(true);
  const result = expect(subscription).rejects.toThrow("读取 Android 通知权限超时");
  await vi.waitFor(() => expect(plugin.checkPermissions).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(10_000);
  await result;
  await expect(androidSubscription(true)).resolves.toMatchObject({ endpoint: expect.stringMatching(/^android:/) });
});
