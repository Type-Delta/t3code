import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The native compiler targets the actual host; this script has no Effect runtime.
const hostPlatform = process.platform;
// oxlint-disable-next-line t3code/no-global-process-runtime -- The native compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;

const { values } = NodeUtil.parseArgs({
  options: { output: { type: "string" }, arch: { type: "string", default: hostArch } },
});
const required = values.output !== undefined;

if (hostPlatform !== "darwin") {
  if (required) throw new Error("The macOS Keychain helper can only be built on macOS.");
} else {
  const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[
    values.arch
  ];
  if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
  const root = NodeURL.fileURLToPath(new URL("../../../native/macos-keychain/", import.meta.url));
  const source = NodePath.resolve(root, "main.c");
  const output =
    values.output ?? NodePath.resolve(root, "build", values.arch, "t3-mac-keychain-helper");
  const script = NodeURL.fileURLToPath(import.meta.url);
  const matchesArchitecture = (file) => {
    try {
      const output = NodeChildProcess.execFileSync("file", [file], { encoding: "utf8" });
      return targets.every((target) =>
        targets.length === 1
          ? output.includes(target === "x86_64" ? "x86_64" : "arm64")
          : output.includes("universal"),
      );
    } catch {
      return false;
    }
  };
  let current = false;
  try {
    current =
      NodeFS.statSync(output).mtimeMs >=
        Math.max(NodeFS.statSync(source).mtimeMs, NodeFS.statSync(script).mtimeMs) &&
      matchesArchitecture(output);
  } catch {}
  if (!current) {
    NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
    const temporary = `${output}.${process.pid}.tmp`;
    const slices = targets.map((target) => `${temporary}.${target}`);
    try {
      targets.forEach((target, index) =>
        NodeChildProcess.execFileSync(
          "xcrun",
          [
            "clang",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-target",
            `${target}-apple-macos11.0`,
            source,
            "-framework",
            "Security",
            "-framework",
            "CoreFoundation",
            "-o",
            slices[index],
          ],
          { stdio: "inherit" },
        ),
      );
      if (slices.length === 1) NodeFS.renameSync(slices[0], temporary);
      else
        NodeChildProcess.execFileSync(
          "xcrun",
          ["lipo", "-create", ...slices, "-output", temporary],
          {
            stdio: "inherit",
          },
        );
      NodeFS.renameSync(temporary, output);
      NodeFS.chmodSync(output, 0o755);
    } catch (cause) {
      if (required)
        throw new Error("Building the macOS Keychain helper requires Xcode Command Line Tools.", {
          cause,
        });
      console.warn("Skipping the macOS Keychain helper (requires Xcode Command Line Tools).");
    } finally {
      for (const file of [temporary, ...slices]) NodeFS.rmSync(file, { force: true });
    }
  }
}
