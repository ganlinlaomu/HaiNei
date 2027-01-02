import { lastItem } from "@/utils/lastItem";
import { reportReadPushMessages } from "@/services/pushNotifications";
import { defineStore } from "pinia";
import type { FriendshipRecord, OutgoingDmTaskRecord } from "@/db/dexie";
import { DIRECT_MESSAGE_TYPE, canStartDirectMessage, directMessagePeer, directMessagePreview, isDirectMessageTags } from "@/nostr/messaging/directMessages";
import { isConversationMessage } from "@/nostr/messaging/messageRouting";
import { deriveConversationId } from "@/nostr/messaging/protocol/common";
import {
  cursorAfter as receiptCursorAfter,
  cursorCovers,
  decodeDmReceipt,
  dmReceiptTags,
  serializeDmReceipt,
  serializeExactDmReadReceipt,
  type DmReceiptCursor,
  type DmReceiptStatus,
} from "@/nostr/messaging/dmReceipts";
import type { CanonicalMessage } from "@/nostr/messaging/protocol";
import { burnControlTags, parseBurnControl, serializeBurnControl } from "@/nostr/messaging/dmBurnControl";
import { BURN_DURATIONS, DISAPPEARING_DM_TYPE, hasDisappearingMarker, type BurnDuration } from "@/nostr/messaging/disappearingMessages";
import { decryptedEventCache, eventCache, scopedKey } from "@/services/nostrCache";
import { publishQueuedOutgoing, registerOutgoingPushSigner, sendDirectMessage, type PublishedMessage } from "@/nostr/messaging/service";
import {
  compareInboxItems,
  isCursorAfter,
  isMessageAfter,
  MESSAGE_MS_TAG,
  messageMillis,
  nextMessageClock,
  readCursorFor,
  type ReadCursor,
} from "@/nostr/messaging/sync/sorting";
import { metaRepository } from "@/repositories/metaRepository";
import { outgoingDmTaskRepository } from "@/repositories/outgoingDmTaskRepository";
import { outgoingQueueRepository } from "@/repositories/outgoingQueueRepository";
import { syncedMessageRepository } from "@/repositories/syncedMessageRepository";
import { conversationPageSize, MAX_CONVERSATION_PAGE_SIZE } from "@/repositories/conversationPage";
import { isFriendshipAcceptedAt, useFriendshipsStore } from "@/stores/friendships";
import { useKeyStore } from "@/stores/keys";
import { useMessagesStore, type InboxItem } from "@/stores/messages";
import { syncedMessageRecordToInboxItem } from "@/nostr/messaging/messageViewModel";
import { useSettingsStore } from "@/stores/settings";
import { deviceStorage } from "@/services/deviceStorage";
import { takeWarmedCommentImage, uploadEncryptedCommentImage } from "@/utils/commentImage";
import { prepareEncryptedDmAudio, uploadPreparedEncryptedDmAudio } from "@/utils/encryptedDmAudio";
import { prepareEncryptedDmVideo, uploadPreparedEncryptedDmVideo } from "@/utils/encryptedDmVideo";
import { compressVideoForUpload } from "@/utils/videoCompression";
import { prepareEncryptedDmFile, uploadPreparedEncryptedDmFile } from "@/utils/encryptedDmFile";
import { MAX_DM_FILE_BYTES, normalizeDmFileMime, sanitizeDmFileName, serializePrivateFileMessage } from "@/nostr/messaging/privateFile";
import { MAX_DM_VIDEO_BYTES, MAX_DM_VIDEO_SOURCE_BYTES, serializePrivateAudioMessage, serializePrivateVideoMessage } from "@/nostr/messaging/privateMedia";
import { scheduleAccountStateSync } from "@/services/accountStateSync";
import { useNotificationsStore } from "@/stores/notifications";
import { useFriendsStore } from "@/stores/friends";
import { accountBadgeCount, syncAppBadge } from "@/utils/appBadge";
import { registerDirectMessageStateOwner } from "@/services/directMessageStateEvents";
import { appHiddenEpoch, onAppResume } from "@/services/appResumeCoordinator";
import { debugLog } from "@/utils/debugLog";
import { isOfflineSendError } from "@/services/networkStatus";
import { scanMessageSearchPages } from "@/utils/messageSearch";

type MessageCursor = { lastReadCreatedAt: number; lastReadMessageId: string; lastReadMs?: number };
type StartupFreshUnread = { id: string; createdAt: number; peer: string; tags?: string[][] };
// This overlay contains ONLY messages inserted by the active session's live
// subscription while the historical unread projection is intentionally hidden.
function freshUnreadCounts(state: {
  freshUnreadDuringRestore: Record<string, StartupFreshUnread[]>;
  readCursors: Record<string, MessageCursor | undefined>;
  preferencesByPeer: Record<string, ConversationPreference | undefined>;
}): Record<string, number> {
  const counts: Record<string, number> = {};
  const friendships = useFriendshipsStore();
  for (const [conversationId, records] of Object.entries(state.freshUnreadDuringRestore)) {
    const read = state.readCursors[conversationId];
    const count = records.filter(item => {
      const preference = state.preferencesByPeer[item.peer];
      return !preference?.hidden
        && friendships.isAccepted(item.peer)
        && isFriendshipAcceptedAt(friendships.getRecord(item.peer), item.createdAt)
        && isMessageAfter(item, read)
        && isMessageAfter(item,
          cursor(preference?.deletedThroughCreatedAt, preference?.deletedThroughMessageId, preference?.deletedThroughMs));
    }).length;
    if (count) counts[conversationId] = count;
  }
  return counts;
}
export type PeerReceiptState = {
  delivered?: DmReceiptCursor;
  read?: DmReceiptCursor;
};
export type DmDraft = {
  text: string;
  replyTo?: string;
  updatedAt: number;
};
export type DmSearchResult = {
  id: string;
  createdAt: number;
  senderPubkey: string;
  preview: string;
};
export type DmSearchProgress = {
  scanned: number;
  complete: boolean;
};
export type DmSearchOptions = {
  signal?: AbortSignal;
  batchSize?: number;
  onBatch?: (batch: DmSearchResult[], progress: DmSearchProgress) => void;
};
export type ConversationPreference = {
  hidden: boolean;
  hiddenMode?: "hidden" | "deleted";
  hiddenThroughCreatedAt?: number;
  hiddenThroughMessageId?: string;
  hiddenThroughMs?: number;
  deletedThroughCreatedAt?: number;
  deletedThroughMessageId?: string;
  deletedThroughMs?: number;
};

function preferenceKey(peerPubkey: string) { return `dm-conversation:${peerPubkey}`; }
function receiptStateKey(peerPubkey: string) { return `dm-receipt:${peerPubkey}`; }
function sentReceiptStateKey(peerPubkey: string) { return `dm-receipt-sent:${peerPubkey}`; }
function draftKey(peerPubkey: string) { return `dm-draft:${peerPubkey.toLowerCase()}`; }
const DRAFT_PREFIX = "dm-draft:";
type PeerHistoryPage = {
  items: InboxItem[];
  cursor?: { createdAt: number; id: string };
  exhausted: boolean;
  /** Filtered without the friend list (it could not be read): re-read once it is. */
  authorizationPending?: true;
};
const PEER_HISTORY_WARM_TTL_MS = 30_000;
/**
 * Scrolling up reads this many older rows at a time (the repository's page
 * cap). The first page stays 50 so a chat opens fast. 0.1.228 asked for 150:
 * the repository returned 100, and "fewer than asked" marked the history
 * exhausted after one page, so older messages stopped loading.
 */
const OLDER_HISTORY_PAGE_SIZE = MAX_CONVERSATION_PAGE_SIZE;
const MAX_UNREAD_RECONCILE_ATTEMPTS = 4;
const peerHistoryWarmups = new Map<string, { createdAt: number; promise: Promise<PeerHistoryPage> }>();
const activeOutgoingTasks = new Map<string, Promise<void>>();
/** Video tasks whose compression and encryption is running in this session. */
const preparingVideoTasks = new Set<string>();
// Uploads cut off by the app going to the background are retried this often
// before they are reported as failed.
const MAX_INTERRUPTED_UPLOAD_RETRIES = 3;
const interruptedUploadRetries = new Map<string, number>();
/** Sends waiting for an unreadable friend list: 1s, 2s, 4s, 8s, 16s, then app resume. */
const authorizationWaitRetries = new Map<string, number>();
const AUTHORIZATION_WAIT_MAX_RETRIES = 5;
const activeBurnRequests = new Set<string>();
const scheduledBurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const taskPreviewUrls = new Map<string, string>();
const pendingReceiptCursors = new Map<string, DmReceiptCursor>();
const receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activeExactReads = new Set<string>();
const EXACT_READ_PREFIX = "dm-exact-read:";
const EXACT_READ_SENT_PREFIX = "dm-exact-read-sent:";
let stopResumeListener: (() => void) | null = null;

function taskKey(accountPubkey: string, localId: string) { return `${accountPubkey}:${localId}`; }
function peerHistoryWarmKey(accountPubkey: string, peerPubkey: string) {
  return `${accountPubkey.toLowerCase()}:${peerPubkey.toLowerCase()}`;
}
function invalidatePeerHistoryWarmup(accountPubkey: string, peerPubkey: string) {
  peerHistoryWarmups.delete(peerHistoryWarmKey(accountPubkey, peerPubkey));
}

/**
 * The history a chat has already read, kept when the chat view unmounts
 * (it is not kept alive) so reopening it does not re-read every older page.
 * Plaintext in memory: bounded, cleared on reset (account switch, lock), and
 * dropped for a peer whose conversation is deleted, hidden or burned.
 */
export type ChatHistoryMemory = { items: InboxItem[]; cursor?: { createdAt: number; id: string }; exhausted: boolean };
const CHAT_HISTORY_MEMORY_CHATS = 3;
const CHAT_HISTORY_MEMORY_ITEMS = 2_000;
const chatHistoryMemory = new Map<string, ChatHistoryMemory>();

export function rememberChatHistory(accountPubkey: string, peerPubkey: string, memory: ChatHistoryMemory) {
  if (!accountPubkey || !peerPubkey || !memory.items.length) return;
  const key = peerHistoryWarmKey(accountPubkey, peerPubkey);
  let { items, cursor, exhausted } = memory;
  if (items.length > CHAT_HISTORY_MEMORY_ITEMS) {
    // Keep the newest; the oldest kept row becomes where reading resumes.
    items = items.slice(-CHAT_HISTORY_MEMORY_ITEMS);
    cursor = { createdAt: items[0].created_at, id: items[0].id };
    exhausted = false;
  }
  chatHistoryMemory.delete(key);
  chatHistoryMemory.set(key, { items: items.slice(), cursor, exhausted });
  while (chatHistoryMemory.size > CHAT_HISTORY_MEMORY_CHATS) chatHistoryMemory.delete(chatHistoryMemory.keys().next().value as string);
}

export function recallChatHistory(accountPubkey: string, peerPubkey: string): ChatHistoryMemory | undefined {
  return chatHistoryMemory.get(peerHistoryWarmKey(accountPubkey, peerPubkey));
}

export function forgetChatHistory(accountPubkey: string, peerPubkey: string) {
  chatHistoryMemory.delete(peerHistoryWarmKey(accountPubkey, peerPubkey));
}

const cursorItem = (cursor: { createdAt: number; id: string }) => ({ created_at: cursor.createdAt, id: cursor.id }) as InboxItem;

/**
 * Join remembered older history to a freshly read first page, or null when
 * they may not meet. The fresh page starts at `fresh.cursor` (its oldest
 * stored row); if that is newer than the newest remembered message, more
 * arrived meanwhile than one page holds, and joining would hide the
 * messages in between. Fresh rows win over remembered copies.
 */
export function joinChatHistory(
  remembered: ChatHistoryMemory | undefined,
  fresh: ChatHistoryMemory,
): ChatHistoryMemory | null {
  if (!remembered?.items.length || fresh.exhausted) return null;
  const rememberedNewest = remembered.items[remembered.items.length - 1];
  if (fresh.cursor && compareInboxItems(cursorItem(fresh.cursor), rememberedNewest) > 0) return null;
  const merged = new Map(remembered.items.map(item => [item.id, item]));
  for (const item of fresh.items) merged.set(item.id, item);
  const items = [...merged.values()].sort(compareInboxItems);
  const rememberedIsOlder = !remembered.cursor || !fresh.cursor
    || compareInboxItems(cursorItem(remembered.cursor), cursorItem(fresh.cursor)) < 0;
  return rememberedIsOlder
    ? { items, cursor: remembered.cursor, exhausted: remembered.exhausted }
    : { items, cursor: fresh.cursor, exhausted: fresh.exhausted };
}
function receiptQueueKey(accountPubkey: string, peerPubkey: string, status: DmReceiptStatus) {
  return `${accountPubkey}:${peerPubkey}:${status}`;
}
function clearReceiptTimers() {
  for (const timer of receiptTimers.values()) clearTimeout(timer);
  receiptTimers.clear();
  pendingReceiptCursors.clear();
}
function mergeReceiptCursor(current: DmReceiptCursor | undefined, next: DmReceiptCursor) {
  return receiptCursorAfter(next, current) ? next : current;
}
/** lastError marker for outgoing tasks paused until the network returns. */
export const WAITING_NETWORK_ERROR = "waiting_network";
/** A peer's client sends its read receipt within seconds of replying. */
const READ_RECEIPT_SETTLE_SECONDS = 120;
function readReceiptsEnabledForAccount(accountPubkey: string) {
  const account = accountPubkey.toLowerCase();
  const settings = useSettingsStore();
  if (settings.loadedFor === account) return settings.settings.privacy.readReceipts;
  try {
    const raw = deviceStorage.getItem(`nostr_settings_${account}`);
    if (!raw) return true;
    return JSON.parse(raw)?.settings?.privacy?.readReceipts !== false;
  } catch {
    return true;
  }
}
export function receiptStatusForMessage(
  message: Pick<InboxItem, "id" | "created_at"> & Partial<Pick<InboxItem, "tags">>,
  state?: PeerReceiptState,
): "sent" | "delivered" | "read" {
  if (cursorCovers(state?.read, message)) return "read";
  if (cursorCovers(state?.delivered, message)) return "delivered";
  return "sent";
}
function normalizeSearchText(value: string) {
  return value.normalize("NFKC").toLocaleLowerCase();
}
function persistenceError(error: unknown) {
  const wrapped = new Error(error instanceof Error ? error.message : "indexeddb write failed") as Error & { phase: string };
  wrapped.phase = "persist_failed";
  return wrapped;
}
function mergeTaskVersions(left: OutgoingDmTaskRecord, right: OutgoingDmTaskRecord) {
  if (left.state === "sent" && right.state !== "sent") return left;
  if (right.state === "sent" && left.state !== "sent") return right;
  return right.updatedAt > left.updatedAt ? right : left;
}
function normalizeTaskForQueue(task: OutgoingDmTaskRecord, queueState?: "pending" | "sending" | "waiting_network" | "failed" | "sent") {
  if (task.state === "sent" || queueState === "sent") return { ...task, state: "sent" as const, lastError: undefined };
  if (queueState === "failed") return { ...task, state: "send_failed" as const };
  if (queueState === "pending" || queueState === "sending" || queueState === "waiting_network") {
    return { ...task, state: "sending" as const, lastError: undefined };
  }
  if ((task.uploadedRef || task.outgoingId) && task.state === "upload_failed") {
    return { ...task, state: "send_failed" as const };
  }
  return task;
}
function createLocalId() {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `${Date.now().toString(36)}-${random}`;
}
export function taskContent(task: OutgoingDmTaskRecord) {
  if (task.mediaType === "audio" && task.uploadedRef) {
    return serializePrivateAudioMessage({
      encryptedRef: task.uploadedRef,
      mime: task.audioMime || "",
      duration: task.audioDuration || 0,
      size: task.audioSize || 0,
    });
  }
  if (task.mediaType === "video" && task.uploadedRef) {
    return serializePrivateVideoMessage({
      encryptedRef: task.uploadedRef,
      mime: task.videoMime || "",
      size: task.videoSize || 0,
    });
  }
  if (task.mediaType === "file" && task.uploadedRef) {
    return serializePrivateFileMessage({
      encryptedRef: task.uploadedRef,
      name: task.fileName || "文件",
      mime: task.fileMime || "application/octet-stream",
      size: task.fileSize || 0,
    });
  }
  return `${task.text}${task.text && task.uploadedRef ? "\n" : ""}${task.uploadedRef ? `![](${task.uploadedRef})` : ""}`;
}
function taskInboxItem(task: OutgoingDmTaskRecord): InboxItem {
  return {
    id: `local:${task.localId}`,
    pubkey: task.accountPubkey,
    recipientPubkeys: [task.peerPubkey],
    created_at: task.createdAt,
    content: taskContent(task),
    conversationId: `local:${task.peerPubkey}`,
    replyTo: task.replyTo,
    protocol: "nip17",
    transportKind: 1059,
    tags: [
      ["t", DIRECT_MESSAGE_TYPE],
      ...(task.burnAfterSeconds ? [["t", DISAPPEARING_DM_TYPE], ["burn-after", String(task.burnAfterSeconds)], ["expiration", String(task.createdAt + 48 * 3600)]] : []),
      ...(task.createdMs === undefined ? [] : [[MESSAGE_MS_TAG, String(task.createdMs)]]),
    ],
    outgoing: {
      localId: task.localId,
      state: task.state,
      imagePreviewUrl: task.state === "sent" || task.mediaType === "video" ? undefined : taskPreviewUrls.get(taskKey(task.accountPubkey, task.localId)),
      audioPreviewUrl: task.mediaType === "audio" && task.state !== "sent" ? taskPreviewUrls.get(taskKey(task.accountPubkey, task.localId)) : undefined,
      audioMime: task.audioMime,
      audioDuration: task.audioDuration,
      audioSize: task.audioSize,
      videoPreviewUrl: task.mediaType === "video" && task.state !== "sent" ? taskPreviewUrls.get(taskKey(task.accountPubkey, task.localId)) : undefined,
      hasVideo: task.mediaType === "video",
      hasFile: task.mediaType === "file",
      fileName: task.mediaType === "file" ? task.fileName : undefined,
      fileSize: task.mediaType === "file" ? task.fileSize : undefined,
      hasImage: task.mediaType !== "audio" && task.mediaType !== "video" && task.mediaType !== "file" && (!!task.imageName || !!task.imageBytes || !!task.preparedImage || !!task.uploadedRef),
      hasAudio: task.mediaType === "audio",
      lastError: task.lastError,
    },
  };
}
export function matchOutgoingTasksToCanonical(
  canonical: InboxItem[],
  tasks: OutgoingDmTaskRecord[],
  accountPubkey: string,
) {
  const taskByMessageId = new Map<string, OutgoingDmTaskRecord>();
  const matchedLocalIds = new Set<string>();
  const canonicalIds = new Set(canonical.map(item => item.id));

  for (const task of tasks) {
    const exactId = task.canonicalMessageId || task.outgoingId;
    if (!exactId || !canonicalIds.has(exactId)) continue;
    matchedLocalIds.add(task.localId);
    if (!taskByMessageId.has(exactId)) taskByMessageId.set(exactId, task);
  }

  const unmatchedTasks = tasks
    .filter(task => !matchedLocalIds.has(task.localId))
    .sort((a, b) => a.createdAt - b.createdAt || (a.createdMs || 0) - (b.createdMs || 0) || a.localId.localeCompare(b.localId));
  for (const message of canonical) {
    if (message.pubkey !== accountPubkey || !isDirectMessageTags(message.tags) || taskByMessageId.has(message.id)) continue;
    const peer = directMessagePeer({ senderPubkey: message.pubkey, recipientPubkeys: message.recipientPubkeys || [] }, accountPubkey);
    const matchIndex = unmatchedTasks.findIndex(task => task.peerPubkey === peer
      && task.createdAt === message.created_at
      && task.replyTo === message.replyTo
      && taskContent(task) === message.content);
    if (matchIndex < 0) continue;
    const [task] = unmatchedTasks.splice(matchIndex, 1);
    matchedLocalIds.add(task.localId);
    taskByMessageId.set(message.id, task);
  }
  return { taskByMessageId, matchedLocalIds };
}
function canonicalInboxItem(result: PublishedMessage): InboxItem {
  return {
    id: result.message.id, pubkey: result.message.senderPubkey, created_at: result.message.createdAt,
    content: result.message.plaintext || "", protocol: "nip17", transportKind: result.message.transportKind,
    rumorId: result.message.rumorId, recipientPubkeys: result.message.recipientPubkeys,
    conversationId: result.message.conversationId, replyTo: result.message.replyTo,
    rootId: result.message.rootId, tags: result.message.tags,
  };
}
function ensureResumeListeners() {
  if (stopResumeListener) return;
  stopResumeListener = onAppResume(() => {
    void useDirectMessagesStore().resumePending(true);
    // A 10-second read deadline may have elapsed while the PWA was suspended
    // or while the user was browsing another route.
    void useDirectMessagesStore().restoreOpenedBurnSchedules().catch(error => {
      console.warn("[dm] expired read-message cleanup failed", error instanceof Error ? error.message : "unknown");
    });
  });
}
function cursor(createdAt?: number, messageId?: string, ms?: number): ReadCursor | undefined {
  return createdAt === undefined ? undefined : {
    lastReadCreatedAt: createdAt,
    lastReadMessageId: messageId || "",
    ...(ms === undefined ? {} : { lastReadMs: ms }),
  };
}
function inboxComparable(item: Pick<InboxItem, "id" | "created_at" | "tags">) {
  return { id: item.id, createdAt: item.created_at, tags: item.tags };
}
function afterCursor(item: InboxItem, createdAt?: number, messageId?: string, ms?: number) {
  return isMessageAfter(inboxComparable(item), cursor(createdAt, messageId, ms));
}

export function isAuthorizedDirectMessage(
  item: Pick<InboxItem, "pubkey" | "created_at">,
  accountPubkey: string,
  friendship?: FriendshipRecord,
) {
  if (item.pubkey === accountPubkey) return true;
  // A current friend's whole history is shown. Per-window checks hid every
  // earlier message whenever the local record lost its older windows (a
  // re-add on another device replaced it during account sync), leaving only
  // messages since the latest acceptance. Non-friends and removed friends
  // are still limited to the time they were friends.
  if (friendship?.state === "accepted") return true;
  return isFriendshipAcceptedAt(friendship, item.created_at);
}

export function isAuthorizedCanonicalDirectMessage(
  message: { senderPubkey: string; createdAt: number },
  accountPubkey: string,
  friendship?: FriendshipRecord,
) {
  return isAuthorizedDirectMessage(
    { pubkey: message.senderPubkey, created_at: message.createdAt },
    accountPubkey,
    friendship,
  );
}

/**
 * One page of a chat's stored history, as shown. Logs (counts and relative
 * ages only) why messages were left out, so a report of "the other side's
 * old messages are missing" can be told apart from paging problems.
 */
function filterPeerHistoryPage(
  records: InboxItem[],
  account: string,
  friendship: FriendshipRecord | undefined,
  preference: ConversationPreference | undefined,
  page: "first" | "older",
) {
  let notConversation = 0;
  let unauthorized = 0;
  let deleted = 0;
  const items = records.filter(item => {
    if (!isConversationMessage(item)) { notConversation += 1; return false; }
    if (!isAuthorizedDirectMessage(item, account, friendship)) { unauthorized += 1; return false; }
    if (!afterDeletion(item, preference)) { deleted += 1; return false; }
    return true;
  });
  const fromPeer = records.filter(item => item.pubkey !== account).length;
  if (unauthorized || deleted || page === "first") {
    const now = Date.now() / 1000;
    const hours = (seconds?: number) => seconds ? Math.round((now - seconds) / 360) / 10 : null;
    debugLog("ui", "dm_history_page", {
      page, records: records.length, fromPeer, shown: items.length, notConversation, unauthorized, deleted,
      friendState: friendship?.state ?? "none",
      windows: friendship?.acceptedWindows?.length ?? 0,
      acceptedHoursAgo: hours(friendship?.acceptedAt),
      oldestRecordHoursAgo: hours(records[0]?.created_at),
    }, unauthorized ? "warn" : "info");
  }
  return items;
}

function afterDeletion(item: InboxItem, preference?: ConversationPreference) {
  return afterCursor(item, preference?.deletedThroughCreatedAt, preference?.deletedThroughMessageId, preference?.deletedThroughMs);
}

export function directMessagesForPeer(
  items: InboxItem[],
  accountPubkey: string,
  peerPubkey: string,
  options: { friendship?: FriendshipRecord; preference?: ConversationPreference; enforceAuthorization?: boolean } = {},
) {
  const peer = peerPubkey.toLowerCase();
  return items.filter(item => isConversationMessage(item)
    && directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, accountPubkey) === peer
    && (!options.enforceAuthorization || isAuthorizedDirectMessage(item, accountPubkey, options.friendship))
    && afterDeletion(item, options.preference))
    .sort(compareInboxItems);
}

export function buildDirectConversationSummaries(
  items: InboxItem[],
  accountPubkey: string,
  unreadByConversation: Record<string, number>,
  options: { friendshipRecords?: FriendshipRecord[]; preferencesByPeer?: Record<string, ConversationPreference | undefined> } = {},
) {
  const latestByPeer = new Map<string, InboxItem>();
  // An unmatched outgoing task carries "local:<peer>"; unread is keyed by
  // the canonical conversation id seen on any durable item for that peer.
  const canonicalConversationByPeer = new Map<string, string>();
  const friendshipByPeer = options.friendshipRecords
    ? new Map(options.friendshipRecords.map(record => [record.peerPubkey.toLowerCase(), record]))
    : undefined;
  for (const item of items) {
    if (!isConversationMessage(item)) continue;
    const peer = directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, accountPubkey);
    if (!peer || options.preferencesByPeer?.[peer]?.hidden) continue;
    const friendship = friendshipByPeer?.get(peer);
    if (friendshipByPeer && friendship?.state !== "accepted") continue;
    if (friendshipByPeer && !isAuthorizedDirectMessage(item, accountPubkey, friendship)) continue;
    if (!afterDeletion(item, options.preferencesByPeer?.[peer])) continue;
    if (item.conversationId && !item.conversationId.startsWith("local:")) {
      canonicalConversationByPeer.set(peer, item.conversationId);
    }
    const current = latestByPeer.get(peer);
    if (!current || item.created_at > current.created_at || (item.created_at === current.created_at && item.id.localeCompare(current.id) > 0)) {
      latestByPeer.set(peer, item);
    }
  }
  return [...latestByPeer.entries()].map(([peerPubkey, latest]) => ({
    peerPubkey,
    conversationId: latest.conversationId || latest.id,
    latest,
    unread: unreadByConversation[canonicalConversationByPeer.get(peerPubkey) || latest.conversationId || latest.id] || 0,
  })).sort((a, b) => b.latest.created_at - a.latest.created_at || a.latest.id.localeCompare(b.latest.id));
}

export const useDirectMessagesStore = defineStore("directMessages", {
  state: () => ({
    loadedFor: "",
    unreadByConversation: {} as Record<string, number>,
    /** conversationId -> peer, so muted conversations can be left out of totals. */
    peerByConversation: {} as Record<string, string>,
    freshUnreadDuringRestore: {} as Record<string, StartupFreshUnread[]>,
    readStateRestorePhase: "ready" as "ready" | "restoring",
    historyHydrationPhase: "idle" as "idle" | "hydrating" | "live" | "error",
    readCursors: {} as Record<string, MessageCursor | undefined>,
    preferencesByPeer: {} as Record<string, ConversationPreference | undefined>,
    receiptStateByPeer: {} as Record<string, PeerReceiptState | undefined>,
    /** Per-message read confirms only explicit temporary-message opens. */
    exactReadById: {} as Record<string, string>,
    sentReceiptStateByPeer: {} as Record<string, PeerReceiptState | undefined>,
    draftsByPeer: {} as Record<string, DmDraft | undefined>,
    burnedById: {} as Record<string, { peerPubkey: string; createdAt?: number; senderPubkey?: string; conversationId?: string }>,
    outgoingTasks: [] as OutgoingDmTaskRecord[],
  }),
  getters: {
    /** Badge total (tab, app icon): muted conversations are not counted. */
    unreadCount: state => {
      const counts = state.readStateRestorePhase === "restoring" ? freshUnreadCounts(state) : state.unreadByConversation;
      const friends = useFriendsStore();
      return Object.entries(counts).reduce((sum, [conversationId, value]) => {
        const peer = state.peerByConversation[conversationId];
        return peer && friends.conversationPreference(peer).muted ? sum : sum + value;
      }, 0);
    },
    isConversationMuted: state => (conversationId: string) => {
      const peer = state.peerByConversation[conversationId];
      return !!peer && useFriendsStore().conversationPreference(peer).muted;
    },
    visibleUnreadByConversation: state => state.readStateRestorePhase === "restoring"
      ? freshUnreadCounts(state)
      : state.unreadByConversation,
  },
  actions: {
    /** Render-only metadata, never stores a destroyed message's plaintext. */
    async loadBurnedPeer(peerPubkey: string) {
      const account = useKeyStore().pkHex.toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer || !useFriendshipsStore().isAccepted(peer)) return;
      const rows = await metaRepository.listPrefix(account, "dm-burn:");
      if (useKeyStore().pkHex.toLowerCase() !== account || peer !== peerPubkey.toLowerCase()) return;
      const next = { ...this.burnedById };
      for (const row of rows) {
        const info = row.value as { peerPubkey?: string; createdAt?: number; senderPubkey?: string; conversationId?: string } | undefined;
        if (!info || info.peerPubkey !== peer) continue;
        const id = row.key.slice("dm-burn:".length);
        if (!/^[0-9a-f]{64}$/i.test(id)) continue;
        next[id] = { peerPubkey: peer, createdAt: info.createdAt, senderPubkey: info.senderPubkey, conversationId: info.conversationId };
      }
      this.burnedById = next;
    },
    peerMessages(peerPubkey: string) {
      const account = this.loadedFor;
      const friendships = useFriendshipsStore();
      const canonical = directMessagesForPeer(useMessagesStore().inbox, account, peerPubkey, {
        friendship: friendships.getRecord(peerPubkey),
        preference: this.preferencesByPeer[peerPubkey.toLowerCase()],
        enforceAuthorization: true,
      });
      return this.mergePeerHistory(peerPubkey, canonical);
    },
    /**
     * `historyComplete: false` means older pages of `canonicalItems` are still
     * unread. A sent task older than the loaded page is then left out: its
     * canonical copy arrives with that page. Shown early, these tasks filled the
     * scroll-up window with only our own old messages, and the page holding the
     * peer's messages was not read until all of them had been scrolled past.
     */
    mergePeerHistory(peerPubkey: string, canonicalItems: InboxItem[], options: { historyComplete?: boolean } = {}) {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const friendships = useFriendshipsStore();
      const canonical = directMessagesForPeer(canonicalItems, account, peer, {
        friendship: friendships.getRecord(peer),
        preference: this.preferencesByPeer[peer],
        enforceAuthorization: true,
      });
      const tasks = this.outgoingTasks.filter(task => task.accountPubkey === account && task.peerPubkey === peer);
      const matches = matchOutgoingTasksToCanonical(canonical, tasks, account);
      const loadedFrom = options.historyComplete === false && canonical.length ? canonical[0].created_at : undefined;
      const outgoing = tasks
        .filter(task => !matches.matchedLocalIds.has(task.localId))
        .filter(task => loadedFrom === undefined || task.state !== "sent" || task.createdAt >= loadedFrom)
        .map(taskInboxItem);
      const merged = [...canonical.map(item => {
        const task = matches.taskByMessageId.get(item.id);
        return task ? { ...item, outgoing: taskInboxItem(task).outgoing } : item;
      }), ...outgoing];
      // directMessagesForPeer already returns canonical items sorted; only
      // unmatched optimistic tasks need to be merged into that order.
      return outgoing.length
        ? merged.sort(compareInboxItems)
        : merged;
    },
    conversationItems() {
      const canonical = useMessagesStore().inbox;
      const matches = matchOutgoingTasksToCanonical(canonical, this.outgoingTasks, this.loadedFor);
      return [...canonical, ...this.outgoingTasks
        .filter(task => !matches.matchedLocalIds.has(task.localId))
        .map(taskInboxItem)];
    },
    async loadDraft(peerPubkey: string, accountPubkey?: string) {
      const account = (accountPubkey || this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer) return undefined;
      const stored = (await metaRepository.get(account, draftKey(peer)).catch(() => undefined))?.value as DmDraft | undefined;
      if ((this.loadedFor || useKeyStore().pkHex.toLowerCase()) === account) {
        this.draftsByPeer = { ...this.draftsByPeer, [peer]: stored };
      }
      return stored;
    },
    async saveDraft(peerPubkey: string, value: Pick<DmDraft, "text" | "replyTo">, accountPubkey?: string) {
      const account = (accountPubkey || this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer) return;
      const text = value.text || "";
      const replyTo = value.replyTo && /^[0-9a-f]{64}$/i.test(value.replyTo) ? value.replyTo : undefined;
      if (!text && !replyTo) return this.clearDraft(peer, account);
      const draft: DmDraft = { text, ...(replyTo ? { replyTo } : {}), updatedAt: Date.now() };
      await metaRepository.put(account, draftKey(peer), draft);
      if ((this.loadedFor || useKeyStore().pkHex.toLowerCase()) === account) {
        this.draftsByPeer = { ...this.draftsByPeer, [peer]: draft };
      }
      return draft;
    },
    async clearDraft(peerPubkey: string, accountPubkey?: string) {
      const account = (accountPubkey || this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer) return;
      await metaRepository.delete(account, draftKey(peer));
      if ((this.loadedFor || useKeyStore().pkHex.toLowerCase()) === account) {
        const next = { ...this.draftsByPeer };
        delete next[peer];
        this.draftsByPeer = next;
      }
    },
    async clearDraftThrough(peerPubkey: string, updatedAt: number, accountPubkey?: string) {
      const account = (accountPubkey || this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer) return;
      const current = (await metaRepository.get(account, draftKey(peer)).catch(() => undefined))?.value as DmDraft | undefined;
      if (!current || current.updatedAt > updatedAt) return;
      await this.clearDraft(peer, account);
    },
    async searchPeerMessages(peerPubkey: string, query: string, options: DmSearchOptions = {}): Promise<DmSearchResult[]> {
      const keyStore = useKeyStore();
      const account = (this.loadedFor || keyStore.pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const needle = normalizeSearchText(query.trim());
      if (!account || !peer || !needle || options.signal?.aborted) return [];

      const friendships = useFriendshipsStore();
      await friendships.ensureLoaded(account);
      if (options.signal?.aborted || keyStore.pkHex.toLowerCase() !== account) return [];

      const conversationId = await deriveConversationId([account, peer]);
      const preference = this.preferencesByPeer[peer];
      const friendship = friendships.getRecord(peer);
      const batchSize = Math.max(20, Math.min(options.batchSize ?? 80, 100));
      const results = new Map<string, DmSearchResult>();
      const seen = new Set<string>();

      const isActive = () => !options.signal?.aborted
        && keyStore.pkHex.toLowerCase() === account
        && (!this.loadedFor || this.loadedFor.toLowerCase() === account);

      const collectMatches = (items: InboxItem[]) => {
        const batch: DmSearchResult[] = [];
        for (const item of items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          // Temporary plaintext must never be exposed by history search, even before first view.
          if (hasDisappearingMarker(item.tags) || !isConversationMessage(item)
            || directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account) !== peer
            || !isAuthorizedDirectMessage(item, account, friendship)
            || !afterDeletion(item, preference)) continue;
          const preview = directMessagePreview(item.content);
          if (!preview || ["[图片]", "[语音]", "[视频]"].includes(preview) || !normalizeSearchText(preview).includes(needle)) continue;
          const result = { id: item.id, createdAt: item.created_at, senderPubkey: item.pubkey, preview };
          results.set(item.id, result);
          batch.push(result);
        }
        return batch.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      };

      const localBatch = collectMatches(this.peerMessages(peer));
      if (localBatch.length && isActive()) options.onBatch?.(localBatch, { scanned: 0, complete: false });

      await scanMessageSearchPages({
        batchSize,
        signal: options.signal,
        shouldContinue: isActive,
        loadPage: (before, limit) => syncedMessageRepository.listConversationPage(account, conversationId, before, limit),
        onPage: (records, progress) => {
          if (!isActive()) return;
          const batch = collectMatches(records.map(syncedMessageRecordToInboxItem));
          options.onBatch?.(batch, progress);
        },
      });

      return [...results.values()].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    },
    async prefetchPeerHistory(peerPubkey: string): Promise<PeerHistoryPage> {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer) return { items: [], exhausted: true };
      const key = peerHistoryWarmKey(account, peer);
      const existing = peerHistoryWarmups.get(key);
      if (existing && Date.now() - existing.createdAt < PEER_HISTORY_WARM_TTL_MS) return existing.promise;

      const promise = (async (): Promise<PeerHistoryPage> => {
        const friendships = useFriendshipsStore();
        const authorizationReady = await friendships.ensureLoaded(account);
        if (useKeyStore().pkHex.toLowerCase() !== account) return { items: [], exhausted: true };
        const conversation = await deriveConversationId([account, peer]);
        const records = await syncedMessageRepository.listConversationPage(account, conversation, undefined, 50);
        if (useKeyStore().pkHex.toLowerCase() !== account) return { items: [], exhausted: true };
        const items = filterPeerHistoryPage(records.map(syncedMessageRecordToInboxItem), account, friendships.getRecord(peer), this.preferencesByPeer[peer], "first");
        const last = records[0];
        return {
          items,
          cursor: last ? { createdAt: last.createdAt, id: last.id } : undefined,
          exhausted: records.length < 50,
          ...(authorizationReady ? {} : { authorizationPending: true }),
        };
      })();

      peerHistoryWarmups.set(key, { createdAt: Date.now(), promise });
      try {
        const page = await promise;
        // Filtered without the friend list: never serve it from the warm cache.
        if (page.authorizationPending && peerHistoryWarmups.get(key)?.promise === promise) peerHistoryWarmups.delete(key);
        return page;
      } catch (error) {
        if (peerHistoryWarmups.get(key)?.promise === promise) peerHistoryWarmups.delete(key);
        throw error;
      }
    },
    async loadPeerHistoryPage(peerPubkey: string, before?: {createdAt:number;id:string}): Promise<PeerHistoryPage> {
      if (!before) return this.prefetchPeerHistory(peerPubkey);
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const friendships = useFriendshipsStore();
      const authorizationReady = await friendships.ensureLoaded(account);
      const conversation = await deriveConversationId([account, peer]);
      const records = await syncedMessageRepository.listConversationPage(account, conversation, before, OLDER_HISTORY_PAGE_SIZE);
      if (useKeyStore().pkHex.toLowerCase() !== account) return { items: [], cursor: before, exhausted: true };
      const items = filterPeerHistoryPage(records.map(syncedMessageRecordToInboxItem), account, friendships.getRecord(peer), this.preferencesByPeer[peer], "older");
      const last = records[0];
      return {
        items,
        cursor: last ? { createdAt: last.createdAt, id: last.id } : before,
        exhausted: records.length < conversationPageSize(OLDER_HISTORY_PAGE_SIZE),
        ...(authorizationReady ? {} : { authorizationPending: true }),
      };
    },
    async loadPeerMessageContext(peerPubkey: string, messageId: string, radius = 20) {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer || !messageId) return [] as InboxItem[];
      const friendships = useFriendshipsStore();
      await friendships.ensureLoaded(account);
      const conversationId = await deriveConversationId([account, peer]);
      const records = await syncedMessageRepository.listConversationAround(account, conversationId, messageId, radius);
      return records
        .map(syncedMessageRecordToInboxItem)
        .filter(item => isConversationMessage(item)
          && directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account) === peer
          && isAuthorizedDirectMessage(item, account, friendships.getRecord(peer))
          && afterDeletion(item, this.preferencesByPeer[peer]))
        .sort(compareInboxItems);
    },
    /**
     * Why an open confirmation for our disappearing messages may never arrive
     * (acknowledgeOpenedDisappearing only runs with read receipts on). The
     * protocol does not announce the peer's setting, so "peer" is inferred:
     * they replied after one of our regular messages, but no read receipt
     * ever covered it.
     */
    readReceiptsHiddenReason(peerPubkey: string, items: InboxItem[], nowMs = Date.now()): "self" | "peer" | null {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      if (!account) return null;
      if (!readReceiptsEnabledForAccount(account)) return "self";
      const peer = peerPubkey.toLowerCase();
      const settledBefore = Math.floor(nowMs / 1000) - READ_RECEIPT_SETTLE_SECONDS;
      let replyIndex = -1;
      for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index];
        if (item.pubkey.toLowerCase() === peer && item.created_at <= settledBefore) { replyIndex = index; break; }
      }
      if (replyIndex < 0) return null;
      for (let index = replyIndex - 1; index >= 0; index--) {
        const item = items[index];
        if (item.pubkey.toLowerCase() !== account || item.outgoing || hasDisappearingMarker(item.tags)) continue;
        return cursorCovers(this.receiptStateByPeer[peer]?.read, item) ? null : "peer";
      }
      return null;
    },
    outgoingReceiptStatus(peerPubkey: string, message: Pick<InboxItem, "id" | "created_at" | "pubkey"> & Partial<Pick<InboxItem, "tags">>) {
      const account = this.loadedFor || useKeyStore().pkHex.toLowerCase();
      if (!account || message.pubkey !== account) return null;
      const peer = peerPubkey.toLowerCase();
      const state = this.receiptStateByPeer[peer];
      const enabled = readReceiptsEnabledForAccount(account);
      if (hasDisappearingMarker(message.tags)) {
        // A cumulative read cursor NEVER establishes that this particular
        // disappearing message was explicitly opened.
        if (enabled && this.exactReadById[message.id.toLowerCase()] === peer) return "read";
        return receiptStatusForMessage(message, state ? { ...state, read: undefined } : state);
      }
      if (!enabled) return receiptStatusForMessage(message, state ? { ...state, read: undefined } : state);
      return receiptStatusForMessage(message, state);
    },
    async persistReceiptState(peerPubkey: string, state: PeerReceiptState, sent = false) {
      const account = this.loadedFor || useKeyStore().pkHex.toLowerCase();
      if (!account || useKeyStore().pkHex.toLowerCase() !== account) return;
      await metaRepository.put(account, sent ? sentReceiptStateKey(peerPubkey) : receiptStateKey(peerPubkey), state);
    },
    /** Keep short, account-scoped one-shot timers alive across route navigation.
     * iOS suspension is handled by restoreOpenedBurnSchedules on resume. */
    scheduleOpenedBurn(peerPubkey: string, messageId: string, deadlineAt: number) {
      const account = useKeyStore().pkHex.toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || (this.loadedFor && this.loadedFor !== account) || !Number.isFinite(deadlineAt)
        || !/^[0-9a-f]{64}$/i.test(messageId) || !/^[0-9a-f]{64}$/i.test(peer)) return;
      const key = `${account}:${messageId.toLowerCase()}`;
      const previous = scheduledBurnTimers.get(key);
      if (previous) clearTimeout(previous);
      const timer = setTimeout(() => {
        scheduledBurnTimers.delete(key);
        if (useKeyStore().pkHex.toLowerCase() !== account || (this.loadedFor && this.loadedFor !== account)) return;
        void this.burnDisappearingMessage(peer, messageId).catch(error => {
          console.warn("[dm] scheduled burn failed", error instanceof Error ? error.message : "unknown");
        });
      }, Math.max(0, deadlineAt - Date.now()));
      scheduledBurnTimers.set(key, timer);
    },
    async restoreOpenedBurnSchedules(nowMs = Date.now()) {
      const account = useKeyStore().pkHex.toLowerCase();
      if (!account || this.loadedFor !== account) return;
      const records = await metaRepository.listPrefix(account, "dm-open:");
      if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
      for (const record of records) {
        const state = record.value as { messageId?: string; peerPubkey?: string; deadlineAt?: number } | undefined;
        if (!state || typeof state.messageId !== "string" || typeof state.peerPubkey !== "string"
          || typeof state.deadlineAt !== "number" || !Number.isFinite(state.deadlineAt)) continue;
        if (state.deadlineAt <= nowMs) {
          await this.burnDisappearingMessage(state.peerPubkey, state.messageId);
        } else {
          this.scheduleOpenedBurn(state.peerPubkey, state.messageId, state.deadlineAt);
        }
      }
    },
    /** Delete due temporary messages across all chats, not just mounted views. */
    async burnDueOpenedMessages(nowMs = Date.now()) {
      const account = useKeyStore().pkHex.toLowerCase();
      if (!account || this.loadedFor !== account) return 0;
      const due = await syncedMessageRepository.listDueOpenedDisappearing(account, nowMs);
      if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return 0;
      let burned = 0;
      for (const item of due) {
        if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) break;
        if (await this.burnDisappearingMessage(item.peerPubkey, item.messageId)) burned++;
      }
      return burned;
    },
    /** An encrypted burn notice is authenticated by NIP-17's signed seal and friendship gate. */
    async processBurnControl(message: CanonicalMessage) {
      const targetId = parseBurnControl(message);
      const account = useKeyStore().pkHex.toLowerCase();
      if (!targetId || !account || (this.loadedFor && this.loadedFor !== account)) return false;
      const peer = directMessagePeer(message, account);
      if (!peer) return false;
      const target = await syncedMessageRepository.get(account, targetId);
      // Former friends can still request destruction of an existing matching
      // temporary message; unknown non-friends cannot plant future tombstones.
      if (!useFriendshipsStore().isAccepted(peer) && !target) return false;
      const accepted = await syncedMessageRepository.burnDisappearingMessage(account, targetId, peer);
      // The remembered chat history may hold the burned message's plaintext.
      if (accepted) forgetChatHistory(account, peer);
      if (accepted && useKeyStore().pkHex.toLowerCase() === account) this.burnedById = { ...this.burnedById, [targetId]: { peerPubkey: peer, createdAt: target?.createdAt, senderPubkey: target?.senderPubkey, conversationId: target?.conversationId } };
      if (!accepted || useKeyStore().pkHex.toLowerCase() !== account) return false;
      for (const transportId of target?.transportEventIds || []) {
        decryptedEventCache.delete(scopedKey(account, transportId));
        eventCache.delete(transportId);
      }
      useMessagesStore().removeInboxMessage(targetId);
      this.outgoingTasks = this.outgoingTasks.filter(task => task.accountPubkey !== account ||
        (task.outgoingId !== targetId && task.canonicalMessageId !== targetId));
      if (this.loadedFor === account) await this.reconcileDurableUnread();
      return true;
    },
    /** Called after explicit viewing/expiry by PR2 UI. The encrypted notice also
     * gift-wraps a copy to our own pubkey for other logged-in devices. */
    async burnDisappearingMessage(peerPubkey: string, messageId: string) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const burnKey = `${account}:${messageId.toLowerCase()}`;
      if (activeBurnRequests.has(burnKey)) return false;
      activeBurnRequests.add(burnKey);
      try {
      // Local destruction must not depend on friendship status, relay health,
      // or a currently available signer. Network notification is best effort.
      if (!account || !peer || peer === account) return false;
      const canNotify = keys.supportsNip44 && canStartDirectMessage(account, peer, useFriendshipsStore().isAccepted);
      const target = await syncedMessageRepository.get(account, messageId);
      if (!target || !hasDisappearingMarker(target.tags) || !isDirectMessageTags(target.tags)
        || directMessagePeer(target, account) !== peer) return false;
      const accepted = await syncedMessageRepository.burnDisappearingMessage(account, messageId, peer);
      if (accepted) forgetChatHistory(account, peer);
      if (accepted && useKeyStore().pkHex.toLowerCase() === account) this.burnedById = { ...this.burnedById, [messageId]: { peerPubkey: peer, createdAt: target.createdAt, senderPubkey: target.senderPubkey, conversationId: target.conversationId } };
      if (!accepted || keys.pkHex.toLowerCase() !== account) return false;
      for (const transportId of target.transportEventIds || []) {
        decryptedEventCache.delete(scopedKey(account, transportId));
        eventCache.delete(transportId);
      }
      useMessagesStore().removeInboxMessage(messageId);
      this.outgoingTasks = this.outgoingTasks.filter(task => task.accountPubkey !== account ||
        (task.outgoingId !== messageId && task.canonicalMessageId !== messageId));
      if (this.loadedFor === account) await this.reconcileDurableUnread();
      if (canNotify) try {
        await sendDirectMessage({
          recipientPubkeys: [peer],
          content: serializeBurnControl(messageId),
          tags: burnControlTags(),
          context: {
            senderPubkey: account,
            nip44Encrypt: keys.nip44Encrypt.bind(keys),
            signEvent: keys.signEvent.bind(keys),
          },
        });
      } catch (error) {
        // The normal durable outgoing queue retries transport failures.
        // An unavailable signer must be surfaced in diagnostics, never presented
        // to the user as a confirmed remote deletion.
        console.warn("[dm] encrypted burn notification unavailable", error instanceof Error ? error.message : "unknown");
      }
      const scheduled = scheduledBurnTimers.get(burnKey);
      if (scheduled) clearTimeout(scheduled);
      scheduledBurnTimers.delete(burnKey);
      return true;
      } finally {
        activeBurnRequests.delete(burnKey);
      }
    },
    async processReceipt(message: CanonicalMessage) {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      if (!account || message.senderPubkey.toLowerCase() === account) return false;
      const receipt = decodeDmReceipt(message);
      if (!receipt) return false;
      const peer = message.senderPubkey.toLowerCase();
      const friendships = useFriendshipsStore();
      await friendships.ensureLoaded(account);
      if (!friendships.isAccepted(peer) || useKeyStore().pkHex.toLowerCase() !== account) return false;
      if (receipt.status === "read" && !readReceiptsEnabledForAccount(account)) return false;
      if (receipt.exact === true) {
        const id = receipt.upTo.messageId;
        const target = await syncedMessageRepository.get(account, id);
        const tombstone = !target ? (await metaRepository.get(account, `dm-burn:${id}`))?.value as {
          peerPubkey?: string; senderPubkey?: string; createdAt?: number;
        } | undefined : undefined;
        const matches = target
          ? target.senderPubkey.toLowerCase() === account && target.createdAt === receipt.upTo.createdAt
            && isDirectMessageTags(target.tags) && hasDisappearingMarker(target.tags)
            && directMessagePeer(target, account) === peer
          : tombstone?.peerPubkey === peer && tombstone?.senderPubkey === account
            && tombstone?.createdAt === receipt.upTo.createdAt;
        if (!matches || useKeyStore().pkHex.toLowerCase() !== account) return false;
        // Once the recipient has opened the temporary DM, the original sender
        // must independently erase its copy even if the later burn control
        // arrives late or never reaches this device.
        if (receipt.deadlineAt !== undefined && target) {
          const deadline = await syncedMessageRepository.recordSenderBurnDeadline(
            account, id, peer, receipt.deadlineAt,
          );
          if (deadline !== null && useKeyStore().pkHex.toLowerCase() === account) {
            this.scheduleOpenedBurn(peer, id, deadline);
          }
        }
        if (this.exactReadById[id] === peer) return false;
        await metaRepository.put(account, `${EXACT_READ_PREFIX}${id}`, {
          peerPubkey: peer, createdAt: receipt.upTo.createdAt, confirmedAt: Date.now(),
        });
        if (useKeyStore().pkHex.toLowerCase() !== account || (this.loadedFor && this.loadedFor !== account)) return false;
        this.exactReadById = { ...this.exactReadById, [id]: peer };
        return true;
      }

      let current = this.receiptStateByPeer[peer];
      if (!current) {
        current = (await metaRepository.get(account, receiptStateKey(peer)).catch(() => undefined))?.value as PeerReceiptState | undefined;
      }
      current = current || {};
      const next: PeerReceiptState = { ...current };
      let changed = false;
      if (receipt.status === "delivered" && receiptCursorAfter(receipt.upTo, current.delivered)) {
        next.delivered = receipt.upTo;
        changed = true;
      }
      if (receipt.status === "read" && receiptCursorAfter(receipt.upTo, current.read)) {
        next.read = receipt.upTo;
        next.delivered = mergeReceiptCursor(current.delivered, receipt.upTo);
        changed = true;
      }
      if (!changed) return false;
      this.receiptStateByPeer = { ...this.receiptStateByPeer, [peer]: next };
      await this.persistReceiptState(peer, next);
      return true;
    },
    /** Only a successful explicit open can trigger this exact-message receipt.
     * Enqueued NIP-17 delivery is retried by the normal durable send queue. */
    async acknowledgeOpenedDisappearing(peerPubkey: string, message: Pick<InboxItem, "id" | "created_at" | "pubkey" | "tags">, deadlineAt?: number) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const id = message.id.toLowerCase();
      if (!account || !peer || peer !== message.pubkey.toLowerCase()
        || !/^[0-9a-f]{64}$/i.test(id) || !hasDisappearingMarker(message.tags)
        || !keys.supportsNip44 || !readReceiptsEnabledForAccount(account)
        || !canStartDirectMessage(account, peer, useFriendshipsStore().isAccepted)) return false;
      const activeKey = `${account}:${id}`;
      if (activeExactReads.has(activeKey)) return false;
      activeExactReads.add(activeKey);
      try {
        const old = await metaRepository.get(account, `${EXACT_READ_SENT_PREFIX}${id}`);
        if (old || keys.pkHex.toLowerCase() !== account) return false;
        const target = await syncedMessageRepository.get(account, id);
        if (!target || target.senderPubkey.toLowerCase() !== peer
          || target.createdAt !== message.created_at
          || !hasDisappearingMarker(target.tags) || !isDirectMessageTags(target.tags)) return false;
        await sendDirectMessage({
          recipientPubkeys: [peer],
          content: serializeExactDmReadReceipt({ createdAt: target.createdAt, messageId: id }, deadlineAt),
          tags: dmReceiptTags("read"),
          context: {
            senderPubkey: account,
            nip44Encrypt: keys.nip44Encrypt.bind(keys),
            signEvent: keys.signEvent.bind(keys),
          },
        });
        if (keys.pkHex.toLowerCase() !== account) return false;
        await metaRepository.put(account, `${EXACT_READ_SENT_PREFIX}${id}`, {
          peerPubkey: peer, sentAt: Date.now(),
        });
        return true;
      } catch (error) {
        console.warn("[dm] exact temporary read receipt unavailable", error instanceof Error ? error.message : "unknown");
        return false;
      } finally {
        activeExactReads.delete(activeKey);
      }
    },
    scheduleReceipt(peerPubkey: string, status: DmReceiptStatus, upTo: DmReceiptCursor) {
      const account = (this.loadedFor || useKeyStore().pkHex).toLowerCase();
      const peer = peerPubkey.toLowerCase();
      if (!account || !peer || peer === account || !/^[0-9a-f]{64}$/i.test(upTo.messageId)) return;
      if (status === "read" && !readReceiptsEnabledForAccount(account)) return;
      const sent = this.sentReceiptStateByPeer[peer]?.[status];
      if (!receiptCursorAfter(upTo, sent)) return;
      const key = receiptQueueKey(account, peer, status);
      const pending = pendingReceiptCursors.get(key);
      if (!pending || receiptCursorAfter(upTo, pending)) pendingReceiptCursors.set(key, upTo);
      if (receiptTimers.has(key)) return;
      const timer = setTimeout(() => {
        receiptTimers.delete(key);
        void this.flushReceipt(account, peer, status, key);
      }, 500);
      receiptTimers.set(key, timer);
    },
    async flushReceipt(accountPubkey: string, peerPubkey: string, status: DmReceiptStatus, queueKey?: string) {
      const account = accountPubkey.toLowerCase();
      const peer = peerPubkey.toLowerCase();
      const key = queueKey || receiptQueueKey(account, peer, status);
      const upTo = pendingReceiptCursors.get(key);
      pendingReceiptCursors.delete(key);
      if (!upTo || !account || useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
      const friendships = useFriendshipsStore();
      await friendships.ensureLoaded(account);
      if (!friendships.isAccepted(peer)) return;
      if (status === "read" && !readReceiptsEnabledForAccount(account)) return;
      const keys = useKeyStore();
      if (!keys.supportsNip44) return;

      const sent = this.sentReceiptStateByPeer[peer]?.[status];
      if (!receiptCursorAfter(upTo, sent)) return;
      try {
        await sendDirectMessage({
          recipientPubkeys: [peer],
          content: serializeDmReceipt(status, upTo),
          tags: dmReceiptTags(status),
          context: {
            senderPubkey: account,
            nip44Encrypt: keys.nip44Encrypt.bind(keys),
            signEvent: keys.signEvent.bind(keys),
          },
        });
        if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
        const current = this.sentReceiptStateByPeer[peer] || {};
        const next: PeerReceiptState = { ...current, [status]: mergeReceiptCursor(current[status], upTo) };
        if (status === "read") next.delivered = mergeReceiptCursor(current.delivered, upTo);
        this.sentReceiptStateByPeer = { ...this.sentReceiptStateByPeer, [peer]: next };
        await this.persistReceiptState(peer, next, true);
      } catch (error) {
        console.warn("[dm] receipt send failed", error instanceof Error ? error.message : "unknown error");
      }
    },
    async acknowledgePersistedIncoming(accountPubkey: string, message: CanonicalMessage) {
      const account = accountPubkey.toLowerCase();
      if (!account || useKeyStore().pkHex.toLowerCase() !== account || message.senderPubkey.toLowerCase() === account) return;
      if (!isDirectMessageTags(message.tags) || !/^[0-9a-f]{64}$/i.test(message.id)) return;
      const peer = message.senderPubkey.toLowerCase();
      const friendships = useFriendshipsStore();
      await friendships.ensureLoaded(account);
      if (!friendships.isAccepted(peer)) return;
      if (this.loadedFor !== account) await this.refresh(account);
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      this.scheduleReceipt(peer, "delivered", { createdAt: message.createdAt, messageId: message.id, ms: messageMillis(message.tags) });
    },
    rememberConversationPeer(conversationId: string, peer: string) {
      if (this.peerByConversation[conversationId] === peer) return;
      this.peerByConversation = { ...this.peerByConversation, [conversationId]: peer };
    },
    recomputeUnreadWithoutIndexedDb(conversationId?: string) {
      // Degraded fallback for environments where IndexedDB is genuinely
      // unavailable (including lightweight unit tests). Production PWA unread
      // never uses this path.
      const account = this.loadedFor;
      if (!account) return;
      const friendships = useFriendshipsStore();
      const visible = useMessagesStore().inbox.filter(item => {
        if (!isConversationMessage(item)) return false;
        const peer = directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account);
        return !!peer && !this.preferencesByPeer[peer]?.hidden
          && afterDeletion(item, this.preferencesByPeer[peer])
          && isAuthorizedDirectMessage(item, account, friendships.getRecord(peer));
      });
      const ids = conversationId
        ? [conversationId]
        : [...new Set(visible.map(item => item.conversationId).filter((value): value is string => !!value))];
      const next = conversationId ? { ...this.unreadByConversation } : {} as Record<string, number>;
      for (const id of ids) {
        const conversation = visible.filter(item => item.conversationId === id);
        const peer = conversation[0] && directMessagePeer({
          senderPubkey: conversation[0].pubkey,
          recipientPubkeys: conversation[0].recipientPubkeys || [],
        }, account);
        if (!conversation.length || !peer) {
          delete next[id];
          continue;
        }
        const read = this.readCursors[id];
        this.rememberConversationPeer(id, peer);
        next[id] = friendships.isAccepted(peer)
          ? conversation.filter(item => item.pubkey !== account
              && isMessageAfter(inboxComparable(item), read)).length
          : 0;
      }
      this.unreadByConversation = next;
    },
    async reconcileDurableUnread(conversationId?: string) {
      const account = this.loadedFor;
      if (!account) return;
      if (typeof indexedDB === "undefined") {
        this.recomputeUnreadWithoutIndexedDb(conversationId);
        return;
      }
      // Peer state can change while IndexedDB is counting (a foreground read,
      // a first message from another friend). Recount from the new snapshot
      // instead of dropping the result and leaving a cleared projection.
      for (let attempt = 0; attempt < MAX_UNREAD_RECONCILE_ATTEMPTS; attempt++) {
        if (this.loadedFor !== account) return;
        if (await this.reconcileDurableUnreadSnapshot(account, conversationId)) return;
      }
      console.warn("[dm] unread reconciliation kept racing peer state changes");
    },
    /** Returns false when peer state changed mid-count and the snapshot is stale. */
    async reconcileDurableUnreadSnapshot(account: string, conversationId?: string) {
      const friendships = useFriendshipsStore();
      const cursors = this.readCursors;
      const preferences = this.preferencesByPeer;
      const records = friendships.records;
      const durableHeads = await syncedMessageRepository.listDirectConversationHeads(account, conversationId);
      if (conversationId && durableHeads.length === 0) {
        if (this.loadedFor !== account) return true;
        if (this.readCursors !== cursors || this.preferencesByPeer !== preferences
          || friendships.records !== records) return false;
        this.unreadByConversation = { ...this.unreadByConversation, [conversationId]: 0 };
        return true;
      }
      const counts = await Promise.all(durableHeads.map(async head => {
        const id = head.conversationId;
        const peer = directMessagePeer({
          senderPubkey: head.senderPubkey,
          recipientPubkeys: head.recipientPubkeys || [],
        }, account);
        if (peer) this.rememberConversationPeer(id, peer);
        if (!peer || !friendships.isAccepted(peer) || preferences[peer]?.hidden) return [id, 0] as const;
        const friendship = friendships.getRecord(peer);
        const preference = preferences[peer];
        const read = cursors[id];
        const policy = JSON.stringify([friendship, preference, read]);
        const count = await syncedMessageRepository.getVisibleUnreadCount(account, id, policy, read, message => {
          const candidate = syncedMessageRecordToInboxItem(message);
          return afterDeletion(candidate, preference)
            && isAuthorizedDirectMessage(candidate, account, friendship);
        });
        return [id, count] as const;
      }));
      if (this.loadedFor !== account) return true;
      if (this.readCursors !== cursors || this.preferencesByPeer !== preferences
        || friendships.records !== records) return false;
      // Single source of truth: de-duplicated durable messages strictly after
      // the persisted read cursor. Never merge a provisional memory-window
      // count into a full reconciliation.
      const next = conversationId ? { ...this.unreadByConversation } : {} as Record<string, number>;
      for (const [id, count] of counts) next[id] = count;
      this.unreadByConversation = next;
      return true;
    },
    async ensurePeerState(account: string, peer: string, conversationId?: string) {
      const needsPreference = !Object.prototype.hasOwnProperty.call(this.preferencesByPeer, peer);
      const needsCursor = !!conversationId && !Object.prototype.hasOwnProperty.call(this.readCursors, conversationId);
      if (!needsPreference && !needsCursor) return;
      const [preferenceRecord, synced] = await Promise.all([
        needsPreference ? metaRepository.get(account, preferenceKey(peer)).catch(() => undefined) : Promise.resolve(undefined),
        needsCursor && conversationId && typeof indexedDB !== "undefined"
          ? syncedMessageRepository.getReadState(account, conversationId).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      if (needsPreference) {
        this.preferencesByPeer = { ...this.preferencesByPeer, [peer]: preferenceRecord?.value as ConversationPreference | undefined };
      }
      if (needsCursor && conversationId) {
        const read = synced?.lastReadCreatedAt === undefined ? undefined : {
          lastReadCreatedAt: synced.lastReadCreatedAt,
          lastReadMessageId: synced.lastReadMessageId || "",
          ...(synced.lastReadMs === undefined ? {} : { lastReadMs: synced.lastReadMs }),
        };
        this.readCursors = { ...this.readCursors, [conversationId]: read };
      }
    },
    async unhideForNewCanonicalMessages(account: string, peer: string) {
      const preference = this.preferencesByPeer[peer];
      if (!preference?.hidden) return;
      const authorized = directMessagesForPeer(useMessagesStore().inbox, account, peer, {
        friendship: useFriendshipsStore().getRecord(peer),
        preference,
        enforceAuthorization: true,
      });
      const newer = authorized.some(item => afterCursor(item, preference.hiddenThroughCreatedAt, preference.hiddenThroughMessageId, preference.hiddenThroughMs)
        && (preference.hiddenMode === "deleted" || item.pubkey !== account));
      if (!newer) return;
      const visiblePreference = { ...preference, hidden: false };
      this.preferencesByPeer = { ...this.preferencesByPeer, [peer]: visiblePreference };
      try {
        await metaRepository.put(account, preferenceKey(peer), visiblePreference);
      } catch (error) {
        console.warn("[dm] conversation visibility persistence failed", error instanceof Error ? error.message : "unknown error");
      }
    },
    async relinkOutgoingTask(account: string, item: InboxItem) {
      const task = matchOutgoingTasksToCanonical([item], this.outgoingTasks, account).taskByMessageId.get(item.id);
      if (!task || (task.outgoingId === item.id && task.canonicalMessageId === item.id)) return;
      const updatedAt = Date.now();
      const index = this.outgoingTasks.findIndex(current => current.accountPubkey === account && current.localId === task.localId);
      if (index >= 0) {
        this.outgoingTasks.splice(index, 1, { ...this.outgoingTasks[index], outgoingId: item.id, canonicalMessageId: item.id, updatedAt });
      }
      try {
        await outgoingDmTaskRepository.update(account, task.localId, {
          outgoingId: item.id,
          canonicalMessageId: item.id,
          updatedAt,
        });
      } catch (error) {
        console.warn("[dm] outgoing task relink persistence failed", error instanceof Error ? error.message : "unknown error");
      }
    },
    async applyCanonicalMessage(accountPubkey: string, item: InboxItem) {
      const account = accountPubkey.toLowerCase();
      if (!account || this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account || !isConversationMessage(item)) return;
      const peer = directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account);
      if (!peer) return;
      invalidatePeerHistoryWarmup(account, peer);
      await this.ensurePeerState(account, peer, item.conversationId);
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      await this.unhideForNewCanonicalMessages(account, peer);
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      // During initial Relay history hydration, keep the login badge frozen.
      // The final count is reconciled once from durable history against the
      // restored read cursor when startup catch-up reaches live state.
      if (item.conversationId && this.historyHydrationPhase !== "hydrating") {
        await this.reconcileDurableUnread(item.conversationId);
      }
      await this.relinkOutgoingTask(account, item);
    },
    async reconcileAuthorization(accountPubkey: string) {
      const account = accountPubkey.toLowerCase();
      if (!account || this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      // A warmed first page was filtered under the previous friendship state.
      for (const key of [...peerHistoryWarmups.keys()]) if (key.startsWith(`${account}:`)) peerHistoryWarmups.delete(key);
      for (const peer of Object.keys(this.preferencesByPeer)) {
        await this.unhideForNewCanonicalMessages(account, peer);
        if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      }
      await this.reconcileDurableUnread();
    },
    noteFreshPersistedIncoming(accountPubkey: string, message: CanonicalMessage, inserted: boolean) {
      const account = accountPubkey.toLowerCase();
      if (!inserted || this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account
        || (this.historyHydrationPhase !== "hydrating" && this.readStateRestorePhase !== "restoring")
        || message.senderPubkey.toLowerCase() === account || !message.conversationId
        || !isConversationMessage(message)) return;
      const peer = directMessagePeer(message, account);
      if (!peer || peer !== message.senderPubkey.toLowerCase()) return;
      const friendships = useFriendshipsStore();
      const friendship = friendships.getRecord(peer);
      if (!friendships.isAccepted(peer) || !isFriendshipAcceptedAt(friendship, message.createdAt)
        || !isMessageAfter(message, this.readCursors[message.conversationId])) return;
      if (this.readStateRestorePhase === "ready") {
        // Relay manager may restart without a new cloud-cursor restore. Do not
        // freeze already-authoritative unread simply because history is active.
        void this.reconcileDurableUnread(message.conversationId).catch(error => {
          console.warn("[dm] incoming unread reconciliation failed", error instanceof Error ? error.name : "unknown");
        });
        return;
      }
      const current = this.freshUnreadDuringRestore[message.conversationId] || [];
      if (current.some(entry => entry.id === message.id)) return;
      // Only actual newly inserted, fully authenticated realtime messages
      // can bypass the historical unread mask; keep this memory-only.
      this.freshUnreadDuringRestore = {
        ...this.freshUnreadDuringRestore,
        [message.conversationId]: [...current, { id: message.id, createdAt: message.createdAt, peer, tags: message.tags }],
      };
      this.rememberConversationPeer(message.conversationId, peer);
    },
    beginReadStateRestore(accountPubkey: string) {
      const account = accountPubkey.toLowerCase();
      // Startup must enter restoring *before* the first local refresh. The
      // store is not loadedFor the account yet, so requiring that match here
      // exposes provisional unread badges for a frame during cold login.
      // Never let another account's asynchronous restore own this state.
      if (!account || (this.loadedFor && this.loadedFor !== account)
        || useKeyStore().pkHex.toLowerCase() !== account) return;
      this.freshUnreadDuringRestore = {};
      this.readStateRestorePhase = "restoring";
    },
    finishReadStateRestore(accountPubkey: string) {
      const account = accountPubkey.toLowerCase();
      // A cloud cursor alone is not the final unread projection: the NIP-17
      // initial history and friendship-authorization pass may still revise it.
      // Guard against other callers lifting the badge barrier mid-hydration.
      if (account && this.loadedFor === account && useKeyStore().pkHex.toLowerCase() === account
        && this.historyHydrationPhase !== "hydrating") {
        this.readStateRestorePhase = "ready";
        this.freshUnreadDuringRestore = {};
      }
    },
    beginHistoryHydration(accountPubkey: string) {
      const account = accountPubkey.toLowerCase();
      if (!account || this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      this.historyHydrationPhase = "hydrating";
    },
    async finishHistoryHydration(accountPubkey: string, outcome: "live" | "error" = "live") {
      const account = accountPubkey.toLowerCase();
      if (!account || this.historyHydrationPhase !== "hydrating") return;
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) {
        this.historyHydrationPhase = "idle";
        return;
      }
      await this.reconcileDurableUnread();
      if (this.loadedFor === account && useKeyStore().pkHex.toLowerCase() === account) {
        this.historyHydrationPhase = outcome;
      }
    },
    claimDerivedStateOwnership() {
      registerDirectMessageStateOwner({
        canonicalMessageAdded: (account, item) => {
          void this.applyCanonicalMessage(account, item).catch(error => console.warn("[dm] incremental message update failed", error));
        },
        authorizationChanged: account => {
          void this.reconcileAuthorization(account).catch(error => console.warn("[dm] authorization update failed", error));
        },
      });
    },
    async refresh(accountPubkey?: string) {
      const account = (accountPubkey || useKeyStore().pkHex).toLowerCase();
      if (!account) return this.reset();
      if (typeof indexedDB !== "undefined") {
        try {
          await syncedMessageRepository.migrateLegacyDmReadState(account);
        } catch (error) {
          console.warn("[dm] legacy read-state migration failed", error instanceof Error ? error.message : "unknown error");
        }
      }
      const messages = useMessagesStore();
      const friendships = useFriendshipsStore();
      await Promise.all([
        // Conversation heads come from the full inbox window, not the
        // cold-start first page that lets Home render early.
        messages.whenInboxComplete(account),
        friendships.ensureLoaded(account),
      ]);
      if (useKeyStore().pkHex.toLowerCase() !== account) return;
      let outgoingTasks = await outgoingDmTaskRepository.list(account);
      if (useKeyStore().pkHex.toLowerCase() !== account) return;
      const outgoingMatches = matchOutgoingTasksToCanonical(messages.inbox, outgoingTasks, account);
      for (const [messageId, task] of outgoingMatches.taskByMessageId) {
        if (task.outgoingId === messageId && task.canonicalMessageId === messageId) continue;
        task.outgoingId = messageId;
        task.canonicalMessageId = messageId;
        await outgoingDmTaskRepository.update(account, task.localId, {
          outgoingId: messageId,
          canonicalMessageId: messageId,
          updatedAt: Date.now(),
        });
      }
      outgoingTasks = await Promise.all(outgoingTasks.map(async task => {
        const queued = task.outgoingId ? await outgoingQueueRepository.get(account, task.outgoingId) : undefined;
        const normalized = normalizeTaskForQueue(task, queued?.state);
        if (normalized.state !== task.state || normalized.lastError !== task.lastError) {
          const updatedAt = Date.now();
          await outgoingDmTaskRepository.update(account, task.localId, {
            state: normalized.state,
            lastError: normalized.lastError,
            updatedAt,
          });
          return { ...normalized, updatedAt };
        }
        return normalized;
      }));
      if (useKeyStore().pkHex.toLowerCase() !== account) return;
      const mergedById = new Map(outgoingTasks.map(task => [task.localId, task]));
      for (const current of this.outgoingTasks.filter(task => task.accountPubkey === account)) {
        const loaded = mergedById.get(current.localId);
        mergedById.set(current.localId, loaded ? mergeTaskVersions(loaded, current) : current);
      }
      outgoingTasks = [...mergedById.values()];
      this.outgoingTasks = outgoingTasks.sort((a, b) => a.createdAt - b.createdAt || (a.createdMs || 0) - (b.createdMs || 0) || a.localId.localeCompare(b.localId));
      for (const task of outgoingTasks) {
        const key = taskKey(account, task.localId);
        const previewBytes = task.preparedImage?.previewBytes || task.imageBytes;
        if (previewBytes && !taskPreviewUrls.has(key) && typeof URL?.createObjectURL === "function") {
          taskPreviewUrls.set(key, URL.createObjectURL(new Blob([previewBytes], { type: task.imageType || task.preparedImage?.mime || "image/jpeg" })));
        }
      }
      const direct = messages.inbox.filter(item => isConversationMessage(item));
      const peers = [...new Set([
        ...direct.map(item => directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account)).filter(Boolean),
        ...outgoingTasks.map(task => task.peerPubkey),
      ])] as string[];
      const draftRecords = await metaRepository.listPrefix(account, DRAFT_PREFIX);
      const drafts = Object.fromEntries(draftRecords.flatMap(record => {
        const peer = record.key.slice(DRAFT_PREFIX.length).toLowerCase();
        const value = record.value as DmDraft | undefined;
        return peer && value && (value.text || value.replyTo) ? [[peer, value] as const] : [];
      }));
      const draftPeers = Object.keys(drafts);
      for (const peer of draftPeers) if (!peers.includes(peer)) peers.push(peer);

      // Three prefix range reads instead of three point reads per peer. Every
      // known peer keeps an own (possibly undefined) entry so ensurePeerState
      // treats it as loaded.
      const byPeer = async <T>(prefix: string) => {
        const rows = await metaRepository.listPrefix(account, prefix);
        const values: Record<string, T | undefined> = Object.fromEntries(peers.map(peer => [peer, undefined]));
        for (const row of rows) {
          const peer = row.key.slice(prefix.length).toLowerCase();
          if (peer) values[peer] = row.value as T | undefined;
        }
        return values;
      };
      const [preferences, receiptStates, sentReceiptStates] = await Promise.all([
        byPeer<ConversationPreference>(preferenceKey("")),
        byPeer<PeerReceiptState>(receiptStateKey("")),
        byPeer<PeerReceiptState>(sentReceiptStateKey("")),
      ]);
      const exactReadRows = await metaRepository.listPrefix(account, EXACT_READ_PREFIX);
      if (useKeyStore().pkHex.toLowerCase() !== account) return;
      const exactReads: Record<string, string> = {};
      for (const row of exactReadRows) {
        const id = row.key.slice(EXACT_READ_PREFIX.length);
        const value = row.value as { peerPubkey?: string } | undefined;
        const peer = value?.peerPubkey;
        if (/^[0-9a-f]{64}$/i.test(id) && typeof peer === "string" && /^[0-9a-f]{64}$/i.test(peer)) {
          exactReads[id] = peer;
        }
      }
      for (const peer of peers) {
        const preference = preferences[peer];
        if (!preference?.hidden) continue;
        const friendship = friendships.getRecord(peer);
        const authorized = directMessagesForPeer(direct, account, peer, { friendship, preference, enforceAuthorization: true });
        const newer = authorized.some(item => afterCursor(item, preference.hiddenThroughCreatedAt, preference.hiddenThroughMessageId, preference.hiddenThroughMs)
          && (preference.hiddenMode === "deleted" || item.pubkey !== account));
        if (newer) {
          preferences[peer] = { ...preference, hidden: false };
          await metaRepository.put(account, preferenceKey(peer), preferences[peer]);
        }
      }
      const visible = direct.filter(item => {
        const peer = directMessagePeer({ senderPubkey: item.pubkey, recipientPubkeys: item.recipientPubkeys || [] }, account);
        return !!peer && !preferences[peer]?.hidden
          && afterDeletion(item, preferences[peer])
          && isAuthorizedDirectMessage(item, account, friendships.getRecord(peer));
      });
      const conversationIds = [...new Set(visible.map(item => item.conversationId).filter((value): value is string => !!value))];
      const cursors = await Promise.all(conversationIds.map(async conversationId => {
        const synced = typeof syncedMessageRepository.getReadState === "function" && typeof indexedDB !== "undefined"
          ? await syncedMessageRepository.getReadState(account, conversationId)
          : undefined;
        const read = synced?.lastReadCreatedAt === undefined ? undefined : {
          lastReadCreatedAt: synced.lastReadCreatedAt,
          lastReadMessageId: synced.lastReadMessageId || "",
          ...(synced.lastReadMs === undefined ? {} : { lastReadMs: synced.lastReadMs }),
        };
        return [conversationId, read] as const;
      }));
      if (useKeyStore().pkHex.toLowerCase() !== account) return;
      this.preferencesByPeer = preferences;
      this.receiptStateByPeer = receiptStates;
      this.sentReceiptStateByPeer = sentReceiptStates;
      this.exactReadById = { ...exactReads, ...(this.loadedFor === account ? this.exactReadById : {}) };
      this.draftsByPeer = drafts;
      // A foreground read may complete while this refresh awaits storage or
      // account restoration. Merge at commit time so its newer cursor survives.
      const restoredCursors = Object.fromEntries(cursors);
      if (this.loadedFor === account) {
        for (const [id, current] of Object.entries(this.readCursors)) {
          if (current && isCursorAfter(current, restoredCursors[id])) {
            restoredCursors[id] = current;
          }
        }
      }
      this.loadedFor = account;
      this.readCursors = restoredCursors;
      // Never expose a provisional count from the bounded in-memory window.
      // Refresh completes only after the durable read-cursor calculation.
      this.unreadByConversation = {};
      await this.reconcileDurableUnread();
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      this.claimDerivedStateOwnership();
      ensureResumeListeners();
      void this.resumePending(false);
      void this.restoreOpenedBurnSchedules().catch(() => undefined);
    },
    async markPeerRead(peerPubkey: string, readThrough?: InboxItem) {
      return this.markPeerReadInternal(peerPubkey, true, readThrough);
    },
    async markPeerReadInternal(peerPubkey: string, emitReceipt: boolean, readThrough?: InboxItem) {
      const account = useKeyStore().pkHex.toLowerCase();
      if (!account) return;
      if (this.loadedFor !== account) await this.refresh(account);
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      const peer = peerPubkey.toLowerCase();
      const items = this.peerMessages(peer);
      // The chat has its own paged history, independent of the bounded home
      // cache. Persist only a canonical position actually stored for this
      // conversation. A "sent" optimistic task still uses local:* ids until the
      // Relay echo is matched, so it must never become a durable read cursor.
      const readable = (item: InboxItem) => (!item.outgoing || item.outgoing.state === "sent")
        && !item.id.startsWith("local:")
        && !item.conversationId?.startsWith("local:")
        && !hasDisappearingMarker(item.tags);
      const requestedReadThrough = readThrough
        ? lastItem(directMessagesForPeer([readThrough], account, peer, {
          friendship: useFriendshipsStore().getRecord(peer),
          preference: this.preferencesByPeer[peer],
          enforceAuthorization: true,
        }).filter(readable))
        : undefined;
      // Historical/unauthorized/sealed explicit targets may not silently advance
      // to the newest message. Preserve the existing special case for a locally
      // sent optimistic task: it is not a canonical cursor, but the visible
      // conversation tail is otherwise readable and can use the newest durable
      // canonical message (verified by the existing unread regression test).
      const optimisticSent = readThrough?.outgoing?.state === "sent"
        && (readThrough.id.startsWith("local:") || readThrough.conversationId?.startsWith("local:"));
      if (readThrough && !requestedReadThrough && !optimisticSent) return;
      const latest = requestedReadThrough || (optimisticSent || !readThrough ? lastItem(items.filter(readable)) : undefined);
      if (!latest?.conversationId) return;
      const conversationId = latest.conversationId;
      const previous = this.readCursors[conversationId];
      const candidate: MessageCursor = readCursorFor(inboxComparable(latest));
      const advanced = isCursorAfter(candidate, previous);

      // A new device can restore a read cursor that is newer than the subset of
      // Relay history currently available locally. Never rewind that cursor to
      // the newest message merely present on this device, otherwise later
      // backfill is incorrectly counted as unread again.
      const read = advanced || !previous ? candidate : previous;
      // Foreground read state owns the icon badge. Update memory immediately so
      // a previously delivered Push badge cannot linger while IndexedDB/D1 work
      // is still pending.
      this.readCursors = { ...this.readCursors, [conversationId]: read };
      const sealedUnread = items.filter(item => item.pubkey !== account
        && hasDisappearingMarker(item.tags)
        && item.conversationId === conversationId
        && isMessageAfter(inboxComparable(item), read)).length;
      this.unreadByConversation = { ...this.unreadByConversation, [conversationId]: sealedUnread };
      // A masked (restoring) count is not authoritative; App.vue syncs the
      // badge once the durable projection is ready.
      if (typeof navigator !== "undefined" && this.readStateRestorePhase !== "restoring") {
        const notifications = useNotificationsStore();
        void syncAppBadge(accountBadgeCount(
          account,
          notifications.loadedFor,
          notifications.unreadCount,
          this.loadedFor,
          this.unreadCount,
        ), undefined, account).catch(() => undefined);
      }

      // Push cancellation is local read state, independent of peer read-receipt privacy.
      // Include an explicit paged target, which may be outside the bounded store window.
      reportReadPushMessages(account, [...items, ...(readThrough && !items.some(item => item.id === readThrough.id) ? [readThrough] : [])]
        .filter(item => item.pubkey === peer && readable(item)
          && item.conversationId === conversationId
          && !isMessageAfter(inboxComparable(item), read))
        .map(item => ({ senderPubkey: peer, messageId: item.id })));

      // Persist even when the in-memory cursor did not advance. The repository
      // owns monotonic compare/write and returns the durable winner, so a
      // concurrent remote restore can repair an older UI projection without a
      // second persisted-cursor authority.
      let durableReady = typeof indexedDB === "undefined";
      let durableAdvanced = durableReady;
      let durableWinner: MessageCursor | undefined;
      if (typeof indexedDB !== "undefined") {
        try {
          const result = await syncedMessageRepository.advanceReadStateResult(account, conversationId, read);
          durableAdvanced = result.advanced;
          durableReady = true;
          const durableCreatedAt = Number(result.state.lastReadCreatedAt || 0);
          if (Number.isFinite(durableCreatedAt) && durableCreatedAt > 0) {
            durableWinner = {
              lastReadCreatedAt: durableCreatedAt,
              lastReadMessageId: result.state.lastReadMessageId || "",
              ...(result.state.lastReadMs === undefined ? {} : { lastReadMs: result.state.lastReadMs }),
            };
          }
        } catch (error) {
          console.warn("[dm] durable read-state persistence failed", error instanceof Error ? error.message : "unknown error");
        }
      }
      if (this.loadedFor !== account || useKeyStore().pkHex.toLowerCase() !== account) return;
      if (durableWinner && isCursorAfter(durableWinner, this.readCursors[conversationId])) {
        this.readCursors = { ...this.readCursors, [conversationId]: durableWinner };
      }
      if (durableReady && durableAdvanced) scheduleAccountStateSync(useKeyStore(), "read_state");

      // Receipts acknowledge only peer messages, even if the local read position
      // advanced through our own later message.
      const latestIncoming = lastItem([...items, ...(readThrough ? [readThrough] : [])]
        .filter(item => item.pubkey !== account && readable(item)
          && item.conversationId === conversationId
          && !isMessageAfter(inboxComparable(item), candidate))
        .sort(compareInboxItems));
      if (emitReceipt && latestIncoming && /^[0-9a-f]{64}$/i.test(latestIncoming.id)
        && isMessageAfter(inboxComparable(latestIncoming), previous)) {
        this.scheduleReceipt(peer, "read", {
          createdAt: latestIncoming.created_at,
          messageId: latestIncoming.id,
          ms: messageMillis(latestIncoming.tags),
        });
      }
    },
    async hideConversation(peerPubkey: string) {
      const peer = peerPubkey.toLowerCase();
      invalidatePeerHistoryWarmup(this.loadedFor, peer);
      forgetChatHistory(this.loadedFor, peer);
      const items = this.peerMessages(peer);
      const latest = lastItem(items);
      const preference: ConversationPreference = {
        ...this.preferencesByPeer[peer],
        hidden: true,
        hiddenMode: "hidden",
        hiddenThroughCreatedAt: latest?.created_at,
        hiddenThroughMessageId: latest?.id,
        hiddenThroughMs: latest ? messageMillis(latest.tags) : undefined,
      };
      await metaRepository.put(this.loadedFor, preferenceKey(peer), preference);
      this.preferencesByPeer = { ...this.preferencesByPeer, [peer]: preference };
      for (const item of items) if (item.conversationId) this.unreadByConversation[item.conversationId] = 0;
      await this.markPeerReadInternal(peer, false);
    },
    async deleteConversation(peerPubkey: string) {
      const peer = peerPubkey.toLowerCase();
      invalidatePeerHistoryWarmup(this.loadedFor, peer);
      forgetChatHistory(this.loadedFor, peer);
      const items = this.peerMessages(peer);
      const latest = lastItem(items);
      const existing = this.preferencesByPeer[peer];
      const cutoffMessageId = latest?.outgoing ? "\uffff" : latest?.id;
      // An unsent local item has no final id; cover the rest of its second.
      const cutoffMs = latest ? (latest.outgoing ? 999 : messageMillis(latest.tags)) : undefined;
      const preference: ConversationPreference = {
        ...existing,
        hidden: true,
        hiddenMode: "deleted",
        hiddenThroughCreatedAt: latest?.created_at ?? existing?.hiddenThroughCreatedAt,
        hiddenThroughMessageId: cutoffMessageId ?? existing?.hiddenThroughMessageId,
        hiddenThroughMs: latest ? cutoffMs : existing?.hiddenThroughMs,
        deletedThroughCreatedAt: latest?.created_at ?? existing?.deletedThroughCreatedAt,
        deletedThroughMessageId: cutoffMessageId ?? existing?.deletedThroughMessageId,
        deletedThroughMs: latest ? cutoffMs : existing?.deletedThroughMs,
      };
      await metaRepository.put(this.loadedFor, preferenceKey(peer), preference);
      this.preferencesByPeer = { ...this.preferencesByPeer, [peer]: preference };
      for (const item of items) if (item.conversationId) this.unreadByConversation[item.conversationId] = 0;
      await this.markPeerReadInternal(peer, false);
    },
    send(peerPubkey: string, content: string, image?: File, replyTo?: string, burnAfterSeconds?: BurnDuration, options?: { preserveDraft?: boolean }) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.trim().toLowerCase();
      const friendships = useFriendshipsStore();
      if (!canStartDirectMessage(account, peer, friendships.isAccepted)) throw new Error(peer === account ? "无法向自己发送私信" : "只能向已接受的好友发送私信");
      const text = content.trim();
      if (!text && !image) throw new Error("消息不能为空");
      if (burnAfterSeconds !== undefined && (!BURN_DURATIONS.includes(burnAfterSeconds) || image || replyTo || !text)) {
        throw new Error("阅后即焚目前仅支持不带引用或图片的文字消息");
      }
      const now = Date.now();
      const clock = nextMessageClock(now);
      const task: OutgoingDmTaskRecord = {
        accountPubkey: account,
        localId: createLocalId(),
        peerPubkey: peer,
        text,
        ...(burnAfterSeconds ? { burnAfterSeconds } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(image ? { imageName: image.name, imageType: image.type } : {}),
        state: image ? "uploading" : "sending",
        createdAt: clock.createdAt,
        createdMs: clock.ms,
        updatedAt: now,
      };
      if (image && typeof URL?.createObjectURL === "function") {
        taskPreviewUrls.set(taskKey(account, task.localId), URL.createObjectURL(image));
      }
      this.outgoingTasks = [...this.outgoingTasks, task];
      void (async () => {
        let durableTask = task;
        if (image) {
          try {
            const imageBytes = await image.arrayBuffer();
            const preparedImage = await takeWarmedCommentImage(image);
            durableTask = { ...task, imageBytes, ...(preparedImage ? { preparedImage } : {}), updatedAt: Date.now() };
            const index = this.outgoingTasks.findIndex(item => item.localId === task.localId && item.accountPubkey === account);
            if (index >= 0) this.outgoingTasks.splice(index, 1, durableTask);
          } catch (error) {
            await this.failTask(task.localId, "upload_failed", error);
            return;
          }
        }
        try {
          await outgoingDmTaskRepository.put(durableTask);
        } catch (error) {
          const index = this.outgoingTasks.findIndex(item => item.localId === task.localId && item.accountPubkey === account);
          if (index >= 0) {
            this.outgoingTasks.splice(index, 1, {
              ...this.outgoingTasks[index],
              state: "send_failed",
              lastError: `persist_failed: ${error instanceof Error ? error.message : "indexeddb write failed"}`,
              updatedAt: Date.now(),
            });
          }
          return;
        }
        if (!options?.preserveDraft) void this.clearDraftThrough(peer, now, account)
          .catch(error => console.warn("[dm] draft cleanup failed", error instanceof Error ? error.message : "unknown error"));
        void this.runTask(task.localId);
      })();
      return task.localId;
    },
    sendAudio(peerPubkey: string, recording: { blob: Blob; mime: string; duration: number; size: number }, replyTo?: string) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.trim().toLowerCase();
      const friendships = useFriendshipsStore();
      if (!canStartDirectMessage(account, peer, friendships.isAccepted)) throw new Error(peer === account ? "无法向自己发送私信" : "只能向已接受的好友发送私信");
      if (!recording.blob.size || !recording.mime.startsWith("audio/") || recording.duration <= 0 || recording.duration > 300) {
        throw new Error("语音消息无效");
      }
      const now = Date.now();
      const clock = nextMessageClock(now);
      const task: OutgoingDmTaskRecord = {
        accountPubkey: account,
        localId: createLocalId(),
        peerPubkey: peer,
        text: "",
        ...(replyTo ? { replyTo } : {}),
        mediaType: "audio",
        audioMime: recording.mime,
        audioDuration: recording.duration,
        audioSize: recording.blob.size,
        state: "uploading",
        createdAt: clock.createdAt,
        createdMs: clock.ms,
        updatedAt: now,
      };
      if (typeof URL?.createObjectURL === "function") {
        taskPreviewUrls.set(taskKey(account, task.localId), URL.createObjectURL(recording.blob));
      }
      this.outgoingTasks = [...this.outgoingTasks, task];
      void (async () => {
        try {
          await outgoingDmTaskRepository.put(task);
          void this.clearDraftThrough(peer, now, account)
            .catch(error => console.warn("[dm] draft cleanup failed", error instanceof Error ? error.message : "unknown error"));
          const preparedAudio = await prepareEncryptedDmAudio(recording.blob, recording.duration);
          const updated = { ...task, preparedAudio, updatedAt: Date.now() };
          await outgoingDmTaskRepository.put(updated);
          if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
          const index = this.outgoingTasks.findIndex(item => item.accountPubkey === account && item.localId === task.localId);
          if (index >= 0) this.outgoingTasks.splice(index, 1, updated);
          void this.runTask(task.localId);
        } catch (error) {
          if (useKeyStore().pkHex === account && this.loadedFor === account) await this.failTask(task.localId, "upload_failed", error);
          else await outgoingDmTaskRepository.update(account, task.localId, {
            state: "upload_failed",
            lastError: `prepare_failed: ${error instanceof Error ? error.message : "录音加密失败"}`,
            updatedAt: Date.now(),
          });
        }
      })();
      return task.localId;
    },
    sendVideo(peerPubkey: string, video: File, replyTo?: string) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.trim().toLowerCase();
      const friendships = useFriendshipsStore();
      if (!canStartDirectMessage(account, peer, friendships.isAccepted)) throw new Error(peer === account ? "无法向自己发送私信" : "只能向已接受的好友发送私信");
      const mime = video.type || "video/mp4";
      if (!mime.startsWith("video/")) throw new Error("请选择视频文件");
      if (!video.size) throw new Error("视频文件为空");
      if (video.size > MAX_DM_VIDEO_SOURCE_BYTES) throw new Error("视频太大，请先剪短再发送");
      const now = Date.now();
      const clock = nextMessageClock(now);
      const task: OutgoingDmTaskRecord = {
        accountPubkey: account,
        localId: createLocalId(),
        peerPubkey: peer,
        text: "",
        ...(replyTo ? { replyTo } : {}),
        mediaType: "video",
        videoMime: mime,
        videoSize: video.size,
        state: "uploading",
        createdAt: clock.createdAt,
        createdMs: clock.ms,
        updatedAt: now,
      };
      if (typeof URL?.createObjectURL === "function") {
        taskPreviewUrls.set(taskKey(account, task.localId), URL.createObjectURL(video));
      }
      this.outgoingTasks = [...this.outgoingTasks, task];
      preparingVideoTasks.add(taskKey(account, task.localId));
      void (async () => {
        try {
          await outgoingDmTaskRepository.put(task);
          const compressed = await compressVideoForUpload(video).catch(error => {
            debugLog("media", "dm_video_compress_failed", { reason: error instanceof Error ? error.name : "unknown" }, "warn");
            return video;
          });
          if (compressed.size > MAX_DM_VIDEO_BYTES) throw new Error("视频压缩后仍超过 25MB，请剪短后再发送");
          const preparedVideo = await prepareEncryptedDmVideo(compressed, compressed.name);
          const updated = { ...task, preparedVideo, videoMime: preparedVideo.mime, videoSize: preparedVideo.size, updatedAt: Date.now() };
          await outgoingDmTaskRepository.put(updated);
          if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
          const index = this.outgoingTasks.findIndex(item => item.accountPubkey === account && item.localId === task.localId);
          if (index >= 0) this.outgoingTasks.splice(index, 1, updated);
          void this.runTask(task.localId);
        } catch (error) {
          if (useKeyStore().pkHex === account && this.loadedFor === account) await this.failTask(task.localId, "upload_failed", error);
          else await outgoingDmTaskRepository.update(account, task.localId, {
            state: "upload_failed",
            lastError: `prepare_failed: ${error instanceof Error ? error.message : "视频加密失败"}`,
            updatedAt: Date.now(),
          });
        } finally {
          preparingVideoTasks.delete(taskKey(account, task.localId));
        }
      })();
      return task.localId;
    },
    sendFile(peerPubkey: string, file: File, replyTo?: string) {
      const keys = useKeyStore();
      const account = keys.pkHex.toLowerCase();
      const peer = peerPubkey.trim().toLowerCase();
      const friendships = useFriendshipsStore();
      if (!canStartDirectMessage(account, peer, friendships.isAccepted)) throw new Error(peer === account ? "无法向自己发送私信" : "只能向已接受的好友发送私信");
      if (!file.size) throw new Error("文件为空");
      if (file.size > MAX_DM_FILE_BYTES) throw new Error("文件不能超过 25MB");
      const now = Date.now();
      const clock = nextMessageClock(now);
      const task: OutgoingDmTaskRecord = {
        accountPubkey: account,
        localId: createLocalId(),
        peerPubkey: peer,
        text: "",
        ...(replyTo ? { replyTo } : {}),
        mediaType: "file",
        fileName: sanitizeDmFileName(file.name),
        fileMime: normalizeDmFileMime(file.type),
        fileSize: file.size,
        state: "uploading",
        createdAt: clock.createdAt,
        createdMs: clock.ms,
        updatedAt: now,
      };
      this.outgoingTasks = [...this.outgoingTasks, task];
      preparingVideoTasks.add(taskKey(account, task.localId));
      void (async () => {
        try {
          await outgoingDmTaskRepository.put(task);
          const preparedFile = await prepareEncryptedDmFile(file);
          const updated = { ...task, preparedFile, updatedAt: Date.now() };
          await outgoingDmTaskRepository.put(updated);
          if (useKeyStore().pkHex.toLowerCase() !== account || this.loadedFor !== account) return;
          const index = this.outgoingTasks.findIndex(item => item.accountPubkey === account && item.localId === task.localId);
          if (index >= 0) this.outgoingTasks.splice(index, 1, updated);
          void this.runTask(task.localId);
        } catch (error) {
          if (useKeyStore().pkHex === account && this.loadedFor === account) await this.failTask(task.localId, "upload_failed", error);
          else await outgoingDmTaskRepository.update(account, task.localId, {
            state: "upload_failed",
            lastError: `prepare_failed: ${error instanceof Error ? error.message : "文件加密失败"}`,
            updatedAt: Date.now(),
          });
        } finally {
          preparingVideoTasks.delete(taskKey(account, task.localId));
        }
      })();
      return task.localId;
    },
    async patchTask(localId: string, patch: Partial<OutgoingDmTaskRecord>) {
      const account = this.loadedFor || useKeyStore().pkHex.toLowerCase();
      const index = this.outgoingTasks.findIndex(task => task.accountPubkey === account && task.localId === localId);
      if (index < 0) return;
      const current = this.outgoingTasks[index];
      const combined = { ...current, ...patch };
      const protectedPatch = { ...patch };
      if (current.state === "sent") {
        protectedPatch.state = "sent";
        protectedPatch.lastError = undefined;
      } else if (protectedPatch.state === "upload_failed" && (combined.uploadedRef || combined.outgoingId)) {
        protectedPatch.state = "send_failed";
      }
      const updated = { ...current, ...protectedPatch, updatedAt: Date.now() };
      this.outgoingTasks.splice(index, 1, updated);
      try {
        await outgoingDmTaskRepository.update(account, localId, { ...protectedPatch, updatedAt: updated.updatedAt });
      } catch (error) {
        throw persistenceError(error);
      }
      return updated;
    },
    async failTask(localId: string, state: "upload_failed" | "send_failed", error: unknown) {
      const account = this.loadedFor || useKeyStore().pkHex.toLowerCase();
      const task = this.outgoingTasks.find(item => item.accountPubkey === account && item.localId === localId);
      const finalState = state === "upload_failed" && (task?.uploadedRef || task?.outgoingId) ? "send_failed" : state;
      const phase = typeof error === "object" && error && "phase" in error && typeof error.phase === "string"
        ? error.phase
        : finalState === "send_failed" ? "relay_failed" : "prepare_failed";
      try {
        await this.patchTask(localId, {
          state: finalState,
          lastError: `${phase}: ${error instanceof Error ? error.message : finalState}`,
        });
      } catch (persistenceFailure) {
        console.warn("[dm] local task failure-state persistence failed", persistenceFailure instanceof Error ? persistenceFailure.message : "unknown error");
      }
    },
    async finishTask(task: OutgoingDmTaskRecord, result: PublishedMessage) {
      try {
        await this.patchTask(task.localId, {
          state: "sent",
          outgoingId: result.message.id,
          canonicalMessageId: result.message.id,
          imageBytes: undefined,
          imageName: undefined,
          imageType: undefined,
          preparedImage: undefined,
          preparedAudio: undefined,
          lastError: undefined,
        });
      } catch (error) {
        console.warn("[dm] local sent-state persistence failed", error instanceof Error ? error.message : "unknown error");
      }
      try {
        await syncedMessageRepository.insertMessageIfAbsent(task.accountPubkey, result.message);
      } catch (error) {
        console.warn("[dm] local synced-message persistence failed", error instanceof Error ? error.message : "unknown error");
      }
      if (useKeyStore().pkHex === task.accountPubkey) {
        try {
          useMessagesStore().addInbox(canonicalInboxItem(result));
        } catch (error) {
          console.warn("[dm] local inbox update failed", error instanceof Error ? error.message : "unknown error");
        }
      }
      const previewKey = taskKey(task.accountPubkey, task.localId);
      const previewUrl = taskPreviewUrls.get(previewKey);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      taskPreviewUrls.delete(previewKey);
    },
    async runTask(localId: string) {
      const account = this.loadedFor || useKeyStore().pkHex.toLowerCase();
      const key = taskKey(account, localId);
      const running = activeOutgoingTasks.get(key);
      if (running) return running;
      const work = (async () => {
        let task = this.outgoingTasks.find(item => item.accountPubkey === account && item.localId === localId)
          || await outgoingDmTaskRepository.get(account, localId);
        if (!task || task.state === "sent" || useKeyStore().pkHex.toLowerCase() !== account) return;
        if (task.imageName && !task.imageBytes && !task.preparedImage && !task.uploadedRef && !task.outgoingId) return;
        if (task.mediaType === "audio" && !task.preparedAudio && !task.uploadedRef && !task.outgoingId) return;
        if (task.mediaType === "file" && !task.preparedFile && !task.uploadedRef && !task.outgoingId) {
          if (!preparingVideoTasks.has(key)) await this.failTask(localId, "upload_failed", new Error("文件处理被中断，请重新选择"));
          return;
        }
        if (task.mediaType === "video" && !task.preparedVideo && !task.uploadedRef && !task.outgoingId) {
          // Still compressing in this session, or the app was closed while it
          // was: the picked file is gone, so that video has to be picked again.
          if (!preparingVideoTasks.has(key)) await this.failTask(localId, "upload_failed", new Error("视频处理被中断，请重新选择"));
          return;
        }
        const friendships = useFriendshipsStore();
        if (!await friendships.ensureLoaded(account)) {
          // The friend list could not be read: that is not "no longer
          // friends". Keep the task pending and try again shortly; app resume
          // (resumePending) also re-runs it.
          const retries = (authorizationWaitRetries.get(key) || 0) + 1;
          authorizationWaitRetries.set(key, retries);
          if (retries <= AUTHORIZATION_WAIT_MAX_RETRIES) {
            setTimeout(() => { void this.runTask(localId); }, 1_000 * 2 ** (retries - 1));
          } else {
            authorizationWaitRetries.delete(key);
          }
          return;
        }
        authorizationWaitRetries.delete(key);
        if (!friendships.isAccepted(task.peerPubkey)) {
          await this.failTask(localId, "send_failed", new Error("好友关系已变更"));
          return;
        }
        let uploadHiddenEpoch: number | undefined;
        try {
          let persisted: OutgoingDmTaskRecord | undefined;
          try {
            persisted = await outgoingDmTaskRepository.get(account, localId);
            if (!persisted) await outgoingDmTaskRepository.put(task);
          } catch (error) {
            throw persistenceError(error);
          }
          if (task.imageBytes && !task.uploadedRef) {
            uploadHiddenEpoch = appHiddenEpoch();
            task = (await this.patchTask(localId, { state: "uploading", lastError: undefined })) || task;
            const imageBytes = task.imageBytes;
            if (!imageBytes) throw new Error("待上传图片不存在");
            const image = new File([imageBytes], task.imageName || "image.jpg", { type: task.imageType || "image/jpeg" });
            const media = await uploadEncryptedCommentImage(image, {
              accountPubkey: account,
              signEvent: useKeyStore().signEvent.bind(useKeyStore()),
              prepared: task.preparedImage,
              onPrepared: async preparedImage => {
                task = (await this.patchTask(localId, { preparedImage })) || task;
              },
            });
            task = (await this.patchTask(localId, { uploadedRef: media.ref, state: "sending", lastError: undefined })) || task;
          } else if (task.mediaType === "audio" && task.preparedAudio && !task.uploadedRef) {
            task = (await this.patchTask(localId, { state: "uploading", lastError: undefined })) || task;
            const preparedAudio = task.preparedAudio;
            if (!preparedAudio) throw new Error("待上传语音不存在");
            const media = await uploadPreparedEncryptedDmAudio(preparedAudio, {
              accountPubkey: account,
              signEvent: useKeyStore().signEvent.bind(useKeyStore()),
            });
            task = (await this.patchTask(localId, {
              uploadedRef: media.encryptedRef,
              audioMime: media.mime,
              audioDuration: media.duration,
              audioSize: media.size,
              state: "sending",
              lastError: undefined,
            })) || task;
          } else if (task.mediaType === "video" && task.preparedVideo && !task.uploadedRef) {
            uploadHiddenEpoch = appHiddenEpoch();
            task = (await this.patchTask(localId, { state: "uploading", lastError: undefined })) || task;
            const preparedVideo = task.preparedVideo;
            if (!preparedVideo) throw new Error("待上传视频不存在");
            const media = await uploadPreparedEncryptedDmVideo(preparedVideo, {
              accountPubkey: account,
              signEvent: useKeyStore().signEvent.bind(useKeyStore()),
            });
            task = (await this.patchTask(localId, {
              uploadedRef: media.encryptedRef,
              // The ciphertext is on the media server now; re-sealing ~25MB on
              // every later state patch would only cost the phone.
              preparedVideo: undefined,
              videoMime: media.mime,
              videoSize: media.size,
              state: "sending",
              lastError: undefined,
            })) || task;
          } else if (task.mediaType === "file" && task.preparedFile && !task.uploadedRef) {
            uploadHiddenEpoch = appHiddenEpoch();
            task = (await this.patchTask(localId, { state: "uploading", lastError: undefined })) || task;
            const preparedFile = task.preparedFile;
            if (!preparedFile) throw new Error("待上传文件不存在");
            const media = await uploadPreparedEncryptedDmFile(preparedFile, {
              accountPubkey: account,
              signEvent: useKeyStore().signEvent.bind(useKeyStore()),
            });
            task = (await this.patchTask(localId, {
              uploadedRef: media.encryptedRef,
              preparedFile: undefined,
              fileName: media.name,
              fileMime: media.mime,
              fileSize: media.size,
              state: "sending",
              lastError: undefined,
            })) || task;
          } else {
            task = (await this.patchTask(localId, { state: "sending", lastError: undefined })) || task;
          }
          if (useKeyStore().pkHex.toLowerCase() !== account) throw new Error("账号已切换");
          if (!friendships.isAccepted(task.peerPubkey)) throw new Error("好友关系已变更");
          const keys = useKeyStore();
          registerOutgoingPushSigner(account, keys.signEvent.bind(keys));
          const content = taskContent(task);
          const result = task.outgoingId
            ? await publishQueuedOutgoing(account, task.outgoingId, "message")
            : await sendDirectMessage({
              recipientPubkeys: [task.peerPubkey], content, createdAt: task.createdAt, createdMs: task.createdMs,
              replyTo: task.replyTo,
              burnAfterSeconds: task.burnAfterSeconds,
              tags: [["t", DIRECT_MESSAGE_TYPE]], pushCategory: "message",
              context: { senderPubkey: account, nip44Encrypt: keys.supportsNip44 ? keys.nip44Encrypt.bind(keys) : undefined, signEvent: keys.signEvent.bind(keys) },
              onQueued: async outgoingId => { await this.patchTask(localId, { outgoingId }); },
            });
          await this.finishTask(task, result);
          interruptedUploadRetries.delete(key);
        } catch (error) {
          const current = this.outgoingTasks.find(item => item.accountPubkey === account && item.localId === localId) || task;
          const phase = typeof error === "object" && error && "phase" in error ? String(error.phase) : "";
          const uploadInterrupted = uploadHiddenEpoch !== undefined
            && appHiddenEpoch() !== uploadHiddenEpoch
            && current.state === "uploading" && !current.uploadedRef && !current.outgoingId
            && phase !== "persist_failed" && phase !== "aborted";
          const retries = (interruptedUploadRetries.get(key) || 0) + 1;
          if (uploadInterrupted && retries <= MAX_INTERRUPTED_UPLOAD_RETRIES) {
            // The PWA was suspended mid-upload: iOS drops the request or the
            // timeout budget runs out in the background. That is not the
            // user's network failing, so retry instead of showing a failure.
            interruptedUploadRetries.set(key, retries);
            debugLog("media", "media_upload_interrupted", { retries, phase }, "info");
            await this.patchTask(localId, { state: "uploading", lastError: WAITING_NETWORK_ERROR }).catch(() => undefined);
            if (typeof document === "undefined" || document.visibilityState === "visible") {
              // Already back in the foreground; otherwise the resume listener re-runs it.
              setTimeout(() => { void this.runTask(localId); }, 300);
            }
            return;
          }
          interruptedUploadRetries.delete(key);
          if (phase !== "persist_failed" && isOfflineSendError(error)) {
            // Offline is not a failure: keep the task pending. The online
            // resume (resumePending) re-runs uploading/sending tasks.
            await this.patchTask(localId, {
              state: current.state === "uploading" && !current.uploadedRef && !current.outgoingId ? "uploading" : "sending",
              lastError: WAITING_NETWORK_ERROR,
            }).catch(() => undefined);
            return;
          }
          await this.failTask(localId, phase === "persist_failed"
            ? "send_failed"
            : (current.imageBytes || current.preparedAudio || current.preparedVideo || current.preparedFile) && !current.uploadedRef && !current.outgoingId ? "upload_failed" : "send_failed", error);
        }
      })().finally(() => activeOutgoingTasks.delete(key));
      activeOutgoingTasks.set(key, work);
      return work;
    },
    async retry(localId: string) {
      return this.runTask(localId);
    },
    async resumePending(includeFailed = false) {
      const account = useKeyStore().pkHex.toLowerCase();
      if (!account || this.loadedFor !== account) return;
      const tasks = [...this.outgoingTasks];
      for (const task of tasks) {
        if (task.outgoingId) {
          const queued = await outgoingQueueRepository.get(account, task.outgoingId);
          if (queued?.state === "sent") {
            await this.finishTask(task, {
              message: queued.message as PublishedMessage["message"],
              events: queued.events as PublishedMessage["events"],
              relayResults: (queued.relayResults || []) as PublishedMessage["relayResults"],
            });
            continue;
          }
          const normalized = normalizeTaskForQueue(task, queued?.state);
          if (normalized.state !== task.state || normalized.lastError !== task.lastError) {
            await this.patchTask(task.localId, { state: normalized.state, lastError: normalized.lastError });
            task.state = normalized.state;
            task.lastError = normalized.lastError;
          }
        }
        const resumableFailure = task.state === "send_failed"
          && ((!task.imageBytes && !task.preparedAudio) || !!task.outgoingId || !!task.uploadedRef || task.lastError?.startsWith("persist_failed:"));
        if (["uploading", "sending"].includes(task.state) || (includeFailed && resumableFailure)) {
          void this.runTask(task.localId);
        }
      }
    },
    reset() {
      for (const timer of scheduledBurnTimers.values()) clearTimeout(timer);
      scheduledBurnTimers.clear();
      for (const task of this.outgoingTasks) {
        const key = taskKey(task.accountPubkey, task.localId);
        const url = taskPreviewUrls.get(key);
        if (url) URL.revokeObjectURL(url);
        taskPreviewUrls.delete(key);
      }
      this.loadedFor = "";
      this.unreadByConversation = {};
      this.peerByConversation = {};
      this.freshUnreadDuringRestore = {};
      this.readStateRestorePhase = "ready";
      this.historyHydrationPhase = "idle";
      this.readCursors = {};
      this.preferencesByPeer = {};
      this.receiptStateByPeer = {};
      this.sentReceiptStateByPeer = {};
      this.exactReadById = {};
      for (const key of activeExactReads) activeExactReads.delete(key);
      this.draftsByPeer = {};
      this.burnedById = {};
      clearReceiptTimers();
      peerHistoryWarmups.clear();
      chatHistoryMemory.clear();
      this.outgoingTasks = [];
    },
  },
});
