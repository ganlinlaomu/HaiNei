import type { PluginListenerHandle } from "@capacitor/core";
import { withTimeout } from "@/utils/withTimeout";

const ANDROID_PUSH_BRIDGE_TIMEOUT_MS = 10_000;
const ANDROID_NOTIFICATION_PROMPT_TIMEOUT_MS = 45_000;

export function nativeContainer() {
  return typeof window !== "undefined" && (window as Window & {
    Capacitor?: { isNativePlatform?: () => boolean };
  }).Capacitor?.isNativePlatform?.() === true;
}

export const directAndroidPush = import.meta.env.VITE_ANDROID_FCM !== "true";
async function directPlugin() {
  const { registerPlugin } = await import("@capacitor/core");
  const plugin = registerPlugin<{
    notificationsEnabled(): Promise<{ enabled: boolean }>;
    start(options: { endpoint: string; token: string }): Promise<void>;
    stop(options: { endpoint: string }): Promise<void>;
    addListener(name: "open", callback: () => void): Promise<PluginListenerHandle>;
  }>("HaiNeiPush");
  // Capacitor's proxy exposes every property, including "then". Wrap it so
  // resolving this async loader never treats the plugin itself as a promise.
  return { plugin };
}

let bridge: ReturnType<typeof directPlugin> | undefined;
function directPushBridge() {
  return withTimeout(
    (bridge ??= directPlugin()), ANDROID_PUSH_BRIDGE_TIMEOUT_MS, "加载 Android 推送组件超时，请重试",
  );
}

export async function controlDirectPush(endpoint: string, token?: string) {
  if (!endpoint.startsWith("android:")) return;
  const { plugin } = await directPushBridge();
  const change = token ? plugin.start({ endpoint, token }) : plugin.stop({ endpoint });
  await withTimeout(change, ANDROID_PUSH_BRIDGE_TIMEOUT_MS,
    token ? "启动 Android 后台推送超时，请重试" : "关闭 Android 后台推送超时，请重试");
}

export function supportsAndroidPush() {
  if (typeof window === "undefined") return false;
  const cap = (window as Window & { Capacitor?: {
    getPlatform?: () => string;
    isPluginAvailable?: (name: string) => boolean;
  } }).Capacitor;
  return cap?.getPlatform?.() === "android"
    && (import.meta.env.VITE_ANDROID_FCM === "true" || cap.isPluginAvailable?.("HaiNeiPush") === true)
    && cap.isPluginAvailable?.("PushNotifications") === true;
}

let registration: Promise<string> | undefined;

async function registerDevice() {
  const { PushNotifications: plugin } = await import("@capacitor/push-notifications");
  const handles: PluginListenerHandle[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const removeListener = async (handle: PluginListenerHandle) => {
    try { await handle.remove(); } catch { console.warn("Android push listener cleanup failed"); }
  };
  try {
    const token = new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("无法注册 Android 推送，请检查网络和 Google Play 服务"));
      timer = setTimeout(fail, 15000);
      void (async () => {
        const registered = await plugin.addListener("registration", result => resolve(result.value));
        if (finished) return removeListener(registered);
        handles.push(registered);
        const failed = await plugin.addListener("registrationError", fail);
        if (finished) return removeListener(failed);
        handles.push(failed);
        await plugin.register();
      })().catch(fail);
    });
    return await token;
  } finally {
    finished = true;
    clearTimeout(timer);
    for (const handle of handles) void removeListener(handle);
  }
}

export async function androidSubscription(request: boolean, previous = "") {
  const directPush = import.meta.env.VITE_ANDROID_FCM !== "true";
  const { PushNotifications: plugin } = await withTimeout(
    import("@capacitor/push-notifications"), ANDROID_PUSH_BRIDGE_TIMEOUT_MS, "加载 Android 通知组件超时，请重试",
  );
  let { receive } = await withTimeout(
    plugin.checkPermissions(), ANDROID_PUSH_BRIDGE_TIMEOUT_MS, "读取 Android 通知权限超时，请重试",
  );
  if (request && receive !== "granted") {
    ({ receive } = await withTimeout(
      plugin.requestPermissions(), ANDROID_NOTIFICATION_PROMPT_TIMEOUT_MS, "等待 Android 通知授权超时，请确认系统对话框后重试",
    ));
  }
  if (receive !== "granted") throw new Error("请在 Android 系统设置中允许海内发送通知");
  if (directPush) {
    const { plugin: direct } = await directPushBridge();
    const { enabled } = await withTimeout(
      direct.notificationsEnabled(), ANDROID_PUSH_BRIDGE_TIMEOUT_MS, "读取 Android 通知权限超时，请重试",
    );
    if (!enabled) throw new Error("请在 Android 系统设置中允许海内发送通知");
  }
  await withTimeout(Promise.all([
    plugin.createChannel({ id: "hainei_message", name: "私信消息", importance: 4 }),
    plugin.createChannel({ id: "hainei_call", name: "语音来电", importance: 4 }),
  ]), ANDROID_PUSH_BRIDGE_TIMEOUT_MS, "创建 Android 通知频道超时，请重试");
  if (directPush) {
    const endpoint = previous.startsWith("android:") ? previous :
      "android:" + Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    return { endpoint, toJSON: () => ({ endpoint }) };
  }
  registration ??= registerDevice().finally(() => { registration = undefined; });
  const endpoint = "fcm:" + await registration;
  return { endpoint, toJSON: () => ({ endpoint }) };
}

export async function listenForAndroidPush(open: () => void, refresh: (endpoint: string) => Promise<void>) {
  if (!nativeContainer() || !supportsAndroidPush()) return;
  if (import.meta.env.VITE_ANDROID_FCM !== "true") {
    const { plugin } = await (bridge ??= directPlugin());
    await plugin.addListener("open", open);
    return;
  }
  const { PushNotifications: plugin } = await import("@capacitor/push-notifications");
  await plugin.addListener("pushNotificationActionPerformed", open);
  await plugin.addListener("registration", ({ value }) => {
    if (!registration) void refresh("fcm:" + value).catch(() => console.warn("Android push refresh failed"));
  });
}
