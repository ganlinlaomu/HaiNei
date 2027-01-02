import { afterEach, expect, it, vi } from "vitest";
import { controlDirectPush } from "@/services/androidPush";

afterEach(() => vi.unstubAllGlobals());

it("starts and stops Android push through the real Capacitor plugin proxy", async () => {
  const nativePromise = vi.fn(async () => undefined);
  vi.stubGlobal("androidBridge", {});
  vi.stubGlobal("Capacitor", {
    nativePromise,
    PluginHeaders: [{
      name: "HaiNeiPush",
      methods: [{ name: "start", rtype: "promise" }, { name: "stop", rtype: "promise" }],
    }],
  });
  const endpoint = "android:" + "a".repeat(64);
  const token = "t".repeat(43);

  await controlDirectPush(endpoint, token);
  await controlDirectPush(endpoint);

  expect(nativePromise.mock.calls).toEqual([
    ["HaiNeiPush", "start", { endpoint, token }],
    ["HaiNeiPush", "stop", { endpoint }],
  ]);
});
