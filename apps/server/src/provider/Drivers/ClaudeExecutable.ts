// oxlint-disable effecttsgo/node-builtin-import -- resolves Windows launcher shims with win32 path rules and synchronous reads on any host OS
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Node 20.12+ cannot spawn Windows launcher scripts without a shell; the SDK cannot use these as executables. */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * npm: new packages provide bin/claude.exe; older ones need a JavaScript runtime for cli.js.
 * WinGet: Links\claude.cmd forwards to the package's native executable under ..\Packages.
 */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

/**
 * pnpm installs global packages under a content-hashed directory, so only its launcher
 * records where the package lives: a line `@"%~dp0\..\global\v11\<hash>\node_modules\...\claude.exe"  %*`.
 */
const PNPM_LAUNCHER_TARGET = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/m;
const CLAUDE_PACKAGE_EXECUTABLE_SUFFIX =
  "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
/**
 * pnpm's cmd-shim for a JS bin runs `"%~dp0\node.exe"`, bare `node`, or a pinned `"...\node.exe"`
 * against `"%~dp0\<target>" %*`. Only lowercase `.js`/`.mjs` pass the SDK's Node-script check;
 * anything else would be spawned as a native binary.
 */
const PNPM_NODE_LAUNCHER_TARGET =
  /^[ \t]*@?(?:"(?:[^"\r\n]*[\\/])?[nN][oO][dD][eE](?:\.[eE][xX][eE])?"|[nN][oO][dD][eE](?:\.[eE][xX][eE])?)[ \t]+"%~dp0\\([^"%\r\n]+\.m?js)"[ \t]+%\*[ \t]*\r?$/m;
/**
 * npm's cmd-shim for a package bin run by node ends `"%_prog%"  "%dp0%\\node_modules\\<pkg>\\<bin>.js" %*`.
 * Third-party wrappers around Claude Code install this way; the SDK runs such script entries through node.
 */
const NPM_NODE_LAUNCHER_TARGET = /"%_prog%"[ \t]+"%dp0%\\([^"%\r\n]+\.m?js)"[ \t]+%\*/;

function readLauncherTarget(shimPath: string): string | undefined {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const shimDirectory = NodePath.win32.dirname(shimPath);
  const pnpmTarget = PNPM_LAUNCHER_TARGET.exec(contents)?.[1];
  if (pnpmTarget !== undefined) {
    const executable = NodePath.win32.join(shimDirectory, pnpmTarget);
    return executable.toLowerCase().endsWith(CLAUDE_PACKAGE_EXECUTABLE_SUFFIX)
      ? executable
      : undefined;
  }
  const scriptTarget =
    PNPM_NODE_LAUNCHER_TARGET.exec(contents)?.[1] ?? NPM_NODE_LAUNCHER_TARGET.exec(contents)?.[1];
  return scriptTarget === undefined ? undefined : NodePath.win32.join(shimDirectory, scriptTarget);
}

export type ExecutableFileCheck = (filePath: string) => boolean;

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFile,
  },
);

/**
 * Resolves the optional native executable shipped by the Agent SDK. Electron
 * packages put optional dependencies in app.asar; the executable must instead
 * be launched from the matching unpacked location.
 */
export function resolvePackagedClaudeSdkNativeExecutable(
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return undefined;
  try {
    const resolved = NodeModule.createRequire(import.meta.url).resolve(
      "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    );
    return resolved.replace("\\app.asar\\", "\\app.asar.unpacked\\");
  } catch {
    return undefined;
  }
}

function isElectronNodeRuntime(environment: NodeJS.ProcessEnv): boolean {
  return process.versions.electron !== undefined || environment.ELECTRON_RUN_AS_NODE === "1";
}

/**
 * The SDK spawns the given path without a shell and without Windows PATH / PATHEXT resolution,
 * so a bare command name like `claude` fails with "native binary not found" and an npm
 * `claude.cmd` shim fails with `spawn EINVAL`. CLI probes avoid this via `resolveSpawnCommand`,
 * which can fall back to `shell: true`; the SDK offers no such escape hatch.
 */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      return binaryPath;
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    const isFile = yield* ClaudeExecutableFileCheck;
    const resolved =
      (yield* Effect.promise(async () => resolveExecutable(binaryPath, platform, environment))) ??
      binaryPath;
    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (!WINDOWS_SHIM_EXTENSIONS.has(extension)) {
      // Keep the normal configured/PATH-resolved executable first. In an
      // Electron package a bare command can be intentionally absent from PATH;
      // only then fall back to the SDK's unpacked native executable.
      if (extension === ".exe" || isFile(resolved) || !isElectronNodeRuntime(environment)) {
        return resolved;
      }
      return resolvePackagedClaudeSdkNativeExecutable(platform) ?? resolved;
    }

    const launcherTarget = readLauncherTarget(resolved);
    if (launcherTarget !== undefined && isFile(launcherTarget)) {
      return launcherTarget;
    }
    // Global npm keeps every package in one directory, so only a claude launcher may fall back to stock entries.
    if (NodePath.win32.basename(resolved).toLowerCase() === `claude${extension}`) {
      const shimDirectory = NodePath.win32.dirname(resolved);
      for (const entrySegments of PACKAGE_ENTRY_CANDIDATES) {
        const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
        if (isFile(candidate)) {
          return candidate;
        }
      }
    }

    yield* Effect.logWarning(
      "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
      { binaryPath, resolvedShimPath: resolved },
    );
    return isElectronNodeRuntime(environment)
      ? (resolvePackagedClaudeSdkNativeExecutable(platform) ?? binaryPath)
      : binaryPath;
  },
);

/**
 * Returns an effect reading the identity of the installed Claude program.
 * Updates repoint the installed link to a new version file, or on Windows swap
 * the file in place, so the identity covers both the real path and the file.
 */
export const claudeProgramReader = Effect.fn("claudeProgramReader")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Effect.Effect<string | undefined>> {
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  return Effect.promise(async () => {
    try {
      const resolved = await resolveExecutable(binaryPath, platform, environment);
      if (resolved === undefined) return undefined;
      const program = await NodeFS.promises.realpath(resolved);
      const { ino, size, mtimeMs } = await NodeFS.promises.stat(program);
      return [program, ino, size, mtimeMs].join("\0");
    } catch {
      return undefined;
    }
  });
});

/**
 * Reports whether an update replaced the program a live CLI process started
 * from. An unreadable program on either side reports no update.
 */
export const claudeProgramWasReplaced = (
  startedFrom: string | undefined,
  now: string | undefined,
): boolean => startedFrom !== undefined && now !== undefined && startedFrom !== now;
