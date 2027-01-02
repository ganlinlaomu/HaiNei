import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isConstrainedAndroidApp } from "@/utils/androidRuntime";
import { randomId } from "@/utils/randomId";
import {
  IMAGE_MEMORY_CACHE_MAX_BYTES,
  IMAGE_PERSISTENT_CACHE_MAX_BYTES,
  clearMemoryImageCache,
  getCacheStats,
  getImageFromCache,
  storeImageInCache,
} from "@/utils/imageCache";

const ACCOUNT = "a".repeat(64);
const OTHER = "b".repeat(64);

class SizedBlob extends Blob {
  constructor(private readonly reportedSize: number) {
    super(["x"], { type: "image/jpeg" });
  }
  override get size() {
    return this.reportedSize;
  }
}

afterEach(() => {
  clearMemoryImageCache();
  vi.unstubAllGlobals();
});

function mockAndroid(version: number, memory?: number, native = true) {
  vi.stubGlobal("window", {
    Capacitor: { isNativePlatform: () => native, getPlatform: () => "android" },
  });
  vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 (Linux; Android ${version}; wv)`, deviceMemory: memory });
}

describe("v0.1.10 runtime smoothness", () => {
  it("keeps decrypted image cache in account-scoped memory and evicts by LRU size", async () => {
    clearMemoryImageCache();
    await storeImageInCache(ACCOUNT, "one", new SizedBlob(30 * 1024 * 1024), "image/jpeg");
    await storeImageInCache(ACCOUNT, "two", new SizedBlob(30 * 1024 * 1024), "image/jpeg");
    await storeImageInCache(OTHER, "other", new Blob(["other"]), "image/jpeg");

    expect(IMAGE_MEMORY_CACHE_MAX_BYTES).toBe(48 * 1024 * 1024);
    expect(await getImageFromCache(ACCOUNT, "one")).toBeNull();
    expect(await getImageFromCache(ACCOUNT, "two")).not.toBeNull();
    expect((await getCacheStats(ACCOUNT)).size).toBeLessThanOrEqual(IMAGE_MEMORY_CACHE_MAX_BYTES);
    expect((await getCacheStats(OTHER)).count).toBe(1);

    clearMemoryImageCache(ACCOUNT);
    expect((await getCacheStats(ACCOUNT)).count).toBe(0);
    expect((await getCacheStats(OTHER)).count).toBe(1);
    clearMemoryImageCache();
  });

  it("skips optional native Android warmups on older or memory-constrained devices", () => {
    mockAndroid(11);
    expect(isConstrainedAndroidApp()).toBe(true);
    mockAndroid(14, 2);
    expect(isConstrainedAndroidApp()).toBe(true);
    mockAndroid(14, 4);
    expect(isConstrainedAndroidApp()).toBe(false);
    mockAndroid(16);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 10; K; wv)" });
    expect(isConstrainedAndroidApp()).toBe(false);
    mockAndroid(11, 2, false);
    expect(isConstrainedAndroidApp()).toBe(false);
  });

  it("keeps 16 MiB of recent images on older Android and bypasses L1 for oversized blobs", async () => {
    mockAndroid(11);
    const small = new SizedBlob(8 * 1024 * 1024);
    await storeImageInCache(ACCOUNT, "one", small, "image/jpeg");
    await storeImageInCache(ACCOUNT, "two", small, "image/jpeg");
    await getImageFromCache(ACCOUNT, "one");
    await storeImageInCache(ACCOUNT, "three", small, "image/jpeg");
    await storeImageInCache(ACCOUNT, "large", new SizedBlob(17 * 1024 * 1024), "image/jpeg");

    expect(await getImageFromCache(ACCOUNT, "one")).not.toBeNull();
    expect(await getImageFromCache(ACCOUNT, "two")).toBeNull();
    expect(await getImageFromCache(ACCOUNT, "three")).not.toBeNull();
    expect(await getImageFromCache(ACCOUNT, "large")).toBeNull();
    expect((await getCacheStats(ACCOUNT)).size).toBe(16 * 1024 * 1024);
  });

  it("can create draft and task UUIDs without the WebView randomUUID API", () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(255));
    vi.stubGlobal("crypto", { getRandomValues });
    expect(randomId()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(getRandomValues).toHaveBeenCalledOnce();
  });

  it("clears L1 memory on account reset while L2 persists only vault-sealed media", () => {
    const keys = readFileSync("src/stores/keys.ts", "utf8");
    const cache = readFileSync("src/utils/imageCache.ts", "utf8");
    expect(keys).toContain("clearMemoryImageCache(currentPk)");
    expect(IMAGE_PERSISTENT_CACHE_MAX_BYTES).toBe(1024 * 1024 * 1024);
    expect(cache).toContain("sealLocalVaultBytes");
    expect(cache).toContain("cacheIdForReference");
    expect(cache).toContain("imageCacheRepository.put(");
    expect(cache).toContain("flushImageCacheWrites");
  });

  it("routes low-priority warmups through the activity-aware scheduler", () => {
    const scheduler = readFileSync("src/services/backgroundWorkScheduler.ts", "utf8");
    const app = readFileSync("src/App.vue", "utf8");
    expect(scheduler).toContain('export type BackgroundPriority = "high" | "normal" | "idle"');
    expect(scheduler).toContain('"pointerdown", "touchstart", "keydown", "wheel", "scroll", "input"');
    expect(scheduler).toContain("now() < busyUntil");
    expect(app).toContain('scheduleBackgroundTask("preload-post-editor"');
    expect(app).toContain('scheduleBackgroundTask("preload-bottom-tabs"');
    expect(app).toContain("installForegroundActivityMonitor()");
  });

  it("preloads common destination chunks on pointer/focus intent", () => {
    const conversations = readFileSync("src/views/Conversations.vue", "utf8");
    const settings = readFileSync("src/views/Settings.vue", "utf8");
    const card = readFileSync("src/components/PostCard.vue", "utf8");
    const routes = readFileSync("src/router/index.ts", "utf8");
    expect(conversations).toContain('@pointerdown="warmConversation(conversation.peerPubkey)"');
    expect(conversations).toContain("directMessages.prefetchPeerHistory(pubkey)");
    expect(settings).toContain('@pointerdown="loadPrivateSpaceView"');
    const header = readFileSync("src/components/HeaderBar.vue", "utf8");
    expect(header).toContain('@pointerdown="preloadBottomTab(\'friends\')"');
    expect(card).toContain('@pointerdown="preloadProfile"');
    expect(routes).toContain("component: loadMessagesView");
    expect(routes).toContain("component: loadProfileView");
  });

  it("keeps normalized outgoing task list reads write-free", () => {
    const source = readFileSync("src/repositories/outgoingDmTaskRepository.ts", "utf8");
    expect(source).not.toContain("rows.map(row => this.put(row))");
    expect(source).toContain("normalized.filter(item => item.changed)");
    expect(source).toContain("bulkPut(migrated)");
  });
});
