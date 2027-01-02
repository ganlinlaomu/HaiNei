<template>
  <details class="technical-section" @toggle="onPushSectionToggle">
    <summary class="section-heading">
      <div class="section-heading-main">
        <span class="section-heading-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg>
        </span>
        <div>
          <h3>后台推送 / {{ isNativeApp ? "Android Push" : "Web Push" }}</h3>
          <p>{{ pushStatusText }}</p>
        </div>
      </div>
    </summary>
    <p class="section-detail">推送用于消息与来电提醒，显示“你有新的私信消息”或“你有一个语音来电”，不会包含好友名称、消息内容或图片信息。</p>
    <div class="account-row">
      <span class="small">{{ pushHelpText }}</span>
      <button v-if="!isNativeApp || pushSupported" class="btn btn-secondary" type="button" :disabled="pushBusy || pushEnabling || preparingWebPush || pushHealth === 'checking' || !pushSupported" @click="togglePush()">
        {{ pushBusy || pushEnabling || preparingWebPush ? "处理中…" : pushEnabled && pushHealth === "error" ? "修复推送" : pushEnabled ? "关闭推送" : "开启推送" }}
      </button>
      <button v-if="isNativeApp && pushSupported && pushEnabled && pushHealth === 'error'" class="btn btn-secondary" type="button" :disabled="pushBusy" @click="togglePush(true)">关闭推送</button>
      <span v-if="isNativeApp && !pushSupported" class="pill pending">此版本未配置 Android 推送</span>
      <button v-if="unreadWidget" class="btn btn-secondary" type="button" @click="addUnreadWidget">添加未读小组件</button>
      <button v-if="pushSupported && pushEnabled" class="btn btn-secondary" type="button" :disabled="pushBusy || pushHealth === 'checking'" @click="testCurrentPush">测试本机推送</button>
    </div>
    <p v-if="pushTestResult" class="section-detail" role="status">{{ pushTestResult }}</p>
  </details>
</template>

<script setup lang="ts">
import { directAndroidPush } from "@/services/androidPush";
import { androidUnreadPlugin } from "@/services/androidUnread";
import { computed, ref, shallowRef, watch } from "vue";
import {
  pushRegistrationInProgress,
  disablePushNotifications,
  enablePreparedWebPush,
  enablePushNotifications,
  prepareWebPush,
  type PreparedWebPush,
  pushEnabledForAccount,
  syncPushAuthorizationPolicy,
  supportsPushNotifications,
  testPushNotification
} from "@/services/pushNotifications";
import { loadPushSenders } from "@/services/pushSenders";
import { useKeyStore } from "@/stores/keys";
import { useUIStore } from "@/stores/ui";

const props = defineProps<{ isNativeApp: boolean }>();
const keyStore = useKeyStore();
const ui = useUIStore();
const pushBusy = ref(false);
const pushEnabling = computed(() => pushRegistrationInProgress(keyStore.pkHex));
const preparedWebPush = shallowRef<PreparedWebPush>();
const preparingWebPush = ref(false);
const pushTestResult = ref("");
const pushEnabled = ref(false);
const pushHealth = ref<"idle" | "checking" | "ready" | "error">("idle");
let verificationGeneration = 0;
const pushSupported = supportsPushNotifications();
const unreadWidget = props.isNativeApp ? androidUnreadPlugin() : undefined;

async function addUnreadWidget() {
  try {
    if ((await unreadWidget?.requestPin())?.requested) return;
  } catch {
    // Some launchers only offer manual placement.
  }
  ui.addToast("长按桌面空白处，在小部件中添加「海内未读」", 4_000);
}

const pushStatusText = computed(() => !pushSupported
    ? "不支持"
    : pushEnabling.value
      ? "正在注册本机推送"
    : pushEnabled.value
      ? pushHealth.value === "checking"
        ? "已开启 · 正在验证连接"
        : pushHealth.value === "error"
          ? "已开启 · 连接异常"
          : "已开启 · 推送可用"
      : "未开启");
const pushHelpText = computed(() => props.isNativeApp
  ? directAndroidPush ? "无需 Google Play 服务。开启后显示常驻通知，请允许后台运行。系统省电限制可能导致提醒延迟。"
    : "需要 Google Play 服务和系统通知权限，可在 Android 设置中分别管理私信和来电提醒。"
  : pushSupported ? "需要你主动授权浏览器通知权限" : "当前浏览器不支持 Web Push");

function ensurePushAccount(account: string) {
  if (keyStore.pkHex !== account || !keyStore.isUnlocked) throw new Error("请登录当前账号后重试");
}

function acceptedSenders(account: string) {
  return loadPushSenders(account, () => ensurePushAccount(account));
}

async function prepareBrowserPush() {
  if (props.isNativeApp || !pushSupported || preparingWebPush.value || Notification.permission === "denied") return;
  preparingWebPush.value = true;
  try {
    preparedWebPush.value = await prepareWebPush();
  } catch (error) {
    pushTestResult.value = error instanceof Error ? error.message : "暂时无法连接推送服务";
  } finally {
    preparingWebPush.value = false;
  }
}

function onPushSectionToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open && !pushEnabled.value && !preparedWebPush.value) {
    void prepareBrowserPush();
  }
}

async function verifyPushRegistration(account: string) {
  const generation = ++verificationGeneration;
  pushTestResult.value = "";
  pushEnabled.value = pushEnabledForAccount(account);
  if (!pushEnabled.value) {
    pushHealth.value = "idle";
    return;
  }
  pushHealth.value = "checking";
  try {
    const ready = await syncPushAuthorizationPolicy(
      account,
      await acceptedSenders(account),
      event => keyStore.signEvent(event),
    );
    if (generation !== verificationGeneration || keyStore.pkHex !== account) return;
    pushEnabled.value = pushEnabledForAccount(account);
    pushHealth.value = ready && pushEnabled.value ? "ready" : pushEnabled.value ? "error" : "idle";
  } catch (error) {
    if (generation !== verificationGeneration || keyStore.pkHex !== account) return;
    pushEnabled.value = pushEnabledForAccount(account);
    pushHealth.value = pushEnabled.value ? "error" : "idle";
    pushTestResult.value = error instanceof Error ? `推送连接验证失败：${error.message}` : "推送连接验证失败";
  }
}

watch(() => [keyStore.pkHex, pushEnabling.value] as const, ([pk, enabling]) => {
  verificationGeneration++;
  if (enabling) {
    pushTestResult.value = "";
    pushEnabled.value = pushEnabledForAccount(pk);
    pushHealth.value = "checking";
    return;
  }
  if (pk) void verifyPushRegistration(pk);
  else {
    pushEnabled.value = false;
    pushHealth.value = "idle";
  }
}, { immediate: true });

async function testCurrentPush() {
  const account = keyStore.pkHex;
  if (!account || pushBusy.value) return;
  pushBusy.value = true;
  pushTestResult.value = "正在检查本机订阅并发送测试通知…";
  try {
    const result = await testPushNotification(account, event => keyStore.signEvent(event));
    if (keyStore.pkHex === account) {
      pushTestResult.value = result;
      pushHealth.value = "ready";
    }
  } catch (error) {
    if (keyStore.pkHex === account) {
      pushTestResult.value = error instanceof Error ? error.message : "测试推送失败";
      pushHealth.value = "error";
    }
  } finally {
    pushBusy.value = false;
  }
}

async function togglePush(disable = false) {
  const account = keyStore.pkHex;
  if (!account || pushBusy.value || pushEnabling.value) return;
  pushBusy.value = true;
  try {
    const repair = !disable && pushEnabled.value && pushHealth.value === "error";
    if (pushEnabled.value && !repair) {
      pushTestResult.value = "正在取消本机推送注册…";
      await disablePushNotifications(account, event => keyStore.signEvent(event));
    } else if (props.isNativeApp) {
      pushTestResult.value = "正在读取好友推送权限…";
      const senders = await acceptedSenders(account);
      pushTestResult.value = props.isNativeApp ? "正在确认通知权限并注册本机推送…" : "正在注册本机推送…";
      await enablePushNotifications(account, event => keyStore.signEvent(event), senders);
    } else {
      if (Notification.permission === "denied") throw new Error("推送权限已被浏览器拒绝，请在系统设置中恢复");
      if (!preparedWebPush.value) {
        await prepareBrowserPush();
        if (preparedWebPush.value) pushTestResult.value = "已准备就绪，请点击「开启推送」确认。";
        return;
      }
      pushTestResult.value = "正在注册本机推送…";
      const generation = keyStore.sessionGeneration;
      const setup = preparedWebPush.value;
      preparedWebPush.value = undefined;
      await enablePreparedWebPush(account, setup, event => keyStore.signEvent(event), () => acceptedSenders(account), () => {
        ensurePushAccount(account);
        if (keyStore.sessionGeneration !== generation) throw new Error("登录账号已变化，请重试");
      });
    }
    if (keyStore.pkHex !== account) return;
    pushEnabled.value = pushEnabledForAccount(account);
    pushHealth.value = pushEnabled.value ? "ready" : "idle";
    pushTestResult.value = "";
    ui.addToast(repair ? "推送连接已修复" : pushEnabled.value ? "后台推送已开启" : "后台推送已关闭", 2_000, "success");
  } catch (error) {
    if (keyStore.pkHex === account) {
      pushEnabled.value = pushEnabledForAccount(account);
      pushHealth.value = pushEnabled.value ? "error" : "idle";
      pushTestResult.value = error instanceof Error ? error.message : "推送设置失败";
      ui.addToast(pushTestResult.value, 2_500, "error");
    }
  } finally {
    pushBusy.value = false;
  }
}
</script>

<style scoped src="./systemSettingsSection.css"></style>
