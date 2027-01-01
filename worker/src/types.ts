export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1Database {
  prepare(query: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown[]>;
}

export interface ServiceBinding {
  fetch(request: Request): Promise<Response>;
}

export interface QueueBinding<T = unknown> {
  send(body: T, options?: { delaySeconds?: number; contentType?: "json" }): Promise<void>;
}

export interface Env {
  ANDROID_PUSH?: { getByName(name: string): ServiceBinding };
  DB: D1Database;
  BLOSSOM: ServiceBinding;
  /** Cloudflare refuses Worker-to-Worker fetches over the same account's workers.dev URLs (404). */
  RELAY_SERVICE?: ServiceBinding;
  PUSH_QUEUE?: QueueBinding<{ endpointHash: string }>;
  BLOSSOM_SERVICE_TOKEN: string;
  RELAY_APP_URL?: string;
  RELAY_APP_TOKEN?: string;
  /** Cloudflare Realtime TURN key (dashboard → Realtime → TURN Server). */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  AUTH_CHALLENGE_TTL_SECONDS?: string;
  AUTH_CHALLENGE_PER_MINUTE_PER_SOURCE?: string;
  AUTH_CHALLENGE_PER_MINUTE_GLOBAL?: string;
  AUTH_REQUESTS_PER_MINUTE_PER_PUBKEY?: string;
  MAX_API_BODY_BYTES?: string;
  PUSH_ALLOWED_ORIGINS?: string;
  PUSH_AUTHORIZATION_TTL_SECONDS?: string;
  PUSH_TRIGGER_PER_MINUTE_PER_SENDER?: string;
  PUSH_TRIGGER_PER_MINUTE_PER_RECIPIENT?: string;
  PUSH_TRIGGER_PER_MINUTE_PER_DEVICE?: string;
  PUSH_TRIGGER_PER_MINUTE_GLOBAL?: string;
  PUSH_FETCH_TIMEOUT_MS?: string;
  UPLOAD_TOKEN_TTL_SECONDS?: string;
  MAX_FILE_SIZE_BYTES?: string;
  DAILY_UPLOAD_COUNT?: string;
  DAILY_UPLOAD_BYTES?: string;
  FCM_SERVICE_ACCOUNT?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function integerSetting(value: string | undefined, fallback: number, minimum: number, maximum: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}
