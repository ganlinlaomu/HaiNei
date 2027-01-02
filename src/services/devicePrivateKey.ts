import { retryStorageRead } from "@/utils/storageRetry";
const DATABASE_NAME = "hainei_device_credentials";
const STORE_NAME = "privateKeys";
const VERSION = 1;
const IV_LENGTH = 12;

type DevicePrivateKeyRecord = {
  pubkey: string;
  wrappingKey: CryptoKey;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
  version: 1;
  updatedAt: number;
};

type DeviceKeyPurpose = "account" | "signer-vault";

function storageKey(pubkey: string, purpose: DeviceKeyPurpose) {
  const account = pubkey.toLowerCase();
  return purpose === "signer-vault" ? `signer-vault:${account}` : account;
}

function copyBuffer(value: ArrayBuffer | Uint8Array): ArrayBuffer {
  const source = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return source.slice().buffer;
}

function associatedData(recordKey: string) {
  return new TextEncoder().encode(JSON.stringify(["hainei-device-private-key", VERSION, recordKey]));
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    // iOS WebKit can fail to restore the stored non-extractable CryptoKey and
    // then throws from the result getter ("UnknownError: Cannot inject key
    // into script value"). Uncaught here, this promise never settled and
    // session restore hung forever.
    request.onsuccess = () => {
      try { resolve(request.result); } catch (error) { reject(error); }
    };
    request.onerror = () => reject(request.error || new Error("device_credential_request_failed"));
  });
}

function openDatabase() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("此环境不支持在本机保持登录"));
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) database.createObjectStore(STORE_NAME, { keyPath: "pubkey" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("device_credential_database_failed"));
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, mode);
    const completed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error || new Error("device_credential_transaction_aborted"));
      transaction.onerror = () => reject(transaction.error || new Error("device_credential_transaction_failed"));
    });
    // An aborted transaction rejects `completed`; never wait on the request alone.
    const result = await Promise.race([requestResult(run(transaction.objectStore(STORE_NAME))), completed.then(() => new Promise<never>(() => undefined))]);
    await completed;
    return result;
  } finally {
    database.close();
  }
}

async function readRecord(pubkey: string, purpose: DeviceKeyPurpose) {
  return retryStorageRead("device_private_key", () =>
    withStore("readonly", store => store.get(storageKey(pubkey, purpose))) as Promise<DevicePrivateKeyRecord | undefined>);
}

export async function storeDevicePrivateKey(pubkey: string, privateKeyHex: string, purpose: DeviceKeyPurpose = "account") {
  if (!/^[0-9a-f]{64}$/i.test(pubkey) || !/^[0-9a-f]{64}$/i.test(privateKeyHex)) throw new Error("私钥格式不正确");
  if (typeof crypto === "undefined" || !crypto.subtle) throw new Error("此环境不支持安全的本机凭据存储");
  const normalized = storageKey(pubkey, purpose);
  const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const plaintext = new TextEncoder().encode(privateKeyHex.toLowerCase());
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: associatedData(normalized) },
      wrappingKey,
      plaintext,
    );
    await withStore("readwrite", store => store.put({
      pubkey: normalized,
      wrappingKey,
      iv: copyBuffer(iv),
      ciphertext: copyBuffer(ciphertext),
      version: VERSION,
      updatedAt: Date.now(),
    } satisfies DevicePrivateKeyRecord));
    // Verify that this browser can structured-clone and use a non-exportable CryptoKey.
    try {
      if (await unlockDevicePrivateKey(pubkey, purpose) !== privateKeyHex.toLowerCase()) throw new Error("device_credential_verification_failed");
    } catch (error) {
      await removeDevicePrivateKey(pubkey, purpose).catch(() => undefined);
      throw error;
    }
  } finally {
    plaintext.fill(0);
  }
}

export async function unlockDevicePrivateKey(pubkey: string, purpose: DeviceKeyPurpose = "account") {
  const record = await readRecord(pubkey, purpose);
  if (
    !record
    || record.version !== VERSION
    || record.wrappingKey?.type !== "secret"
    || record.wrappingKey.extractable
    || !record.wrappingKey.usages.includes("decrypt")
  ) throw new Error("未找到本机登录凭据");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(record.iv), additionalData: associatedData(storageKey(pubkey, purpose)) },
    record.wrappingKey,
    record.ciphertext,
  );
  const privateKey = new TextDecoder().decode(plaintext);
  new Uint8Array(plaintext).fill(0);
  if (!/^[0-9a-f]{64}$/i.test(privateKey)) throw new Error("本机登录凭据已损坏");
  return privateKey.toLowerCase();
}

export async function hasSignerVaultKey(pubkey: string) {
  return !!(await readRecord(pubkey, "signer-vault"));
}

export async function hasDevicePrivateKey(pubkey: string, purpose: DeviceKeyPurpose = "account") {
  try { return !!(await readRecord(pubkey, purpose)); } catch { return false; }
}

export async function removeDevicePrivateKey(pubkey: string, purpose: DeviceKeyPurpose = "account") {
  if (!pubkey || typeof indexedDB === "undefined") return;
  await withStore("readwrite", store => store.delete(storageKey(pubkey, purpose)));
}
