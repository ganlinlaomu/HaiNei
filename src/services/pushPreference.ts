import { listDeviceAccounts } from "@/services/accountRegistry";
import { deviceStorage, putDeviceValue } from "@/services/deviceStorage";
import { isNativeAndroidApp } from "@/utils/androidRuntime";

const ANDROID_PUSH_DEFAULTS_VERSION = "hainei_android_push_defaults_v1";
export const pushPreferenceKey = (pubkey: string) => `hainei_push_enabled_${pubkey.toLowerCase()}`;

function hasAndroidPushDefaults() {
  return deviceStorage.getItem(ANDROID_PUSH_DEFAULTS_VERSION) === "1";
}

export function defaultsApplyToAndroidPush(pubkey: string) {
  return !!pubkey && isNativeAndroidApp() && hasAndroidPushDefaults()
    && deviceStorage.getItem(pushPreferenceKey(pubkey)) === null;
}

export async function initializeAndroidPushDefaults() {
  if (!isNativeAndroidApp() || hasAndroidPushDefaults()) return;
  const existing = new Set(listDeviceAccounts().map(account => account.pubkey));
  const current = deviceStorage.getItem("pkHex");
  if (current && /^[a-f0-9]{64}$/i.test(current)) existing.add(current.toLowerCase());

  // Old versions deleted the preference when disabling push. Preserve the
  // effective off state of accounts that were already configured here.
  await Promise.all([...existing].map(account => {
    const key = pushPreferenceKey(account);
    if (deviceStorage.getItem(key) === null) return putDeviceValue(key, "0");
  }));
  await putDeviceValue(ANDROID_PUSH_DEFAULTS_VERSION, "1");
}
