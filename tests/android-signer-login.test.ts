import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { listDeviceAccounts } from "@/services/accountRegistry";
import { unlockDevicePrivateKey, hasDevicePrivateKey } from "@/services/devicePrivateKey";
import { deriveLocalVaultKey } from "@/services/localVault";
import { useKeyStore } from "@/stores/keys";

const signerPackage = "com.greenart7c3.nostrsigner";

function accountStore() {
  setActivePinia(createPinia());
  const store = useKeyStore();
  vi.spyOn(store, "loadAccountStores").mockResolvedValue();
  vi.spyOn(store, "resetAccountStores").mockImplementation(() => undefined);
  vi.spyOn(store, "releaseCurrentPush").mockResolvedValue();
  return store;
}

function signerFor(secret: Uint8Array) {
  const account = getPublicKey(secret);
  const connect = vi.fn(async () => ({ result: nip19.npubEncode(account), signerPackage }));
  const request = vi.fn(async ({ type, payload }: { type: string; payload: string }) => {
    if (type === "sign_event") return { signerPackage, event: JSON.stringify(finalizeEvent(JSON.parse(payload), secret)) };
    return { signerPackage, result: "signer output" };
  });
  vi.stubGlobal("window", { Capacitor: { Plugins: { HaiNeiSigner: { connect, request } } } });
  return { account, connect, request };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("remembers an Android signer account, restores it, and delegates signing and private-message encryption", async () => {
  const store = accountStore();
  const { account, connect, request } = signerFor(generateSecretKey());

  await store.loginWithAndroidSigner();
  expect(store.pkHex).toBe(account);
  expect(store.skHex).toBe("");
  expect(store.supportsNip44).toBe(true);
  expect(await hasDevicePrivateKey(account)).toBe(false);
  expect(listDeviceAccounts()[0]).toMatchObject({ pubkey: account, signerPackage, authType: "nip55" });

  const restored = accountStore();
  await restored.restoreSession();
  expect(restored.isRestored).toBe(true);
  expect(restored.pkHex).toBe(account);
  expect(connect).toHaveBeenCalledOnce();

  const template = { kind: 13, created_at: 1, tags: [["t", "一?#"]], content: "签名 + #? %" };
  await expect(restored.signEvent(template)).resolves.toMatchObject({ ...template, pubkey: account });
  await expect(restored.nip44Encrypt("a".repeat(64), "test")).resolves.toBe("signer output");
  await expect(restored.nip44Decrypt("b".repeat(64), "ciphertext")).resolves.toBe("signer output");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    signerPackage, account, type: "nip44_decrypt", interactive: false,
  }));

  request.mockResolvedValueOnce({ signerPackage, event: JSON.stringify(finalizeEvent({ ...template, content: "different" }, generateSecretKey())) });
  await expect(restored.signEvent(template)).rejects.toThrow("签名器返回的事件不匹配");
  await restored.clearActiveSession();
});

it("preserves the existing encrypted cache key when switching an imported account to Amber", async () => {
  const store = accountStore();
  const secret = generateSecretKey();
  const { account } = signerFor(secret);
  const hex = Array.from(secret, byte => byte.toString(16).padStart(2, "0")).join("");
  await store.loginWithNsec(hex);
  await store.clearActiveSession();
  await store.loginWithAndroidSigner();

  const expected = await deriveLocalVaultKey(account, hex);
  const expectedHex = Array.from(expected, byte => byte.toString(16).padStart(2, "0")).join("");
  expect(await unlockDevicePrivateKey(account, "signer-vault")).toBe(expectedHex);
  expect(store.skHex).toBe("");
  await store.clearActiveSession();
});

it("preserves the literal NIP-55 activity payload for Amber's native parser", () => {
  const bridge = readFileSync("scripts/android/HaiNeiSignerPlugin.java", "utf8");
  expect(bridge).toContain('Uri.parse(SCHEME + ":" + payload)');
  expect(bridge).toContain('setPackage(signer).putExtra("type", type)');
  expect(bridge).not.toContain('Uri.fromParts(SCHEME, payload');
});
