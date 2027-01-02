import { getEventHash, nip19, verifyEvent } from "nostr-tools";
import type { EventTemplate, VerifiedEvent } from "nostr-tools";
import { withTimeout } from "@/utils/withTimeout";

type SignerResult = { signerPackage: string; result?: string; event?: string };
type SignerRequest = {
  signerPackage: string;
  account: string;
  type: "sign_event" | "nip44_encrypt" | "nip44_decrypt";
  payload: string;
  peer?: string;
  interactive: boolean;
};
type AndroidSigner = {
  connect(): Promise<SignerResult>;
  request(options: SignerRequest): Promise<SignerResult>;
};

function nativeSigner() {
  if (typeof window === "undefined") return undefined;
  return (window as Window & {
    Capacitor?: { Plugins?: { HaiNeiSigner?: AndroidSigner } };
  }).Capacitor?.Plugins?.HaiNeiSigner;
}

export function supportsAndroidSigner() {
  return !!nativeSigner();
}

function requireSigner() {
  const signer = nativeSigner();
  if (!signer) throw new Error("当前版本不支持 Android 签名器");
  return signer;
}

function publicKey(value: string) {
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith("npub1")) {
    try {
      const decoded = nip19.decode(value);
      if (decoded.type === "npub" && /^[0-9a-f]{64}$/.test(decoded.data)) return decoded.data;
    } catch { /* Invalid signer response. */ }
  }
  throw new Error("签名器没有返回有效的公钥");
}

export async function connectAndroidSigner() {
  const response = await withTimeout(requireSigner().connect(), 120_000, "等待签名器授权超时，请重试");
  if (!response.result || !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(response.signerPackage)) {
    throw new Error("签名器返回的账号信息无效");
  }
  return { account: publicKey(response.result), signerPackage: response.signerPackage };
}

function requestSigner(options: SignerRequest) {
  return withTimeout(requireSigner().request(options), 120_000, "等待签名器响应超时，请重试");
}

export async function signWithAndroidSigner(signerPackage: string, account: string, template: EventTemplate) {
  const event = {
    kind: template.kind,
    created_at: template.created_at,
    tags: template.tags,
    content: template.content,
    pubkey: account,
  };
  const id = getEventHash(event);
  const response = await requestSigner({
    signerPackage, account, type: "sign_event", payload: JSON.stringify({ ...event, id }), interactive: true,
  });
  let sig = response.result;
  const eventJson = response.event || (response.result?.startsWith("{") ? response.result : undefined);
  if (eventJson) {
    const signed = JSON.parse(eventJson);
    if (!signed || signed.id !== id || getEventHash(signed) !== id) throw new Error("签名器返回的事件不匹配");
    sig = signed.sig;
  }
  const signed = { ...event, id, sig: sig ?? "" };
  if (!/^[a-f0-9]{128}$/.test(signed.sig) || !verifyEvent(signed)) throw new Error("签名器返回的签名无效");
  return signed as VerifiedEvent;
}

export async function androidSignerNip44(
  signerPackage: string, account: string, type: "nip44_encrypt" | "nip44_decrypt", peer: string, payload: string,
) {
  const response = await requestSigner({
    signerPackage, account, type, peer, payload, interactive: type === "nip44_encrypt",
  });
  if (typeof response.result !== "string") throw new Error("签名器没有返回加解密结果");
  return response.result;
}
