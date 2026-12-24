import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { ClaudeProviderCapabilities } from "../src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { projectThreadProjectionForWire } from "../src/orchestration-v2/WireProjection.ts";
import { userFacingDispatchErrorMessage } from "../src/orchestration-v2/UserFacingErrors.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const threadId = ThreadId.make("thread:provider-switch");
const projectId = ProjectId.make("project:provider-switch");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER = ProviderDriverKind.make("acp");
const GROK_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" };

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  /** Like an ACP agent restarted under a loaded thread whose native session is gone. */
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  /** Like a replacement runtime whose initialize timed out. */
  readonly failForcedNativeThreadOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly failOpenSession?: boolean;
  readonly holdOpenSession?: Deferred.Deferred<void>;
  /** A tool call the held turn reports running before it holds. */
  readonly heldRunningToolCall?: {
    readonly id: TurnItemId;
    readonly toolName: string;
  };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  /** Like ACP: opening resumes the initial native id, and forcing a new thread restarts the runtime. */
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  // ACP cannot truncate, so its rollback answers with a fresh, empty native session.
  // Claude answers a rewind to the start of a thread with a new provider thread on an empty session.
  readonly rollbackTargets?: Array<ProviderAdapter.ProviderAdapterRollbackTarget>;
  readonly rollback?:
    | "empty_session"
    | "native_fork"
    | "truncates"
    | "replaces_native_thread"
    | "replaces_provider_thread";
  readonly beforeForcedNativeThread?: Effect.Effect<void>;
  readonly unloadThread?: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.failOpenSession)
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: input.driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "Provider unavailable",
            requiresSignIn: true,
          });
        if (input.holdOpenSession !== undefined) yield* Deferred.await(input.holdOpenSession);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        if (input.closedSessions !== undefined) {
          const closedSessions = input.closedSessions;
          yield* Effect.addFinalizer(() =>
            Ref.update(closedSessions, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        }
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.unloadThread === undefined ? {} : { unloadThread: input.unloadThread }),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_thread, options) =>
                  input.subagentOnlyBackgroundWork && options?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                // Like Claude: native subagents are visible only to the session-wide
                // probe, never to the per-thread roster probe.
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined) {
                yield* Ref.update(input.runtimeStarts, (starts) => [...starts, "replacement"]);
              }
              if (threadInput.forceNewNativeThread && input.beforeForcedNativeThread !== undefined)
                yield* input.beforeForcedNativeThread;
              if (
                threadInput.forceNewNativeThread &&
                input.failForcedNativeThreadOnce !== undefined &&
                (yield* Ref.getAndSet(input.failForcedNativeThreadOnce, false))
              )
                return yield* unimplemented(input.driver, "initialize timed out");
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* unimplemented(input.driver, "simulated native resume failure");
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (left) => Math.max(0, left - 1))) > 0
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ?? new ClaudeBackgroundWorkBlocksQueryReplacementError(),
                });
              yield* turnInput.onPromptOffer ?? Effect.void;
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turnInput.providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: null,
                      ordinal: turnInput.runOrdinal,
                      status: "running",
                      startedAt,
                      completedAt: null,
                    },
                  });
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver: input.driver,
                    turnItem: {
                      id: input.heldRunningToolCall.id,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnInput.runOrdinal * 100 + 1,
                      status: "running",
                      title: null,
                      startedAt,
                      completedAt: null,
                      updatedAt: startedAt,
                      type: "dynamic_tool",
                      toolName: input.heldRunningToolCall.toolName,
                      input: {},
                    },
                  });
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (
                input.rejectedNativeThreads &&
                input.failedRunOrdinals?.has(turnInput.runOrdinal)
              ) {
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              }
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) || rejectedHistory
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: terminalStatus,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                      ? { promptDropped: true as const }
                      : {}),
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                    ? { promptDropped: true as const }
                    : {}),
                },
              ];
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    status: "error",
                    updatedAt: eventTime,
                  },
                });
              }
              for (const event of providerEvents) {
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({ providerThread, target }) => {
            input.rollbackTargets?.push(target);
            if (
              input.rollback === undefined ||
              (input.rollback !== "truncates" &&
                input.rollback !== "replaces_native_thread" &&
                input.rollback !== "empty_session" &&
                input.rollback !== "replaces_provider_thread")
            ) {
              return unimplemented(input.driver, "rollbackThread unused in provider switch test");
            }
            return Effect.succeed({
              providerThread:
                input.rollback === "truncates" || providerThread.nativeThreadRef === null
                  ? providerThread
                  : {
                      ...providerThread,
                      ...(input.rollback === "replaces_provider_thread"
                        ? {
                            id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                            firstRunOrdinal: null,
                            lastRunOrdinal: null,
                          }
                        : {}),
                      nativeThreadRef: {
                        ...providerThread.nativeThreadRef,
                        nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                      },
                      nativeConversationHeadRef: null,
                    },
              providerTurns: [],
              messages: [],
              runtimeRequests: [],
            });
          },
          forkThread: ({ sourceProviderThread, sourceProviderTurns, providerTurnId }) => {
            if (input.rollback !== "native_fork") {
              return unimplemented(input.driver, "forkThread unused in provider switch test");
            }
            const source = sourceProviderThread.nativeThreadRef;
            const boundary = sourceProviderTurns?.find(
              (turn) => turn.id === providerTurnId,
            )?.nativeTurnRef;
            if (
              source?.strength !== "strong" ||
              source.nativeId === null ||
              boundary?.strength !== "strong" ||
              boundary.nativeId === null
            ) {
              return unimplemented(input.driver, "rollback fork requires a strong native boundary");
            }
            return Effect.succeed({
              ...sourceProviderThread,
              nativeThreadRef: {
                ...source,
                nativeId: `${source.nativeId}:fork:${boundary.nativeId}`,
              },
              nativeConversationHeadRef: null,
              nativeMetadata: { forkHeadMessageId: boundary.nativeId },
            });
          },
        };
        return runtime;
      }),
  };
}

const waitForIdle = Effect.fn("ProviderSwitchTest.waitForIdle")(function* (
  targetThreadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const isIdle = (projection: OrchestrationV2ThreadProjection) =>
    projection.runs.every(
      (run) =>
        !["queued", "starting", "running", "waiting"].includes(run.status) &&
        !(
          ["completed", "interrupted", "cancelled"].includes(run.status) &&
          run.startedAt !== null &&
          run.checkpointId === null
        ),
    );
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(targetThreadId);
  if (isIdle(current)) {
    return current;
  }
  // Projections commit with their events, so each later event is the only time to re-read.
  const [idle] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(targetThreadId)),
    Stream.filter(isIdle),
    Stream.take(1),
    Stream.runCollect,
  );
  if (idle === undefined) {
    return yield* Effect.die(
      new Error("Provider switch test event stream ended before the thread went idle"),
    );
  }
  return idle;
});

function failInlineDeliveryWrite(eventSink: EventSink.EventSinkV2Shape) {
  const write = eventSink.write;
  return vi.spyOn(eventSink, "write").mockImplementation((input) =>
    input.events.some(
      (event) =>
        event.type === "context-handoff.updated" && event.payload.delivery?.status === "inline",
    )
      ? Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: input.events.length,
            cause: "bookkeeping unavailable",
          }),
        )
      : write(input),
  );
}

describe("orchestration v2 provider switching", () => {
  // DL006: native Claude navigation forks the conversation instead of truncating it.
  it.live.each([
    { failOpenSession: true, rollback: "native_fork", native: true },
    { failOpenSession: true, rollback: "native_fork", native: true, pendingEditDelivery: true },
    { failOpenSession: true, rollback: "native_fork", native: true, slashBeforeEdit: true },
  ] as const)(
    "edits the first handoff prompt after a failure (open=$failOpenSession, rollback=$rollback, refuseEdit=$refuseEdit, pendingEditDelivery=$pendingEditDelivery, slashBeforeEdit=$slashBeforeEdit)",
    (scenario) =>
      Effect.gen(function* () {
        const refuseEdit = "refuseEdit" in scenario;
        const pendingEditDelivery = "pendingEditDelivery" in scenario;
        const slashBeforeEdit = "slashBeforeEdit" in scenario;
        const editReply = "The lavender notebook was saved.";
        const name = `failed-predecessor-${scenario.failOpenSession}-${scenario.rollback}-${refuseEdit}-${pendingEditDelivery}-${slashBeforeEdit}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const refuseStarts = yield* Ref.make(0);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const rollbackTargets: Array<ProviderAdapter.ProviderAdapterRollbackTarget> = [];
        const source = scenario.native
          ? CODEX_MODEL_SELECTION
          : {
              ...GROK_MODEL_SELECTION,
              instanceId: ProviderInstanceId.make("acp-source"),
            };
        const target = scenario.native ? CLAUDE_MODEL_SELECTION : GROK_MODEL_SELECTION;
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: source.instanceId,
            driver: scenario.native ? CODEX_DRIVER : GROK_DRIVER,
            capabilities: scenario.native ? CodexProviderCapabilities : AcpProviderCapabilities,
            modelSelection: source,
            responseByRunOrdinal: {},
            capturedTurns,
            failOpenSession: scenario.failOpenSession,
            failedRunOrdinals: new Set([1]),
          }),
          makeTestAdapter({
            instanceId: target.instanceId,
            driver: scenario.native ? CLAUDE_DRIVER : GROK_DRIVER,
            capabilities: scenario.native ? ClaudeProviderCapabilities : AcpProviderCapabilities,
            modelSelection: target,
            responseByRunOrdinal: { 4: editReply },
            ...(pendingEditDelivery ? { nativeThreadGeneration: generation } : {}),
            capturedTurns,
            rollback: scenario.rollback,
            rollbackTargets,
            refuseStarts,
            failResumeOnce,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: source,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          const send = Effect.fnUntraced(function* (text: string, modelSelection: ModelSelection) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              threadId,
              messageId: MessageId.make(text),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForIdle(threadId);
            yield* worker.drain();
          });
          const original = "retain my blue notebook";
          yield* send(original, source);
          yield* send("original destination", target);
          yield* send("discard later prompt", target);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            before.runs.map((run) => run.status),
            ["failed", "completed", "completed"],
          );
          assert.isNull(before.runs[0]!.checkpointId);
          assert.equal(
            before.providerTurns.some(
              (turn) => turn.providerThreadId === before.runs[0]!.providerThreadId,
            ),
            !scenario.failOpenSession,
          );
          const [handoff] = before.contextHandoffs;
          assert.equal(handoff?.targetRunId, before.runs[1]!.id);
          assert.equal(handoff?.delivery?.status, "inline");
          const checkpoint = before.checkpoints.find(
            (record) => record.appRunOrdinal === null && record.ordinalWithinScope === 1,
          )!;
          assert.isTrue(
            projectThreadProjectionForWire(before).checkpoints.find(
              (record) => record.id === checkpoint.id,
            )?.conversationOnly,
          );
          const rollback = (restoreFiles: boolean) =>
            orchestrator.dispatch({
              type: "checkpoint.rollback",
              threadId,
              commandId: CommandId.make(`rewind-${restoreFiles}`),
              checkpointId: checkpoint.id,
              scopeId: checkpoint.scopeId,
              restoreFiles,
            });
          const fs = yield* FileSystem.FileSystem;
          const file = (yield* Path.Path).join(cwd, "README.md");
          yield* fs.writeFileString(file, "keep workspace edits");
          const denied = yield* Effect.flip(rollback(true));
          assert.include(userFacingDispatchErrorMessage(denied), "no file checkpoint");
          yield* rollback(false);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                (event.type === "run.updated" &&
                  event.payload.ordinal === 3 &&
                  event.payload.status === "rolled_back") ||
                (event.type === "thread.metadata-updated" && event.payload.rollbackFailure != null),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          assert.equal(yield* fs.readFileString(file), "keep workspace edits");
          const after = yield* orchestrator.getThreadProjection(threadId);
          // DL006: Claude navigation forks native history instead of calling the adapter rollback.
          assert.deepEqual(
            rollbackTargets,
            scenario.native
              ? []
              : [{ type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 }],
          );
          assert.deepEqual(
            after.runs.map((run) => run.status),
            ["failed", "rolled_back", "rolled_back"],
          );
          assert.equal(
            after.providerThreads.find((pt) => pt.id === after.thread.activeProviderThreadId)
              ?.lastRunOrdinal,
            1,
          );
          if (refuseEdit) {
            // The refused edit stays in the conversation; a later fresh session still needs it.
            yield* Ref.set(refuseStarts, 1);
            yield* send("edited destination", target);
            const refused = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(refused.runs.at(-1)?.status, "failed");
            assert.isFalse(
              (yield* Ref.get(capturedTurns)).some((turn) =>
                turn.text.includes("edited destination"),
              ),
            );
            const providerSessionId = refused.providerThreads.find(
              (pt) => pt.id === refused.thread.activeProviderThreadId,
            )?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach"),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* send("continue after refusal", target);
            const delivered = (yield* Ref.get(capturedTurns)).at(-1)!.text;
            assert.include(delivered, original);
            assert.include(delivered, "edited destination");
            assert.include(delivered, "continue after refusal");
            assert.notInclude(delivered, "discard later prompt");
            return;
          }
          if (slashBeforeEdit) {
            yield* send("/goal", target);
            const afterSlash = yield* orchestrator.getThreadProjection(threadId);
            const slashRun = afterSlash.runs.at(-1)!;
            const slashTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(slashRun.status, "completed");
            assert.equal(slashTurn.text, "/goal");
            assert.isUndefined(
              afterSlash.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery,
            );

            yield* send("edited destination", target);
            yield* send("continue normally", target);
            const turns = yield* Ref.get(capturedTurns);
            const edited = turns.at(-2)!;
            assert.equal(edited.nativeThreadId, slashTurn.nativeThreadId);
            assert.include(edited.text, "edited destination");
            assert.lengthOf(edited.text.split(original), 2);
            assert.notInclude(edited.text, "original destination");
            assert.notInclude(edited.text, "discard later prompt");
            assert.equal(turns.at(-1)!.text, "continue normally");
            assert.equal(turns.at(-1)!.nativeThreadId, edited.nativeThreadId);
            const final = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              final.contextHandoffs.map((record) => record.id),
              [handoff!.id],
            );
            assert.equal(
              final.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery?.status,
              "inline",
            );
            assert.equal(
              final.turnItems.find(
                (item) => item.type === "handoff" && item.contextHandoffId === handoff!.id,
              )?.runId,
              slashRun.id,
            );

            // Editing the prompt that consumed the deferred handoff rolls back to the slash run's checkpoint.
            const slashCheckpoint = final.checkpoints.find(
              (record) => record.appRunOrdinal === slashRun.ordinal && record.status === "ready",
            )!;
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              threadId,
              commandId: CommandId.make("rewind-to-slash"),
              checkpointId: slashCheckpoint.id,
              scopeId: slashCheckpoint.scopeId,
              restoreFiles: false,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === final.runs.at(-1)!.ordinal &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const rewoundToSlash = yield* orchestrator.getThreadProjection(threadId);
            assert.isUndefined(
              rewoundToSlash.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery,
            );

            yield* send("replacement destination", target);
            yield* send("continue after replacement", target);
            const afterReEditTurns = yield* Ref.get(capturedTurns);
            const reEdited = afterReEditTurns.at(-2)!;
            if (scenario.native) {
              // DL006: native checkpoint navigation forks from the slash boundary.
              assert.notEqual(reEdited.nativeThreadId, slashTurn.nativeThreadId);
            } else {
              assert.equal(reEdited.nativeThreadId, slashTurn.nativeThreadId);
            }
            assert.include(reEdited.text, "replacement destination");
            assert.lengthOf(reEdited.text.split(original), 2);
            assert.notInclude(reEdited.text, "edited destination");
            assert.notInclude(reEdited.text, "continue normally");
            assert.notInclude(reEdited.text, "original destination");
            assert.notInclude(reEdited.text, "discard later prompt");
            assert.equal(afterReEditTurns.at(-1)!.text, "continue after replacement");
            assert.equal(afterReEditTurns.at(-1)!.nativeThreadId, reEdited.nativeThreadId);
            return;
          }
          if (pendingEditDelivery) {
            const failure = failInlineDeliveryWrite(yield* EventSink.EventSinkV2);
            yield* send("edited destination", target).pipe(
              Effect.ensuring(Effect.sync(() => failure.mockRestore())),
            );
            const completed = yield* orchestrator.getThreadProjection(threadId);
            const edit = completed.runs.at(-1)!;
            const delivery = completed.contextHandoffs.find(
              (record) => record.id === handoff!.id,
            )?.delivery;
            assert.equal(edit.status, "completed");
            assert.equal(delivery?.status, "pending");

            yield* send("recover the conversation", target);
            yield* send("continue normally", target);
            const turns = yield* Ref.get(capturedTurns);
            const recovered = turns.at(-2)!;
            assert.notEqual(recovered.nativeThreadId, delivery!.nativeThreadId);
            for (const kept of [original, "edited destination", editReply]) {
              assert.lengthOf(recovered.text.split(kept), 2, kept);
            }
            assert.include(recovered.text, "recover the conversation");
            assert.notInclude(recovered.text, "original destination");
            assert.notInclude(recovered.text, "discard later prompt");
            assert.equal(turns.at(-1)!.text, "continue normally");
            assert.equal(turns.at(-1)!.nativeThreadId, recovered.nativeThreadId);
            const final = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(
              final.turnItems.find(
                (item) => item.type === "handoff" && item.contextHandoffId === handoff!.id,
              )?.runId,
              edit.id,
            );
            return;
          }
          yield* send("edited destination", target);
          yield* send("continue normally", target);
          const turns = yield* Ref.get(capturedTurns);
          const edited = turns.at(-2)!.text;
          assert.include(edited, "edited destination");
          assert.lengthOf(edited.split(original), 2);
          assert.notInclude(edited, "discard later prompt");
          assert.notInclude(edited, "original destination");
          assert.equal(turns.at(-1)!.text, "continue normally");
          const final = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            final.contextHandoffs.map((record) => record.id),
            [handoff!.id],
          );
          assert.deepEqual(
            final.turnItems.filter((item) => item.type === "handoff").map((item) => item.runId),
            [final.runs[3]!.id],
          );
          const visible = final.visibleTurnItems.map(({ item }) => item);
          const handoffIndex = visible.findIndex((item) => item.type === "handoff");
          assert.isAtLeast(handoffIndex, 0);
          assert.isBelow(
            handoffIndex,
            visible.findIndex(
              (item) => item.runId === final.runs[3]!.id && item.type === "user_message",
            ),
          );
          assert.isFalse(
            final.turnItems.some(
              (item) =>
                item.runId === final.runs[3]!.id &&
                item.type === "user_message" &&
                item.modelSwitch !== undefined,
            ),
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    {
      name: "an ACP rollback that starts a fresh agent session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "empty_session",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "a native rollback whose next resume fails",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "native_fork",
      failResumeAfterRollback: true,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "a native rollback that forks a new native thread",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "native_fork",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: [],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback where no attempt recorded its native session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "empty_session",
      failResumeAfterRollback: false,
      history: "legacy_all_turns",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "an ACP rollback of a forked thread to its baseline",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "empty_session",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline, then fresh context",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      freshAfterRollback: true,
      delivers: [],
      withholds: ["home town is Oslo", "favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback in a thread restarted with fresh context",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "empty_session",
      failResumeAfterRollback: false,
      history: "after_fresh_context",
      delivers: ["favourite colour is teal"],
      withholds: ["home town is Oslo", "favourite animal is an otter"],
    },
  ] as const)(
    "gives the agent the kept conversation and not the rewound turn after $name",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const name = `rollback-kept-context-${scenario.driver}-${scenario.history}`;
          const cwd = yield* checkpointWorkspace(name);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const nativeThreadGeneration = yield* Ref.make(0);
          const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: scenario.instanceId,
              driver: scenario.driver,
              capabilities: scenario.capabilities,
              modelSelection: scenario.modelSelection,
              responseByRunOrdinal: { 1: "noted", 2: "noted", 3: "noted" },
              capturedTurns,
              injectedHistory,
              failResumeOnce,
              nativeThreadGeneration,
              rollback: scenario.rollback,
              runtimeStarts,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const runToCompletion = Effect.fn("runToCompletion")(function* (
              ordinal: number,
              text: string,
              thread: ThreadId = threadId,
              freshContext = false,
            ) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`${thread}:${ordinal}`),
                threadId: thread,
                messageId: MessageId.make(`${thread}:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection: scenario.modelSelection,
                ...(freshContext ? { freshContext: true } : {}),
                dispatchMode: { type: "start_immediately" },
              });
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === thread &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              );
              yield* worker.drain();
            });
            const createThread = (thread: ThreadId) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`${thread}:create`),
                threadId: thread,
                projectId,
                createdBy: "user",
                creationSource: "web",
                title: "Edit from here",
                modelSelection: scenario.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              });
            if (scenario.history === "forked_to_baseline") {
              const sourceThreadId = ThreadId.make(`${name}:source`);
              yield* createThread(sourceThreadId);
              yield* runToCompletion(
                1,
                "My home town is Oslo. Reply with only the word: noted",
                sourceThreadId,
              );
              yield* orchestrator.dispatch({
                type: "thread.fork",
                commandId: CommandId.make(`${name}:fork`),
                sourceThreadId,
                targetThreadId: threadId,
                sourcePoint: {
                  type: "run",
                  runId: (yield* orchestrator.getThreadProjection(sourceThreadId)).runs[0]!.id,
                },
                createdBy: "user",
                creationSource: "web",
              });
            } else {
              yield* createThread(threadId);
            }
            // Runs before a fresh-context run never reach a provider again.
            const first = scenario.history === "after_fresh_context" ? 2 : 1;
            if (first === 2) {
              yield* runToCompletion(1, "My home town is Oslo. Reply with only the word: noted");
            }
            yield* runToCompletion(
              first,
              "My favourite colour is teal. Reply with only the word: noted",
              threadId,
              first === 2,
            );
            yield* runToCompletion(
              first + 1,
              "My favourite animal is an otter. Reply with only the word: noted",
            );
            const beforeRollback = yield* orchestrator.getThreadProjection(threadId);
            if (scenario.history === "legacy_all_turns") {
              yield* (yield* EventSink.EventSinkV2).write({
                events: beforeRollback.attempts.map(
                  ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                    id: EventId.make(`${name}:legacy-attempt:${index}`),
                    type: "run-attempt.updated" as const,
                    threadId,
                    occurredAt: beforeRollback.thread.createdAt,
                    payload: legacy,
                  }),
                ),
              });
            }
            const keptOrdinal = scenario.history === "forked_to_baseline" ? 0 : first;
            const keptCheckpoint = beforeRollback.checkpoints.find(
              (checkpoint) =>
                (checkpoint.appRunOrdinal ?? 0) === keptOrdinal && checkpoint.status === "ready",
            );
            if (keptCheckpoint === undefined) {
              return yield* Effect.die("Expected a checkpoint after the first turn.");
            }
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              commandId: CommandId.make(`${name}:rollback`),
              threadId,
              scopeId: keptCheckpoint.scopeId,
              checkpointId: keptCheckpoint.id,
              restoreFiles: false,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === first + 1 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
              scenario.history === "forked_to_baseline"
                ? ["rolled_back", "rolled_back"]
                : [...(first === 2 ? ["completed"] : []), "completed", "rolled_back"],
            );
            if (scenario.failResumeAfterRollback) {
              const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
                .providerThreads[0]?.providerSessionId;
              if (providerSessionId == null) {
                return yield* Effect.die("Expected a provider session after the rollback.");
              }
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`${name}:detach`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
            }
            const historyBeforeRun3 = (yield* Ref.get(injectedHistory)).length;
            yield* runToCompletion(
              first + 2,
              "What did I say first?",
              threadId,
              "freshAfterRollback" in scenario,
            );

            const run3 = (yield* Ref.get(capturedTurns)).at(-1);
            const delivered =
              (run3?.text ?? "") +
              (yield* encodeJson((yield* Ref.get(injectedHistory)).slice(historyBeforeRun3)));
            for (const kept of scenario.delivers) {
              assert.include(delivered, kept, "the agent's session lacks this kept turn");
            }
            for (const withheld of scenario.withholds) {
              assert.notInclude(delivered, withheld, "the session holds it or it was rewound");
            }
            if (scenario.name === "an ACP rollback that starts a fresh agent session") {
              assert.notInclude(
                yield* Ref.get(runtimeStarts),
                "replacement",
                "the rollback already opened an empty session, so the next turn reuses it",
              );
              const recoveries = (projection: OrchestrationV2ThreadProjection) =>
                projection.contextHandoffs.filter(
                  (handoff) => handoff.strategy === "full_thread_summary",
                ).length;
              const recoveriesBeforeRun4 = recoveries(
                yield* orchestrator.getThreadProjection(threadId),
              );
              const sessionsBeforeRun4 = yield* Ref.get(nativeThreadGeneration);
              yield* runToCompletion(4, "And what did I say second?");
              assert.strictEqual(
                recoveries(yield* orchestrator.getThreadProjection(threadId)),
                recoveriesBeforeRun4,
                "the recovered session holds the kept turns, so the next turn replays nothing",
              );
              assert.strictEqual(yield* Ref.get(nativeThreadGeneration), sessionsBeforeRun4);
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );
});
