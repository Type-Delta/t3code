import { vi } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CheckpointScope } from "@t3tools/contracts/orchestrationV2";
import {
  VcsCheckpointSizeLimitError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  checkpointStoreTestLayer,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

it.effect.each([false, true, "interrupt"] as const)(
  "materializes baseline, lookup fails=%s",
  (lookupFails) => {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:materialize-baseline"),
      threadId: ThreadId.make("thread:materialize-baseline"),
      runId: RunId.make("run:materialize-baseline:3"),
      nodeId: NodeId.make("node:materialize-baseline:3"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:materialize-baseline"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const hasCheckpointRef = vi.fn((_input: CheckpointStore.RestoreCheckpointInput) =>
      lookupFails === "interrupt"
        ? Effect.interrupt
        : lookupFails
          ? Effect.fail(
              new VcsProcessTimeoutError({
                operation: "test.ref",
                command: "git",
                cwd: "/repo",
                timeoutMs: 30000,
              }),
            )
          : Effect.succeed(true),
    );
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            allocateCheckpointRef: (input) =>
              Effect.succeed(CheckpointRef.make(`t3-sidecar:v1:${input.snapshotId}`)),
            hasCheckpointRef,
            captureCheckpoint: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    return Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      if (lookupFails === "interrupt") {
        const exit = yield* Effect.exit(
          checkpoints.materializeBaselineCheckpoint({
            scope,
            nodeId: scope.nodeId!,
            capturedAt: scope.createdAt,
            ordinalWithinScope: 2,
          }),
        );
        assert.isTrue(Exit.hasInterrupts(exit));
        const captureExit = yield* Effect.exit(
          checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          }),
        );
        assert.isTrue(Exit.hasInterrupts(captureExit));
        return;
      }
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        nodeId: scope.nodeId!,
        capturedAt: scope.createdAt,
        ordinalWithinScope: 2,
      });

      assert.equal(baseline.ordinalWithinScope, 2);
      const sidecarRef = CheckpointRef.make(
        `t3-sidecar:v1:${yield* CheckpointService.sidecarSnapshotIdForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 2,
        })}`,
      );
      // A found boundary is its sidecar snapshot; an unavailable one keeps the stable legacy ref.
      assert.equal(
        baseline.ref,
        lookupFails
          ? yield* CheckpointService.checkpointRefForScopeOrdinal({
              scopeId: scope.id,
              ordinalWithinScope: 2,
            })
          : sidecarRef,
      );
      assert.equal(baseline.status, lookupFails ? "error" : "ready");
      assert.deepEqual(hasCheckpointRef.mock.calls[0]?.[0], {
        cwd: scope.cwd,
        checkpointRef: sidecarRef,
      });
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("capture-failure", "/repo/ignored");
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerNoTrackedFolders,
              checkpointStoreTestLayer({
                isGitRepository: () => Effect.succeed(true),
                allocateCheckpointRef: (input) =>
                  Effect.succeed(CheckpointRef.make(`t3-sidecar:v1:${input.snapshotId}`)),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect(
  "after a turn over the size limit, turns start without a snapshot and files still rewind",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("oversized", "/repo/oversized");
      const repository = scopeFor("oversized-repository", "/repo/oversized/tracked", {
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
      });
      const oversized = yield* Ref.make(true);
      const cleanHead = yield* Ref.make<string | null>(null);
      const captures = yield* Ref.make<ReadonlyArray<string>>([]);
      const headRefs = new Set<string>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "fresh", path: "/repo/oversized/fresh", isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Effect.succeed(
                  headRefs.has(checkpointRef) || /^test:orchestration.*-0$/.test(checkpointRef),
                ),
              resolveCleanHead: () => Ref.get(cleanHead),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Effect.sync(() => {
                  headRefs.add(checkpointRef);
                }),
              markCheckpointScope: ({ markRef }) =>
                Effect.sync(() => {
                  headRefs.add(markRef);
                }),
              saveIndex: () => Effect.succeed(Effect.void),
              restoreCheckpoint: () => Effect.succeed(true),
              deleteCheckpointRefs: () => Effect.void,
              captureCheckpoint: ({ cwd, checkpointRef, anySize }) =>
                Effect.gen(function* () {
                  const name = checkpointRef.startsWith("test:pre-rewind-")
                    ? "pre-rewind"
                    : checkpointRef.slice(checkpointRef.lastIndexOf("-") + 1);
                  yield* Ref.update(captures, (seen) => [...seen, name]);
                  if ((yield* Ref.get(oversized)) && !anySize) {
                    return yield* new VcsCheckpointSizeLimitError({
                      operation: "test.capture",
                      cwd,
                      limit: 1,
                      observed: 2,
                    });
                  }
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const endTurn = (ordinal: number) =>
          checkpoints.capture({
            scope,
            ordinalWithinScope: ordinal,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: ordinal,
            capturedAt: scope.createdAt,
          });

        assert.strictEqual((yield* endTurn(1)).status, "error");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1 });
        assert.deepEqual(yield* Ref.get(captures), ["1"]);

        const start = yield* checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope: 0,
          nodeId: scope.nodeId,
          capturedAt: scope.createdAt,
        });
        yield* checkpoints.restore({ targets: [{ scope, checkpoint: start }], scopes: [scope] });
        assert.deepEqual(yield* Ref.get(captures), ["1", "pre-rewind"]);

        // A tracked repository's next turn is recorded even when it ends clean, or a rewind past it
        // would take a later turn's start for the state before it.
        let hitSizeLimit = false;
        const endRepositoryTurn = (
          ordinalWithinScope: number,
          scope = repository,
          baselineRecorded = true,
        ) =>
          checkpoints
            .captureRepository({
              scope,
              runId: repository.runId!,
              nodeId: repository.nodeId!,
              ordinalWithinScope,
              capturedAt: repository.createdAt,
              baselineCapturedAt: repository.createdAt,
              baselineRecorded,
            })
            .pipe(
              Effect.tap((recorded) =>
                Effect.gen(function* () {
                  hitSizeLimit = Option.isSome(recorded)
                    ? yield* checkpoints.hitSizeLimit(recorded.value.checkpoint)
                    : false;
                }),
              ),
              Effect.map(Option.map(({ checkpoint }) => checkpoint.status)),
            );
        assert.deepEqual(yield* endRepositoryTurn(2), Option.some("error"));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(3), Option.some("ready"));

        // So is one whose first refusal in this process came at turn start, as after a restart.
        const thread = { projectId: ProjectId.make("project:oversized"), worktreePath: null };
        const [fresh] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        yield* Ref.set(cleanHead, null);
        // The thread's own folder is refused as well, which fails the call.
        yield* Effect.flip(checkpoints.captureBaseline({ scope, ordinalWithinScope: 3, thread }));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        // The capture runs again when its events did not commit, and must record the turn again.
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        assert.isTrue(hitSizeLimit);
        // A turn whose start fit has no such mark.
        assert.deepEqual(yield* endRepositoryTurn(6, fresh, false), Option.none());

        // Turn 8 became a steer and left no record, so turn 9 has only its own mark: its start was
        // not tried again after turn 7 was refused.
        yield* Ref.set(cleanHead, null);
        assert.deepEqual(yield* endRepositoryTurn(7, fresh, false), Option.some("error"));
        yield* Ref.set(captures, []);
        yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 8, thread })
          .pipe(Effect.ignore);
        // Only the thread's own folder tries.
        assert.deepEqual(yield* Ref.get(captures), ["8"]);
        yield* Ref.set(cleanHead, "committed");
        for (const _attempt of ["first", "again"]) {
          assert.deepEqual(yield* endRepositoryTurn(9, fresh, false), Option.some("ready"));
        }

        // After a restart a large file can also run out the baseline's time before its size is
        // known, which leaves only the refused turn's record to go by.
        const restarted = {
          ...repository,
          id: CheckpointScopeId.make("checkpoint-scope:restarted"),
        };
        assert.deepEqual(yield* endRepositoryTurn(3, restarted), Option.some("ready"));
        yield* Ref.set(captures, []);

        // Snapshots at turn start return once a turn fits again.
        yield* Ref.set(oversized, false);
        assert.strictEqual((yield* endTurn(2)).status, "ready");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 3 });
        assert.deepEqual(yield* Ref.get(captures), ["2", "3"]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("bounds a slow baseline snapshot and skips an in-flight capture of the same ref", () =>
  Effect.gen(function* () {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:slow-baseline"),
      threadId: ThreadId.make("thread:slow-baseline"),
      runId: RunId.make("run:slow-baseline:1"),
      nodeId: NodeId.make("node:slow-baseline:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:slow-baseline"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/slow",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
    const snapshots = yield* Ref.make(0);
    const firstSnapshotStarted = yield* Deferred.make<void>();
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            allocateCheckpointRef: ({ snapshotId }) =>
              Effect.succeed(CheckpointRef.make(`test:${snapshotId}`)),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
            captureCheckpoint: ({ checkpointRef }) =>
              Effect.gen(function* () {
                yield* Ref.update(snapshots, (count) => count + 1);
                yield* Deferred.succeed(firstSnapshotStarted, undefined);
                yield* Effect.sleep("10 seconds");
                yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                return null;
              }),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
      const postTurn = yield* checkpoints
        .capture({
          scope,
          ordinalWithinScope: 1,
          runId: scope.runId!,
          nodeId: scope.nodeId!,
          appRunOrdinal: 1,
          capturedAt: scope.createdAt,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstSnapshotStarted);
      const waitingBaseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 1 })
        .pipe(Effect.result, Effect.forkChild);
      assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");

      for (const ordinalWithinScope of [2, 3]) {
        const slowBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        const result = yield* Fiber.join(slowBaseline);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.isTrue(Cause.isTimeoutError(result.failure.cause));
        }
      }
      const backedOffBaseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4 })
        .pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual((yield* Fiber.join(backedOffBaseline))._tag, "Success");
      assert.strictEqual(yield* Ref.get(snapshots), 3);
      assert.strictEqual((yield* Ref.get(refs)).size, 1);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("queue-gap", "/repo/queue-gap");
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            allocateCheckpointRef: ({ snapshotId }) =>
              Effect.succeed(CheckpointRef.make(`test:${snapshotId}`)),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () => record("copy").pipe(Effect.as(row.copy)),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4, sourceOrdinalWithinScope: row.source })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

// A boundary is looked up as a sidecar snapshot, then as one older servers left in the repository.
const boundaryLookup = ["check", "check"];
const missedLookups = ["probe", ...boundaryLookup, "probe", ...boundaryLookup, ...boundaryLookup];
it.effect.each([
  { label: "an inherited snapshot", exists: true, calls: ["probe", "check"] },
  {
    label: "a missing snapshot",
    exists: false,
    calls: [...missedLookups, "snapshot without lib"],
  },
  {
    label: "a workspace resolved at turn start",
    exists: false,
    folders: [{ name: "api", path: "/wrapper/api", isGitRepository: true }],
    calls: [...missedLookups, "snapshot without api"],
  },
  {
    label: "no tracked folders at turn start",
    exists: false,
    folders: [],
    calls: [...missedLookups, "snapshot"],
  },
  { label: "an unreadable repository", exists: undefined, calls: ["probe", "probe"] },
])("captures a baseline with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("inherited-baseline", "/wrapper");
    const thread = { projectId: ProjectId.make("project:inherited"), worktreePath: null };
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const checked = yield* Deferred.make<void>();
    const unreadable = new VcsUnsupportedOperationError({
      operation: "VcsDriverRegistry.resolve",
      kind: "unknown",
      detail: "No supported VCS repository was detected.",
    });
    const answer = (value: boolean) =>
      row.exists === undefined ? Effect.fail(unreadable) : Effect.succeed(value);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          workspaceFoldersTestLayer({
            // The scan ends only once the thread's folder has been checked beside it.
            forThread: () =>
              Deferred.await(checked).pipe(
                Effect.as({
                  folders: [{ name: "lib", path: "/wrapper/lib", isGitRepository: true }],
                  extraRoots: [],
                }),
              ),
            submodules: () => Effect.succeed([]),
          }),
          checkpointStoreTestLayer({
            isGitRepository: () =>
              record("probe").pipe(
                Effect.andThen(Deferred.succeed(checked, undefined)),
                Effect.andThen(answer(true)),
              ),
            hasCheckpointRef: () =>
              record("check").pipe(Effect.andThen(answer(row.exists === true))),
            resolveCleanHead: () => Effect.succeed("a".repeat(40)),
            captureCheckpoint: ({ excludePaths }) =>
              record(
                excludePaths?.length ? `snapshot without ${excludePaths.join()}` : "snapshot",
              ).pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captured = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope: 1,
          thread,
          folders: row.folders,
        })
        .pipe(Effect.result);
      assert.equal(captured._tag, row.exists === undefined ? "Failure" : "Success");
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("a turn takes its baseline when the folder recovers during the scan", () =>
  Effect.gen(function* () {
    const cwd = "/repo/recovering";
    const scope = scopeFor("recovering", cwd);
    const other = scopeFor("recovering-other", cwd);
    const scanStarted = yield* Deferred.make<void>();
    const scanned = yield* Deferred.make<void>();
    const snapshots = yield* Ref.make(0);
    let slow = true;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          workspaceFoldersTestLayer({
            forThread: () =>
              Deferred.succeed(scanStarted, undefined).pipe(
                Effect.andThen(Deferred.await(scanned)),
                Effect.as({ folders: [], extraRoots: [] }),
              ),
          }),
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            captureCheckpoint: () =>
              slow
                ? Effect.fail(
                    new VcsProcessTimeoutError({
                      operation: "test.capture",
                      command: "git",
                      cwd,
                      timeoutMs: 30_000,
                    }),
                  )
                : Ref.update(snapshots, (count) => count + 1).pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      for (const ordinalWithinScope of [1, 2]) {
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope }).pipe(Effect.flip);
      }
      const baseline = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope: 3,
          thread: { projectId: ProjectId.make("project:recovering"), worktreePath: null },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(scanStarted);
      slow = false;
      yield* checkpoints.capture({
        scope: other,
        ordinalWithinScope: 1,
        runId: other.runId!,
        nodeId: other.nodeId!,
        appRunOrdinal: 1,
        capturedAt: other.createdAt,
      });
      assert.strictEqual(yield* Ref.get(snapshots), 1);
      yield* Deferred.succeed(scanned, undefined);
      yield* Fiber.join(baseline);
      assert.strictEqual(yield* Ref.get(snapshots), 2);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("repositories", "/wrapper");
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper", "probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// A project can hold dozens of repositories with work in progress that a turn never touches.
it.effect("copies the baseline of a repository whose uncommitted work a turn left alone", () =>
  Effect.gen(function* () {
    const repository = scopeFor("untouched", "/wrapper/untouched", {
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
    });
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => {
      const normalized = checkpointRef.replace(/:baseline$/, "");
      return normalized.match(/(\d+)$/)?.[1] ?? normalized;
    };
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            allocateCheckpointRef: ({ snapshotId }) =>
              Effect.succeed(CheckpointRef.make(`test:${snapshotId}`)),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(true),
            copyCheckpointRefIfUnchanged: ({ fromCheckpointRef, toCheckpointRef, excludePaths }) =>
              record(
                `copy ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)} without ${excludePaths?.join()}`,
              ).pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (ordinalWithinScope: number) =>
        checkpoints.captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
          excludePaths: ["nested"],
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.deepEqual(yield* Ref.get(calls), ["copy 0 to 1 without nested"]);

      // Once a turn changes it, the repository is snapshotted as before.
      yield* Ref.set(untouched, false);
      yield* captureTurn(2);
      assert.deepEqual((yield* Ref.get(calls)).slice(1), [
        "copy 1 to 2 without nested",
        "snapshot",
      ]);
    }).pipe(Effect.provide(layerTest));
  }),
);
it.effect("keeps the pre-rewind snapshot of a folder a failed rewind could not put back", () => {
  const targets = ["first", "second"].map((name) => ({
    scope: { id: CheckpointScopeId.make(`checkpoint-scope:rewind:${name}`), cwd: `/repo/${name}` },
    checkpoint: {
      id: CheckpointId.make(`checkpoint:rewind:${name}`),
      ordinalWithinScope: 1,
      ref: CheckpointRef.make(`refs/t3/test/rewind/${name}`),
      status: "ready" as const,
    },
  }));
  const failure = new VcsProcessTimeoutError({
    operation: "test.restore",
    command: "git",
    cwd: "/repo",
    timeoutMs: 30000,
  });
  const preRewindRefs = new Map<string, string>();
  const captured: Array<string> = [];
  const existing = new Set<string>();
  const deleted: Array<{ readonly cwd: string; readonly ref: string }> = [];
  const layerTest = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        layerNoTrackedFolders,
        checkpointStoreTestLayer({
          allocateCheckpointRef: ({ snapshotId }) =>
            Effect.succeed(CheckpointRef.make(`test:${snapshotId}`)),
          saveIndex: () => Effect.succeed(Effect.void),
          prepareRestoreCheckpoint: () => Effect.void,
          hasCheckpointRef: (input) =>
            Effect.sync(
              () =>
                targets.some((target) => target.checkpoint.ref === input.checkpointRef) ||
                existing.has(input.checkpointRef),
            ),
          listCheckpointRefs: ({ prefix }) =>
            Effect.sync(() =>
              [...existing]
                .filter((ref) => ref.startsWith(prefix))
                .map((ref) => ({ checkpointRef: CheckpointRef.make(ref), committedAtSeconds: 0 })),
            ),
          captureCheckpoint: (input) =>
            Effect.sync(() => {
              captured.push(input.cwd);
              existing.add(input.checkpointRef);
              preRewindRefs.set(input.cwd, input.checkpointRef);
              return null;
            }),
          // The second folder's rewind fails, and then so does putting the first one back.
          restoreCheckpoint: (input) =>
            input.checkpointRef === targets[1]!.checkpoint.ref ||
            input.checkpointRef === preRewindRefs.get("/repo/first")
              ? Effect.fail(failure)
              : Effect.succeed(true),
          deleteCheckpointRefs: (input) =>
            Effect.sync(() => {
              for (const ref of input.checkpointRefs) {
                existing.delete(ref);
                deleted.push({ cwd: input.cwd, ref });
              }
            }),
        }),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
  );
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const requestId = CommandId.make("command:rewind");
    const result = yield* Effect.result(
      checkpoints.restore({ requestId, targets, scopes: targets.map((target) => target.scope) }),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.deepEqual(deleted, [{ cwd: "/repo/second", ref: preRewindRefs.get("/repo/second")! }]);

    // A retry starts from a half-restored folder; the kept snapshot is not taken again.
    yield* Effect.result(
      checkpoints.restore({ requestId, targets, scopes: targets.map((target) => target.scope) }),
    );
    assert.deepEqual(captured, ["/repo/first", "/repo/second", "/repo/second"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "stays silent when a tracked repository declines a baseline, but warns on real failures",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:unsupported-repository-baseline"),
        threadId: ThreadId.make("thread:unsupported-repository-baseline"),
        runId: RunId.make("run:unsupported-repository-baseline:1"),
        nodeId: NodeId.make("node:unsupported-repository-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:unsupported-repository-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/root",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const thread = {
        projectId: ProjectId.make("project:unsupported-repository-baseline"),
        worktreePath: null,
      };
      for (const { captureError, expectedWarnings } of [
        {
          captureError: new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.resolve",
            kind: "unknown" as const,
            detail: "No supported VCS repository was detected at /repo/tracked.",
          }),
          expectedWarnings: 0,
        },
        {
          captureError: new VcsProcessTimeoutError({
            operation: "test.capture",
            command: "git",
            cwd: "/repo/tracked",
            timeoutMs: 30000,
          }),
          expectedWarnings: 1,
        },
      ]) {
        const warnings: Array<ReadonlyArray<unknown>> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(Array.isArray(message) ? message : [message]);
          }
        });
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              Layer.merge(
                NodeServices.layer,
                workspaceFoldersTestLayer({
                  forThread: () =>
                    Effect.succeed({
                      folders: [
                        {
                          path: "/repo/tracked",
                          name: "tracked",
                          isGitRepository: true,
                          repositoryPath: "/repo/tracked",
                        },
                      ],
                      extraRoots: [],
                    }),
                  submodules: () => Effect.succeed([]),
                }),
              ),
              checkpointStoreTestLayer({
                isGitRepository: (cwd) => Effect.succeed(cwd === "/repo/tracked"),
                allocateCheckpointRef: ({ snapshotId }) =>
                  Effect.succeed(CheckpointRef.make(`test:${snapshotId}`)),
                resolveCleanHead: () => Effect.succeed(null),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
          assert.strictEqual(warnings.length, expectedWarnings);
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

// Git reads the LFS filter from the tracked file or from the repository's private one.
it.effect.each([[".gitattributes"], [".git/info/attributes"]] as const)(
  "records and rewinds a turn in a clean Git LFS repository set up by %s",
  ([attributes]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-lfs-turn-" });
      const cwd = path.join(root, "repository");
      const readme = path.join(cwd, "README.md");
      const payload = path.join(cwd, "payload.bin");
      yield* fileSystem.makeDirectory(cwd);
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", cwd, args });
      yield* git("init");
      yield* git("config", "user.email", "test@test.com");
      yield* git("config", "user.name", "Test");
      // Stands in for git-lfs: HEAD holds a short pointer while the folder holds the real bytes.
      yield* git("config", "filter.lfs.clean", "git hash-object --stdin");
      yield* fileSystem.writeFileString(path.join(cwd, attributes), "*.bin filter=lfs -text\n");
      yield* fileSystem.writeFileString(readme, "# start\n");
      yield* fileSystem.writeFileString(payload, "payload before\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "initial");
      assert.notInclude((yield* git("show", "HEAD:payload.bin")).stdout, "payload");
      assert.equal((yield* git("status", "--porcelain")).stdout, "");

      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer))),
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [{ name: "repository", path: cwd, isGitRepository: true }],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            ServerConfig.ServerConfig.layerTest(root, { prefix: "t3-lfs-turn-server-" }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scope = scopeFor("lfs-turn", root);
        const thread = { projectId: ProjectId.make("project:lfs-turn"), worktreePath: null };
        const [repository] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        assert.isDefined(repository);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
        yield* fileSystem.writeFileString(readme, "# edited by the turn\n");
        yield* fileSystem.writeFileString(payload, "payload after the turn\n");

        const recorded = yield* checkpoints.captureRepository({
          scope: repository!,
          runId: scope.runId!,
          nodeId: scope.nodeId,
          ordinalWithinScope: 1,
          capturedAt: scope.createdAt,
          baselineCapturedAt: scope.createdAt,
          baselineRecorded: false,
        });
        assert(Option.isSome(recorded), "the turn's edits were recorded as no change");
        assert.deepEqual(recorded.value.checkpoint.files.map((file) => file.path).toSorted(), [
          "README.md",
          "payload.bin",
        ]);
        assert.equal(recorded.value.baseline?.status, "ready");

        yield* checkpoints.restore({
          targets: [{ scope: repository!, checkpoint: recorded.value.baseline! }],
          scopes: [scope, repository!],
        });
        assert.equal(yield* fileSystem.readFileString(readme), "# start\n");
        assert.equal(yield* fileSystem.readFileString(payload), "payload before\n");
      }).pipe(Effect.provide(layerTest));
    }).pipe(
      Effect.provide(
        VcsProcess.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
        ),
      ),
    ),
);
