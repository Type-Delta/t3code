import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The native compiler targets the actual host; this script has no Effect runtime.
const hostPlatform = process.platform;
const script = NodeURL.fileURLToPath(new URL("./build-mac-keychain-helper.mjs", import.meta.url));

describe("macOS Keychain helper build", () => {
  it("skips optional development builds off macOS", () => {
    if (hostPlatform === "darwin") return;
    const result = NodeChildProcess.spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it.skipIf(hostPlatform !== "darwin")("builds the requested native helper", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-keychain-test-"));
    try {
      const output = NodePath.join(directory, "mac-keychain-helper", "t3-mac-keychain-helper");
      NodeChildProcess.execFileSync(process.execPath, [
        script,
        "--arch",
        // oxlint-disable-next-line t3code/no-global-process-runtime -- The native compiler targets the actual host.
        process.arch,
        "--output",
        output,
      ]);
      expect(NodeFS.statSync(output).mode & 0o111).not.toBe(0);
      expect(NodeChildProcess.spawnSync(output, ["invalid"]).status).toBe(4);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
