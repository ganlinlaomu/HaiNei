import { getRelaysFromStorage } from "@/nostr/relays";
import { DEFAULT_RELAY_URLS, isRelayDisabled, normalizeRelayUrl } from "@/services/connectionSettings";

// Use the enabled bootstrap relays plus this account’s own routes.
function uniqueRelays(values: readonly string[]) {
  return [...new Set(values.map(normalizeRelayUrl).filter(url => url && !isRelayDisabled(url)))];
}

/** Where every gift wrap (messages, reactions, receipts, controls) is published. */
export function dmSendRelays() {
  return uniqueRelays([...DEFAULT_RELAY_URLS, ...getRelaysFromStorage("write")]);
}

/** Where this account's gift wraps are subscribed and caught up from. */
export function dmReceiveRelays() {
  return uniqueRelays([...DEFAULT_RELAY_URLS, ...getRelaysFromStorage("read")]);
}
