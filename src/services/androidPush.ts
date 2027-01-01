import type { PluginListenerHandle } from "@capacitor/core";

export function nativeContainer() {
  return typeof window !== "undefined" && (window as Window & {
    Capacitor?: { isNativePlatform?: () => boolean };
  }).Capacitor?.isNativePlatform?.() === true;
}

export const directAndroidPush = import.meta.env.VITE_ANDROID_FCM !== "true";
async function directPlugin() {
  const { registerPlugin } = await import("@capacitor/core");
  return registerPlugin<{
    start(options: { endpoint: string; token: string }): Promise<void>;
    stop(options: { endpoint: string }): Promise<void>;
    addListener(name: "open", callback: () => void): Promise<PluginListenerHandle>;
  }>("HaiNeiPush");
}

let bridge: ReturnType<typeof directPlugin> | undefined;
export async function controlDirectPush(endpoint: string, token?: string) {
  if (!endpoint.startsWith("android:")) return;
  const plugin = await (bridge ??= directPlugin());
  if (token) await plugin.start({ endpoint, token });
  else await plugin.stop({ endpoint });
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
  try {
    const token = new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("无法注册 Android 推送，请检查网络和 Google Play 服务"));
      timer = setTimeout(fail, 15000);
      void (async () => {
        handles.push(await plugin.addListener("registration", result => resolve(result.value)));
        handles.push(await plugin.addListener("registrationError", fail));
        await plugin.register();
      })().catch(fail);
    });
    return await token;
  } finally {
    clearTimeout(timer);
    await Promise.allSettled(handles.map(handle => handle.remove()));
  }
}

export async function androidSubscription(request: boolean, previous = "") {
  const { PushNotifications: plugin } = await import("@capacitor/push-notifications");
  let { receive } = await plugin.checkPermissions();
  if (request && receive !== "granted") ({ receive } = await plugin.requestPermissions());
  if (receive !== "granted") throw new Error("请在 Android 系统设置中允许海内发送通知");
  await plugin.createChannel({ id: "hainei_message", name: "私信消息", importance: 4 });
  await plugin.createChannel({ id: "hainei_call", name: "语音来电", importance: 4 });
  if (import.meta.env.VITE_ANDROID_FCM !== "true") {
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
  const { PushNotifications: plugin } = await import("@capacitor/push-notifications");
  if (import.meta.env.VITE_ANDROID_FCM !== "true") {
    await (await (bridge ??= directPlugin())).addListener("open", open);
    return;
  }
  await plugin.addListener("pushNotificationActionPerformed", open);
  await plugin.addListener("registration", ({ value }) => {
    if (!registration) void refresh("fcm:" + value).catch(() => console.warn("Android push refresh failed"));
  });
}
