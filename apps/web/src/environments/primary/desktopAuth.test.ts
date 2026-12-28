import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { readDesktopPrimaryBearerToken } from "./desktopAuth";

describe("desktop primary auth", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
  });

  it("observes a refreshed main-process token on the next request", async () => {
    const getLocalEnvironmentBearerToken = vi
      .fn<DesktopBridge["getLocalEnvironmentBearerToken"]>()
      .mockResolvedValueOnce("first-desktop-bearer-token")
      .mockResolvedValueOnce("second-desktop-bearer-token");
    window.desktopBridge = {
      getLocalEnvironmentBearerToken,
    } as unknown as DesktopBridge;

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("first-desktop-bearer-token");
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("second-desktop-bearer-token");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("does not require desktop auth in a browser", async () => {
    await expect(readDesktopPrimaryBearerToken()).resolves.toBeNull();
  });
});
