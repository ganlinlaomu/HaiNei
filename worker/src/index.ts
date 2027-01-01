import { connectAndroid } from "./androidChannel";
export { AndroidChannel } from "./androidChannel";
import { createChallenge, verifyAndConsumeChallenge } from "./auth";
import { createDevicePair, pollDevicePair, offerDevicePair, deliverDevicePair, finishDevicePair } from "./devicePair";
import { createMediaSession, createMediaSessions } from "./media";
import { createRelaySession, relayPublicConfig } from "./relay";
import { createTurnCredentials } from "./turn";
import { handleTileRequest, isTilePath } from "./tiles";
import { handleMapLinkRequest, MAP_LINK_PATH } from "./mapLinks";
import { handleVideoThumbRequest, isVideoThumbPath } from "./videoThumbs";
import {
  getPushPublicKey,
  removePushSubscription, setPushForeground, acknowledgeVisibleCall,
  setPushForegroundByToken, acknowledgeReadPushMessages,
  replacePushAuthorizationPolicy,
  savePushSubscription,
  syncPushSubscription,
  triggerGenericPush,
  testOwnPush,
  processDeferredPushes,
} from "./push";
import { HttpError, integerSetting, type Env } from "./types";
import { cleanupExpiredRecords } from "./cleanup";
import { enforceChallengeRateLimit, readJsonBody } from "./requestGuards";
import { AccountStateConflict, getAccountState, putAccountState } from "./accountState";
import { PrivateSpaceConflict, listPrivateSpace, getPrivateSpace, putPrivateSpace } from "./privateSpace";
import {
  SharedTodoConflict, getSharedTodos, leaveSharedTodo, listSharedTodos, putSharedTodo, updateSharedTodoMembers,
} from "./sharedTodo";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function bodyLimit(env: Env, routeMaximum: number) {
  return Math.min(
    routeMaximum,
    integerSetting(env.MAX_API_BODY_BYTES, 512 * 1024, 16 * 1024, 2 * 1024 * 1024),
  );
}

async function body(request: Request, env: Env, routeMaximum: number) {
  return readJsonBody(request, bodyLimit(env, routeMaximum));
}

function authBinding(request: Request, payload: Record<string, unknown>) {
  const { challenge: _challenge, event: _event, ...businessPayload } = payload;
  return { url: request.url, method: request.method, payload: businessPayload };
}

export async function handleRequest(request: Request, env: Env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  try {
    if (path === "/api/push/android" && request.method === "GET") return await connectAndroid(request, env);
    if (isTilePath(path) && request.method === "GET") {
      return await handleTileRequest(request, path);
    }
    if (path === MAP_LINK_PATH && request.method === "GET") {
      return await handleMapLinkRequest(request);
    }
    if (isVideoThumbPath(path) && request.method === "GET") {
      return await handleVideoThumbRequest(request, path);
    }
    if (path === "/api/relay/config" && request.method === "GET") {
      return json(relayPublicConfig(env));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (path.startsWith("/api/device-pair/")) {
      const payload = await body(request, env, 12 * 1024);
      if (path === "/api/device-pair/create") return json(await createDevicePair(env, request, payload.receiverKey), 201);
      if (path === "/api/device-pair/poll") return json(await pollDevicePair(env, request, payload.id, payload.pollToken));
      if (path === "/api/device-pair/ack" || path === "/api/device-pair/cancel") {
        return json(await finishDevicePair(env, request, payload.id, payload.pollToken, path.endsWith("/cancel")));
      }
      if (path === "/api/device-pair/offer" || path === "/api/device-pair/deliver") {
        const account = await verifyAndConsumeChallenge(
          env, payload.challenge, payload.event, undefined, "hainei_device_pair", authBinding(request, payload),
        );
        if (path.endsWith("/offer")) {
          return json(await offerDevicePair(env, account, payload.id, payload.senderKey, payload.receiverKey));
        }
        return json(await deliverDevicePair(env, account, payload.id, payload.ciphertext, payload.iv));
      }
      return json({ error: "not_found" }, 404);
    }
    if (path === "/api/auth/challenge") {
      await enforceChallengeRateLimit(env, request);
      return json(await createChallenge(env), 201);
    }
    if (path === "/api/media/session") {
      const payload = await body(request, env, 16 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_media_session", authBinding(request, payload),
      );
      if (payload.items !== undefined) return json(await createMediaSessions(env, pubkey, payload.items), 201);
      return json(await createMediaSession(env, pubkey, payload.fileSize, payload.contentHash), 201);
    }
    if (path === "/api/turn/credentials") {
      const payload = await body(request, env, 16 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_turn", authBinding(request, payload),
      );
      return json(await createTurnCredentials(env, pubkey), 201);
    }
    if (path === "/api/relay/session") {
      const payload = await body(request, env, 16 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_relay_session", authBinding(request, payload),
      );
      return json(await createRelaySession(env, pubkey), 201);
    }
    if (path === "/api/account-state/get") {
      const payload = await body(request, env, 32 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_account_state", authBinding(request, payload),
      );
      return json(await getAccountState(env, pubkey, payload.namespaces, payload.knownVersions));
    }
    if (path === "/api/account-state/put") {
      const payload = await body(request, env, 384 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_account_state", authBinding(request, payload),
      );
      return json(await putAccountState(env, pubkey, payload));
    }
    if (path === "/api/private-space/list" || path === "/api/private-space/get" || path === "/api/private-space/put") {
      const payload = await body(request, env, path.endsWith("/put") ? 384 * 1024 : 24 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_private_space", authBinding(request, payload),
      );
      if (path.endsWith("/list")) return json(await listPrivateSpace(env, pubkey, payload.after, payload.limit));
      if (path.endsWith("/get")) return json(await getPrivateSpace(env, pubkey, payload.ids));
      return json(await putPrivateSpace(env, pubkey, payload));
    }
    if (path.startsWith("/api/shared-todo/")) {
      const route = path.slice("/api/shared-todo/".length);
      if (!["list", "get", "put", "members", "leave"].includes(route)) return json({ error: "not_found" }, 404);
      const payload = await body(request, env, route === "put" ? 384 * 1024 : 48 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_shared_todo", authBinding(request, payload),
      );
      if (route === "list") return json(await listSharedTodos(env, pubkey));
      if (route === "get") return json(await getSharedTodos(env, pubkey, payload.ids));
      if (route === "put") return json(await putSharedTodo(env, pubkey, payload));
      if (route === "members") return json(await updateSharedTodoMembers(env, pubkey, payload));
      return json(await leaveSharedTodo(env, pubkey, payload.id));
    }
    if (path === "/api/push/public-key") return json(getPushPublicKey(env));
    if (path === "/api/push/subscribe") {
      const payload = await body(request, env, 16 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await savePushSubscription(env, pubkey, payload.subscription, payload.previousEndpoint), 201);
    }
    if (path === "/api/push/sync") {
      const payload = await body(request, env, 48 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await syncPushSubscription(
        env, pubkey, payload.subscription, payload.previousEndpoint, payload.senderPubkeys,
      ), 201);
    }
    if (path === "/api/push/presence") {
      const payload = await body(request, env, 16 * 1024);
      if (payload.presenceToken !== undefined) {
        return json(await setPushForegroundByToken(
          env, payload.endpoint, payload.presenceToken, payload.foreground,
        ));
      }
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await setPushForeground(env, pubkey, payload.endpoint, payload.foreground));
    }
    if (path === "/api/push/read") {
      const payload = await body(request, env, 24 * 1024);
      return json(await acknowledgeReadPushMessages(env, payload.endpoint, payload.presenceToken, payload.messages));
    }
    if (path === "/api/push/call-handled") {
      const payload = await body(request, env, 8 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await acknowledgeVisibleCall(env, pubkey, payload.endpoint, payload.senderPubkey, payload.messageId));
    }
    if (path === "/api/push/unsubscribe") {
      const payload = await body(request, env, 16 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await removePushSubscription(env, pubkey, payload.endpoint));
    }
    if (path === "/api/push/policy") {
      const payload = await body(request, env, 32 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await replacePushAuthorizationPolicy(env, pubkey, payload.senderPubkeys));
    }
    if (path === "/api/push/test") {
      const payload = await body(request, env, 8 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      return json(await testOwnPush(env, pubkey, payload.endpoint));
    }
    if (path === "/api/push/trigger") {
      const payload = await body(request, env, 32 * 1024);
      const pubkey = await verifyAndConsumeChallenge(
        env, payload.challenge, payload.event, undefined, "hainei_push", authBinding(request, payload),
      );
      const diagnostics = await triggerGenericPush(env, pubkey, payload.recipientPubkeys, payload.type, payload.messageId, payload.hints);
      console.info({ ...diagnostics, message: "push trigger processed" });
      // Retry only for a recipient no device of whom was reached: one broken
      // endpoint must not make every message to them retry for a day.
      if (diagnostics.undelivered) return json({ error: "push_delivery_failed" }, 503);
      return json({ accepted: true }, 202);
    }
    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof PrivateSpaceConflict) {
      return json({ error: error.message, currentVersion: error.currentVersion }, 409);
    }
    if (error instanceof SharedTodoConflict) {
      return json({ error: error.message, currentVersion: error.currentVersion }, 409);
    }
    if (error instanceof AccountStateConflict) {
      return json({ error: error.message, currentVersion: error.currentVersion }, 409);
    }
    if (!(error instanceof HttpError)) console.error("HaiNei Worker request failed", error);
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError
      ? error.message
      : path.startsWith("/api/push/") ? "push_storage_unavailable" : "internal_error";
    return json({ error: message }, status);
  }
}

type ScheduledController = { scheduledTime: number; cron: string };
type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };
type QueueMessage<T> = {
  body: T;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};
type QueueBatch<T> = { messages: QueueMessage<T>[] };

export function handleScheduled(controller: ScheduledController, env: Env, context: ExecutionContext) {
  context.waitUntil(cleanupExpiredRecords(env, Math.floor(controller.scheduledTime / 1000)));
}

export async function handlePushQueue(batch: QueueBatch<{ endpointHash?: unknown }>, env: Env) {
  await Promise.all(batch.messages.map(async message => {
    const endpointHash = typeof message.body?.endpointHash === "string" ? message.body.endpointHash : "";
    if (!/^[0-9a-f]{64}$/.test(endpointHash)) {
      message.ack();
      return;
    }
    try {
      await processDeferredPushes(env, endpointHash);
      message.ack();
    } catch (error) {
      console.error("HaiNei deferred push failed", error instanceof Error ? error.message : "unknown");
      // Provider/D1 failures must not exhaust the queue's finite retry budget:
      // D1 still owns the pending row, so schedule a fresh durable wake-up.
      try {
        if (!env.PUSH_QUEUE) throw new Error("push_queue_unavailable");
        await env.PUSH_QUEUE.send({ endpointHash }, { delaySeconds: 30, contentType: "json" });
        message.ack();
      } catch {
        message.retry({ delaySeconds: 30 });
      }
    }
  }));
}

export default { fetch: handleRequest, scheduled: handleScheduled, queue: handlePushQueue };
