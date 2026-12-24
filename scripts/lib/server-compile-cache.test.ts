// oxlint-disable effecttsgo/node-builtin-import -- builds temp bundle layouts and spawns node to exercise the real compile cache
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";
import { cacheKey, seedPreparedCache } from "./server-compile-cache.ts";

it.each([
  { platform: "linux", hostArch: "x64", arch: 3, reason: "unexecutable target linux/arm64" },
  { platform: "darwin", hostArch: "arm64", arch: 3, reason: "untrusted bundle", untrusted: true },
])(
  "skips cache generation for $reason",
  async ({ platform, hostArch, arch, reason, untrusted }) => {
    const { spawnSync } = await import("node:child_process");
    const hook = NodeURL.fileURLToPath(
      new URL("../prepare-server-compile-cache.cjs", import.meta.url),
    );
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
       Object.defineProperty(process, "arch", { value: ${JSON.stringify(hostArch)} });
       require(${JSON.stringify(hook)})({ electronPlatformName: ${JSON.stringify(platform)}, arch: ${arch} }).catch(error => { console.error(error); process.exitCode = 1; });`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, T3CODE_DESKTOP_UNTRUSTED_BUNDLE: untrusted ? "true" : "" },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Skipping ${reason}`);
  },
);

// macOS runs on an ARM64 host to exercise the Rosetta build-host check.
it.each([
  {
    platform: "darwin",
    hostArch: "arm64",
    arch: 1,
    resources: "Fixture.app/Contents/Resources",
    executable: "Fixture.app/Contents/MacOS/Fixture",
  },
  {
    platform: "win32",
    hostArch: "x64",
    arch: 1,
    resources: "resources",
    executable: "Fixture.exe",
  },
  { platform: "linux", hostArch: "x64", arch: 1, resources: "resources", executable: "fixture" },
])("prepares $platform/$hostArch cache", async ({ platform, hostArch, arch, ...layout }) => {
  const { spawnSync } = await import("node:child_process");
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hook-cache-")),
  );
  try {
    const resources = NodePath.join(root, layout.resources);
    const archive = NodePath.join(resources, "app.asar");
    const dist = NodePath.join(archive, "apps/server/dist");
    const helper = NodePath.join(archive, "apps/desktop/dist-electron/serverCompileCache.cjs");
    NodeFS.mkdirSync(dist, { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(helper), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dist, "binCli-fixture.mjs"), "export const answer = 42;");
    NodeFS.writeFileSync(NodePath.join(dist, "server.mjs"), "export const answer = 43;");
    // Shared chunks can take the entry's name with a hash.
    NodeFS.writeFileSync(NodePath.join(dist, "server-fixture.mjs"), "export const answer = 44;");
    NodeFS.writeFileSync(
      helper,
      `module.exports = require(${JSON.stringify(NodeURL.fileURLToPath(new URL("./server-compile-cache.ts", import.meta.url)))});`,
    );
    const hook = NodeURL.fileURLToPath(
      new URL("../prepare-server-compile-cache.cjs", import.meta.url),
    );
    const executable = NodePath.join(root, layout.executable);
    const runtimeFiles = ["icudtl.dat", "snapshot_blob.bin", "v8_context_snapshot.bin"];
    if (platform === "win32") {
      NodeFS.writeFileSync(executable, "staged Electron");
      for (const file of runtimeFiles) NodeFS.writeFileSync(NodePath.join(root, file), file);
    }
    // Node stands in for the packaged engine.
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
      const childProcess = require("node:child_process");
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const path = require("node:path");
      const stagedExecutable = ${JSON.stringify(executable)};
      const spawn = childProcess.spawnSync;
      childProcess.spawnSync = (executable, args, options) => {
        if (process.platform === "win32") {
          assert.notEqual(executable, stagedExecutable);
          assert.equal(path.dirname(executable), options.env.T3CODE_HOME);
          assert.equal(fs.readFileSync(executable, "utf8"), "staged Electron");
          for (const file of ${JSON.stringify(runtimeFiles)}) {
            assert.equal(fs.readFileSync(path.join(path.dirname(executable), file), "utf8"), file);
          }
          process.on("exit", () => assert.equal(fs.existsSync(executable), false));
        } else {
          assert.equal(executable, stagedExecutable);
        }
        return spawn(process.execPath, args, options);
      };
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
      Object.defineProperty(process, "arch", { value: ${JSON.stringify(hostArch)} });
      require(${JSON.stringify(hook)})({
        appOutDir: ${JSON.stringify(root)}, electronPlatformName: ${JSON.stringify(platform)}, arch: ${arch},
        packager: { appInfo: { productFilename: "Fixture" }, executableName: "fixture" }
      }).catch(error => { console.error(error); process.exitCode = 1; });
    `,
      ],
      // The simulated Windows host reads its temp folder from TEMP.
      { encoding: "utf8", env: { ...process.env, TEMP: NodeOS.tmpdir() } },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(
      result.stdout.split("\n").flatMap((line) => {
        const timing = /^\[server-compile-cache\] \+\d+ms (.+)$/.exec(line);
        return timing ? [timing[1]] : [];
      }),
    ).toEqual([
      "Electron started",
      "Importing server CLI",
      "Importing server entry",
      "Writing cache",
      "Cache written",
    ]);
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(resources, "server-compile-cache/manifest.json"), "utf8"),
    );
    expect(
      manifest.entries.sort((a: { module: string }, b: { module: string }) =>
        a.module.localeCompare(b.module),
      ),
    ).toEqual([
      {
        module: "app.asar/apps/server/dist/binCli-fixture.mjs",
        file: expect.stringMatching(/^[a-f0-9]{8}$/),
      },
      {
        module: "app.asar/apps/server/dist/server.mjs",
        file: expect.stringMatching(/^[a-f0-9]{8}$/),
      },
    ]);
    expect(
      NodeFS.statSync(NodePath.join(resources, "server-compile-cache", manifest.entries[0].file))
        .size,
    ).toBeGreaterThan(0);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { hostArch: "arm64", code: "ETIMEDOUT", recovers: true, timeout: 180_000 },
  { hostArch: "arm64", code: "ENOENT", recovers: false, timeout: 180_000 },
  { hostArch: "x64", code: "ETIMEDOUT", recovers: false, timeout: 120_000 },
])("handles macOS x64 $code on $hostArch", async ({ hostArch, code, recovers, timeout }) => {
  const { spawnSync } = await import("node:child_process");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hook-cache-failure-"));
  try {
    const prepared = NodePath.join(root, "Fixture.app/Contents/Resources/server-compile-cache");
    const hook = NodeURL.fileURLToPath(
      new URL("../prepare-server-compile-cache.cjs", import.meta.url),
    );
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
        require("node:child_process").spawnSync = (_executable, _args, options) => {
          require("node:assert/strict").equal(options.timeout, ${timeout});
          require("node:fs").mkdirSync(${JSON.stringify(prepared)}, { recursive: true });
          return {
            status: null,
            stdout: "Unrelated output\\n[server-compile-cache] +25ms Importing server entry\\n",
            error: Object.assign(new Error(${JSON.stringify(code)}), { code: ${JSON.stringify(code)} })
          };
        };
        Object.defineProperty(process, "platform", { value: "darwin" });
        Object.defineProperty(process, "arch", { value: ${JSON.stringify(hostArch)} });
        require(${JSON.stringify(hook)})({
          appOutDir: ${JSON.stringify(root)}, electronPlatformName: "darwin", arch: 1,
          packager: { appInfo: { productFilename: "Fixture" } }
        }).catch(error => { console.error(error.message); process.exitCode = 1; });
        `,
      ],
      { encoding: "utf8", env: { ...process.env, T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "" } },
    );
    expect(result.status, result.stderr).toBe(recovers ? 0 : 1);
    expect(result.stdout).toContain("[server-compile-cache] +25ms Importing server entry");
    expect(result.stdout).not.toContain("Unrelated output");
    if (recovers) {
      expect(result.stderr).toContain("timed out under Rosetta");
      expect(NodeFS.existsSync(prepared)).toBe(false);
    } else {
      expect(result.stderr).toContain(`Server compile cache generation failed: Error: ${code}`);
    }
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
it("seeds relocated cache entries without allowing writes into shipped resources", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-prepared-test-")),
  );
  try {
    const prepared = NodePath.join(root, "resources", "server-compile-cache");
    const active = NodePath.join(root, "user", "different-uid-tag");
    NodeFS.mkdirSync(prepared, { recursive: true });
    NodeFS.mkdirSync(active, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(prepared, "12345678"), "prepared bytes");
    const manifest = {
      format: 1,
      runtime: "matching",
      entries: [{ module: "app.asar/apps/server/dist/chunk.mjs", file: "12345678" }],
    };
    NodeFS.writeFileSync(NodePath.join(prepared, "manifest.json"), JSON.stringify(manifest));
    expect(seedPreparedCache(prepared, active, "wrong-engine")).toBe(false);
    expect(seedPreparedCache(prepared, active, "matching")).toBe(true);
    const key = cacheKey(active, NodePath.join(root, "resources", manifest.entries[0]!.module));
    expect(NodeFS.readFileSync(NodePath.join(active, key), "utf8")).toBe("prepared bytes");
    // Node persists by replacing the directory entry, never by overwriting the linked inode.
    NodeFS.rmSync(NodePath.join(active, key));
    NodeFS.writeFileSync(NodePath.join(active, key), "runtime replacement");
    expect(NodeFS.readFileSync(NodePath.join(prepared, "12345678"), "utf8")).toBe("prepared bytes");
    expect(seedPreparedCache(prepared, active, "matching")).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(active, key), "utf8")).toBe("runtime replacement");
    const missing = { module: "app.asar/apps/server/dist/missing.mjs", file: "87654321" };
    for (const entries of [
      [...manifest.entries, missing],
      [missing, ...manifest.entries],
    ]) {
      NodeFS.writeFileSync(
        NodePath.join(prepared, "manifest.json"),
        JSON.stringify({ ...manifest, entries }),
      );
      expect(seedPreparedCache(prepared, active, "matching")).toBe(false);
    }
    NodeFS.writeFileSync(NodePath.join(prepared, "manifest.json"), "corrupt");
    expect(seedPreparedCache(prepared, active, "matching")).toBe(false);
    expect(seedPreparedCache(NodePath.join(root, "missing"), active, "matching")).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["app"])(
  "generates %s.asar cache with the consumer engine and falls back after damage",
  async (archive) => {
    const { spawnSync } = await import("node:child_process");
    const helper = new URL("./server-compile-cache.ts", import.meta.url).href;
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cache-engine-")),
    );
    const run = (code: string) => {
      const env = {
        ...process.env,
        NODE_DEBUG_NATIVE: "COMPILE_CACHE",
        NODE_COMPILE_CACHE: undefined,
        NODE_DISABLE_COMPILE_CACHE: undefined,
      };
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        env,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stderr;
    };
    try {
      const producer = NodePath.join(root, "producer", "resources");
      const consumer = NodePath.join(root, "relocated", "resources");
      const relative = `${archive}.asar/apps/server/dist/binCli-fixture.mjs`;
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(producer, relative)), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(producer, relative),
        "export const answer = 42; export const loadServer = () => import('./server.mjs');",
      );
      NodeFS.writeFileSync(
        NodePath.join(producer, `${archive}.asar/apps/server/dist/server.mjs`),
        "export const answer = 43;",
      );
      run(
        `import {generatePreparedServerCache} from ${JSON.stringify(helper)}; await generatePreparedServerCache(${JSON.stringify(producer)});`,
      );
      NodeFS.cpSync(producer, consumer, { recursive: true });
      const consume = (home: string, appImage = false) =>
        run(
          `if (${appImage}) process.env.APPIMAGE = "fixture"; import {enablePreparedServerCache} from ${JSON.stringify(helper)}; import {pathToFileURL} from 'node:url'; if(!enablePreparedServerCache(${JSON.stringify(NodePath.join(consumer, relative))},${JSON.stringify(NodePath.join(root, home))})) throw Error('cache disabled'); const m = await import(pathToFileURL(${JSON.stringify(NodePath.join(consumer, relative))}).href); if(m.answer!==42 || (await m.loadServer()).answer!==43) throw Error('source fallback failed');`,
        );
      const prepared = NodePath.join(consumer, "server-compile-cache");
      NodeFS.chmodSync(prepared, 0o555);
      try {
        const first = consume("first-user");
        expect(first).toMatch(/binCli-fixture\.mjs was accepted/);
        expect(first).toMatch(/server\.mjs was accepted/);

        const server = NodePath.join(root, "first-user", "server");
        const install = NodePath.join(server, NodeFS.readdirSync(server)[0]!);
        const active = NodePath.join(install, NodeFS.readdirSync(install)[0]!);
        const stale = NodePath.join(install, "v22.0.0-x64-12345678-501");
        const recent = NodePath.join(install, "v24.0.0-x64-12345678");
        const outside = NodePath.join(root, "outside", NodePath.basename(stale));
        for (const path of [stale, recent, outside]) NodeFS.mkdirSync(path, { recursive: true });
        NodeFS.symlinkSync(
          NodePath.dirname(outside),
          NodePath.join(server, "deadbeef"),
          "junction",
        );
        for (const path of [active, stale, outside]) NodeFS.utimesSync(path, 1, 1);
        expect(consume("first-user")).toContain("was accepted");
        expect(NodeFS.statSync(active).mtimeMs).toBeGreaterThan(1_000);
        expect(NodeFS.existsSync(stale)).toBe(false);
        expect(NodeFS.existsSync(recent)).toBe(true);
        expect(NodeFS.existsSync(outside)).toBe(true);

        expect(consume("appimage-user", true)).toContain("was accepted");
        expect(NodeFS.readdirSync(NodePath.join(root, "appimage-user", "server"))).toEqual([]);
      } finally {
        NodeFS.chmodSync(prepared, 0o755);
      }
      for (const file of NodeFS.readdirSync(prepared).filter((file) => file !== "manifest.json")) {
        NodeFS.writeFileSync(NodePath.join(prepared, file), "broken");
      }
      expect(consume("second-user")).toContain("was not initialized");
      for (const file of NodeFS.readdirSync(prepared).filter((file) => file !== "manifest.json")) {
        expect(NodeFS.readFileSync(NodePath.join(prepared, file), "utf8")).toBe("broken");
      }
      NodeFS.rmSync(prepared, { recursive: true });
      expect(consume("third-user")).toContain("was not initialized");

      NodeFS.writeFileSync(
        NodePath.join(producer, `${archive}.asar/apps/server/dist/binCli-stale.mjs`),
        "export const answer = 41;",
      );
      const stale = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {generatePreparedServerCache} from ${JSON.stringify(helper)}; await generatePreparedServerCache(${JSON.stringify(producer)});`,
        ],
        { encoding: "utf8" },
      );
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain("Ambiguous bundled CLI entry");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
