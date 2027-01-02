import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  ManagementApiKeyId,
  type ManagementApiKeyScope,
} from "@t3tools/contracts/managementApiKeys";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { normalizeAnswerKeys, queueEntry, ThreadToolkitHandlersLive } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("mcp-thread-tools-environment");
const projectId = ProjectId.make("mcp-thread-tools-project");
const providerInstanceId = ProviderInstanceId.make("codex");
const sourceThreadId = ThreadId.make("mcp-thread-tools-source");
const targetThreadId = ThreadId.make("mcp-thread-tools-target");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };

const managementInvocation = (scopes: ReadonlyArray<ManagementApiKeyScope>) =>
  ({
    environmentId,
    requestNamespace: "management:mcp-thread-tools-management",
    principal: {
      type: "management-key" as const,
      keyId: ManagementApiKeyId.make("mcp-thread-tools-management"),
      name: "Thread tools",
      scopes: new Set(scopes),
    },
    issuedAt: 1,
  }) satisfies McpInvocationContext.McpInvocationScope;

const projectionFor = (threadId: ThreadId): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    contextTransfers: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeToolkit = (
  invocation: McpInvocationContext.McpInvocationScope,
  dispatched: Array<unknown>,
  options: {
    readonly matches?: ReadonlyArray<ThreadSearch.ThreadSearchHit>;
    readonly caller?: OrchestrationV2ThreadShell | null;
    readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
    readonly onRunScheduledTask?: () => void;
  } = {},
) => {
  const dependencies = Layer.mergeAll(
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Exercises the MCP access decision with controlled thread and provider data.
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    NodeCrypto.layer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, invocation),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Exercises the MCP access decision with controlled thread and provider data.
    Layer.mock(ThreadManagement.ThreadManagementService)({
      listActiveShellIndex: () => Effect.succeed([]),
      getThreadRecords: (threadId) => Effect.succeed(projectionFor(threadId)),
      getThreadShell: (threadId) =>
        Effect.succeed(
          (options.caller ?? { ...projectionFor(threadId).thread, deletedAt: null }) as never,
        ),
      getProjectThreadRecords: (request) => Effect.succeed(projectionFor(request.threadId)),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: 17, storedEvents: [] };
        }),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Exercises the MCP access decision with controlled thread and provider data.
    Layer.mock(ThreadSearch.ThreadSearch)({
      searchThreads: (input) =>
        Effect.succeed({
          matches: (options.matches ?? [])
            .filter((match) => input.projectId === undefined || match.projectId === input.projectId)
            .slice(0, input.limit ?? 50),
        }),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Exercises the MCP access decision with controlled thread and provider data.
    Layer.mock(ScheduledTasks.ScheduledTaskService)({
      list: () => Effect.succeed({ tasks: options.scheduledTasks ?? [] }),
      runNow: () =>
        Effect.sync(() => {
          const task = options.scheduledTasks?.[0];
          if (task === undefined) throw new Error("No scheduled task fixture was provided");
          options.onRunScheduledTask?.();
          return { task, threadId: task.threadId };
        }),
    }),
  );
  return {
    toolkit: ThreadToolkit.pipe(
      Effect.provide(
        Layer.provide(McpToolAccess.HandlersLayer.layer(ThreadToolkitHandlersLive), dependencies),
      ),
    ),
    dependencies,
  };
};

it.effect("requires management keys to scope reads and mutations to explicit threads", () =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const readKey = managementInvocation(["threads:read"]);
    const { toolkit: toolkitEffect, dependencies } = makeToolkit(readKey, dispatched);
    const toolkit = yield* toolkitEffect;

    const missingTarget = yield* toolkit
      .handle("t3_thread_configure", {})
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(missingTarget.at(-1)?.result).toMatchObject({ code: "target_required" });

    const configuration = yield* toolkit
      .handle("t3_thread_configure", { threadId: targetThreadId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(configuration.at(-1)?.result).toMatchObject({
      threadId: targetThreadId,
      modelSelection,
    });

    const deniedMutation = yield* toolkit
      .handle("t3_thread_organize", { threadId: targetThreadId, action: "pin" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(deniedMutation.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }),
);

it.effect("runs management-key thread mutations without inventing a provider caller", () =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const { toolkit: toolkitEffect, dependencies } = makeToolkit(
      managementInvocation(["threads:message"]),
      dispatched,
    );
    const toolkit = yield* toolkitEffect;

    const organized = yield* toolkit
      .handle("t3_thread_organize", { threadId: targetThreadId, action: "pin" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(organized.at(-1)?.result).toMatchObject({ sequence: 17 });

    const configured = yield* toolkit
      .handle("t3_thread_configure", {
        threadId: targetThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(configured.at(-1)?.result).toMatchObject({ sequence: 17 });

    const forked = yield* toolkit
      .handle("t3_thread_transfer", {
        action: "fork",
        threadId: sourceThreadId,
        sourcePoint: { type: "latest_stable" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(forked.at(-1)?.result).toMatchObject({ sequence: 17 });

    const merged = yield* toolkit
      .handle("t3_thread_transfer", {
        action: "merge_back",
        threadId: sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(merged.at(-1)?.result).toMatchObject({ sequence: 17, targetThreadId });

    expect(dispatched).toHaveLength(4);
    expect(dispatched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "thread.pin", threadId: targetThreadId }),
        expect.objectContaining({ type: "thread.fork", sourceThreadId }),
        expect.objectContaining({ type: "thread.merge_back", sourceThreadId, targetThreadId }),
      ]),
    );
  }),
);

it.effect("searches a provider's explicitly selected project", () =>
  Effect.gen(function* () {
    const otherProject = ProjectId.make("project:other");
    const match: ThreadSearch.ThreadSearchHit = {
      threadId: targetThreadId,
      projectId: otherProject,
      title: "Other project",
      source: "user",
      snippet: "needle",
      messageCreatedAt: null,
    };
    const invocation = {
      environmentId,
      requestNamespace: "session",
      thread: { threadId: sourceThreadId, providerSessionId: "session", providerInstanceId },
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 1,
    } satisfies McpInvocationContext.McpInvocationScope;
    const { toolkit: toolkitEffect, dependencies } = makeToolkit(invocation, [], {
      matches: [match],
    });
    const toolkit = yield* toolkitEffect;
    const result = yield* toolkit
      .handle("t3_thread_search", { query: "needle", projectId: otherProject })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({ matches: [match] });
  }),
);

it("queueEntry shows a raw DEL and cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
  // regression: #43474 a raw DEL broke the Claude thread that read it.
  expect(entry("x\u007fy")).toMatchObject({ text: "x␡y", truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ThreadToolkitHandlersLive).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    ),
  );
});
