import { assert, it, describe } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as Sidecars from "../checkpointing/SidecarCheckpointRepository.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (rootDir: string, calls: string[]) =>
    VcsDriverRegistry.layer.pipe(
      Layer.provide(
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            return VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.gen(function* () {
                  const command = normalizeGitArgs(input.args).join(" ");
                  calls.push(command);
                  let repoDir: string | null = input.cwd;
                  while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                    repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
                  }
                  if (repoDir === null) {
                    return {
                      ...processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(128),
                      stderr: "fatal: not a git repository",
                    };
                  }
                  if (command === DETECT_COMMAND) {
                    return processOutput(
                      `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                    );
                  }
                  return processOutput("");
                }).pipe(Effect.orDie),
            });
          }),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect("detects again when a cached repository is removed from disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      yield* fs.makeDirectory(path.join(repoDir, ".git"));
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal((yield* registry.detect({ cwd: repoDir }))?.repository.rootPath, repoDir);

        yield* fs.remove(path.join(repoDir, ".git"), { recursive: true });

        assert.equal(yield* registry.detect({ cwd: repoDir }), null);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 1);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("detects again when git init creates a repository inside a cached one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      yield* fs.makeDirectory(path.join(parentDir, ".git"));
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        for (const [repoRel, cwdRel] of [
          ["project", "project"],
          ["..cache", path.join("..cache", "sub")],
        ] as const) {
          const nestedRepoDir = path.join(parentDir, repoRel);
          const cwd = path.join(parentDir, cwdRel);
          yield* fs.makeDirectory(cwd, { recursive: true });

          assert.equal((yield* registry.detect({ cwd }))?.repository.rootPath, parentDir);

          yield* fs.makeDirectory(path.join(nestedRepoDir, ".git"));

          assert.equal((yield* registry.detect({ cwd }))?.repository.rootPath, nestedRepoDir);
        }
      }).pipe(Effect.provide(makeDiskBackedLayer(parentDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reuses a negative lookup until a repository is created in an ancestor", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const cwd = path.join(repoDir, "nested", "work");
      yield* fs.makeDirectory(cwd, { recursive: true });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        assert.equal(yield* registry.detect({ cwd }), null);
        assert.equal(yield* registry.detect({ cwd }), null);
        assert.equal(yield* checkpointStore.isGitRepository(cwd), false);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 0);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        const [preparation, foreground] = yield* Effect.all(
          [
            registry
              .detect({ cwd })
              .pipe(Effect.provideService(VcsProcess.CheckpointPreparation, true)),
            registry.detect({ cwd, requestedKind: "git" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(preparation?.repository.rootPath, repoDir);
        assert.equal(foreground?.repository.rootPath, repoDir);
        assert.equal((yield* registry.resolve({ cwd })).repository.rootPath, repoDir);
        // The first lookup found no `.git` and never spawned Git; checkpoint preparation skips the cache.
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 2);
      }).pipe(
        Effect.provide(
          Layer.effect(CheckpointStore.CheckpointStore, CheckpointStore.make).pipe(
            Layer.provide(Layer.mock(Sidecars.SidecarCheckpointRepository)({})),
            Layer.provideMerge(makeDiskBackedLayer(repoDir, calls)),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("ignores Git repository bindings the server inherited", () => {
    const hostEnv = process.env;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-env-" }),
      );
      const decoy = path.join(root, "decoy");
      const project = path.join(root, "project");
      const other = path.join(root, "other");
      yield* fs.makeDirectory(decoy);
      yield* fs.makeDirectory(project);
      yield* fs.makeDirectory(other);
      yield* fs.writeFileString(path.join(decoy, "decoy.txt"), "decoy\n");
      yield* fs.writeFileString(path.join(project, "project.txt"), "project\n");

      yield* Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        for (const cwd of [decoy, project, other]) {
          yield* vcsProcess.run({
            operation: "test.init",
            command: "git",
            cwd,
            args: ["-C", cwd, "init"],
          });
        }
        const bindings = { GIT_DIR: path.join(decoy, ".git"), GIT_WORK_TREE: decoy };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const previous = {
              GIT_DIR: hostEnv.GIT_DIR,
              GIT_WORK_TREE: hostEnv.GIT_WORK_TREE,
            };
            Object.assign(hostEnv, bindings);
            return previous;
          }),
          (previous) =>
            Effect.sync(() => {
              for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete hostEnv[key];
                else hostEnv[key] = value;
              }
            }),
        );

        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const handle = yield* registry.resolve({ cwd: project });
        assert.equal(handle.repository.rootPath, project);
        const files = yield* handle.driver.listWorkspaceFiles(project);
        assert.deepEqual(files.paths, ["project.txt"]);
        // An operation's own binding still applies.
        const own = yield* handle.driver.execute({
          operation: "test.ownBinding",
          cwd: project,
          args: ["rev-parse", "--absolute-git-dir"],
          env: { GIT_DIR: path.join(other, ".git") },
        });
        assert.equal(own.stdout.trim(), path.join(other, ".git"));
      }).pipe(
        Effect.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  });

  const makeFailingLayer = (detectOutput: VcsProcess.VcsProcessOutput) =>
    Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make).pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            realPath: (path) => Effect.succeed(path),
          }),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            normalizeGitArgs(input.args).join(" ") === DETECT_COMMAND
              ? Effect.succeed(detectOutput)
              : Effect.fail(
                  new VcsProcessExitError({
                    operation: input.operation,
                    command: "git",
                    cwd: input.cwd,
                    exitCode: 128,
                    detail: "fatal: bad config line 1 in file .git/config",
                  }),
                ),
        }),
      ),
    );

  it.effect("reads only a failed work-tree probe as no repository", () =>
    Effect.gen(function* () {
      const probeFailure = yield* VcsDriverRegistry.VcsDriverRegistry.pipe(
        Effect.flatMap((registry) => registry.detect({ cwd: "/repo" })),
        Effect.provide(
          makeFailingLayer({
            ...processOutput(""),
            exitCode: ChildProcessSpawner.ExitCode(128),
            stderr: "fatal: bad config line 1 in file .git/config",
          }),
        ),
      );
      assert.equal(probeFailure, null);

      // A newline in the root path makes detection ask for it again, and main surfaced that failure.
      const fallbackFailure = yield* VcsDriverRegistry.VcsDriverRegistry.pipe(
        Effect.flatMap((registry) => registry.detect({ cwd: "/repo" })),
        Effect.provide(makeFailingLayer(processOutput("true\n/re\npo\n.git\n"))),
        Effect.flip,
      );
      assert.equal(fallbackFailure._tag, "VcsProcessExitError");
    }),
  );
});
