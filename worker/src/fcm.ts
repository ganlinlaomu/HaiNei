import { HttpError, type Env } from "./types";

type Account = { project_id: string; client_email: string; private_key: string };

export function firebaseAccount(env: Env): Account {
  try {
    const account = JSON.parse(env.FCM_SERVICE_ACCOUNT || "");
    if (typeof account.project_id === "string" && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(account.project_id)
      && typeof account.client_email === "string" && account.client_email && account.private_key?.includes("BEGIN PRIVATE KEY")) return account;
  } catch { /* Never expose credential parsing errors. */ }
  throw new HttpError(503, "fcm_not_configured");
}

const oauth = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function authorize(account: Account, signal: AbortSignal) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = encode(encoder.encode(JSON.stringify({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: oauth, iat: now, exp: now + 3600,
  })));
  const unsigned = header + "." + claims;
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
  const response = await fetch(oauth, {
    method: "POST", signal, redirect: "error",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + encode(new Uint8Array(signature)),
    }),
  });
  if (!response.ok) throw new Error("FCM authorization failed");
  const result = await response.json() as { access_token: string; expires_in: number };
  if (!result.access_token) throw new Error("Missing FCM access token");
  return { token: result.access_token, until: now + result.expires_in - 90 };
}

// Cache completed credentials only. Workers cannot share in-flight I/O across requests.
let cached: { source: string; token: string; until: number } | undefined;

export async function sendFcm(env: Env, endpoint: string, payload: { title: string; body: string; type: string }, signal: AbortSignal) {
  const account = firebaseAccount(env);
  const source = env.FCM_SERVICE_ACCOUNT!;
  if (!cached || cached.source !== source || !(cached.until > Date.now() / 1000)) {
    cached = { source, ...await authorize(account, signal) };
  }
  // Only generic notifications go through Google. Never forward Web Push hints or account IDs.
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: "POST", signal, redirect: "error",
    headers: { Authorization: "Bearer " + cached.token, "Content-Type": "application/json" },
    body: JSON.stringify({ message: {
      token: endpoint.slice(4),
      notification: { title: payload.title, body: payload.body },
      android: { priority: "HIGH", ttl: "60s", notification: { channel_id: "hainei_" + payload.type, default_sound: true } },
    } }),
  });
  if (response.status === 401) cached = undefined;
  if (response.status === 404) {
    const result = await response.json() as { error?: { details?: { errorCode?: string }[] } };
    if (result.error?.details?.some(d => d.errorCode === "UNREGISTERED")) return new Response(null, { status: 410 });
    throw new Error("FCM project unavailable");
  }
  return response;
}
