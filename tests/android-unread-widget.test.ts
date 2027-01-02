import { afterEach, expect, it, vi } from "vitest";
import { accountScopeForBadge, syncAppBadge, syncAppBadgeScope, type BadgeNavigator } from "@/utils/appBadge";

afterEach(() => vi.unstubAllGlobals());

it("reports scoped unread counts to Android, preserving the count on lock and clearing it on logout", async () => {
  const sync = vi.fn(async () => undefined);
  vi.stubGlobal("window", { Capacitor: { Plugins: { HaiNeiUnread: { sync } } } });
  const browser = { setAppBadge: vi.fn(), clearAppBadge: vi.fn() } as unknown as BadgeNavigator;
  const account = "a".repeat(64);
  const scope = await accountScopeForBadge(account);

  await syncAppBadge(4, browser, account);
  await syncAppBadgeScope(account, browser);
  await syncAppBadge(1, browser, account);
  await syncAppBadge(0, browser, "");

  expect(sync.mock.calls).toEqual([
    [{ scope, count: 4 }],
    [{ scope }],
    [{ scope, count: 1 }],
    [{ scope: "", count: 0 }],
  ]);
  expect(browser.setAppBadge).not.toHaveBeenCalled();
  expect(browser.clearAppBadge).not.toHaveBeenCalled();
});

it("drops a pending native unread update from a previous account", async () => {
  const sync = vi.fn(async () => undefined);
  vi.stubGlobal("window", { Capacitor: { Plugins: { HaiNeiUnread: { sync } } } });
  const browser = {} as BadgeNavigator;
  await Promise.all([syncAppBadge(9, browser, "a".repeat(64)), syncAppBadge(0, browser, "")]);
  expect(sync.mock.calls).toEqual([[{ scope: "", count: 0 }]]);
});
