import * as Queue from "effect/Queue";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  CheckpointObjectsUnavailableError,
  CheckpointSnapshotUnavailableError,
} from "../checkpointing/Errors.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly finalization?: RunFinalizationService.RunFinalizationService["Service"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2Shape["respond"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      input.finalization ??
        RunFinalizationService.RunFinalizationService.of({
          finalize: () => Effect.void,
          abandonCapture: () => Effect.void,
        }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({ reason }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: `simulated database is ${state}`,
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

const runningEffect = (
  now: DateTime.Utc,
  id: string,
  request: EffectOutbox.OrchestrationEffectV2["request"],
): EffectOutbox.OrchestrationEffectV2 => {
  const timestamp = DateTime.formatIso(now);
  return {
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId,
    request,
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
};
const keepThreads = (threads: ThreadManagementService.ThreadManagementService["Service"]) =>
  threads;
const failingCapture = (
  abandonCapture: RunFinalizationService.RunFinalizationService["Service"]["abandonCapture"],
) =>
  RunFinalizationService.RunFinalizationService.of({
    finalize: (input) =>
      new RunFinalizationService.RunFinalizationError({
        ...input,
        operation: "capture-checkpoint",
        cause: "simulated checkpoint backend failure",
      }),
    abandonCapture,
  });

// A run parked at `waiting` is only completed by its capture, so a capture
// that will not be retried must still complete it.
it.effect.each([true, false])(
  "completes a waiting run only after its final capture attempt fails, willRetry=%s",
  (willRetry) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = makeExecutorLayer({
        decorateThreads: keepThreads,
        finalization: failingCapture((input) =>
          Ref.update(events, (current) => [...current, `abandon:${input.runId}`]),
        ),
      });
      const exit = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor
          .execute(
            runningEffect(now, "effect:capture:final-attempt", {
              type: "checkpoint.capture",
              runId,
              scopeId: CheckpointScopeId.make("scope:effect-worker-capture"),
            }),
            { willRetry },
          )
          .pipe(Effect.exit);
      }).pipe(Effect.provide(layer));
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(yield* Ref.get(events), willRetry ? [] : [`abandon:${runId}`]);
    }),
);

it.effect.each([
  new CheckpointObjectsUnavailableError({
    operation: "restore",
    reason: "auth",
    remote: "origin (github.com/acme/app)",
    objectCount: 3,
  }),
  new CheckpointSnapshotUnavailableError(),
])(
  "reports unavailable checkpoint files on the first attempt without retrying ($_tag)",
  (unavailable) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const failures = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = makeExecutorLayer({
        rollback: () =>
          Effect.fail(
            new CheckpointRollbackService.CheckpointRollbackExecutionError({
              reason: "unexpected-failure",
              threadId,
              providerThreadId,
              checkpointId: rollbackCheckpointId,
              cause: new CheckpointService.CheckpointRestoreError({
                scopeId: rollbackScopeId,
                checkpointId: rollbackCheckpointId,
                cause: unavailable,
              }),
            }),
          ),
        decorateThreads: (threads) => ({
          ...threads,
          dispatch: (command) =>
            Ref.update(failures, (current) =>
              command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
            ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
        }),
      });
      const error = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* Effect.flip(
          executor.execute(
            runningEffect(now, "effect:rollback:unavailable", {
              type: "provider-thread.rollback",
              providerThreadId,
              checkpointId: rollbackCheckpointId,
              scopeId: rollbackScopeId,
              restoreFiles: true,
            }),
            { willRetry: true },
          ),
        );
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* Ref.get(failures), [unavailable.message]);
      assert.strictEqual(error.final, true);
    }),
);

it.effect("does not report an answer whose last delivery attempt is interrupted", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const reported = yield* Ref.make(0);
    const layer = makeExecutorLayer({
      respond: () => Effect.interrupt,
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(reported, (count) =>
            command.type === "runtime-request.delivery.fail" ? count + 1 : count,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    const exit = yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      return yield* Effect.exit(
        executor.execute(
          runningEffect(now, "effect:respond:interrupted", {
            type: "runtime-request.respond",
            providerSessionId: ProviderSessionId.make("provider-session:effect-worker"),
            requestId: RuntimeRequestId.make("runtime-request:effect-worker-interrupted"),
            answers: { next: "Ship it" },
          }),
          { willRetry: false },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.equal(yield* Ref.get(reported), 0);
  }),
);

it.effect("requeues a claim when a pre-execution worker check fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-pre-execution-failure";
    const workerId = "worker-pre-execution-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-pre-execution-failure"),
        threadId: ThreadId.make("thread:worker-pre-execution-failure"),
        request: { type: "terminal.cleanup" },
      },
    ]);
    const retries = yield* Ref.make<
      ReadonlyArray<Parameters<EffectOutbox.EffectOutboxV2Shape["retry"]>[0]>
    >([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        get: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "get",
              effectId,
              cause: "simulated cancellation-state read failure",
            }),
          ),
        retry: (input) =>
          Ref.update(retries, (existing) => [...existing, input]).pipe(Effect.as(true)),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.include(Cause.pretty(exit.cause), "simulated cancellation-state read failure");
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    const retry = (yield* Ref.get(retries))[0];
    assert.isDefined(retry);
    assert.equal(retry.effectId, effectId);
    assert.equal(retry.workerId, workerId);
    assert.equal(retry.delayMs, 0);
    assert.include(retry.error, "simulated cancellation-state read failure");
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

const layerWorkerWith = (executor: EffectWorker.OrchestrationEffectExecutorV2["Service"]) =>
  EffectWorker.layer.pipe(
    Layer.provideMerge(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    Layer.provide(Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, executor)),
  );

// DL020: a terminal run's capture must never delay the thread's next turn or Stop.
it.effect("starts a new turn and Stop while the previous run's capture hangs", () =>
  Effect.gen(function* () {
    const captureStarted = yield* Deferred.make<void>();
    const started = yield* Deferred.make<string>();
    const layer = layerWorkerWith(
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          effect.request.type === "checkpoint.capture"
            ? Deferred.succeed(captureStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Deferred.succeed(started, effect.request.type).pipe(Effect.asVoid),
      }),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const commandId = CommandId.make("command:effect-worker-hung-capture");
      yield* outbox.enqueue([
        {
          id: "effect:hung-capture:a-capture",
          commandId,
          threadId,
          request: {
            type: "checkpoint.capture",
            runId,
            scopeId: CheckpointScopeId.make("scope:effect-worker-hung-capture"),
          },
        },
      ]);
      const captureWorker = yield* Effect.forkChild(worker.runOnce({ lane: "housekeeping" }));
      yield* Deferred.await(captureStarted);

      yield* outbox.enqueue([
        {
          id: "effect:hung-capture:b-start",
          commandId,
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:effect-worker-next") },
        },
      ]);
      assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
      assert.equal(yield* Deferred.await(started), "provider-turn.start");

      yield* outbox.enqueue([
        {
          id: "effect:hung-capture:c-stop",
          commandId,
          threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: ProviderSessionId.make("provider-session:effect-worker"),
            providerThreadId,
            providerTurnId: ProviderTurnId.make("provider-turn:effect-worker"),
          },
        },
      ]);
      assert.isTrue(yield* worker.runOnce({ lane: "control" }));
      assert.equal(
        Option.map(yield* outbox.get("effect:hung-capture:c-stop"), (effect) => effect.status).pipe(
          Option.getOrUndefined,
        ),
        "succeeded",
      );
      yield* Fiber.interrupt(captureWorker);
    }).pipe(Effect.provide(layer));
  }),
);

// DL020: hung captures fill only the housekeeping lane, so another thread's turn still starts.
it.effect("keeps turn starts running while captures fill the housekeeping lane", () =>
  Effect.gen(function* () {
    const capturesStarted = yield* Queue.unbounded<string>();
    const releaseCaptures = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const layer = layerWorkerWith(
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          effect.request.type === "checkpoint.capture"
            ? Queue.offer(capturesStarted, effect.id).pipe(
                Effect.andThen(Deferred.await(releaseCaptures)),
              )
            : Deferred.succeed(started, undefined).pipe(Effect.asVoid),
      }),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const commandId = CommandId.make("command:effect-worker-capture-saturation");
      yield* outbox.enqueue([
        ...[1, 2, 3, 4].map((index) => ({
          id: `effect:capture-saturation:a-capture-${index}`,
          commandId,
          threadId: ThreadId.make(`thread:capture-saturation:${index}`),
          request: {
            type: "checkpoint.capture" as const,
            runId: RunId.make(`run:capture-saturation:${index}`),
            scopeId: CheckpointScopeId.make(`scope:capture-saturation:${index}`),
          },
        })),
        {
          id: "effect:capture-saturation:b-start",
          commandId,
          threadId: ThreadId.make("thread:capture-saturation:other"),
          request: { type: "provider-turn.start", runId: RunId.make("run:capture-saturation:5") },
        },
      ]);
      const daemon = yield* EffectWorker.runDaemonWithOptions({
        lanes: { housekeeping: { concurrency: 2, hardCap: 2 } },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      assert.isAtMost((yield* Queue.takeAll(capturesStarted)).length, 2);
      yield* Deferred.succeed(releaseCaptures, undefined);
      yield* Fiber.interrupt(daemon);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("times out a hung capture so its run can settle", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      decorateThreads: keepThreads,
      finalization: RunFinalizationService.RunFinalizationService.of({
        finalize: () => Effect.never,
        abandonCapture: (input) =>
          Ref.update(events, (current) => [...current, `abandon:${input.runId}`]),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const fiber = yield* executor
        .execute(
          runningEffect(now, "effect:capture:timeout", {
            type: "checkpoint.capture",
            runId,
            scopeId: CheckpointScopeId.make("scope:effect-worker-capture-timeout"),
          }),
          { willRetry: false },
        )
        .pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust(EffectWorker.CHECKPOINT_CAPTURE_TIMEOUT);
      const exit = yield* Fiber.join(fiber);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(yield* Ref.get(events), [`abandon:${runId}`]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a capture queued while its run cannot be completed", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const writesFail = yield* Ref.make(true);
    const layer = EffectWorker.layerWithOptions({ maxAttempts: 1 }).pipe(
      Layer.provideMerge(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      Layer.provide(
        makeExecutorLayer({
          decorateThreads: keepThreads,
          finalization: failingCapture((input) =>
            Ref.update(events, (current) => [...current, "abandon"]).pipe(
              Effect.andThen(Ref.get(writesFail)),
              Effect.flatMap((fail) =>
                fail
                  ? new RunFinalizationService.RunFinalizationError({
                      ...input,
                      operation: "capture-checkpoint",
                      cause: "simulated projection write failure",
                    })
                  : Effect.void,
              ),
            ),
          ),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const effectId = "effect:abandon-writes-fail:capture";
      const status = outbox
        .get(effectId)
        .pipe(Effect.map(Option.match({ onNone: () => undefined, onSome: (row) => row.status })));
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("command:abandon-writes-fail"),
          threadId,
          request: {
            type: "checkpoint.capture",
            runId,
            scopeId: CheckpointScopeId.make("scope:abandon-writes-fail"),
          },
        },
      ]);
      const runAttempt = Effect.gen(function* () {
        const attempt = yield* Effect.forkChild(worker.runOnce());
        yield* TestClock.adjust("1 minute");
        assert.isTrue(yield* Fiber.join(attempt));
      });

      // The only attempt fails, and so does every write that completes the run.
      yield* runAttempt;
      assert.equal(yield* status, "pending");
      assert.equal((yield* Ref.get(events)).length, 5);

      yield* Ref.set(writesFail, false);
      yield* runAttempt;
      assert.equal(yield* status, "failed");
      assert.equal((yield* Ref.get(events)).length, 6);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("retries completing a run whose capture failed for good", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const attempts = yield* Ref.make(0);
    const layer = makeExecutorLayer({
      decorateThreads: keepThreads,
      finalization: failingCapture((input) =>
        Ref.updateAndGet(attempts, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count < 3
              ? new RunFinalizationService.RunFinalizationError({
                  ...input,
                  operation: "capture-checkpoint",
                  cause: "simulated projection write failure",
                })
              : Effect.void,
          ),
        ),
      ),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const fiber = yield* executor
        .execute(
          runningEffect(now, "effect:capture:abandon-retry", {
            type: "checkpoint.capture",
            runId,
            scopeId: CheckpointScopeId.make("scope:effect-worker-abandon-retry"),
          }),
          { willRetry: false },
        )
        .pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      const exit = yield* Fiber.join(fiber);
      assert.isTrue(Exit.isFailure(exit));
      assert.equal(yield* Ref.get(attempts), 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps checkpoint capture and rollback in order on their thread", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:effect-worker-capture-rollback-lane");
    const claim = outbox.claimNext({ workerId: "lane-worker" });
    yield* outbox.enqueue([
      {
        id: "effect:lane:a-capture",
        commandId,
        threadId,
        request: {
          type: "checkpoint.capture",
          runId,
          scopeId: CheckpointScopeId.make("scope:effect-worker-lane"),
        },
      },
      {
        id: "effect:lane:b-rollback",
        commandId,
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: CheckpointId.make("checkpoint:effect-worker-lane"),
          scopeId: CheckpointScopeId.make("scope:effect-worker-lane"),
        },
      },
      {
        id: "effect:lane:c-start",
        commandId,
        threadId,
        request: { type: "provider-turn.start", runId: RunId.make("run:effect-worker-lane") },
      },
    ]);

    const capture = yield* claim;
    assert.equal(Option.getOrUndefined(capture)?.id, "effect:lane:a-capture");
    // The rollback waits for the running capture, and the turn waits for the rollback.
    assert.isTrue(Option.isNone(yield* claim));
    yield* outbox.succeed({ effectId: "effect:lane:a-capture", workerId: "lane-worker" });
    assert.equal(Option.getOrUndefined(yield* claim)?.id, "effect:lane:b-rollback");
    assert.isTrue(Option.isNone(yield* claim));
    yield* outbox.succeed({ effectId: "effect:lane:b-rollback", workerId: "lane-worker" });
    assert.equal(Option.getOrUndefined(yield* claim)?.id, "effect:lane:c-start");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);
