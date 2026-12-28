// oxlint-disable t3code/no-mock-soup-in-tests -- The electron module only loads inside Electron; these tests stub its native surface.
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import * as IpcChannels from "./ipc/channels.ts";

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock("@clerk/electron/preload", () => ({ exposeClerkBridge: vi.fn() }));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke },
  webFrame: {},
  webUtils: {},
}));

describe("desktop preload", () => {
  it("forwards the selected environment when requesting its bearer token", async () => {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    await import("./preload.ts");
    const bridge = electron.exposeInMainWorld.mock.calls.find(
      ([name]) => name === "desktopBridge",
    )?.[1] as DesktopBridge | undefined;
    expect(bridge).toBeDefined();

    await bridge!.getLocalEnvironmentBearerToken({ environmentId: "wsl:Ubuntu" });
    await bridge!.flushLocalStorage?.();
    await bridge!.getSharedRuntimeState?.();
    await bridge!.joinSharedRuntime?.("password");
    await bridge!.leaveSharedRuntime?.();

    expect(electron.invoke).toHaveBeenCalledWith(
      IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
      { environmentId: "wsl:Ubuntu" },
    );
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.FLUSH_LOCAL_STORAGE_CHANNEL);
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.GET_SHARED_RUNTIME_STATE_CHANNEL);
    expect(electron.invoke).toHaveBeenCalledWith(
      IpcChannels.JOIN_SHARED_RUNTIME_CHANNEL,
      "password",
    );
    expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.LEAVE_SHARED_RUNTIME_CHANNEL);
  });
});
