import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventTemplate, VerifiedEvent } from "nostr-tools";

const { values, androidSubscription, controlDirectPush } = vi.hoisted(() => ({
  values: new Map<string, string>(),
  androidSubscription: vi.fn(),
  controlDirectPush: vi.fn(),
}));

vi.mock("@/services/deviceStorage", () => ({
  deviceStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  },
  putDeviceValue: async (key: string, value: string) => { values.set(key, value); },
}));
vi.mock("@/services/androidPush", () => ({
  nativeContainer: () => window.Capacitor?.isNativePlatform?.() === true,
  supportsAndroidPush: () => window.Capacitor?.getPlatform?.() === "android",
  androidSubscription,
  controlDirectPush,
}));
vi.mock("@/repositories/friendRepository", () => ({
  friendRepository: { listMutedPeers: async () => [] },
}));

import { defaultsApplyToAndroidPush, initializeAndroidPushDefaults, pushPreferenceKey } from "@/services/pushPreference";
import { rememberDeviceAccount } from "@/services/accountRegistry";
import {
  androidPushRegistrationInProgress,
  disablePushNotifications,
  enableDefaultAndroidPush,
  enablePushNotifications,
  pushEnabledForAccount,
} from "@/services/pushNotifications";

const ACCOUNT = "a".repeat(64);
const OTHER = "b".repeat(64);
const NEW_ACCOUNT = "c".repeat(64);
const ENDPOINT = "android:" + "d".repeat(64);
const TOKEN = "t".repeat(43);
const sign = async (event: EventTemplate) => ({ ...event, pubkey: ACCOUNT }) as VerifiedEvent;
const ensureCurrent = () => undefined;

beforeEach(() => {
  values.clear();
  vi.stubGlobal("window", {
    location: { origin: "https://app.test" },
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ presenceToken: TOKEN })));
  androidSubscription.mockReset();
  androidSubscription.mockResolvedValue({ endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT }) });
  controlDirectPush.mockReset();
  controlDirectPush.mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe("default Android message reminders", () => {
  it("preserves both existing on and existing off choices during upgrade", async () => {
    values.set("pkHex", ACCOUNT);
    await rememberDeviceAccount({
      pubkey: OTHER, authType: "private-key", credentialMode: "device",
      hasEncryptedKey: false, lastUsedAt: 1,
    });
    values.set(pushPreferenceKey(OTHER), "1");
    await initializeAndroidPushDefaults();

    expect(values.get(pushPreferenceKey(ACCOUNT))).toBe("0");
    expect(values.get(pushPreferenceKey(OTHER))).toBe("1");
    expect(defaultsApplyToAndroidPush(ACCOUNT)).toBe(false);
    expect(defaultsApplyToAndroidPush(NEW_ACCOUNT)).toBe(true);
    expect(androidSubscription).not.toHaveBeenCalled();
  });

  it("automatically registers a new account and shares an in-flight manual enable", async () => {
    await initializeAndroidPushDefaults();
    const automatic = enableDefaultAndroidPush(ACCOUNT, sign, [OTHER], ensureCurrent);
    const manual = enablePushNotifications(ACCOUNT, sign, [OTHER]);
    expect(androidPushRegistrationInProgress(ACCOUNT)).toBe(true);
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
    await Promise.all([automatic, manual]);

    expect(androidSubscription).toHaveBeenCalledExactlyOnceWith(true, "");
    expect(fetch).toHaveBeenCalledOnce();
    expect(controlDirectPush).toHaveBeenCalledExactlyOnceWith(ENDPOINT, TOKEN);
    expect(pushEnabledForAccount(ACCOUNT)).toBe(true);
    expect(androidPushRegistrationInProgress(ACCOUNT)).toBe(false);

    await disablePushNotifications(ACCOUNT, sign);
    await enableDefaultAndroidPush(ACCOUNT, sign, [OTHER], ensureCurrent);
    expect(values.get(pushPreferenceKey(ACCOUNT))).toBe("0");
    expect(androidSubscription).toHaveBeenCalledOnce();
  });

  it("does not reprompt automatically after denial or sign for a switched account", async () => {
    await initializeAndroidPushDefaults();
    androidSubscription.mockRejectedValueOnce(new Error("permission denied"));
    await expect(enableDefaultAndroidPush(ACCOUNT, sign, [], ensureCurrent)).rejects.toThrow("permission denied");
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);

    let current = true;
    androidSubscription.mockImplementationOnce(async () => {
      current = false;
      return { endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT }) };
    });
    await expect(enableDefaultAndroidPush(ACCOUNT, sign, [], () => {
      if (!current) throw new Error("account changed");
    })).rejects.toThrow("account changed");
    expect(androidSubscription).toHaveBeenLastCalledWith(false, "");
    expect(fetch).not.toHaveBeenCalled();
    expect(controlDirectPush).not.toHaveBeenCalled();
    expect(pushEnabledForAccount(ACCOUNT)).toBe(false);
  });
});
