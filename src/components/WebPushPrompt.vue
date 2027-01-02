<template>
  <aside v-if="available && (prepared || error)" class="web-push-prompt" aria-label="消息提醒">
    <span>开启提醒，离开海内后也能收到私信和来电。</span>
    <div class="web-push-actions">
      <button class="web-push-button" type="button" :disabled="busy" @click="dismiss">
        暂不开启
      </button>
      <button class="web-push-button web-push-primary" type="button" :disabled="busy" @click="enable">
        {{ busy ? "开启中…" : prepared ? "开启提醒" : "重试" }}
      </button>
    </div>
    <small v-if="error" role="status">{{ error }}</small>
  </aside>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from "vue";
import { onAppResume } from "@/services/appResumeCoordinator";
import {
  enableDefaultWebPush, enablePreparedWebPush, prepareWebPush, type PreparedWebPush,
} from "@/services/pushNotifications";
import { defaultsApplyToWebPush, setPushPreference } from "@/services/pushPreference";
import { loadPushSenders } from "@/services/pushSenders";
import { useKeyStore } from "@/stores/keys";

const keys = useKeyStore();
const account = keys.pkHex;
const generation = keys.sessionGeneration;
const available = ref(Notification.permission !== "denied");
const prepared = shallowRef<PreparedWebPush>();
const error = ref("");
const busy = ref(false);
let disposed = false;
let stopResume: (() => void) | undefined;
let permission = Notification.permission;

function ensureCurrent() {
  if (disposed || keys.pkHex !== account || keys.sessionGeneration !== generation || !keys.isUnlocked) {
    throw new Error("登录账号已变化，请重试");
  }
}

const sign: typeof keys.signEvent = event => keys.signEvent(event);
const senders = () => loadPushSenders(account, ensureCurrent);

async function prepare() {
  if (busy.value || !defaultsApplyToWebPush(account) || document.visibilityState === "hidden") return;
  permission = Notification.permission;
  available.value = permission !== "denied";
  if (!available.value) return;
  busy.value = true;
  error.value = "";
  try {
    const setup = await prepareWebPush();
    ensureCurrent();
    if (await enableDefaultWebPush(account, setup, sign, senders, ensureCurrent)) return;
    prepared.value = setup;
  } catch {
    if (!disposed) error.value = "暂时无法连接推送服务，请重试。";
  } finally {
    busy.value = false;
  }
}

function enable() {
  if (busy.value) return;
  const setup = prepared.value;
  if (!setup) {
    void prepare();
    return;
  }
  busy.value = true;
  error.value = "";
  // Subscribe during the click, before waiting for local account or network data.
  void enablePreparedWebPush(account, setup, sign, senders, ensureCurrent)
    .catch(reason => {
      if (disposed) return;
      permission = Notification.permission;
      available.value = permission !== "denied";
      prepared.value = undefined;
      error.value = reason instanceof Error && reason.name !== "NotAllowedError"
        ? reason.message : "浏览器未授予通知权限。";
    })
    .finally(() => { busy.value = false; });
}

function dismiss() {
  ensureCurrent();
  if (defaultsApplyToWebPush(account)) setPushPreference(account, "0");
}

onMounted(() => {
  void prepare();
  stopResume = onAppResume(reason => {
    if (permission !== Notification.permission || (!prepared.value && (!error.value || reason === "online"))) {
      void prepare();
    }
  });
});
onUnmounted(() => {
  disposed = true;
  stopResume?.();
});
</script>

<style scoped>
.web-push-prompt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin: 0.5rem auto;
  padding: 0.65rem 0.85rem;
  width: min(calc(100% - 1rem), var(--app-page-max-width));
  background: var(--card);
  border: 1px solid var(--hn-border);
  border-radius: 0.75rem;
}
.web-push-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}
.web-push-button {
  min-height: 44px;
  padding: 0.35rem 0.75rem;
  font: inherit;
  color: var(--hn-text);
  background: var(--hn-secondary-bg);
  border: 1px solid var(--hn-border);
  border-radius: 0.5rem;
  cursor: pointer;
}
.web-push-primary {
  color: var(--hn-on-primary);
  background: var(--hn-primary);
  border-color: var(--hn-primary);
}
.web-push-button:disabled {
  opacity: 0.6;
}
.web-push-prompt small {
  flex-basis: 100%;
  overflow-wrap: anywhere;
}
</style>
