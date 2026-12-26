import { describe, expect, it } from "vite-plus/test";

import { backendServeArguments } from "./gateway.ts";

describe("gateway backend arguments", () => {
  it("starts attached backends in desktop mode", () => {
    expect(backendServeArguments(3801)).toEqual([
      "--mode",
      "desktop",
      "--host",
      "127.0.0.1",
      "--port",
      "3801",
    ]);
  });
});
