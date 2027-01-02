import { lastItem } from "@/utils/lastItem";
import { BoundedSet } from "@/utils/boundedSet";
import type { NostrEvent } from "nostr-tools";
import { decodeMessageEvent, type CanonicalMessage, type DecodeContext } from "@/nostr/messaging/protocol";
import { syncedMessageRepository, type SyncedMessageRepository } from "@/repositories/syncedMessageRepository";
import { debugLog, startupMark } from "@/utils/debugLog";
import { isExpiredDisappearing } from "@/nostr/messaging/disappearingMessages";
import type { MessageDeliveryResult, MessageIngestionMetadata } from "./types";
import {
  decryptedEventCache,
  dedupeRequest,
  eventCache,
  performanceCounters,
  rememberSeenOn,
  scopedKey
} from "@/services/nostrCache";

export type DecodeMessage = (event: NostrEvent, context: DecodeContext) => Promise<CanonicalMessage | null>;

function eventContext(event: NostrEvent, metadata: MessageIngestionMetadata) {
  return {
    eventId: event.id?.slice(0, 12) || "unknown",
    kind: event.kind,
    source: metadata.source,
    relayUrl: metadata.relayUrl || "local"
  };
}

function normalizeDeliveryResult(result: MessageDeliveryResult): "persist" | "discard" | "defer" {
  if (result === "defer") return "defer";
  if (result === false) return "discard";
  return "persist";
}

const MAX_PENDING_PERSISTENCE_RETRIES = 64;
const MAX_PERSISTENCE_RETRY_ATTEMPTS = 3;
const PERSISTENCE_RETRY_DELAY_MS = 500;
// Matches the seen-wrap log retention in MessageSyncManager.
const SEEN_WRAP_LOOKBACK_SECONDS = 10 * 24 * 60 * 60;

export class MessageIngestionPipeline {
  private readonly deliveredLogicalIds = new BoundedSet<string>();
  private readonly discardedLogicalIds = new BoundedSet<string>();
  private readonly finalizedTransportIds = new BoundedSet<string>();
  private firstInsertMarked = false;
  private storedTransportIdsFlight: Promise<Set<string>> | null = null;

  /**
   * Wraps handled in an earlier session, loaded once: those stored as messages
   * plus every other fully processed wrap (receipts, controls, invalid ones)
   * from the seen-wrap log. NIP-17 backdating re-delivers them at each start;
   * skipping them saves two NIP-44 decryptions each.
   */
  private storedTransportIds() {
    return this.storedTransportIdsFlight ??= (async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const [stored, seen] = await Promise.all([
        this.repository.listTransportEventIds?.(this.accountPubkey) ?? Promise.resolve(new Set<string>()),
        (this.repository.listSeenGiftWraps?.(this.accountPubkey, nowSeconds - SEEN_WRAP_LOOKBACK_SECONDS, nowSeconds + 86_400) ?? Promise.resolve([]))
          .catch(() => []),
      ]);
      for (const wrap of seen) stored.add(wrap.id);
      return stored;
    })().catch(() => new Set<string>());
  }

  /** True once this wrap was fully handled and need not be fetched again. */
  isTransportFinalized(eventId: string) {
    return this.finalizedTransportIds.has(eventId);
  }
  private readonly logicalFlights = new Map<string, Promise<{ inserted: boolean; discarded: boolean; deferred: boolean; retryLater?: boolean }>>();
  private readonly pendingPersistenceRetries = new Map<string, {
    message: CanonicalMessage;
    metadata: MessageIngestionMetadata;
    attempts: number;
  }>();
  private persistenceRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDeferredFlight: Promise<number> | null = null;

  constructor(
    private readonly accountPubkey: string,
    private readonly decodeContext: DecodeContext,
    private readonly isSessionCurrent: () => boolean,
    private readonly onInserted?: (message: CanonicalMessage, metadata: MessageIngestionMetadata) => MessageDeliveryResult | Promise<MessageDeliveryResult>,
    private readonly repository: SyncedMessageRepository = syncedMessageRepository,
    private readonly decode: DecodeMessage = decodeMessageEvent,
    private readonly onPersisted?: (message: CanonicalMessage, metadata: MessageIngestionMetadata, inserted: boolean) => void | Promise<void>
  ) {}

  private async clearDeferredBestEffort(messageId: string, diagnostic?: Record<string, unknown>) {
    try {
      await this.repository.clearDeferredAuthorizationMessage(this.accountPubkey, messageId);
    } catch (error) {
      debugLog("storage", "deferred_cleanup_failed", {
        account: this.accountPubkey.slice(0, 12),
        logicalMessageId: messageId.slice(0, 12),
        ...(diagnostic || {}),
        reason: error instanceof Error ? error.name || "Error" : "storage_error",
      }, "warn");
    }
  }

  private finalizeTransport(message: CanonicalMessage, transportEventId?: string) {
    const id = transportEventId || message.transportEventId;
    if (id) this.finalizedTransportIds.add(id);
  }

  private queuePersistenceRetry(logicalToken: string, message: CanonicalMessage, metadata: MessageIngestionMetadata) {
    if (!this.isSessionCurrent() || this.pendingPersistenceRetries.has(logicalToken)) return;
    if (this.pendingPersistenceRetries.size >= MAX_PENDING_PERSISTENCE_RETRIES) {
      debugLog("storage", "persistence_retry_queue_full", {
        account: this.accountPubkey.slice(0, 12),
        logicalMessageId: message.id.slice(0, 12),
        queued: this.pendingPersistenceRetries.size,
      }, "warn");
      return;
    }
    this.pendingPersistenceRetries.set(logicalToken, { message, metadata, attempts: 0 });
    this.schedulePersistenceRetry();
  }

  private schedulePersistenceRetry() {
    if (this.persistenceRetryTimer || !this.pendingPersistenceRetries.size || !this.isSessionCurrent()) return;
    this.persistenceRetryTimer = setTimeout(() => {
      this.persistenceRetryTimer = null;
      void this.flushPersistenceRetries();
    }, PERSISTENCE_RETRY_DELAY_MS);
    (this.persistenceRetryTimer as any).unref?.();
  }

  private async flushPersistenceRetries() {
    if (!this.isSessionCurrent()) {
      this.pendingPersistenceRetries.clear();
      return;
    }
    for (const [logicalToken, pending] of [...this.pendingPersistenceRetries.entries()].slice(0, 8)) {
      if (!this.isSessionCurrent()) break;
      if (this.logicalFlights.has(logicalToken)) continue;
      pending.attempts += 1;
      const flight = this.persistAuthorizedMessage(pending.message, pending.metadata, logicalToken, false)
        .finally(() => {
          if (this.logicalFlights.get(logicalToken) === flight) this.logicalFlights.delete(logicalToken);
        });
      this.logicalFlights.set(logicalToken, flight);
      try {
        await flight;
        this.pendingPersistenceRetries.delete(logicalToken);
      } catch (error) {
        if (pending.attempts >= MAX_PERSISTENCE_RETRY_ATTEMPTS) {
          this.pendingPersistenceRetries.delete(logicalToken);
          debugLog("storage", "persistence_retry_exhausted", {
            account: this.accountPubkey.slice(0, 12),
            logicalMessageId: pending.message.id.slice(0, 12),
            attempts: pending.attempts,
            reason: error instanceof Error ? error.name || "Error" : "storage_error",
          }, "error");
        }
      }
    }
    if (this.pendingPersistenceRetries.size) this.schedulePersistenceRetry();
  }

  async ingestNostrEvent(event: NostrEvent, metadata: MessageIngestionMetadata) {
    const diagnostic = eventContext(event, metadata);
    debugLog("sync", "ingestion_received", diagnostic);
    if (!this.isSessionCurrent()) {
      debugLog("sync", "stale_session_discarded", diagnostic, "warn");
      return { inserted: false, discarded: true, deferred: false };
    }
    const eventId = event?.id || (event as NostrEvent & { canonical?: CanonicalMessage }).canonical?.transportEventId;
    if (!eventId) return { inserted: false, discarded: false, deferred: false };
    rememberSeenOn(eventId, metadata.relayUrl);
    const cacheKey = scopedKey(this.accountPubkey, eventId);
    if (this.finalizedTransportIds.has(eventId)) {
      performanceCounters.duplicateEventsDropped++;
      return { inserted: false, discarded: false, deferred: false, known: true };
    }

    let message: CanonicalMessage | null | undefined = decryptedEventCache.get(cacheKey);
    // NIP-17 backdates wraps by up to two days, so every startup catch-up
    // re-receives recent messages. Skip decryption for ones already stored.
    if (message === undefined && (await this.storedTransportIds()).has(eventId)) {
      if (!this.isSessionCurrent()) return { inserted: false, discarded: true, deferred: false };
      this.finalizedTransportIds.add(eventId);
      performanceCounters.duplicateEventsDropped++;
      return { inserted: false, discarded: false, deferred: false, known: true };
    }
    if (message !== undefined) performanceCounters.decryptCacheHit++;
    try {
      if (message === undefined) {
        performanceCounters.decryptCacheMiss++;
        message = await dedupeRequest(`decrypt:${cacheKey}`, async () => {
          const persisted = await this.repository.getDecryptedEvent(this.accountPubkey, eventId);
          if (persisted) return persisted;
          eventCache.set(eventId, event);
          return this.decode(event, this.decodeContext);
        });
        if (!this.isSessionCurrent()) {
          debugLog("sync", "stale_session_discarded", diagnostic, "warn");
          return { inserted: false, discarded: true, deferred: false };
        }
        decryptedEventCache.set(cacheKey, message);
      }
    } catch (e) {
      debugLog("sync", "decode_null", {
        ...diagnostic,
        reason: e instanceof Error ? e.name || "Error" : "unknown_error"
      }, "warn");
      return { inserted: false, discarded: false, deferred: false };
    }
    if (!message) {
      debugLog("sync", "decode_null", diagnostic);
      // Not a valid wrap for this account; that will not change on refetch.
      if (this.isSessionCurrent()) this.finalizedTransportIds.add(eventId);
      return { inserted: false, discarded: false, deferred: false };
    }
    debugLog("sync", "decode_success", {
      ...diagnostic,
      logicalMessageId: message.id.slice(0, 12),
      sender: message.senderPubkey.slice(0, 12)
    });
    if (!this.isSessionCurrent()) {
      debugLog("sync", "stale_session_discarded", diagnostic, "warn");
      return { inserted: false, discarded: true, deferred: false };
    }
    const result = await this.ingestCanonicalMessage(message, metadata);
    if (result.discarded) {
      decryptedEventCache.delete(cacheKey);
      eventCache.delete(eventId);
      try {
        await this.repository.deleteDecryptedEvent(this.accountPubkey, eventId);
      } catch (error) {
        debugLog("storage", "rejected_decrypted_cache_cleanup_failed", {
          account: this.accountPubkey.slice(0, 12),
          eventId: eventId.slice(0, 12),
          reason: error instanceof Error ? error.name || "Error" : "storage_error",
        }, "warn");
      }
    }
    if (this.isSessionCurrent() && !("retryLater" in result && result.retryLater)) this.finalizeTransport(message, eventId);
    // Decoded and handled: the caller may drop any copy it was holding.
    return { ...result, known: true };
  }

  async ingestCanonicalMessage(message: CanonicalMessage, metadata: MessageIngestionMetadata) {
    // Enforce expiry and durable burn markers before UI mirroring, persistence or
    // duplicate/retry branches. Old Relay wraps must not resurrect destroyed text.
    if (isExpiredDisappearing(message.tags) || await this.repository.isBurnedMessage(this.accountPubkey, message)) {
      await this.clearDeferredBestEffort(message.id);
      return { inserted: false, discarded: true, deferred: false };
    }
    const logicalKey = message.rumorId || message.id;
    const logicalToken = `logical:${logicalKey}`;

    const pendingPersistence = this.pendingPersistenceRetries.get(logicalToken);
    if (pendingPersistence) {
      const existingFlight = this.logicalFlights.get(logicalToken);
      if (existingFlight) return existingFlight;
      const retryFlight = this.persistAuthorizedMessage(message, metadata, logicalToken, true)
        .finally(() => {
          if (this.logicalFlights.get(logicalToken) === retryFlight) this.logicalFlights.delete(logicalToken);
        });
      this.logicalFlights.set(logicalToken, retryFlight);
      return retryFlight;
    }

    if (this.discardedLogicalIds.has(logicalToken)) {
      await this.clearDeferredBestEffort(message.id);
      performanceCounters.duplicateEventsDropped++;
      return { inserted: false, discarded: true, deferred: false };
    }

    if (this.deliveredLogicalIds.has(logicalToken)) {
      performanceCounters.duplicateEventsDropped++;
      const result = await this.repository.enqueueMessage(this.accountPubkey, message);
      await this.clearDeferredBestEffort(message.id);
      return { inserted: result.inserted, discarded: false, deferred: false };
    }

    const existingFlight = this.logicalFlights.get(logicalToken);
    if (existingFlight) {
      performanceCounters.duplicateEventsDropped++;
      const settled = await existingFlight;
      if (settled.deferred || settled.discarded) return settled;
      const merged = await this.repository.enqueueMessage(this.accountPubkey, message);
      return { inserted: merged.inserted, discarded: false, deferred: false };
    }

    const flight = this.processCanonicalMessage(message, metadata, logicalToken)
      .finally(() => {
        if (this.logicalFlights.get(logicalToken) === flight) this.logicalFlights.delete(logicalToken);
      });
    this.logicalFlights.set(logicalToken, flight);
    return flight;
  }

  private async processCanonicalMessage(
    message: CanonicalMessage,
    metadata: MessageIngestionMetadata,
    logicalToken: string,
  ) {
    const diagnostic = {
      logicalMessageId: message.id.slice(0, 12),
      transportEventId: message.transportEventId?.slice(0, 12) || "unknown",
      sender: message.senderPubkey.slice(0, 12),
      account: this.accountPubkey.slice(0, 12),
      source: metadata.source,
      relayUrl: metadata.relayUrl || "local"
    };
    if (!this.isSessionCurrent()) {
      debugLog("sync", "stale_session_discarded", diagnostic, "warn");
      return { inserted: false, discarded: true, deferred: false };
    }

    const uiUpdate = this.onInserted ? (async () => {
      try {
        const delivered = await this.onInserted!(message, metadata);
        debugLog("sync", "on_message_invoked", diagnostic);
        return delivered;
      } catch (error) {
        // A handler failure is not proof that the message is unauthorized.
        // Keep it in the durable deferred queue so a later state repair can retry.
        debugLog("sync", "on_message_failed", {
          ...diagnostic,
          reason: error instanceof Error ? error.name || "Error" : "unknown_error"
        }, "warn");
        return "defer" as const;
      }
    })() : Promise.resolve(undefined);

    const delivery = normalizeDeliveryResult(await uiUpdate);

    if (delivery === "defer") {
      try {
        await this.repository.deferAuthorizationMessage(this.accountPubkey, message, metadata);
      } catch (error) {
        if (!(error instanceof Error && error.message === "deferred_queue_full")) throw error;
        // A full queue must not abort the catch-up: that kept history from ever
        // completing, so senders stayed unresolved and every launch refilled the
        // queue. Leave the wrap unfinalized; a later sync fetches it again.
        debugLog("sync", "authorization_deferred_overflow", diagnostic, "warn");
        return { inserted: false, discarded: false, deferred: false, retryLater: true };
      }
      this.finalizeTransport(message);
      debugLog("sync", "authorization_deferred", diagnostic, "info");
      return { inserted: false, discarded: false, deferred: true };
    }

    if (delivery === "discard") {
      this.discardedLogicalIds.add(logicalToken);
      this.pendingPersistenceRetries.delete(logicalToken);
      this.finalizeTransport(message);
      await this.clearDeferredBestEffort(message.id, diagnostic);
      try {
        await this.repository.advanceHighWatermark(this.accountPubkey, message.createdAt);
      } catch (error) {
        debugLog("storage", "storage_failed", {
          ...diagnostic,
          reason: error instanceof Error ? error.name || "Error" : "watermark_error"
        }, "warn");
      }
      return { inserted: false, discarded: true, deferred: false };
    }

    return this.persistAuthorizedMessage(message, metadata, logicalToken, true, diagnostic);
  }

  private async persistAuthorizedMessage(
    message: CanonicalMessage,
    metadata: MessageIngestionMetadata,
    logicalToken: string,
    queueOnFailure: boolean,
    diagnosticOverride?: Record<string, unknown>,
  ) {
    const diagnostic = diagnosticOverride || {
      logicalMessageId: message.id.slice(0, 12),
      transportEventId: message.transportEventId?.slice(0, 12) || "unknown",
      sender: message.senderPubkey.slice(0, 12),
      account: this.accountPubkey.slice(0, 12),
      source: metadata.source,
      relayUrl: metadata.relayUrl || "local",
    };
    if (isExpiredDisappearing(message.tags) || await this.repository.isBurnedMessage(this.accountPubkey, message)) {
      return { inserted: false, discarded: true, deferred: false };
    }
    let result: Awaited<ReturnType<SyncedMessageRepository["insertMessageIfAbsent"]>>;
    try {
      result = await this.repository.enqueueMessage(this.accountPubkey, message);
    } catch (error) {
      if (queueOnFailure) this.queuePersistenceRetry(logicalToken, message, metadata);
      debugLog("storage", "storage_failed", {
        ...diagnostic,
        retryQueued: queueOnFailure && this.pendingPersistenceRetries.has(logicalToken),
        reason: error instanceof Error ? error.name || "Error" : "storage_error",
      }, "error");
      throw error;
    }

    this.pendingPersistenceRetries.delete(logicalToken);
    this.deliveredLogicalIds.add(logicalToken);
    this.finalizeTransport(message);
    await this.clearDeferredBestEffort(message.id, diagnostic);
    debugLog("storage", result.inserted ? "storage_inserted" : "storage_duplicate", {
      ...diagnostic,
      inserted: result.inserted,
    }, result.inserted ? "info" : "debug");

    if (!this.isSessionCurrent()) {
      debugLog("sync", "stale_session_discarded", diagnostic, "warn");
      return { inserted: result.inserted, discarded: true, deferred: false };
    }
    if (result.inserted && !this.firstInsertMarked) {
      this.firstInsertMarked = true;
      startupMark("first_message_stored", { source: metadata.source });
    }
    if (this.onPersisted) {
      try {
        await this.onPersisted(message, metadata, result.inserted);
      } catch (error) {
        debugLog("sync", "post_persist_side_effect_failed", {
          ...diagnostic,
          reason: error instanceof Error ? error.name || "Error" : "unknown_error",
        }, "warn");
      }
    }
    return { inserted: result.inserted, discarded: false, deferred: false };
  }

  retryDeferredAuthorization() {
    if (this.retryDeferredFlight) return this.retryDeferredFlight;
    const run = (async () => {
      let finalized = 0;
      let afterId: string | undefined;
      // The account queue is capped at 500. Stable IDs let every sender get a
      // turn even when unresolved rows update their deferred timestamp.
      for (let page = 0; page < 10 && this.isSessionCurrent(); page++) {
      const records = await this.repository.listDeferredAuthorizationMessages(this.accountPubkey, afterId);
      for (const record of records) {
        if (!this.isSessionCurrent()) break;
        const message = record.message as CanonicalMessage;
        if (!message?.id || message.id !== record.id) {
          await this.repository.clearDeferredAuthorizationMessage(this.accountPubkey, record.id);
          continue;
        }
        const metadata = {
          source: record.metadata.source as MessageIngestionMetadata["source"],
          ...(record.metadata.relayUrl ? { relayUrl: record.metadata.relayUrl } : {}),
        } satisfies MessageIngestionMetadata;
        const result = await this.ingestCanonicalMessage(message, metadata);
        if (!result.deferred) finalized++;
      }
      if (records.length < 50) break;
      afterId = lastItem(records)?.id;
      }
      return finalized;
    })().finally(() => {
      if (this.retryDeferredFlight === run) this.retryDeferredFlight = null;
    });
    this.retryDeferredFlight = run;
    return run;
  }
}
