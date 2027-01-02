import * as ThreadViewers from "./ThreadViewers.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  CheckpointRef,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const mockEventSink = (implementation: Partial<EventSink.EventSinkV2["Service"]>) =>
  Layer.mock(EventSink.EventSinkV2)({
    consumeProviderEvents: (source, process, after) =>
      source.pipe(
        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      ),
    ...implementation,
  });

const driver = ProviderDriverKind.make("codex");
const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerDelegateLaunches = DelegateLaunches.layer.pipe(
  Layer.provide(ProviderInstanceRegistry.layerEmpty),
);
const layerTurnItemPositionsTest = Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
  allocate: () => Effect.succeed(1),
  persisted: () => {},
});

function captureRootRunTermination(input: {
  readonly key: string;
  readonly promptSuggestionsEnabled?: boolean;
  readonly promptSuggestion?: OrchestrationV2Run["promptSuggestion"];
  readonly shouldFinalizeRun: () => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  readonly rejectTerminalWrite?: boolean;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly loadDroppedInlineHandoffs?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["loadDroppedInlineHandoffs"];
  readonly hasPendingBackgroundWorkForThread?: ProviderAdapter.ProviderAdapterSessionRuntime["hasPendingBackgroundWorkForThread"];
  readonly seedOpenSubagent?: boolean;
  readonly events?: (
    ids: BackgroundScenarioIds,
  ) => Stream.Stream<ProviderAdapter.ProviderAdapterEvent, ProviderAdapter.ProviderAdapterError>;
  readonly startTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"];
  readonly interruptTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["interruptTurn"];
  readonly messageText?: string;
  readonly initialProviderTurnId?: ProviderTurnId | null;
  readonly onStartFailure?: (
    error: RunExecutionService.RunExecutionServiceV2Error,
  ) => Effect.Effect<void>;
  readonly refreshAfterTurn?: Effect.Effect<void>;
  readonly onSubscriptionClose?: Effect.Effect<void>;
  readonly shouldStartProviderTurn?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["shouldStartProviderTurn"];
  readonly appContext?: ReturnType<McpAppModelContext.McpAppModelContext["Service"]["forThread"]>;
  readonly ingestNormalized?: ProviderEventIngestor.ProviderEventIngestorV2["Service"]["ingestNormalized"];
  readonly beforeTerminalWrite?: (
    request: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0],
  ) => Effect.Effect<boolean, EventSink.EventSinkV2Error>;
  readonly afterStart?: (
    closed: Deferred.Deferred<void>,
  ) => Effect.Effect<void, never, PreviewAgentActivity.PreviewAgentActivity>;
  /** Changes the stored rows after the provider reported them, as a concurrent Stop does. */
  readonly settleStored?: (
    work: RunExecutionService.UnsettledWork,
  ) => RunExecutionService.UnsettledWork;
}) {
  return Effect.gen(function* () {
    const ids = backgroundScenarioIds(input.key);
    // The rows the provider's events stored, which the run reads back when its runtime is lost.
    const stored = {
      subagents: new Map<string, OrchestrationV2Subagent>(),
      nodes: new Map<string, OrchestrationV2ExecutionNode>(),
      turnItems: new Map<string, OrchestrationV2TurnItem>(),
    };
    const store = (event: ProviderAdapter.ProviderAdapterEvent) =>
      Effect.sync(() => {
        if (event.type === "subagent.updated")
          stored.subagents.set(event.subagent.id, event.subagent);
        if (event.type === "node.updated") stored.nodes.set(event.node.id, event.node);
        if (event.type === "turn_item.updated")
          stored.turnItems.set(event.turnItem.id, event.turnItem);
      });
    const loadUnsettledWork = (threadId: ThreadId) =>
      Effect.sync(() => {
        const work = {
          subagents: [...stored.subagents.values()].filter((row) => row.threadId === threadId),
          nodes: [...stored.nodes.values()].filter((row) => row.threadId === threadId),
          turnItems: [...stored.turnItems.values()].filter((row) => row.threadId === threadId),
        };
        return input.settleStored?.(work) ?? work;
      });
    const providerInstanceId = ProviderInstanceId.make("codex");
    const runningSubagent = makeRunOwnedSubagentFixture({
      ids,
      providerInstanceId,
      childThreadId: ids.childThreadId,
      driver,
      status: "running",
    });
    const writtenItems = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>([]);
    const finalEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const submittedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const committedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const ingestionDone = yield* Deferred.make<void>();
    const captureTurnItem = (payload: OrchestrationV2TurnItem) =>
      Ref.update(writtenItems, (current) => [...current, payload]);
    const captureFinalEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        yield* Ref.update(finalEvents, (current) => [...current, ...events]);
        for (const event of events) {
          if (event.type === "turn-item.updated") {
            yield* captureTurnItem(event.payload);
          }
          if (event.type === "run.updated") {
            yield* Ref.update(observed, (current) => [...current, `run:${event.payload.status}`]);
          }
        }
      });
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerDelegateLaunches,
          NodeServices.layer,
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () => input.appContext ?? Effect.succeed([]),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          layerTurnItemPositionsTest,
          mockEventSink({
            write: (payload) =>
              Effect.gen(function* () {
                for (const event of payload.events) {
                  if (event.type === "turn-item.updated") {
                    yield* captureTurnItem(event.payload);
                  }
                }
                return [];
              }),
            writeWithEffects: (payload) =>
              Effect.gen(function* () {
                yield* Ref.update(submittedEffects, (current) => [...current, ...payload.effects]);
                yield* Ref.update(committedEffects, (current) => [...current, ...payload.effects]);
                yield* captureFinalEvents(payload.events);
                return [];
              }),
            writeIfRunCurrent: (payload) =>
              Effect.gen(function* () {
                const effects = payload.effects ?? [];
                yield* Ref.update(submittedEffects, (current) => [...current, ...effects]);
                if (
                  input.rejectTerminalWrite === true ||
                  (input.beforeTerminalWrite !== undefined &&
                    !(yield* input.beforeTerminalWrite(payload)))
                ) {
                  return { committed: false, storedEvents: [] };
                }
                yield* Ref.update(committedEffects, (current) => [...current, ...effects]);
                yield* captureFinalEvents(payload.events);
                return { committed: true, storedEvents: [] };
              }),
            // Committed only against the row that was read, as the real conditional writes are.
            writeIfSubagentUnchanged: (payload) =>
              stored.subagents.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
            writeIfTurnItemUnchanged: (payload) =>
              stored.turnItems.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          ThreadCommandExecutor.layer,
          ThreadViewers.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (request) =>
              store(request.event).pipe(
                Effect.andThen(input.ingestNormalized?.(request) ?? Effect.succeed([])),
              ),
          }),
          ServerSettings.layerTest(
            input.promptSuggestionsEnabled === undefined
              ? {}
              : { promptSuggestionsEnabled: input.promptSuggestionsEnabled },
          ),
          Layer.succeed(RunFinalizationService.RunFinalizationObserver, {
            refresh: () => Effect.void,
            refreshRepositories: () => Effect.void,
            refreshAfterTurn: () =>
              Ref.update(observed, (current) => [...current, "pull-requests-refreshed"]).pipe(
                Effect.andThen(input.refreshAfterTurn ?? Effect.void),
              ),
          }),
        ),
      ),
      Layer.provideMerge(PreviewAgentActivity.layer),
    );

    const previewActivityEnded = yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      const start = runExecution.startRootRun({
        commandId: CommandId.make(`command:${input.key}`),
        appThread: rootAppThread(ids.threadId),
        providerSessionId: ProviderSessionId.make(`session:${input.key}`),
        session: {
          driver,
          events: Stream.empty,
          providerSession: {
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          },
          subscribeEvents: () =>
            Effect.succeed({
              events:
                input.events?.(ids) ??
                Stream.fromIterable([
                  ...(input.seedOpenSubagent
                    ? [
                        { type: "subagent.updated", driver, subagent: runningSubagent } as const,
                        {
                          type: "node.updated",
                          driver,
                          node: makeRunOwnedSubagentNodeFixture({ ids, status: "running" }),
                        } as const,
                        {
                          type: "turn_item.updated",
                          driver,
                          turnItem: makeRunOwnedSubagentTurnItemFixture({
                            ids,
                            providerInstanceId,
                            childThreadId: ids.childThreadId,
                            driver,
                            status: "running",
                          }),
                        } as const,
                      ]
                    : []),
                  rootTerminalEvent(ids, "interrupted"),
                ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>),
              close: Deferred.succeed(ingestionDone, undefined).pipe(
                Effect.andThen(input.onSubscriptionClose ?? Effect.void),
              ),
            }),
          startTurn: input.startTurn ?? (() => Effect.void),
          interruptTurn: input.interruptTurn ?? (() => Effect.void),
          hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: {
          id: ids.runId,
          threadId: ids.threadId,
          ordinal: 1,
          providerInstanceId,
          promptSuggestion: input.promptSuggestion,
        } as OrchestrationV2Run,
        rootNode: {
          id: ids.rootNodeId,
          providerTurnId: ids.rootProviderTurnId,
        } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${input.key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: ids.providerThreadId,
          driver,
        } as OrchestrationV2ProviderThread,
        attempt: {
          id: ids.attemptId,
          providerTurnId:
            input.initialProviderTurnId === undefined
              ? ids.rootProviderTurnId
              : input.initialProviderTurnId,
        } as OrchestrationV2RunAttempt,
        attemptId: ids.attemptId,
        providerTurnOrdinal: 1,
        shouldFinalizeRun: input.shouldFinalizeRun,
        loadUnsettledWork,
        ...(input.loadRunInterruptReason === undefined
          ? {}
          : { loadRunInterruptReason: input.loadRunInterruptReason }),
        ...(input.shouldStartProviderTurn === undefined
          ? {}
          : { shouldStartProviderTurn: input.shouldStartProviderTurn }),
        ...(input.hasUnpairedRunInterruptRequest === undefined
          ? {}
          : {
              hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
            }),
        ...(input.hasWorkspaceMoved === undefined
          ? {}
          : { hasWorkspaceMoved: input.hasWorkspaceMoved }),
        ...(input.loadDroppedInlineHandoffs === undefined
          ? {}
          : { loadDroppedInlineHandoffs: input.loadDroppedInlineHandoffs }),
        message: {
          messageId: MessageId.make(`message:${input.key}`),
          text: input.messageText ?? "interrupt projection",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
      yield* start.pipe(
        Effect.catch((error) => input.onStartFailure?.(error) ?? Effect.fail(error)),
      );
      yield* input.afterStart?.(ingestionDone) ?? Effect.void;
      yield* Deferred.await(ingestionDone);
      const activity = yield* PreviewAgentActivity.PreviewAgentActivity;
      return !(yield* activity.active(ids.threadId));
    }).pipe(Effect.provide(layerTest));

    return {
      previewActivityEnded,
      written: yield* Ref.get(writtenItems),
      finalEvents: yield* Ref.get(finalEvents),
      observed: yield* Ref.get(observed),
      submittedEffects: yield* Ref.get(submittedEffects),
      committedEffects: yield* Ref.get(committedEffects),
    };
  });
}

interface BackgroundScenarioIds {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly rootProviderTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly itemId: TurnItemId;
  readonly childItemId: TurnItemId;
  readonly subagentNodeId: NodeId;
}

function backgroundScenarioIds(key: string): BackgroundScenarioIds {
  return {
    threadId: ThreadId.make(`thread:${key}`),
    childThreadId: ThreadId.make(`thread:${key}:child`),
    runId: RunId.make(`run:${key}`),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
    rootProviderTurnId: ProviderTurnId.make(`provider-turn:${key}`),
    rootNodeId: NodeId.make(`node:${key}`),
    itemId: TurnItemId.make(`turn-item:${key}`),
    childItemId: TurnItemId.make(`turn-item:${key}:child`),
    subagentNodeId: NodeId.make(`node:${key}:subagent`),
  };
}

function makeRunOwnedSubagentFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    origin: "provider_native",
    createdBy: "agent",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    prompt: "hold",
    title: "Live-test subagent hold",
    model: null,
    status: input.status,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
}

function makeRunOwnedSubagentTurnItemFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): Extract<OrchestrationV2TurnItem, { type: "subagent" }> {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.itemId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    nodeId: input.ids.subagentNodeId,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 3,
    status: input.status,
    title: "Live-test subagent hold",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "subagent",
    subagentId: input.ids.subagentNodeId,
    origin: "provider_native",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    childThreadId: input.childThreadId,
    prompt: "hold",
    result: null,
  };
}

function makeRunOwnedSubagentNodeFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly status: "running" | "interrupted";
}): OrchestrationV2ExecutionNode {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    rootNodeId: input.ids.rootNodeId,
    kind: "subagent",
    status: input.status,
    countsForRun: false,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
}

function rootTerminalEvent(
  ids: BackgroundScenarioIds,
  status: "completed" | "interrupted" | "cancelled" | "failed",
): ProviderAdapter.ProviderAdapterEvent {
  const common = {
    type: "turn.terminal" as const,
    driver,
    providerThreadId: ids.providerThreadId,
    providerTurnId: ids.rootProviderTurnId,
    runOrdinal: 1,
    threadDisposition: "reusable" as const,
  };
  return status === "failed"
    ? {
        ...common,
        status,
        failureItemOrdinal: 101,
        failure: {
          class: "provider_error",
          message: "Provider failed",
          code: null,
          retryable: null,
        },
      }
    : { ...common, status, failure: null };
}

it.effect.each([
  {
    enabled: false,
    requested: { enabled: true, instructions: "Suggest a comparison." },
    expected: { enabled: false },
  },
  { enabled: true, requested: undefined, expected: { enabled: true, claudeNative: true } },
  { enabled: true, requested: { enabled: false }, expected: { enabled: false } },
  {
    enabled: true,
    requested: { enabled: true, instructions: "Suggest a comparison." },
    expected: { enabled: true, instructions: "Suggest a comparison." },
  },
])(
  "resolves the provider turn's prompt suggestions from server $enabled and client $requested",
  ({ enabled, requested, expected }) =>
    Effect.gen(function* () {
      const starts = yield* Ref.make<ReadonlyArray<OrchestrationV2Run["promptSuggestion"]>>([]);
      yield* captureRootRunTermination({
        key: "prompt-suggestion-policy",
        promptSuggestionsEnabled: enabled,
        promptSuggestion: requested,
        shouldFinalizeRun: () => Effect.succeed(true),
        startTurn: ({ promptSuggestion }) =>
          Ref.update(starts, (inputs) => [...inputs, promptSuggestion]),
      });
      assert.deepEqual(yield* Ref.get(starts), [expected]);
    }),
);

it.effect.each(["completed", "interrupted", "cancelled", "failed"] as const)(
  "refreshes pull requests after the current root run %s",
  (status) =>
    Effect.gen(function* () {
      const { observed } = yield* captureRootRunTermination({
        key: `pull-request-refresh:${status}`,
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (ids) => Stream.make(rootTerminalEvent(ids, status)),
      });
      assert.deepEqual(observed, [`run:${status}`, "pull-requests-refreshed"]);
    }),
);

it.effect("a late roster clear from a released run ends its tasks for good", () =>
  Effect.gen(function* () {
    // DL020: a completed run releases the provider thread at once, so the next
    // run can claim it, and hand its adapter the older roster, before the
    // provider's "task ended" update reaches the first run's stream.
    const key = "bg-roster-late-clear";
    const ids = backgroundScenarioIds(key);
    const nextIds = { ...backgroundScenarioIds(`${key}:next`), threadId: ids.threadId };
    const providerInstanceId = ProviderInstanceId.make("codex");
    const now = yield* DateTime.now;
    const removed = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
    const nextRunRosters = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerDelegateLaunches,
          NodeServices.layer,
          ThreadCommandExecutor.layer,
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          ThreadViewers.layer,
          layerTurnItemPositionsTest,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          mockEventSink({
            writeWithEffects: () => Effect.succeed([]),
            removeProviderThreadBackgroundTasks: (input) =>
              Ref.update(removed, (current) => [...current, [...input.taskIds]]).pipe(
                Effect.as([]),
              ),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (input) =>
              Effect.gen(function* () {
                if (input.event.type !== "provider_thread.updated") return [];
                if (input.runId === nextIds.runId) {
                  const roster = input.event.providerThread.pendingBackgroundTasks ?? [];
                  yield* Ref.update(nextRunRosters, (current) => [
                    ...current,
                    roster.map((task) => task.taskId),
                  ]);
                }
                // The next run already owns the thread, so the owner gate rejects.
                return [];
              }),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    const providerThread = {
      id: ids.providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make(`session:${key}`),
      appThreadId: ids.threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationV2ProviderThread;
    const withRoster = (taskIds: ReadonlyArray<string>): ProviderAdapter.ProviderAdapterEvent => ({
      type: "provider_thread.updated",
      driver,
      providerThread: {
        ...providerThread,
        pendingBackgroundTasks: taskIds.map((taskId) => ({
          taskId,
          description: "workflow",
          kind: "background_task" as const,
        })),
      },
    });
    const startRun = (
      runIds: BackgroundScenarioIds,
      ordinal: number,
      events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    ) =>
      Effect.gen(function* () {
        const closed = yield* Deferred.make<void>();
        let subscriptions = 0;
        const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
        yield* runExecution.startRootRun({
          commandId: CommandId.make(`command:${runIds.runId}`),
          appThread: rootAppThread(runIds.threadId),
          providerSessionId: providerThread.providerSessionId,
          session: {
            events: Stream.empty,
            hasPendingBackgroundWork: Effect.succeed(true),
            hasPendingBackgroundWorkForThread: () => Effect.succeed(true),
            providerSession: {
              capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
            },
            // The run's own stream comes first. A later one only watches for tool calls a refused
            // start leaves open, and closes as soon as the start is accepted.
            subscribeEvents: () =>
              Effect.sync(() =>
                subscriptions++ === 0
                  ? {
                      events: Stream.fromIterable(events),
                      close: Deferred.succeed(closed, undefined),
                    }
                  : { events: Stream.empty, close: Effect.void },
              ),
            startTurn: () => Effect.void,
          } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
          run: {
            id: runIds.runId,
            threadId: runIds.threadId,
            ordinal,
            providerInstanceId,
          } as OrchestrationV2Run,
          rootNode: { id: runIds.rootNodeId } as OrchestrationV2ExecutionNode,
          checkpointScope: {
            id: CheckpointScopeId.make(`checkpoint-scope:${runIds.runId}`),
          } as OrchestrationV2CheckpointScope,
          providerThread: {
            ...providerThread,
            lastRunOrdinal: ordinal,
            pendingBackgroundTasks: [
              { taskId: "workflow-1", description: "workflow", kind: "background_task" },
            ],
          },
          attempt: {
            id: runIds.attemptId,
            providerTurnId: runIds.rootProviderTurnId,
          } as OrchestrationV2RunAttempt,
          attemptId: runIds.attemptId,
          providerTurnOrdinal: ordinal,
          message: {
            messageId: MessageId.make(`message:${runIds.runId}:user`),
            text: "Launch a workflow.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
            approvalPolicy: "never",
            sandboxPolicy: {
              type: "readOnly",
              access: { type: "fullAccess" },
              networkAccess: false,
            },
          },
        });
        const done = yield* Deferred.await(closed).pipe(Effect.timeoutOption("2 seconds"));
        assert.isTrue(Option.isSome(done), `${runIds.runId} must release its stream`);
      });

    yield* Effect.gen(function* () {
      yield* startRun(ids, 1, [
        withRoster(["workflow-1"]),
        rootTerminalEvent(ids, "completed"),
        withRoster([]),
      ]);
      // The next run's adapter was seeded with the roster read before the clear.
      yield* startRun(nextIds, 2, [withRoster(["workflow-1", "workflow-2"])]);
    }).pipe(Effect.provide(layerTest));

    assert.deepEqual(yield* Ref.get(removed), [["workflow-1"]]);
    assert.deepEqual(yield* Ref.get(nextRunRosters), [["workflow-2"]]);
  }),
);

it.effect("starts the next run while the previous run's capture still writes its baseline", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:run-execution-capture-in-flight");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const checkpointScope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:run-execution-capture-in-flight"),
      threadId,
      runId: RunId.make("run:run-execution-capture-in-flight:1"),
      nodeId: NodeId.make("node:run-execution-capture-in-flight:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:run-execution-capture-in-flight"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: DateTime.makeUnsafe("2026-10-16T00:00:00.000Z"),
    };
    const captureStarted = yield* Deferred.make<void>();
    const captures = yield* Ref.make(0);
    const providerStarts = yield* Ref.make(0);
    // The real CheckpointService over a store whose first capture never ends.
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDelegateLaunches,
          NodeServices.layer,
          ThreadCommandExecutor.layer,
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          ThreadViewers.layer,
          layerTurnItemPositionsTest,
          CheckpointService.layer.pipe(
            Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
                submodules: () => Effect.succeed([]),
              }),
            ),
            Layer.provide(
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: () => Effect.succeed(true),
                allocateCheckpointRef: (input) =>
                  Effect.succeed(CheckpointRef.make(`t3-sidecar:v1:${input.snapshotId}`)),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () =>
                  Ref.update(captures, (count) => count + 1).pipe(
                    Effect.andThen(Deferred.succeed(captureStarted, undefined)),
                    Effect.andThen(Effect.never),
                  ),
              }),
            ),
          ),
          Layer.mock(EventSink.EventSinkV2)({ writeWithEffects: () => Effect.succeed([]) }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: () => Effect.succeed([]),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      const capture = yield* checkpoints
        .capture({
          scope: checkpointScope,
          runId: checkpointScope.runId!,
          nodeId: checkpointScope.nodeId!,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          capturedAt: checkpointScope.createdAt,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(captureStarted);

      const runId = RunId.make("run:run-execution-capture-in-flight:2");
      const attemptId = RunAttemptId.make("attempt:run-execution-capture-in-flight:2");
      yield* runExecution.startRootRun({
        commandId: CommandId.make("command:run-execution-capture-in-flight"),
        appThread: rootAppThread(threadId),
        providerSessionId: ProviderSessionId.make("session:run-execution-capture-in-flight"),
        session: {
          events: Stream.never,
          startTurn: () => Ref.update(providerStarts, (count) => count + 1),
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: { id: runId, threadId, ordinal: 2, providerInstanceId } as OrchestrationV2Run,
        rootNode: {
          id: NodeId.make("node:run-execution-capture-in-flight:2"),
        } as OrchestrationV2ExecutionNode,
        checkpointScope,
        providerThread: {
          id: checkpointScope.providerThreadId,
          driver,
        } as OrchestrationV2ProviderThread,
        attempt: { id: attemptId, providerTurnId: null } as OrchestrationV2RunAttempt,
        attemptId,
        providerTurnOrdinal: 2,
        message: {
          messageId: MessageId.make("message:run-execution-capture-in-flight"),
          text: "Start while the last checkpoint is still being captured.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });

      assert.equal(yield* Ref.get(providerStarts), 1);
      // The hung capture is the baseline, so none was captured a second time.
      assert.equal(yield* Ref.get(captures), 1);
      yield* Fiber.interrupt(capture);
    }).pipe(Effect.provide(layerTest));
  }),
);
