// oxlint-disable effecttsgo/node-builtin-import -- Drives real Node APIs in the test fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsProcessExitError, type VcsError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import { describe, expect } from "vite-plus/test";

import * as Base64Url from "effect/encoding/Base64Url";
import { parseTurnDiffFilesFromNumstat } from "./Diffs.ts";
import * as CheckpointRepositoryIdentity from "./CheckpointRepositoryIdentity.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import * as SidecarCheckpointRepository from "./SidecarCheckpointRepository.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

function checkpointRefForThreadTurn(threadId: ThreadId, turnCount: number): CheckpointRef {
  return CheckpointRef.make(`refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turnCount}`);
}

const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-checkpoint-store-test-",
});
const layerVcsProcessTest = VcsProcess.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerVcsDriverTest = VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcessTest));
const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provideMerge(layerVcsDriverTest),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerSidecarTest = SidecarCheckpointRepository.layer.pipe(
  Layer.provideMerge(layerVcsProcessTest),
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(NodeServices.layer),
);
const layerTest = layerCheckpointStoreTest.pipe(
  Layer.provideMerge(layerVcsProcessTest),
  Layer.provideMerge(layerVcsDriverTest),
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(
    CheckpointRepositoryIdentity.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  Layer.provideMerge(layerSidecarTest),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeTmpDir(
  prefix = "checkpoint-store-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function writeTextFile(
  filePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, contents);
  });
}

function git(
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly committedAt?: string; readonly allowNonZeroExit?: boolean } = {},
): Effect.Effect<string, VcsError, VcsProcess.VcsProcess> {
  return Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const result = yield* vcsProcess.run({
      operation: "CheckpointStore.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
      ...(options.committedAt === undefined
        ? {}
        : { env: { ...process.env, GIT_COMMITTER_DATE: options.committedAt } }),
      ...(options.allowNonZeroExit === undefined
        ? {}
        : { allowNonZeroExit: options.allowNonZeroExit }),
    });
    return result.stdout.trim();
  });
}

function initRepoWithCommit(
  cwd: string,
): Effect.Effect<
  void,
  VcsError | PlatformError.PlatformError,
  VcsProcess.VcsProcess | FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* writeTextFile(NodePath.join(cwd, "README.md"), "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });
}

const makeSidecarRef = Effect.fn("CheckpointStore.test.makeSidecarRef")(function* (
  cwd: string,
  snapshotId: string,
) {
  const identityResolver = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
  return SidecarCheckpointRepository.sidecarCheckpointRef(
    yield* identityResolver.resolve(cwd),
    snapshotId,
  );
});

function buildLargeText(lineCount = 5_000): string {
  return Array.from({ length: lineCount }, (_, index) => `line ${String(index).padStart(5, "0")}`)
    .join("\n")
    .concat("\n");
}

it.layer(layerTest)("CheckpointStore.layer", (it) => {
  it.effect("detects a nested workspace without its own .git entry", () =>
    Effect.gen(function* () {
      const tmp = yield* makeTmpDir();
      yield* initRepoWithCommit(tmp);
      const fileSystem = yield* FileSystem.FileSystem;
      const nested = NodePath.join(tmp, "packages", "nested");
      yield* fileSystem.makeDirectory(nested, { recursive: true });
      const checkpointStore = yield* CheckpointStore.CheckpointStore;
      expect(yield* checkpointStore.isGitRepository(nested)).toBe(true);
    }),
  );
  it.effect("fails for a repository Git cannot read, which detection shows as none", () =>
    Effect.gen(function* () {
      const tmp = yield* makeTmpDir();
      yield* writeTextFile(NodePath.join(tmp, ".git"), "not a gitfile");
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const checkpointStore = yield* CheckpointStore.CheckpointStore;
      expect(yield* registry.detect({ cwd: tmp })).toBeNull();
      const error = yield* Effect.flip(checkpointStore.isGitRepository(tmp));
      expect(error._tag).toBe("VcsProcessExitError");
    }),
  );
  describe("diffCheckpoints", () => {
    it.effect("falls back from a missing sidecar locator to HEAD", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-head-fallback-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const missingFrom = yield* makeSidecarRef(tmp, "missing-from");
        const toCheckpointRef = yield* makeSidecarRef(tmp, "captured-to");

        yield* writeTextFile(NodePath.join(tmp, "README.md"), "changed after HEAD\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef: missingFrom,
          toCheckpointRef,
          fallbackFromToHead: true,
          ignoreWhitespace: false,
        });

        expect(diff).toContain("README.md");
        expect(diff).toContain("+changed after HEAD");
        const numstat = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef: missingFrom,
          toCheckpointRef,
          fallbackFromToHead: true,
          ignoreWhitespace: false,
          format: "numstat",
        });
        expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
          { path: "README.md", additions: 1, deletions: 1 },
        ]);
      }),
    );

    it.effect.each(["legacy", "sidecar"] as const)(
      "returns full oversized $0 checkpoint diffs and honors an explicit output cap",
      (storage) =>
        Effect.gen(function* () {
          const tmp = yield* makeTmpDir();
          yield* initRepoWithCommit(tmp);
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          const threadId = ThreadId.make("thread-checkpoint-store");
          const fromCheckpointRef =
            storage === "sidecar"
              ? yield* makeSidecarRef(tmp, "cap-from")
              : checkpointRefForThreadTurn(threadId, 0);
          const toCheckpointRef =
            storage === "sidecar"
              ? yield* makeSidecarRef(tmp, "cap-to")
              : checkpointRefForThreadTurn(threadId, 1);

          yield* checkpointStore.captureCheckpoint({
            cwd: tmp,
            checkpointRef: fromCheckpointRef,
          });
          yield* writeTextFile(NodePath.join(tmp, "README.md"), buildLargeText());
          yield* checkpointStore.captureCheckpoint({
            cwd: tmp,
            checkpointRef: toCheckpointRef,
          });

          const diff = yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef,
            ignoreWhitespace: true,
          });

          expect(diff).toContain("diff --git");
          expect(diff).not.toContain("[truncated]");
          expect(diff).toContain("+line 04999");
          const limited = yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef,
            ignoreWhitespace: true,
            maxOutputBytes: 1024,
          });
          expect(Buffer.byteLength(limited)).toBeLessThanOrEqual(1024);
          expect(limited).not.toContain("+line 04999");
          const incompleteSummary = yield* Effect.flip(
            checkpointStore.diffCheckpoints({
              cwd: tmp,
              fromCheckpointRef,
              toCheckpointRef,
              ignoreWhitespace: true,
              format: "numstat",
              maxOutputBytes: 1,
            }),
          );
          expect(incompleteSummary._tag).toBe("VcsProcessOutputLimitError");
        }),
    );

    it.effect("keeps the patch format clients parse when the repository changes it", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        yield* git(tmp, ["config", "diff.noprefix", "true"]);
        yield* git(tmp, ["config", "diff.suppressBlankEmpty", "true"]);
        yield* git(tmp, ["config", "diff.submodule", "log"]);
        const sub = NodePath.join(tmp, "sub");
        yield* git(tmp, ["init", "sub"]);
        yield* initRepoWithCommit(sub);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-noprefix");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* writeTextFile(NodePath.join(tmp, "README.md"), "# test\n\nbefore\n");
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "# test\n\nafter\n");
        yield* git(sub, ["commit", "--allow-empty", "-m", "moved"]);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });

        expect(diff).toContain("diff --git a/README.md b/README.md");
        expect(diff).toContain(" # test\n \n-before\n+after\n");
        expect(diff).toContain("diff --git a/sub b/sub");
        expect(diff).toContain("+Subproject commit ");
      }),
    );

    it.effect("can hide indentation churn when changes wrap existing lines", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-whitespace");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        const componentPath = NodePath.join(tmp, "Component.tsx");
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      <h1>Title</h1>",
            "      <p>Body</p>",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      {isReady ? (",
            "        <div>",
            "          <h1>Title</h1>",
            "          <p>Body</p>",
            "        </div>",
            "      ) : null}",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const normalDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });
        const whitespaceIgnoredDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
        });

        expect(normalDiff).toContain("diff --git");
        expect(normalDiff).toContain("-      <h1>Title</h1>");
        expect(normalDiff).toContain("+          <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).toContain("diff --git");
        expect(whitespaceIgnoredDiff).toContain("+      {isReady ? (");
        expect(whitespaceIgnoredDiff).toContain("+        <div>");
        expect(whitespaceIgnoredDiff).not.toContain("-      <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).not.toContain("+          <h1>Title</h1>");

        for (const ignoreWhitespace of [false, true]) {
          const numstat = yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef,
            ignoreWhitespace,
            format: "numstat",
          });
          expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
            {
              path: "Component.tsx",
              additions: ignoreWhitespace ? 4 : 6,
              deletions: ignoreWhitespace ? 0 : 2,
            },
          ]);
        }
      }),
    );
  });

  describe("checkpoint file summaries", () => {
    it.effect("preserves file paths and turn ranges without changing the user index", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        yield* git(tmp, ["config", "diff.renames", "copies"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-summary-paths");
        const baseline = checkpointRefForThreadTurn(threadId, 0);
        const firstTurn = checkpointRefForThreadTurn(threadId, 1);
        const secondTurn = checkpointRefForThreadTurn(threadId, 2);
        const copiedText = Array.from({ length: 20 }, (_, index) => `copy line ${index}\n`).join(
          "",
        );
        const platform = yield* HostProcess.Platform;
        const renamedPath = platform === "win32" ? "renamed café.txt" : "renamed\tcafé\nname.txt";
        const addedPath = platform === "win32" ? "new café.txt" : "new\tfile\n名.txt";
        for (const [path, contents] of Object.entries({
          "copy-source.txt": copiedText,
          "deleted.txt": "delete me\n",
          "rename-old.txt": "before\nkeep one\nkeep two\nkeep three\n",
          "binary.bin": "\0before",
        })) {
          yield* writeTextFile(NodePath.join(tmp, path), contents);
        }
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: baseline });

        yield* fileSystem.rename(
          NodePath.join(tmp, "rename-old.txt"),
          NodePath.join(tmp, renamedPath),
        );
        yield* fileSystem.remove(NodePath.join(tmp, "deleted.txt"));
        for (const [path, contents] of Object.entries({
          "copy-source.txt": `${copiedText}one more\n`,
          "copied.txt": copiedText,
          [renamedPath]: "after\nkeep one\nkeep two\nkeep three\n",
          "binary.bin": "\0after",
          "empty.txt": "",
          [addedPath]: "first\nsecond\n",
        })) {
          yield* writeTextFile(NodePath.join(tmp, path), contents);
        }
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: firstTurn });
        const userIndex = yield* fileSystem.readFile(NodePath.join(tmp, ".git/index"));
        const input = {
          cwd: tmp,
          fromCheckpointRef: baseline,
          toCheckpointRef: firstTurn,
          ignoreWhitespace: false,
          format: "numstat" as const,
        };
        const firstSummary = parseTurnDiffFilesFromNumstat(
          yield* checkpointStore.diffCheckpoints(input),
        );
        const expectedFiles = [
          { path: "binary.bin", additions: 0, deletions: 0 },
          { path: "copied.txt", previousPath: "copy-source.txt", additions: 0, deletions: 0 },
          { path: "copy-source.txt", additions: 1, deletions: 0 },
          { path: "deleted.txt", additions: 0, deletions: 1 },
          { path: "empty.txt", additions: 0, deletions: 0 },
          { path: addedPath, additions: 2, deletions: 0 },
          { path: renamedPath, previousPath: "rename-old.txt", additions: 1, deletions: 1 },
        ].toSorted((left, right) => left.path.localeCompare(right.path));
        expect(firstSummary).toEqual(expectedFiles);

        yield* fileSystem.remove(NodePath.join(tmp, "empty.txt"));
        yield* writeTextFile(NodePath.join(tmp, "copy-source.txt"), "replacement\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: secondTurn });
        const secondSummary = parseTurnDiffFilesFromNumstat(
          yield* checkpointStore.diffCheckpoints({
            ...input,
            fromCheckpointRef: firstTurn,
            toCheckpointRef: secondTurn,
          }),
        );
        expect(secondSummary).toEqual([
          { path: "copy-source.txt", additions: 1, deletions: 21 },
          { path: "empty.txt", additions: 0, deletions: 0 },
        ]);

        const inclusiveSummary = parseTurnDiffFilesFromNumstat(
          yield* checkpointStore.diffCheckpoints({ ...input, toCheckpointRef: secondTurn }),
        );
        expect(inclusiveSummary).toEqual(
          expectedFiles
            .filter((file) => file.path !== "empty.txt")
            .map((file) =>
              file.path === "copy-source.txt" ? { ...file, additions: 1, deletions: 20 } : file,
            ),
        );
        expect(
          yield* checkpointStore.diffCheckpoints({ ...input, toCheckpointRef: baseline }),
        ).toBe("");
        expect(yield* fileSystem.readFile(NodePath.join(tmp, ".git/index"))).toEqual(userIndex);
      }),
    );

    it.effect("uses HEAD for a missing baseline only when requested", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-summary-fallback");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "changed\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });
        const input = {
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
          format: "numstat" as const,
        };

        const error = yield* Effect.flip(checkpointStore.diffCheckpoints(input));
        expect(error._tag).toBe("VcsProcessExitError");
        const numstat = yield* checkpointStore.diffCheckpoints({
          ...input,
          fallbackFromToHead: true,
        });
        expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
          { path: "README.md", additions: 1, deletions: 1 },
        ]);
      }),
    );

    it.effect("does not count lines in a PDF whose first 8 KB has no NUL byte", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-summary-pdf");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: fromCheckpointRef });
        const header = "%PDF-1.4\n" + "1 0 obj << /Type /Catalog >> endobj\n".repeat(250);
        const body = new Uint8Array(4000).map((_, index) => (index % 40 === 39 ? 10 : index % 7));
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFile(
          NodePath.join(tmp, "summary.pdf"),
          new Uint8Array([...new TextEncoder().encode(header), ...body]),
        );
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });

        const numstat = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
          format: "numstat",
        });
        expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
          { path: "summary.pdf", additions: 0, deletions: 0 },
        ]);
      }),
    );
  });

  describe("listAuthoredPaths", () => {
    it.effect("leaves out paths that only a merged upstream changed", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-authored-paths");
        const refs = {
          cwd: tmp,
          fromCheckpointRef: checkpointRefForThreadTurn(threadId, 0),
          toCheckpointRef: checkpointRefForThreadTurn(threadId, 1),
        };
        const commitBeforeTurn = (file: string, contents: string) =>
          Effect.gen(function* () {
            yield* writeTextFile(NodePath.join(tmp, file), contents);
            yield* git(tmp, ["add", "."]);
            yield* git(tmp, ["commit", "-m", file], { committedAt: "2020-01-01T00:00:00Z" });
          });

        yield* git(tmp, ["checkout", "-b", "upstream"]);
        yield* commitBeforeTurn("upstream.txt", "upstream\n");
        yield* commitBeforeTurn("shared.txt", "upstream\n");
        yield* git(tmp, ["checkout", "-"]);
        yield* commitBeforeTurn("shared.txt", "ours\n");
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: refs.fromCheckpointRef,
        });

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: refs.toCheckpointRef });
        expect(yield* checkpointStore.listAuthoredPaths(refs)).toBeNull();

        yield* git(tmp, ["merge", "upstream", "--no-edit"], { allowNonZeroExit: true });
        yield* writeTextFile(NodePath.join(tmp, "shared.txt"), "upstream\n");
        yield* git(tmp, ["commit", "-am", "merge upstream"]);
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "# edited\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: refs.toCheckpointRef });

        const numstat = yield* checkpointStore.diffCheckpoints({
          ...refs,
          ignoreWhitespace: false,
          format: "numstat",
        });
        expect(parseTurnDiffFilesFromNumstat(numstat).map((file) => file.path)).toEqual([
          "README.md",
          "shared.txt",
          "upstream.txt",
        ]);
        expect(yield* checkpointStore.listAuthoredPaths(refs)).toEqual(
          new Set(["README.md", "shared.txt"]),
        );
      }),
    );

    it.effect.each(["legacy", "sidecar"] as const)(
      "leaves out fetched commits newer than the $0 checkpoint, keeping local ones",
      (storage) =>
        Effect.gen(function* () {
          const root = yield* makeTmpDir();
          const upstream = NodePath.join(root, "upstream");
          const primary = NodePath.join(root, "primary");
          const cwd = NodePath.join(root, "turn");
          yield* (yield* FileSystem.FileSystem).makeDirectory(upstream);
          yield* initRepoWithCommit(upstream);
          yield* git(root, ["clone", upstream, primary]);
          yield* git(primary, ["config", "user.email", "test@test.com"]);
          yield* git(primary, ["config", "user.name", "Test"]);
          yield* git(primary, ["worktree", "add", cwd, "-b", "turn"]);
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          const threadId = ThreadId.make("checkpoint-authored-paths-fetched");
          const refs = {
            cwd,
            fromCheckpointRef:
              storage === "sidecar"
                ? yield* makeSidecarRef(cwd, "fetch-from")
                : checkpointRefForThreadTurn(threadId, 0),
            toCheckpointRef:
              storage === "sidecar"
                ? yield* makeSidecarRef(cwd, "fetch-to")
                : checkpointRefForThreadTurn(threadId, 1),
          };
          yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: refs.fromCheckpointRef });

          const commitFile = (repo: string, file: string) =>
            Effect.gen(function* () {
              yield* writeTextFile(NodePath.join(repo, file), `${file}\n`);
              yield* git(repo, ["add", "."]);
              yield* git(repo, ["commit", "-m", file]);
            });

          yield* git(upstream, ["checkout", "-b", "release"]);
          yield* commitFile(upstream, "first.txt");
          yield* git(cwd, ["fetch", "origin"]);
          yield* commitFile(upstream, "second.txt");
          // The primary worktree's HEAD reflog is the only record that this commit was made here.
          yield* git(primary, ["checkout", "--detach"]);
          yield* commitFile(primary, "own.txt");
          yield* git(primary, ["push", "origin", "HEAD:refs/heads/pushed"]);
          yield* git(upstream, ["merge", "pushed", "--no-edit"]);

          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["merge", "--ff-only", "origin/release"]);
          yield* commitFile(cwd, "local.txt");
          // Pushing imported commits to another branch must not make them look local.
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/mirror"]);
          yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: refs.toCheckpointRef });

          expect(yield* checkpointStore.listAuthoredPaths(refs)).toEqual(
            new Set(["local.txt", "own.txt"]),
          );
        }),
    );

    it.effect.each(
      ["legacy", "sidecar", "mixed"].flatMap((storage) => [
        { storage, committed: "before the turn" },
        { storage, committed: "during the turn" },
      ]),
    )(
      "starts a turn that switched branches from the branch it landed on ($storage, committed $committed)",
      ({ committed, storage }) =>
        Effect.gen(function* () {
          const tmp = yield* makeTmpDir();
          yield* initRepoWithCommit(tmp);
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          const threadId = ThreadId.make("checkpoint-branch-switch");
          const refs = yield* Effect.forEach([0, 1, 2, 3], (turn) =>
            storage === "sidecar" || (storage === "mixed" && turn > 0)
              ? makeSidecarRef(tmp, `switch-${turn}`)
              : Effect.succeed(checkpointRefForThreadTurn(threadId, turn)),
          );
          const [first, second, third, afterCommit] = refs as [
            CheckpointRef,
            CheckpointRef,
            CheckpointRef,
            CheckpointRef,
          ];
          const capture = (checkpointRef: CheckpointRef, previousCheckpointRef?: CheckpointRef) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const before = yield* fs.readFile(NodePath.join(tmp, ".git/index"));
              yield* checkpointStore.captureCheckpoint({
                cwd: tmp,
                checkpointRef,
                ...(previousCheckpointRef === undefined ? {} : { previousCheckpointRef }),
              });
              expect(yield* fs.readFile(NodePath.join(tmp, ".git/index"))).toEqual(before);
              if (storage === "sidecar")
                expect(yield* git(tmp, ["for-each-ref", "--format=%(refname)", "refs/t3"])).toBe(
                  "",
                );
            });
          const changedSince = (fromCheckpointRef: CheckpointRef, toCheckpointRef: CheckpointRef) =>
            Effect.gen(function* () {
              const refs = { cwd: tmp, fromCheckpointRef, toCheckpointRef };
              return {
                patch: yield* checkpointStore.diffCheckpoints({ ...refs, ignoreWhitespace: false }),
                authored: yield* checkpointStore.listAuthoredPaths(refs),
              };
            });
          const commitOnA = git(tmp, ["commit", "-am", "work on a"]);

          yield* git(tmp, ["branch", "b"]);
          yield* git(tmp, ["checkout", "-b", "a"]);
          yield* writeTextFile(NodePath.join(tmp, "a.txt"), "a\n");
          yield* writeTextFile(NodePath.join(tmp, "README.md"), "# on a\n");
          yield* git(tmp, ["add", "."]);
          if (committed === "before the turn") yield* commitOnA;
          yield* capture(first);

          if (committed === "during the turn") yield* commitOnA;
          yield* git(tmp, ["checkout", "b"]);
          yield* writeTextFile(NodePath.join(tmp, "README.md"), "# on b\n");
          yield* writeTextFile(NodePath.join(tmp, "b.txt"), "b\n");
          yield* capture(second, first);

          const switched = yield* changedSince(first, second);
          expect(switched.patch).not.toContain("a.txt");
          expect(switched.patch).toContain("-# test\n+# on b\n");
          expect(switched.patch).toContain("b/b.txt");
          expect(switched.authored).toBeNull();

          // A reset also moves HEAD off a commit, and what it removed is the turn's doing.
          yield* git(tmp, ["add", "."]);
          yield* git(tmp, ["commit", "-m", "work on b"]);
          yield* capture(afterCommit, first);
          yield* git(tmp, ["reset", "--hard", "HEAD~1"]);
          yield* capture(third, afterCommit);

          const reset = yield* changedSince(afterCommit, third);
          expect(reset.patch).toContain("--- a/b.txt\n+++ /dev/null");
          expect(reset.authored).toEqual(new Set(["README.md", "b.txt"]));
        }),
    );

    it.effect("keeps paths from signed commits under log.showSignature", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const signingKey = NodePath.join(yield* makeTmpDir("checkpoint-signing-key-"), "key");
        yield* (yield* VcsProcess.VcsProcess).run({
          operation: "CheckpointStore.test.sshKeygen",
          command: "ssh-keygen",
          cwd: tmp,
          args: ["-q", "-t", "ed25519", "-N", "", "-f", signingKey],
          timeoutMs: 10_000,
        });
        yield* git(tmp, ["config", "gpg.format", "ssh"]);
        yield* git(tmp, ["config", "user.signingkey", `${signingKey}.pub`]);
        yield* git(tmp, ["config", "log.showSignature", "true"]);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-authored-paths-signed");
        const refs = {
          cwd: tmp,
          fromCheckpointRef: checkpointRefForThreadTurn(threadId, 0),
          toCheckpointRef: checkpointRefForThreadTurn(threadId, 1),
        };
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: refs.fromCheckpointRef,
        });
        yield* writeTextFile(NodePath.join(tmp, "kept.txt"), "kept\n");
        yield* git(tmp, ["add", "kept.txt"]);
        yield* git(tmp, ["commit", "-S", "-m", "kept"]);
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: refs.toCheckpointRef });

        expect(yield* checkpointStore.listAuthoredPaths(refs)).toEqual(new Set(["kept.txt"]));
      }),
    );

    it.effect("leaves out merged upstream paths between sidecar checkpoints", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const commitBeforeTurn = (file: string, contents: string) =>
          Effect.gen(function* () {
            yield* writeTextFile(NodePath.join(tmp, file), contents);
            yield* git(tmp, ["add", "."]);
            yield* git(tmp, ["commit", "-m", file], { committedAt: "2020-01-01T00:00:00Z" });
          });

        yield* git(tmp, ["checkout", "-b", "upstream"]);
        yield* commitBeforeTurn("upstream.txt", "upstream\n");
        yield* git(tmp, ["checkout", "-"]);
        const fromCheckpointRef = yield* makeSidecarRef(tmp, "authored-from");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: fromCheckpointRef });
        const unmoved = yield* makeSidecarRef(tmp, "authored-unmoved");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: unmoved });
        expect(
          yield* checkpointStore.listAuthoredPaths({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef: unmoved,
          }),
        ).toBeNull();

        yield* git(tmp, ["merge", "upstream", "--no-edit"]);
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "# edited\n");
        const toCheckpointRef = yield* makeSidecarRef(tmp, "authored-to");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });

        const refs = { cwd: tmp, fromCheckpointRef, toCheckpointRef };
        const numstat = yield* checkpointStore.diffCheckpoints({
          ...refs,
          ignoreWhitespace: false,
          format: "numstat",
        });
        expect(parseTurnDiffFilesFromNumstat(numstat).map((file) => file.path)).toEqual([
          "README.md",
          "upstream.txt",
        ]);
        expect(yield* checkpointStore.listAuthoredPaths(refs)).toEqual(new Set(["README.md"]));
        expect(yield* git(tmp, ["for-each-ref", "refs/t3"])).toBe("");
      }),
    );

    it.effect("leaves out paths that only a rebase onto upstream brought in", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("checkpoint-authored-paths-rebase");
        const refs = {
          cwd: tmp,
          fromCheckpointRef: checkpointRefForThreadTurn(threadId, 0),
          toCheckpointRef: checkpointRefForThreadTurn(threadId, 1),
        };
        const commitBeforeTurn = (file: string) =>
          Effect.gen(function* () {
            yield* writeTextFile(NodePath.join(tmp, file), `${file}\n`);
            yield* git(tmp, ["add", "."]);
            yield* git(tmp, ["commit", "-m", file], { committedAt: "2020-01-01T00:00:00Z" });
          });

        yield* git(tmp, ["checkout", "-b", "upstream"]);
        yield* commitBeforeTurn("upstream.txt");
        yield* git(tmp, ["checkout", "-"]);
        yield* commitBeforeTurn("feature.txt");
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: refs.fromCheckpointRef,
        });
        yield* git(tmp, ["rebase", "upstream"]);
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: refs.toCheckpointRef });

        expect(yield* checkpointStore.listAuthoredPaths(refs)).toEqual(new Set(["feature.txt"]));
      }),
    );
  });
  describe("sidecar checkpoints", () => {
    it.effect(
      "captures unstaged tracked deletions and renames without changing the user index",
      () =>
        Effect.gen(function* () {
          const tmp = yield* makeTmpDir("checkpoint-sidecar-deletions-");
          yield* initRepoWithCommit(tmp);
          const fileSystem = yield* FileSystem.FileSystem;
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          yield* writeTextFile(NodePath.join(tmp, "deleted.txt"), "delete me\n");
          yield* git(tmp, ["add", "deleted.txt"]);
          yield* git(tmp, ["commit", "-m", "tracked file"]);
          const userIndex = yield* fileSystem.readFile(NodePath.join(tmp, ".git/index"));
          const before = yield* makeSidecarRef(tmp, "before-deletions");
          const after = yield* makeSidecarRef(tmp, "after-deletions");
          yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: before });

          yield* fileSystem.remove(NodePath.join(tmp, "deleted.txt"));
          yield* fileSystem.rename(
            NodePath.join(tmp, "README.md"),
            NodePath.join(tmp, "renamed.md"),
          );
          yield* checkpointStore.captureCheckpointWithMetadata({ cwd: tmp, checkpointRef: after });
          expect(yield* fileSystem.readFile(NodePath.join(tmp, ".git/index"))).toEqual(userIndex);

          expect(
            yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef: before }),
          ).toBe(true);
          expect(
            (yield* fileSystem.readFileString(NodePath.join(tmp, "deleted.txt"))).replaceAll(
              "\r\n",
              "\n",
            ),
          ).toBe("delete me\n");
          expect(
            (yield* fileSystem.readFileString(NodePath.join(tmp, "README.md"))).replaceAll(
              "\r\n",
              "\n",
            ),
          ).toBe("# test\n");
          expect(yield* fileSystem.exists(NodePath.join(tmp, "renamed.md"))).toBe(false);

          expect(yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef: after })).toBe(
            true,
          );
          expect(yield* fileSystem.exists(NodePath.join(tmp, "deleted.txt"))).toBe(false);
          expect(yield* fileSystem.exists(NodePath.join(tmp, "README.md"))).toBe(false);
          expect(
            (yield* fileSystem.readFileString(NodePath.join(tmp, "renamed.md"))).replaceAll(
              "\r\n",
              "\n",
            ),
          ).toBe("# test\n");
          expect(yield* fileSystem.readFile(NodePath.join(tmp, ".git/index"))).toEqual(userIndex);
        }),
    );

    it.effect("copies a sidecar snapshot to another boundary inside the sidecar", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-copy-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const source = yield* makeSidecarRef(tmp, "copy-source");
        const copied = yield* makeSidecarRef(tmp, "copy-target");
        const absent = yield* makeSidecarRef(tmp, "copy-absent");
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "source\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: source });
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "later\n");

        const copy = (fromCheckpointRef: CheckpointRef) =>
          checkpointStore.copyCheckpointRef({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef: copied,
          });
        expect(yield* copy(absent)).toBe(false);
        expect(yield* copy(source)).toBe(true);
        expect(yield* copy(source)).toBe(true);
        expect(
          yield* checkpointStore.copyCheckpointRef({
            cwd: tmp,
            fromCheckpointRef: source,
            toCheckpointRef: CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/copy"),
          }),
        ).toBe(false);
        expect(yield* git(tmp, ["for-each-ref", "refs/t3"])).toBe("");

        expect(yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef: copied })).toBe(
          true,
        );
        const fileSystem = yield* FileSystem.FileSystem;
        expect(
          (yield* fileSystem.readFileString(NodePath.join(tmp, "README.md"))).replaceAll(
            "\r\n",
            "\n",
          ),
        ).toBe("source\n");
      }),
    );

    it.effect("rejects a sidecar capture from a workspace its repository ignores", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-ignored-");
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(NodePath.join(tmp, ".gitignore"), "ignored/\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = NodePath.join(tmp, "ignored");
        yield* fileSystem.makeDirectory(cwd);
        yield* writeTextFile(NodePath.join(cwd, "work.txt"), "baseline\n");
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const baseline = yield* makeSidecarRef(cwd, "ignored-baseline");
        const turn = yield* makeSidecarRef(cwd, "ignored-turn");

        const error = yield* Effect.flip(
          checkpointStore.captureCheckpoint({ cwd, checkpointRef: baseline }),
        );
        expect(error._tag).toBe("VcsUnsupportedOperationError");
        expect(error.message).toContain("ignored by its Git repository");

        // A tracked file keeps the ignored workspace capturable.
        yield* git(tmp, ["add", "-f", "ignored/work.txt"]);
        yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: baseline });
        yield* writeTextFile(NodePath.join(cwd, "work.txt"), "changed\n");
        yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: turn });
        const diff = yield* checkpointStore.diffCheckpoints({
          cwd,
          fromCheckpointRef: baseline,
          toCheckpointRef: turn,
          ignoreWhitespace: false,
        });
        expect(diff).toContain("+changed");
      }),
    );

    it.effect("captures an ignored workspace whose files a negated rule re-includes", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-reincluded-");
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(NodePath.join(tmp, ".gitignore"), "build/*\n!build/keep.txt\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = NodePath.join(tmp, "build");
        yield* fileSystem.makeDirectory(cwd);
        yield* writeTextFile(NodePath.join(cwd, "keep.txt"), "baseline\n");
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const baseline = yield* makeSidecarRef(cwd, "reincluded-baseline");
        const turn = yield* makeSidecarRef(cwd, "reincluded-turn");

        yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: baseline });
        yield* writeTextFile(NodePath.join(cwd, "keep.txt"), "changed\n");
        yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: turn });
        const diff = yield* checkpointStore.diffCheckpoints({
          cwd,
          fromCheckpointRef: baseline,
          toCheckpointRef: turn,
          ignoreWhitespace: false,
        });
        expect(diff).toContain("+changed");
      }),
    );

    it.effect("captures and restores an unborn repository without creating project objects", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-unborn-");
        yield* git(tmp, ["init"]);
        yield* git(tmp, ["config", "user.email", "test@test.com"]);
        yield* git(tmp, ["config", "user.name", "Test"]);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const checkpointRef = yield* makeSidecarRef(tmp, "unborn-repository");
        const readme = NodePath.join(tmp, "README.md");
        const later = NodePath.join(tmp, "later.txt");
        yield* writeTextFile(readme, "unborn checkpoint\n");

        const refsBefore = yield* git(tmp, ["for-each-ref", "--format=%(refname) %(objectname)"]);
        const objectsBefore = yield* git(tmp, ["count-objects", "-v"]);
        const indexBefore = yield* git(tmp, ["diff", "--cached", "--name-only"]);
        const metadata = yield* checkpointStore.captureCheckpointWithMetadata({
          cwd: tmp,
          checkpointRef,
        });

        expect(metadata.commitOid).toMatch(/^[a-f0-9]{40,64}$/);
        expect(yield* git(tmp, ["rev-list", "--all"])).toBe("");
        expect(yield* git(tmp, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
          refsBefore,
        );
        expect(yield* git(tmp, ["count-objects", "-v"])).toBe(objectsBefore);
        expect(yield* git(tmp, ["diff", "--cached", "--name-only"])).toBe(indexBefore);

        yield* writeTextFile(readme, "later contents\n");
        yield* writeTextFile(later, "remove me\n");
        expect(yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef })).toBe(true);
        expect((yield* fileSystem.readFileString(readme)).replaceAll("\r\n", "\n")).toBe(
          "unborn checkpoint\n",
        );
        expect(yield* fileSystem.exists(later)).toBe(false);
        expect(yield* git(tmp, ["rev-list", "--all"])).toBe("");
        expect(yield* git(tmp, ["count-objects", "-v"])).toBe(objectsBefore);
      }),
    );

    it.effect("captures a tracked gitlink without polluting either project object store", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-gitlink-");
        const parent = NodePath.join(root, "parent");
        const submoduleSource = NodePath.join(root, "submodule-source");
        const submodule = NodePath.join(parent, "deps", "submodule");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(parent, { recursive: true });
        yield* fileSystem.makeDirectory(submoduleSource, { recursive: true });
        yield* initRepoWithCommit(parent);
        yield* initRepoWithCommit(submoduleSource);
        yield* git(parent, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          submoduleSource,
          "deps/submodule",
        ]);
        yield* git(parent, ["commit", "-m", "add tracked submodule"]);

        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const checkpointRef = yield* makeSidecarRef(parent, "tracked-gitlink");
        const parentRefsBefore = yield* git(parent, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
        ]);
        const parentObjectsBefore = yield* git(parent, ["count-objects", "-v"]);
        const submoduleRefsBefore = yield* git(submodule, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
        ]);
        const submoduleObjectsBefore = yield* git(submodule, ["count-objects", "-v"]);

        const metadata = yield* checkpointStore.captureCheckpointWithMetadata({
          cwd: parent,
          checkpointRef,
        });
        const config = yield* ServerConfig.ServerConfig;
        const identities = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
        const identity = yield* identities.resolve(parent);
        const sidecarGitDir = NodePath.join(
          config.checkpointsDir,
          "repositories",
          `${identity.repositoryKey}.git`,
        );
        expect(
          yield* git(parent, [
            `--git-dir=${sidecarGitDir}`,
            "ls-tree",
            metadata.treeOid,
            "deps/submodule",
          ]),
        ).toMatch(/^160000 commit [a-f0-9]{40,64}\tdeps\/submodule$/u);

        yield* writeTextFile(NodePath.join(parent, "README.md"), "later parent\n");
        yield* writeTextFile(NodePath.join(submodule, "README.md"), "dirty submodule remains\n");
        expect(yield* checkpointStore.restoreCheckpoint({ cwd: parent, checkpointRef })).toBe(true);
        expect(
          (yield* fileSystem.readFileString(NodePath.join(parent, "README.md"))).replaceAll(
            "\r\n",
            "\n",
          ),
        ).toBe("# test\n");
        expect(
          (yield* fileSystem.readFileString(NodePath.join(submodule, "README.md"))).replaceAll(
            "\r\n",
            "\n",
          ),
        ).toBe("dirty submodule remains\n");
        expect(yield* git(parent, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
          parentRefsBefore,
        );
        expect(yield* git(parent, ["count-objects", "-v"])).toBe(parentObjectsBefore);
        expect(yield* git(submodule, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
          submoduleRefsBefore,
        );
        expect(yield* git(submodule, ["count-objects", "-v"])).toBe(submoduleObjectsBefore);
      }),
    );

    it.effect("captures when the server runs from a folder inside the worktree", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-server-cwd-");
        yield* initRepoWithCommit(tmp);
        const fileSystem = yield* FileSystem.FileSystem;
        const serverCwd = NodePath.join(tmp, "apps", "server");
        yield* fileSystem.makeDirectory(serverCwd, { recursive: true });
        yield* writeTextFile(NodePath.join(serverCwd, "bin.ts"), "server\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "add server"]);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const baseline = yield* makeSidecarRef(tmp, "server-cwd-baseline");
        const turn = yield* makeSidecarRef(tmp, "server-cwd-turn");
        const originalCwd = process.cwd();
        yield* Effect.acquireRelease(
          Effect.sync(() => process.chdir(serverCwd)),
          () => Effect.sync(() => process.chdir(originalCwd)),
        );

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: baseline });
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "edited\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: turn });
        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef: baseline,
          toCheckpointRef: turn,
          ignoreWhitespace: false,
        });
        expect(diff).toContain("+edited");
      }).pipe(Effect.scoped),
    );

    it.effect("captures an uninitialized submodule as its recorded gitlink", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-empty-gitlink-");
        const parent = NodePath.join(root, "parent");
        const submoduleSource = NodePath.join(root, "submodule-source");
        const submodule = NodePath.join(parent, "deps", "submodule");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(parent, { recursive: true });
        yield* fileSystem.makeDirectory(submoduleSource, { recursive: true });
        yield* initRepoWithCommit(parent);
        yield* initRepoWithCommit(submoduleSource);
        yield* git(parent, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          submoduleSource,
          "deps/submodule",
        ]);
        yield* git(parent, ["commit", "-m", "add tracked submodule"]);
        const recordedOid = (yield* git(parent, ["rev-parse", "HEAD:deps/submodule"])).trim();
        // A clone without `git submodule update` leaves an empty folder.
        yield* fileSystem.remove(submodule, { recursive: true });
        yield* fileSystem.makeDirectory(submodule);

        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const baseline = yield* makeSidecarRef(parent, "empty-gitlink-baseline");
        const turn = yield* makeSidecarRef(parent, "empty-gitlink-turn");
        const metadata = yield* checkpointStore.captureCheckpointWithMetadata({
          cwd: parent,
          checkpointRef: baseline,
        });
        const config = yield* ServerConfig.ServerConfig;
        const identities = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
        const identity = yield* identities.resolve(parent);
        const sidecarGitDir = NodePath.join(
          config.checkpointsDir,
          "repositories",
          `${identity.repositoryKey}.git`,
        );
        expect(
          yield* git(parent, [
            `--git-dir=${sidecarGitDir}`,
            "ls-tree",
            metadata.treeOid,
            "deps/submodule",
          ]),
        ).toBe(`160000 commit ${recordedOid}\tdeps/submodule`);

        yield* writeTextFile(NodePath.join(parent, "README.md"), "edited\n");
        yield* checkpointStore.captureCheckpoint({ cwd: parent, checkpointRef: turn });
        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: parent,
          fromCheckpointRef: baseline,
          toCheckpointRef: turn,
          ignoreWhitespace: false,
        });
        expect(diff).toContain("+edited");
        expect(diff).not.toContain("deps/submodule");

        expect(
          yield* checkpointStore.restoreCheckpoint({ cwd: parent, checkpointRef: baseline }),
        ).toBe(true);
        expect(
          (yield* fileSystem.readFileString(NodePath.join(parent, "README.md"))).replaceAll(
            "\r\n",
            "\n",
          ),
        ).toBe("# test\n");
        expect(yield* fileSystem.readDirectory(submodule)).toEqual([]);

        // A file written where the submodule was is content, not the old gitlink.
        yield* fileSystem.remove(submodule, { recursive: true });
        yield* writeTextFile(submodule, "replaced\n");
        const replaced = yield* checkpointStore.captureCheckpointWithMetadata({
          cwd: parent,
          checkpointRef: yield* makeSidecarRef(parent, "empty-gitlink-replaced"),
        });
        expect(
          yield* git(parent, [
            `--git-dir=${sidecarGitDir}`,
            "ls-tree",
            replaced.treeOid,
            "deps/submodule",
          ]),
        ).toMatch(/^100644 blob [a-f0-9]{40,64}\tdeps\/submodule$/u);
      }),
    );

    it.effect("serializes concurrent captures from linked worktrees within a bounded wait", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-concurrent-worktrees-");
        const primary = NodePath.join(root, "primary");
        const linked = NodePath.join(root, "linked");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(primary, { recursive: true });
        yield* initRepoWithCommit(primary);
        yield* git(primary, ["worktree", "add", "-b", "linked-concurrent", linked]);
        const identities = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
        const primaryIdentity = yield* identities.resolve(primary);
        const linkedIdentity = yield* identities.resolve(linked);
        const primaryRef = SidecarCheckpointRepository.sidecarCheckpointRef(
          primaryIdentity,
          "concurrent-primary",
        );
        const linkedRef = SidecarCheckpointRepository.sidecarCheckpointRef(
          linkedIdentity,
          "concurrent-linked",
        );
        yield* writeTextFile(NodePath.join(primary, "README.md"), "concurrent primary\n");
        yield* writeTextFile(NodePath.join(linked, "README.md"), "concurrent linked\n");
        const refsBefore = yield* git(primary, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
        ]);
        const objectsBefore = yield* git(primary, ["count-objects", "-v"]);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;

        yield* Effect.all(
          [
            checkpointStore.captureCheckpoint({ cwd: primary, checkpointRef: primaryRef }),
            checkpointStore.captureCheckpoint({ cwd: linked, checkpointRef: linkedRef }),
          ],
          { concurrency: 2 },
        ).pipe(Effect.timeout("20 seconds"));

        expect(
          yield* checkpointStore.hasCheckpointRef({ cwd: primary, checkpointRef: primaryRef }),
        ).toBe(true);
        expect(
          yield* checkpointStore.hasCheckpointRef({ cwd: linked, checkpointRef: linkedRef }),
        ).toBe(true);
        expect(yield* git(primary, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
          refsBefore,
        );
        expect(yield* git(primary, ["count-objects", "-v"])).toBe(objectsBefore);
      }),
    );

    it.effect(
      "captures and restores without creating project refs or changing the real index",
      () =>
        Effect.gen(function* () {
          const tmp = yield* makeTmpDir("checkpoint-sidecar-test-");
          yield* initRepoWithCommit(tmp);
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          const checkpointRef = yield* makeSidecarRef(tmp, "sidecar-capture-1");
          const readme = NodePath.join(tmp, "README.md");
          const ignored = NodePath.join(tmp, "preserve.tmp");
          const later = NodePath.join(tmp, "later.txt");

          yield* writeTextFile(NodePath.join(tmp, ".gitignore"), "*.tmp\n");
          yield* writeTextFile(readme, "checkpoint contents\n");
          const headBefore = yield* git(tmp, ["rev-parse", "HEAD"]);
          const indexBefore = yield* git(tmp, ["diff", "--cached", "--name-only"]);

          const metadata = yield* checkpointStore.captureCheckpointWithMetadata({
            cwd: tmp,
            checkpointRef,
          });
          expect(metadata).toMatchObject({
            repositoryKey: expect.stringMatching(/^[a-f0-9]{64}$/),
            worktreeKey: expect.stringMatching(/^[a-f0-9]{64}$/),
            commitOid: expect.stringMatching(/^[a-f0-9]{40,64}$/),
            treeOid: expect.stringMatching(/^[a-f0-9]{40,64}$/),
          });
          expect(yield* checkpointStore.hasCheckpointRef({ cwd: tmp, checkpointRef })).toBe(true);
          expect(yield* git(tmp, ["rev-parse", "HEAD"])).toBe(headBefore);
          expect(yield* git(tmp, ["diff", "--cached", "--name-only"])).toBe(indexBefore);
          expect(yield* git(tmp, ["for-each-ref", "refs/t3/sidecar"])).toBe("");

          yield* writeTextFile(readme, "later contents\n");
          yield* writeTextFile(later, "remove me\n");
          yield* writeTextFile(ignored, "preserve me\n");
          expect(yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef })).toBe(true);

          const fileSystem = yield* FileSystem.FileSystem;
          expect((yield* fileSystem.readFileString(readme)).replaceAll("\r\n", "\n")).toBe(
            "checkpoint contents\n",
          );
          expect(yield* fileSystem.exists(later)).toBe(false);
          expect(yield* fileSystem.readFileString(ignored)).toBe("preserve me\n");
        }),
    );

    it.effect("preserves the real index while restoring staged and binary workspace content", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-index-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const checkpointRef = yield* makeSidecarRef(tmp, "index-preservation");
        const stagedPath = NodePath.join(tmp, "staged.txt");
        const binaryPath = NodePath.join(tmp, "binary.dat");

        yield* writeTextFile(stagedPath, "staged index contents\n");
        yield* git(tmp, ["add", "staged.txt"]);
        yield* writeTextFile(stagedPath, "checkpoint worktree contents\n");
        yield* fileSystem.writeFile(binaryPath, Uint8Array.from([0, 1, 2, 255, 13, 10]));
        const indexBefore = yield* git(tmp, ["show", ":staged.txt"]);

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef });
        yield* writeTextFile(stagedPath, "later worktree contents\n");
        yield* fileSystem.writeFile(binaryPath, Uint8Array.from([9, 8, 7]));
        expect(yield* checkpointStore.restoreCheckpoint({ cwd: tmp, checkpointRef })).toBe(true);

        expect((yield* fileSystem.readFileString(stagedPath)).replaceAll("\r\n", "\n")).toBe(
          "checkpoint worktree contents\n",
        );
        expect(Array.from(yield* fileSystem.readFile(binaryPath))).toEqual([0, 1, 2, 255, 13, 10]);
        expect(yield* git(tmp, ["show", ":staged.txt"])).toBe(indexBefore);
      }),
    );

    it.effect("refuses a capture over the new-data limit and leaves nothing of it behind", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-size-limit-");
        yield* initRepoWithCommit(tmp);
        const realProcess = yield* VcsProcess.VcsProcess;
        const config = yield* ServerConfig.ServerConfig;
        const large = NodePath.join(tmp, "large.bin");
        const store = NodePath.join(
          config.checkpointsDir,
          "repositories",
          `${(yield* makeSidecarRef(tmp, "any")).split(":")[2]!.split(".")[0]}.git`,
        );
        const stored = (folder: string) =>
          Effect.promise(() => NodeFSP.readdir(folder, { recursive: true }).catch(() => []));
        const indexes = NodePath.join(store, "t3-indexes");
        const reusableWhileUnsaved: boolean[] = [];
        let failCommit = false;
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(SidecarCheckpointRepository.CheckpointNewObjectsMaxBytes, 50_000),
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                input.operation === "SidecarCheckpointRepository.capture.commitTree"
                  ? Effect.gen(function* () {
                      reusableWhileUnsaved.push(
                        (yield* stored(indexes)).some((file) => file.endsWith("key")),
                      );
                      if (failCommit) {
                        return yield* new VcsProcessExitError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          exitCode: 1,
                          detail: "Injected commit-tree failure",
                        });
                      }
                      return yield* realProcess.run(input);
                    })
                  : realProcess.run(input),
            }),
          ),
        );
        const change = Effect.promise(() =>
          NodeFSP.writeFile(large, crypto.getRandomValues(new Uint8Array(60_000))),
        );
        const capture = Effect.fnUntraced(function* (
          snapshotId: string,
          options?: {
            readonly anySize?: true;
            readonly head?: string;
            readonly previousCheckpointRef?: CheckpointRef;
          },
        ) {
          const checkpointRef = yield* makeSidecarRef(tmp, snapshotId);
          const result = yield* Effect.result(
            sidecars.capture({ cwd: tmp, checkpointRef, ...options }),
          );
          expect(yield* sidecars.has({ cwd: tmp, checkpointRef })).toBe(result._tag === "Success");
          return result._tag === "Success" ? "saved" : result.failure._tag;
        });

        // The first snapshot of a scope is saved at any size, and an unchanged file adds nothing.
        yield* change;
        expect(yield* capture("scope-a-0")).toBe("saved");
        expect(yield* capture("scope-a-1")).toBe("saved");

        yield* change;
        const before = yield* stored(NodePath.join(store, "objects"));
        expect(yield* capture("scope-a-2")).toBe("VcsCheckpointSizeLimitError");
        expect(yield* capture("baseline-scope-a-2")).toBe("VcsCheckpointSizeLimitError");
        expect((yield* stored(NodePath.join(store, "objects"))).toSorted()).toEqual(
          before.toSorted(),
        );

        // Clean-HEAD captures stage missing committed blobs in the same bounded object set.
        yield* git(tmp, ["add", "large.bin"]);
        yield* git(tmp, ["commit", "-m", "large clean head"]);
        const cleanHead = (yield* git(tmp, ["rev-parse", "HEAD"])).trim();
        expect(yield* capture("scope-a-3", { head: cleanHead })).toBe(
          "VcsCheckpointSizeLimitError",
        );

        // A mark is no snapshot, so it leaves another scope's first one exempt.
        const markRef = yield* makeSidecarRef(tmp, "refused-start-scope-b-1");
        yield* sidecars.mark({ cwd: tmp, checkpointRef: markRef });
        expect(yield* sidecars.has({ cwd: tmp, checkpointRef: markRef })).toBe(true);
        expect(yield* capture("scope-b-1")).toBe("saved");

        yield* change;
        const kept = yield* Effect.promise(() => NodeFSP.readFile(large));
        failCommit = true;
        expect(yield* capture("pre-rewind-scope-a-0", { anySize: true })).toBe(
          "VcsProcessExitError",
        );
        expect(yield* stored(indexes)).toEqual([]);
        failCommit = false;
        expect(yield* capture("pre-rewind-scope-a-0", { anySize: true })).toBe("saved");
        yield* change;
        expect(
          yield* sidecars.restore({
            cwd: tmp,
            checkpointRef: yield* makeSidecarRef(tmp, "pre-rewind-scope-a-0"),
          }),
        ).toBe(true);
        expect(yield* Effect.promise(() => NodeFSP.readFile(large))).toEqual(kept);
        // A killed server would leave this index naming objects it never saved.
        expect(reusableWhileUnsaved).not.toContain(true);
      }),
    );

    it.effect("counts a branch switch's staged destination blob only once", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-branch-size-");
        yield* initRepoWithCommit(tmp);
        yield* git(tmp, ["checkout", "-b", "destination"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(tmp, "payload.bin"),
            crypto.getRandomValues(new Uint8Array(32_000)),
          ),
        );
        yield* git(tmp, ["add", "payload.bin"]);
        yield* git(tmp, ["commit", "-m", "add destination payload"]);
        yield* git(tmp, ["checkout", "-b", "source", "HEAD~1"]);
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(SidecarCheckpointRepository.CheckpointNewObjectsMaxBytes, 50_000),
        );
        const previousCheckpointRef = yield* makeSidecarRef(tmp, "branch-size-0");
        yield* sidecars.capture({ cwd: tmp, checkpointRef: previousCheckpointRef });
        yield* git(tmp, ["checkout", "destination"]);
        const checkpointRef = yield* makeSidecarRef(tmp, "branch-size-1");
        yield* sidecars.capture({ cwd: tmp, checkpointRef, previousCheckpointRef });
        expect(yield* sidecars.has({ cwd: tmp, checkpointRef })).toBe(true);
      }),
    );

    it.effect("rejects a capture whose verification tree observes a workspace mutation", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-verification-");
        yield* initRepoWithCommit(tmp);
        const realProcess = yield* VcsProcess.VcsProcess;
        const checkpointRef = yield* makeSidecarRef(tmp, "verification-race");
        let mutated = false;
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                realProcess.run(input).pipe(
                  Effect.tap(() => {
                    if (
                      mutated ||
                      input.operation !== "SidecarCheckpointRepository.capture.writeTree.initial"
                    ) {
                      return Effect.void;
                    }
                    mutated = true;
                    return Effect.promise(() =>
                      NodeFSP.writeFile(
                        NodePath.join(tmp, "README.md"),
                        "changed during capture\n",
                      ),
                    );
                  }),
                ),
            }),
          ),
        );

        const result = yield* Effect.result(sidecars.capture({ cwd: tmp, checkpointRef }));
        expect(mutated).toBe(true);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            operation: "SidecarCheckpointRepository.capture",
            detail: "Checkpoint workspace changed during capture verification.",
          },
        });
        expect(yield* sidecars.has({ cwd: tmp, checkpointRef })).toBe(false);
      }),
    );

    it.effect("builds the same trees as an empty-index capture while reusing its index", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-seeded-index-");
        const scratch = yield* makeTmpDir("checkpoint-sidecar-reference-");
        yield* initRepoWithCommit(tmp);
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const fileSystem = yield* FileSystem.FileSystem;
        const operations: Array<string> = [];
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) => {
                operations.push(input.operation);
                return vcsProcess.run(input);
              },
            }),
          ),
        );
        // The capture algorithm before the reused index: an empty private
        // index, then `git add` of every tracked or unignored path.
        yield* git(scratch, ["init", "--bare", "reference.git"]);
        const referenceTree = Effect.fn("referenceTree")(function* () {
          const index = NodePath.join(scratch, `index-${operations.length}`);
          const pathsFile = `${index}.paths`;
          const reference = (args: ReadonlyArray<string>) =>
            vcsProcess.run({
              operation: "CheckpointStore.test.referenceTree",
              command: "git",
              cwd: tmp,
              args: [
                `--git-dir=${NodePath.join(scratch, "reference.git")}`,
                `--work-tree=${tmp}`,
                ...args,
              ],
              env: { ...process.env, GIT_INDEX_FILE: index },
            });
          const listed = yield* git(tmp, [
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
          ]);
          const deleted = new Set((yield* git(tmp, ["ls-files", "--deleted", "-z"])).split("\0"));
          const paths = listed
            .split("\0")
            .filter((entry) => entry.length > 0 && !deleted.has(entry));
          yield* fileSystem.writeFileString(pathsFile, `${paths.join("\0")}\0`);
          yield* reference(["read-tree", "--empty"]);
          yield* reference([
            "add",
            "--force",
            `--pathspec-from-file=${pathsFile}`,
            "--pathspec-file-nul",
          ]);
          return (yield* reference(["write-tree"])).stdout.trim();
        });
        const capture = Effect.fn("capture")(function* (snapshotId: string) {
          operations.length = 0;
          const checkpointRef = yield* makeSidecarRef(tmp, snapshotId);
          return (yield* sidecars.captureWithMetadata({ cwd: tmp, checkpointRef })).treeOid;
        });
        const write = (relativePath: string, contents: string | Uint8Array) =>
          Effect.promise(() => NodeFSP.writeFile(NodePath.join(tmp, relativePath), contents));
        const remove = (relativePath: string) =>
          fileSystem.remove(NodePath.join(tmp, relativePath), { recursive: true });

        yield* write(".gitignore", "*.log\nlater-ignored.txt\n");
        yield* write("binary.dat", new Uint8Array([0, 1, 2, 255, 0, 10]));
        yield* write("doomed.txt", "delete me\n");
        yield* write("swap", "file first\n");
        yield* write("run.sh", "#!/bin/sh\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "fixtures"]);
        yield* write("untracked.txt", "untracked\n");
        yield* write("crlf.txt", "one\r\ntwo\r\n");
        yield* write("ignored.log", "ignored\n");
        yield* Effect.promise(() => NodeFSP.symlink("README.md", NodePath.join(tmp, "link")));
        const first = yield* capture("seeded-first");
        expect(operations).toContain("SidecarCheckpointRepository.capture.emptyIndex.initial");
        expect(first).toBe(yield* referenceTree());

        yield* write("README.md", "# edited\n");
        yield* write("binary.dat", new Uint8Array([0, 9, 9, 255, 0]));
        yield* remove("doomed.txt");
        yield* remove("untracked.txt");
        yield* remove("swap");
        yield* fileSystem.makeDirectory(NodePath.join(tmp, "swap"));
        yield* write("swap/inner.txt", "now a folder\n");
        yield* write("later-ignored.txt", "untracked, then ignored\n");
        yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(tmp, "run.sh"), 0o755));
        yield* remove("link");
        yield* Effect.promise(() => NodeFSP.symlink("binary.dat", NodePath.join(tmp, "link")));
        yield* write("more.log", "still ignored\n");
        const second = yield* capture("seeded-second");
        expect(operations).toContain("SidecarCheckpointRepository.capture.indexedPaths.initial");
        expect(operations).not.toContain("SidecarCheckpointRepository.capture.emptyIndex.initial");
        expect(second).toBe(yield* referenceTree());
        expect(second).not.toBe(first);

        // Normalizing crlf.txt changes its blob although the file did not change.
        yield* write(".gitattributes", "crlf.txt text\n");
        const third = yield* capture("seeded-third");
        expect(operations).toContain("SidecarCheckpointRepository.capture.emptyIndex.initial");
        expect(third).toBe(yield* referenceTree());
      }),
    );

    it.effect("keeps sidecar gc out of an in-flight rescue-style capture", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-capture-gc-");
        yield* initRepoWithCommit(tmp);
        const realProcess = yield* VcsProcess.VcsProcess;
        const checkpointRef = yield* makeSidecarRef(tmp, "capture-gc-lock");
        const capturePaused = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const gcStarted = yield* Deferred.make<void>();
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) => {
                if (input.operation.startsWith("SidecarCheckpointRepository.gc")) {
                  return Deferred.succeed(gcStarted, undefined).pipe(
                    Effect.andThen(realProcess.run(input)),
                  );
                }
                return realProcess
                  .run(input)
                  .pipe(
                    Effect.tap(() =>
                      input.operation === "SidecarCheckpointRepository.capture.writeTree.initial"
                        ? Deferred.succeed(capturePaused, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseCapture)),
                          )
                        : Effect.void,
                    ),
                  );
              },
            }),
          ),
        );

        const captureFiber = yield* Effect.forkChild(sidecars.capture({ cwd: tmp, checkpointRef }));
        yield* Deferred.await(capturePaused);
        const gcFiber = yield* Effect.forkChild(sidecars.gc({ cwd: tmp }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(gcStarted)).toBe(false);
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* Fiber.join(captureFiber);
        yield* Deferred.await(gcStarted);
        yield* Fiber.interrupt(gcFiber);
      }),
    );

    it.effect("keeps sidecar gc out of an in-flight legacy import", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-import-gc-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const realProcess = yield* VcsProcess.VcsProcess;
        const legacyCheckpointRef = checkpointRefForThreadTurn(
          ThreadId.make("legacy-import-gc-thread"),
          1,
        );
        const sidecarCheckpointRef = yield* makeSidecarRef(tmp, "legacy-import-gc-lock");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: legacyCheckpointRef });
        const importPaused = yield* Deferred.make<void>();
        const releaseImport = yield* Deferred.make<void>();
        const gcStarted = yield* Deferred.make<void>();
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) => {
                if (input.operation.startsWith("SidecarCheckpointRepository.gc")) {
                  return Deferred.succeed(gcStarted, undefined).pipe(
                    Effect.andThen(realProcess.run(input)),
                  );
                }
                return realProcess
                  .run(input)
                  .pipe(
                    Effect.tap(() =>
                      input.operation === "SidecarCheckpointRepository.importLegacy.fetch"
                        ? Deferred.succeed(importPaused, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseImport)),
                          )
                        : Effect.void,
                    ),
                  );
              },
            }),
          ),
        );

        const importFiber = yield* Effect.forkChild(
          sidecars.importLegacy({ cwd: tmp, legacyCheckpointRef, sidecarCheckpointRef }),
        );
        yield* Deferred.await(importPaused);
        const gcFiber = yield* Effect.forkChild(sidecars.gc({ cwd: tmp }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(gcStarted)).toBe(false);
        yield* Deferred.succeed(releaseImport, undefined);
        yield* Fiber.join(importFiber);
        yield* Deferred.await(gcStarted);
        yield* Fiber.interrupt(gcFiber);
      }),
    );

    it.effect("produces equivalent diffs across legacy and sidecar locators", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-mixed-diff-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const threadId = ThreadId.make("mixed-diff-thread");
        const legacyFrom = checkpointRefForThreadTurn(threadId, 0);
        const legacyTo = checkpointRefForThreadTurn(threadId, 1);
        const sidecarFrom = yield* makeSidecarRef(tmp, "mixed-from");
        const sidecarTo = yield* makeSidecarRef(tmp, "mixed-to");

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: legacyFrom });
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: sidecarFrom });
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "mixed checkpoint contents\n");
        yield* writeTextFile(NodePath.join(tmp, "added.txt"), "added\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: legacyTo });
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: sidecarTo });

        // Mixed diffs read legacy objects through a per-command alternate, so
        // the sidecar gains no copy of project history.
        const config = yield* ServerConfig.ServerConfig;
        const identities = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
        const identity = yield* identities.resolve(tmp);
        const sidecarGitDir = NodePath.join(
          config.checkpointsDir,
          "repositories",
          `${identity.repositoryKey}.git`,
        );
        const sidecarObjects = git(tmp, [
          `--git-dir=${sidecarGitDir}`,
          "cat-file",
          "--batch-all-objects",
          "--batch-check=%(objectname)",
        ]);
        const objectsBefore = yield* sidecarObjects;

        const expected = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef: legacyFrom,
          toCheckpointRef: legacyTo,
          ignoreWhitespace: false,
        });
        expect(
          yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef: legacyFrom,
            toCheckpointRef: sidecarTo,
            ignoreWhitespace: false,
          }),
        ).toBe(expected);
        expect(
          yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef: sidecarFrom,
            toCheckpointRef: legacyTo,
            ignoreWhitespace: false,
          }),
        ).toBe(expected);
        expect(
          yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef: yield* makeSidecarRef(tmp, "never-captured"),
            toCheckpointRef: sidecarTo,
            fallbackFromToHead: true,
            ignoreWhitespace: false,
            format: "numstat",
          }),
        ).toContain("README.md");
        expect(yield* sidecarObjects).toBe(objectsBefore);
      }),
    );

    it.effect("imports a known legacy ref idempotently and verifies its tree", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir("checkpoint-sidecar-import-");
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const sidecars = yield* SidecarCheckpointRepository.SidecarCheckpointRepository;
        const legacyCheckpointRef = checkpointRefForThreadTurn(
          ThreadId.make("legacy-import-thread"),
          2,
        );
        const sidecarCheckpointRef = yield* makeSidecarRef(tmp, "legacy-import");
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "legacy imported contents\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: legacyCheckpointRef });

        const first = yield* sidecars.importLegacy({
          cwd: tmp,
          legacyCheckpointRef,
          sidecarCheckpointRef,
        });
        const second = yield* sidecars.importLegacy({
          cwd: tmp,
          legacyCheckpointRef,
          sidecarCheckpointRef,
        });
        expect(first.alreadyImported).toBe(false);
        expect(second).toMatchObject({
          alreadyImported: true,
          commitOid: first.commitOid,
          treeOid: first.treeOid,
        });
        expect(
          yield* checkpointStore.diffCheckpoints({
            cwd: tmp,
            fromCheckpointRef: legacyCheckpointRef,
            toCheckpointRef: sidecarCheckpointRef,
            ignoreWhitespace: false,
          }),
        ).toBe("");
      }),
    );

    it.effect(
      "binds locators to one linked worktree without polluting the shared project store",
      () =>
        Effect.gen(function* () {
          const root = yield* makeTmpDir("checkpoint-sidecar-worktrees-");
          const primary = NodePath.join(root, "primary repo");
          const linked = NodePath.join(root, "linked worktree");
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(primary, { recursive: true });
          yield* initRepoWithCommit(primary);
          yield* git(primary, ["worktree", "add", "-b", "linked-test", linked]);
          const identities =
            yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
          const primaryIdentity = yield* identities.resolve(primary);
          const linkedIdentity = yield* identities.resolve(linked);
          expect(primaryIdentity.commonDir).toBe(linkedIdentity.commonDir);
          expect(primaryIdentity.repositoryKey).toBe(linkedIdentity.repositoryKey);
          expect(primaryIdentity.worktreeKey).not.toBe(linkedIdentity.worktreeKey);

          const refsBefore = yield* git(primary, [
            "for-each-ref",
            "--format=%(refname) %(objectname)",
          ]);
          const objectsBefore = yield* git(primary, ["count-objects", "-v"]);
          const checkpointStore = yield* CheckpointStore.CheckpointStore;
          const primaryRef = SidecarCheckpointRepository.sidecarCheckpointRef(
            primaryIdentity,
            "same-snapshot-id",
          );
          const linkedRef = SidecarCheckpointRepository.sidecarCheckpointRef(
            linkedIdentity,
            "same-snapshot-id",
          );
          yield* writeTextFile(NodePath.join(primary, "README.md"), "primary checkpoint\n");
          yield* writeTextFile(NodePath.join(linked, "README.md"), "linked checkpoint\n");
          yield* checkpointStore.captureCheckpoint({ cwd: primary, checkpointRef: primaryRef });
          yield* checkpointStore.captureCheckpoint({ cwd: linked, checkpointRef: linkedRef });

          const ownershipError = yield* checkpointStore
            .hasCheckpointRef({ cwd: linked, checkpointRef: primaryRef })
            .pipe(Effect.flip);
          expect(ownershipError).toMatchObject({
            operation: "SidecarCheckpointRepository.has",
            detail: "Sidecar checkpoint locator does not belong to this repository worktree.",
          });

          yield* writeTextFile(NodePath.join(primary, "README.md"), "later primary\n");
          yield* writeTextFile(NodePath.join(linked, "README.md"), "later linked\n");
          yield* checkpointStore.restoreCheckpoint({ cwd: primary, checkpointRef: primaryRef });
          yield* checkpointStore.restoreCheckpoint({ cwd: linked, checkpointRef: linkedRef });
          expect(
            (yield* fileSystem.readFileString(NodePath.join(primary, "README.md"))).replaceAll(
              "\r\n",
              "\n",
            ),
          ).toBe("primary checkpoint\n");
          expect(
            (yield* fileSystem.readFileString(NodePath.join(linked, "README.md"))).replaceAll(
              "\r\n",
              "\n",
            ),
          ).toBe("linked checkpoint\n");
          expect(yield* git(primary, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
            refsBefore,
          );
          expect(yield* git(primary, ["count-objects", "-v"])).toBe(objectsBefore);
        }),
    );

    it.effect("restores sidecar text using project line endings instead of global Git config", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-line-endings-");
        const workspace = NodePath.join(root, "workspace");
        const globalConfig = NodePath.join(root, "global.gitconfig");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* initRepoWithCommit(workspace);
        yield* git(workspace, ["config", "core.autocrlf", "false"]);
        yield* git(workspace, ["config", "core.eol", "lf"]);
        const realProcess = yield* VcsProcess.VcsProcess;
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                realProcess.run({
                  ...input,
                  env: { ...input.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
                }),
            }),
          ),
        );

        for (const setting of ["autocrlf", "eol"]) {
          yield* writeTextFile(
            globalConfig,
            `[core]\n\tautocrlf = ${setting === "autocrlf" ? "true" : "false"}\n\teol = crlf\n`,
          );
          // Mark text without choosing its checkout encoding in the attributes.
          if (setting === "eol") {
            yield* writeTextFile(NodePath.join(workspace, ".gitattributes"), "README.md text\n");
          }
          yield* writeTextFile(NodePath.join(workspace, "README.md"), "saved\n");
          const checkpointRef = yield* makeSidecarRef(workspace, `line-endings-${setting}`);
          yield* sidecars.capture({ cwd: workspace, checkpointRef });
          yield* writeTextFile(NodePath.join(workspace, "README.md"), "later\n");

          expect(yield* sidecars.restore({ cwd: workspace, checkpointRef })).toBe(true);
          expect(yield* fileSystem.readFileString(NodePath.join(workspace, "README.md"))).toBe(
            "saved\n",
          );
        }
      }),
    );

    it.effect(
      "uses included Git settings after the last local line-ending override is removed",
      () =>
        Effect.gen(function* () {
          const root = yield* makeTmpDir("checkpoint-sidecar-included-config-");
          const workspace = NodePath.join(root, "workspace");
          const globalConfig = NodePath.join(root, "global.gitconfig");
          const includedConfig = NodePath.join(root, "included.gitconfig");
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.makeDirectory(workspace, { recursive: true });
          yield* initRepoWithCommit(workspace);
          yield* writeTextFile(NodePath.join(workspace, ".gitattributes"), "README.md text\n");
          yield* writeTextFile(includedConfig, "[core]\n\teol = crlf\n\teol = lf\n");
          yield* writeTextFile(
            globalConfig,
            `[core]\n\tautocrlf = false\n\teol = crlf\n[includeIf "gitdir/i:${workspace.replaceAll("\\", "/")}/.git"]\n\tpath = ${includedConfig.replaceAll("\\", "/")}\n`,
          );
          yield* git(workspace, ["config", "--add", "core.eol", "lf"]);
          yield* git(workspace, ["config", "--add", "core.eol", "crlf"]);
          const realProcess = yield* VcsProcess.VcsProcess;
          const sidecars = yield* SidecarCheckpointRepository.make.pipe(
            Effect.provideService(
              VcsProcess.VcsProcess,
              VcsProcess.VcsProcess.of({
                run: (input) =>
                  realProcess.run({
                    ...input,
                    env: {
                      ...input.env,
                      GIT_CONFIG_GLOBAL: globalConfig,
                      GIT_CONFIG_NOSYSTEM: "1",
                    },
                  }),
              }),
            ),
          );
          for (const localOverride of [true, false]) {
            if (!localOverride) yield* git(workspace, ["config", "--unset-all", "core.eol"]);
            yield* writeTextFile(NodePath.join(workspace, "README.md"), "saved\n");
            const checkpointRef = yield* makeSidecarRef(
              workspace,
              `included-config-${localOverride}`,
            );
            yield* sidecars.capture({ cwd: workspace, checkpointRef });
            yield* writeTextFile(NodePath.join(workspace, "README.md"), "later\n");
            expect(yield* sidecars.restore({ cwd: workspace, checkpointRef })).toBe(true);
            expect(yield* fileSystem.readFileString(NodePath.join(workspace, "README.md"))).toBe(
              localOverride ? "saved\r\n" : "saved\n",
            );
          }
        }),
    );

    it.effect("clears inherited sidecar line endings after project settings are removed", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-unset-line-endings-");
        const workspace = NodePath.join(root, "workspace");
        const globalConfig = NodePath.join(root, "global.gitconfig");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* initRepoWithCommit(workspace);
        yield* writeTextFile(globalConfig, "");
        const realProcess = yield* VcsProcess.VcsProcess;
        const sidecars = yield* SidecarCheckpointRepository.make.pipe(
          Effect.provideService(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                realProcess.run({
                  ...input,
                  env: { ...input.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
                }),
            }),
          ),
        );
        const windowsHost = HostProcess.Platform.defaultValue() === "win32";
        for (const setting of ["autocrlf", "eol"]) {
          yield* git(workspace, [
            "config",
            "core.autocrlf",
            setting === "autocrlf" ? "true" : "false",
          ]);
          yield* git(workspace, ["config", "core.eol", windowsHost ? "lf" : "crlf"]);
          if (setting === "eol") {
            yield* writeTextFile(NodePath.join(workspace, ".gitattributes"), "README.md text\n");
          }
          const initialRef = yield* makeSidecarRef(workspace, `before-unset-${setting}`);
          yield* sidecars.capture({ cwd: workspace, checkpointRef: initialRef });

          yield* git(workspace, ["config", "--unset-all", "core.autocrlf"]);
          yield* git(workspace, ["config", "--unset-all", "core.eol"]);
          yield* writeTextFile(NodePath.join(workspace, "README.md"), "saved\n");
          const checkpointRef = yield* makeSidecarRef(workspace, `after-unset-${setting}`);
          yield* sidecars.capture({ cwd: workspace, checkpointRef });
          yield* writeTextFile(NodePath.join(workspace, "README.md"), "later\n");

          expect(yield* sidecars.restore({ cwd: workspace, checkpointRef })).toBe(true);
          expect(yield* fileSystem.readFileString(NodePath.join(workspace, "README.md"))).toBe(
            setting === "eol" && windowsHost ? "saved\r\n" : "saved\n",
          );
        }
      }),
    );

    it.effect("rejects an escaping symlink before deleting current workspace files", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-symlink-");
        const workspace = NodePath.join(root, "workspace");
        const outside = NodePath.join(root, "outside.txt");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* initRepoWithCommit(workspace);
        yield* writeTextFile(outside, "outside remains\n");
        const symlinkSupported = yield* fileSystem
          .symlink("../outside.txt", NodePath.join(workspace, "escape-link"))
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        if (!symlinkSupported) return;
        yield* git(workspace, ["config", "core.symlinks", "true"]);

        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const checkpointRef = yield* makeSidecarRef(workspace, "escaping-symlink");
        yield* checkpointStore.captureCheckpoint({ cwd: workspace, checkpointRef });
        yield* fileSystem.remove(NodePath.join(workspace, "escape-link"), { force: true });
        yield* writeTextFile(NodePath.join(workspace, "README.md"), "must remain later\n");
        yield* writeTextFile(NodePath.join(workspace, "later.txt"), "must not be deleted\n");

        const restoreError = yield* checkpointStore
          .restoreCheckpoint({ cwd: workspace, checkpointRef })
          .pipe(Effect.flip);
        expect(restoreError).toMatchObject({
          operation: "SidecarCheckpointRepository.validatePrepared",
          detail: "Checkpoint symbolic link escapes its worktree.",
        });
        expect(yield* fileSystem.readFileString(NodePath.join(workspace, "README.md"))).toBe(
          "must remain later\n",
        );
        expect(yield* fileSystem.readFileString(NodePath.join(workspace, "later.txt"))).toBe(
          "must not be deleted\n",
        );
        expect(yield* fileSystem.readFileString(outside)).toBe("outside remains\n");
      }),
    );

    it.effect("restores 120000 entries as plain files when core.symlinks is false", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-symlink-false-");
        const workspace = NodePath.join(root, "workspace");
        const outside = NodePath.join(root, "outside.txt");
        const linkPath = NodePath.join(workspace, "portable-link");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* initRepoWithCommit(workspace);
        yield* git(workspace, ["config", "core.symlinks", "false"]);
        yield* writeTextFile(outside, "outside remains\n");
        yield* writeTextFile(linkPath, "../outside.txt");

        // Build a legacy tree with a real Git symlink entry without requiring
        // the host process to have symlink creation privileges.
        const blob = yield* git(workspace, ["hash-object", "-w", "--", "portable-link"]);
        yield* git(workspace, [
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${blob},portable-link`,
        ]);
        const tree = yield* git(workspace, ["write-tree"]);
        const commit = yield* git(workspace, ["commit-tree", tree, "-m", "portable symlink"]);
        const legacyCheckpointRef = checkpointRefForThreadTurn(
          ThreadId.make("portable-symlink-thread"),
          1,
        );
        yield* git(workspace, ["update-ref", String(legacyCheckpointRef), commit]);

        const sidecars = yield* SidecarCheckpointRepository.SidecarCheckpointRepository;
        const sidecarCheckpointRef = yield* makeSidecarRef(workspace, "portable-symlink");
        yield* sidecars.importLegacy({
          cwd: workspace,
          legacyCheckpointRef,
          sidecarCheckpointRef,
        });
        yield* writeTextFile(linkPath, "later contents\n");

        expect(
          yield* sidecars.restore({ cwd: workspace, checkpointRef: sidecarCheckpointRef }),
        ).toBe(true);
        expect((yield* Effect.promise(() => NodeFSP.lstat(linkPath))).isSymbolicLink()).toBe(false);
        expect(yield* fileSystem.readFileString(linkPath)).toBe("../outside.txt");
        expect(yield* fileSystem.readFileString(outside)).toBe("outside remains\n");
      }),
    );

    it.effect("keeps sidecar commits invisible to project refs and mirror clones", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir("checkpoint-sidecar-mirror-");
        const workspace = NodePath.join(root, "workspace");
        const mirror = NodePath.join(root, "project-mirror.git");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* initRepoWithCommit(workspace);
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const checkpointRef = yield* makeSidecarRef(workspace, "mirror-invisible");
        yield* writeTextFile(NodePath.join(workspace, "private.txt"), "sidecar only\n");
        yield* checkpointStore.captureCheckpoint({ cwd: workspace, checkpointRef });

        const config = yield* ServerConfig.ServerConfig;
        const identities = yield* CheckpointRepositoryIdentity.CheckpointRepositoryIdentityResolver;
        const identity = yield* identities.resolve(workspace);
        const sidecarGitDir = NodePath.join(
          config.checkpointsDir,
          "repositories",
          `${identity.repositoryKey}.git`,
        );
        const sidecarRefs = yield* git(workspace, [
          `--git-dir=${sidecarGitDir}`,
          "for-each-ref",
          "--format=%(objectname)",
          "refs/t3/s",
        ]);
        expect(sidecarRefs).toMatch(/^[a-f0-9]{40,64}$/);
        expect(yield* git(workspace, [`--git-dir=${sidecarGitDir}`, "remote"])).toBe("");

        yield* git(root, ["clone", "--mirror", workspace, mirror]);
        expect(yield* git(root, [`--git-dir=${mirror}`, "for-each-ref", "refs/t3"])).toBe("");
        expect(
          yield* git(root, [`--git-dir=${mirror}`, "rev-list", "--objects", "--all"]),
        ).not.toContain(sidecarRefs);
      }),
    );
  });

  describe("captureCheckpoint", () => {
    it.effect("leaves nested checkouts that have their own checkpoints out of a capture", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(NodePath.join(tmp, ".gitignore"), "ignored-clone/\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "ignore a clone"]);
        const fileSystem = yield* FileSystem.FileSystem;
        for (const clone of ["plain-clone", "ignored-clone"]) {
          yield* fileSystem.makeDirectory(NodePath.join(tmp, clone));
          yield* initRepoWithCommit(NodePath.join(tmp, clone));
        }
        const refs = {
          fromCheckpointRef: CheckpointRef.make("refs/t3/test/nested/0"),
          toCheckpointRef: CheckpointRef.make("refs/t3/test/nested/1"),
        };
        // Captured before the clone was tracked, so this snapshot holds it as a gitlink.
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: refs.fromCheckpointRef,
        });
        const excludePaths = ["plain-clone", "ignored-clone"];
        yield* writeTextFile(NodePath.join(tmp, "README.md"), "# changed\n");
        yield* writeTextFile(NodePath.join(tmp, "plain-clone", "README.md"), "# clone edit\n");
        yield* git(NodePath.join(tmp, "plain-clone"), ["commit", "-am", "clone commit"]);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: refs.toCheckpointRef,
          excludePaths,
        });

        expect(yield* git(tmp, ["ls-tree", "-r", "--name-only", refs.toCheckpointRef])).toBe(
          ".gitignore\nREADME.md",
        );
        const diff = { cwd: tmp, ...refs, ignoreWhitespace: false, format: "numstat" as const };
        expect(
          parseTurnDiffFilesFromNumstat(
            yield* checkpointStore.diffCheckpoints({ ...diff, excludePaths }),
          ).map((file) => file.path),
        ).toEqual(["README.md"]);
        expect(
          parseTurnDiffFilesFromNumstat(yield* checkpointStore.diffCheckpoints(diff)).map(
            (file) => file.path,
          ),
        ).toEqual(["plain-clone", "README.md"]);
      }),
    );

    it.effect("reads a folder as clean only when nothing in it differs from HEAD", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(NodePath.join(tmp, "pinned.txt"), "committed\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "pinned"]);
        const head = yield* git(tmp, ["rev-parse", "HEAD"]);

        expect(yield* checkpointStore.resolveCleanHead(tmp)).toBe(head);
        const checkpointRef = CheckpointRef.make("refs/t3/test/clean/head");
        yield* checkpointStore.captureHeadCheckpoint({ cwd: tmp, checkpointRef, head, seenAt: 1 });
        expect(yield* git(tmp, ["ls-tree", "-r", checkpointRef])).toBe(
          yield* git(tmp, ["ls-tree", "-r", "HEAD"]),
        );
        // HEAD is the parent and the date is when the folder was seen, as authored paths expect.
        expect(yield* git(tmp, ["log", "-1", "--format=%P %ct", checkpointRef])).toBe(`${head} 1`);

        yield* writeTextFile(NodePath.join(tmp, "untracked.txt"), "new\n");
        expect(yield* checkpointStore.resolveCleanHead(tmp)).toBeNull();
        yield* git(tmp, ["clean", "-fd"]);
        expect(yield* checkpointStore.resolveCleanHead(tmp)).toBe(head);
        // Status does not report an edit behind this flag; a capture would still record it.
        yield* git(tmp, ["update-index", "--assume-unchanged", "pinned.txt"]);
        yield* writeTextFile(NodePath.join(tmp, "pinned.txt"), "edited behind the flag\n");
        expect(yield* checkpointStore.resolveCleanHead(tmp)).toBeNull();

        // A commit after the folder was seen is the turn's own, however early that date is.
        yield* writeTextFile(NodePath.join(tmp, "later.txt"), "later\n");
        yield* git(tmp, ["add", "later.txt"]);
        yield* git(tmp, ["commit", "-m", "later"], { committedAt: "@1000 +0000" });
        const toCheckpointRef = CheckpointRef.make("refs/t3/test/clean/after");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });
        expect(
          yield* checkpointStore.listAuthoredPaths({
            cwd: tmp,
            fromCheckpointRef: checkpointRef,
            toCheckpointRef,
          }),
        ).toContain("later.txt");
      }),
    );

    it.effect("writes, copies and deletes checkpoint refs without running repository hooks", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        yield* initRepoWithCommit(tmp);
        const head = yield* git(tmp, ["rev-parse", "HEAD"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const hookLog = NodePath.join(tmp, ".git", "hook.log");
        const hooks = NodePath.join(tmp, ".git", "hooks");
        const hook = NodePath.join(hooks, "reference-transaction");
        yield* fileSystem.makeDirectory(hooks, { recursive: true });
        yield* writeTextFile(hookLog, "");
        yield* writeTextFile(hook, `#!/bin/sh\ncat >> '${hookLog}'\n`);
        yield* fileSystem.chmod(hook, 0o755);
        yield* git(tmp, ["config", "core.hooksPath", hooks]);
        const ref = (name: string) => CheckpointRef.make(`refs/t3/test/hooks/${name}`);
        const captured = ref("1");
        const copy = { cwd: tmp, fromCheckpointRef: captured };

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: captured });
        yield* checkpointStore.markCheckpointScope({
          cwd: tmp,
          checkpointRef: captured,
          markRef: ref("mark"),
        });
        yield* checkpointStore.captureHeadCheckpoint({ cwd: tmp, checkpointRef: ref("2"), head });
        expect(
          yield* checkpointStore.copyCheckpointRef({ ...copy, toCheckpointRef: ref("3") }),
        ).toBe(true);
        expect(
          yield* checkpointStore.copyCheckpointRefIfUnchanged({
            ...copy,
            toCheckpointRef: ref("4"),
          }),
        ).toBe(true);
        yield* checkpointStore.deleteCheckpointRefs({
          cwd: tmp,
          checkpointRefs: [captured, ref("2"), ref("mark")],
        });
        // An invalid name aborts the batch, so the others are deleted one by one.
        yield* checkpointStore.deleteCheckpointRefs({
          cwd: tmp,
          checkpointRefs: [ref("3"), ref("4"), ref("in..valid")],
        });

        expect(yield* git(tmp, ["for-each-ref", "refs/t3/"])).toBe("");
        expect(yield* fileSystem.readFileString(hookLog)).toBe("");
        // The hook does run for the user's own Git commands.
        yield* git(tmp, ["update-ref", "refs/heads/user", "HEAD"]);
        expect(yield* fileSystem.readFileString(hookLog)).toContain("refs/heads/user");
      }),
    );
  });
});
