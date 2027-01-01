import { expect, it, vi } from "vitest";
import { DEFAULT_RELAY_URLS, setSystemRelayEnabled, signalingRelayConfig, ACTIVE_RELAY_CONFIGS_KEY } from "@/services/connectionSettings";
import { deviceStorage } from "@/services/deviceStorage";
import { dmReceiveRelays, dmSendRelays } from "@/services/dmRelays";
import { getRelaysFromStorage, reconnectRelay, restoreRelayConnections, warmRelays } from "@/nostr/relays";

it("blocks disabled bootstrap relays even on explicit reconnect, stale mirrors and signaling fallback", () => {
  const [a, b] = DEFAULT_RELAY_URLS;
  const socket = vi.fn();
  vi.stubGlobal("WebSocket", socket);
  try {
    setSystemRelayEnabled(a, false);
    expect(dmReceiveRelays()).toEqual([b]);
    expect(dmSendRelays()).toEqual([b]);
    expect(signalingRelayConfig()).toEqual({ urls: [b], redundancy: 1 });
    setSystemRelayEnabled(b, false);
    expect(getRelaysFromStorage()).toEqual([]);
    expect(signalingRelayConfig).toThrow("启用");
    const custom = "wss://custom.example";
    deviceStorage.setItem(ACTIVE_RELAY_CONFIGS_KEY, JSON.stringify([a, b, custom].map(url => ({
      url, enabled: true, read: true, write: true
    }))));
    expect(signalingRelayConfig().urls).toEqual([custom]);
    expect(dmSendRelays()).toEqual([custom]);
    warmRelays([a, b]);
    reconnectRelay(a + "/");
    restoreRelayConnections([a, b]);
    expect(socket).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    setSystemRelayEnabled(a, true);
    setSystemRelayEnabled(b, true);
    deviceStorage.removeItem(ACTIVE_RELAY_CONFIGS_KEY);
  }
});
