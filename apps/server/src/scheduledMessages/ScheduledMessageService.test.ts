import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledMessageService from "./ScheduledMessageService.ts";

const START_MS = Date.parse("2026-12-15T09:00:00.000Z");
const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:scheduled-messages");
const threadId = ThreadId.make("thread:scheduled-messages");
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(START_MS + offsetMs));

// Runs before each message send, so a test can hold one mid-dispatch.
let beforeSend: (text: string) => Effect.Effect<void> = () => Effect.void;

// Real orchestration over an in-memory database; the adapter is never asked to run a turn.
const layer = (() => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "scheduled-messages-test" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("scheduled message tests run no provider turns"),
      } satisfies ProviderAdapter.ProviderAdapter["Service"],
    ]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerThreads = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
  );
  const layerGatedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) =>
          command.type === "message.dispatch"
            ? beforeSend(command.text).pipe(Effect.andThen(threads.dispatch(command)))
            : threads.dispatch(command),
      });
    }),
  ).pipe(Layer.provide(layerThreads));
  return ScheduledMessageService.layer.pipe(
    Layer.provide(layerGatedThreads),
    Layer.provideMerge(Layer.mergeAll(layerCore, layerThreads, Scheduler.layer, layerDb)),
    Layer.provideMerge(NodeCrypto.layer),
  );
})();

// The clock is set before the scheduler starts, which then sleeps from this time.
const withThread = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  TestClock.setTime(START_MS).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "thread.create",
          commandId: CommandId.make("scheduled-messages:create"),
          threadId,
          projectId,
          title: "Scheduled messages",
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return yield* body;
      }).pipe(Effect.provide(layer)),
    ),
  );

const projection = Effect.gen(function* () {
  return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
});

it.effect("lists pending messages by send time, rejects past times, and cancels", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const later = yield* service.schedule({
        threadId,
        sendAt: at(120_000),
        deliveryMode: "queue",
        text: "later",
      });
      const sooner = yield* service.schedule({
        threadId,
        sendAt: at(60_000),
        deliveryMode: "steer",
        text: "sooner",
      });
      assert.deepEqual(
        (yield* service.list(threadId)).map((message) => message.text),
        ["sooner", "later"],
      );
      const past = yield* service
        .schedule({ threadId, sendAt: at(-1), deliveryMode: "steer", text: "past" })
        .pipe(Effect.flip);
      assert.equal(past.message, "The send time must be in the future.");

      assert.isTrue(yield* service.cancel(threadId, sooner.id));
      assert.isFalse(yield* service.cancel(threadId, sooner.id));
      assert.deepEqual(
        (yield* service.list(threadId)).map((message) => message.id),
        [later.id],
      );
    }),
  ),
);

it.effect("sends due messages: steer starts an idle thread, queue waits behind the run", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      yield* service.schedule({
        threadId,
        sendAt: at(60_000),
        deliveryMode: "steer",
        text: "steer me",
      });
      yield* service.schedule({
        threadId,
        sendAt: at(90_000),
        deliveryMode: "queue",
        text: "queue me",
      });

      yield* TestClock.adjust("60 seconds");
      const [first] = (yield* projection).runs;
      assert.isDefined(first);
      assert.notEqual(first?.status, "queued");
      assert.deepEqual(
        (yield* service.list(threadId)).map((message) => message.text),
        ["queue me"],
      );

      yield* TestClock.adjust("30 seconds");
      const after = yield* projection;
      const queued = after.runs.find((run) => run.id !== first?.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.explicitQueue);
      const sent = after.messages.find((message) => message.id === queued?.userMessageId);
      assert.equal(sent?.text, "queue me");
      assert.equal(sent?.createdBy, "user");
      assert.deepEqual(yield* service.list(threadId), []);
    }),
  ),
);

it.effect("sends a pending message now, once", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const message = yield* service.schedule({
        threadId,
        sendAt: at(3_600_000),
        deliveryMode: "steer",
        text: "now please",
      });
      assert.isTrue(yield* service.sendNow(threadId, message.id));
      assert.deepEqual(
        (yield* projection).messages.map((sent) => sent.text),
        ["now please"],
      );
      assert.deepEqual(yield* service.list(threadId), []);
      assert.isFalse(yield* service.sendNow(threadId, message.id));
      assert.isFalse(yield* service.cancel(threadId, message.id));
    }),
  ),
);

it.effect("keeps a failed send visible until it is dismissed", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const message = yield* service.schedule({
        threadId,
        sendAt: at(60_000),
        deliveryMode: "steer",
        text: "doomed",
      });
      yield* (yield* ThreadManagementService.ThreadManagementService).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("scheduled-messages:delete"),
        threadId,
      });
      const error = yield* service.sendNow(threadId, message.id).pipe(Effect.flip);
      const [listed] = yield* service.list(threadId);
      assert.equal(listed?.status, "failed");
      assert.equal(listed?.errorMessage, error.message);
      assert.isTrue(yield* service.cancel(threadId, message.id));
      assert.deepEqual(yield* service.list(threadId), []);
    }),
  ),
);

it.effect("does not send a due message cancelled while an earlier one is sending", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      beforeSend = (text) =>
        text === "first"
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void;
      yield* service.schedule({
        threadId,
        sendAt: at(60_000),
        deliveryMode: "queue",
        text: "first",
      });
      const second = yield* service.schedule({
        threadId,
        sendAt: at(60_000),
        deliveryMode: "queue",
        text: "second",
      });

      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(started);
      assert.isTrue(yield* service.cancel(threadId, second.id));
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("60 seconds");

      assert.deepEqual(
        (yield* projection).messages.map((sent) => sent.text),
        ["first"],
      );
      assert.deepEqual(yield* service.list(threadId), []);
    }).pipe(Effect.ensuring(Effect.sync(() => (beforeSend = () => Effect.void)))),
  ),
);

it.effect("keeps attachments and their context references through to the send", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const attachmentId = ChatAttachmentId.make("scheduled-image");
      const attachment = {
        type: "image" as const,
        id: attachmentId,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const record = {
        version: 1 as const,
        contextId: ComposerContextId.make("image-context"),
        label: "shot.png",
        kind: "image" as const,
        attachmentId,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const message = yield* service.schedule({
        threadId,
        sendAt: at(3_600_000),
        deliveryMode: "steer",
        text: "see image",
        attachments: [attachment],
        context: { version: 1, records: [record] },
      });
      assert.equal(message.attachmentCount, 1);
      assert.isTrue(yield* service.sendNow(threadId, message.id));
      const [sent] = (yield* projection).messages;
      assert.deepEqual(
        sent?.attachments.map(({ id, name }) => ({ id, name })),
        [{ id: attachmentId, name: "shot.png" }],
      );
      assert.deepEqual(
        sent?.context?.records.map((sentRecord) =>
          "attachmentId" in sentRecord ? sentRecord.attachmentId : null,
        ),
        [attachmentId],
      );
    }),
  ),
);

it.effect("returns the first message when a schedule request is retried", () =>
  withThread(
    Effect.gen(function* () {
      const service = yield* ScheduledMessageService.ScheduledMessageService;
      const input = {
        threadId,
        sendAt: at(60_000),
        deliveryMode: "steer" as const,
        text: "once",
        clientRequestId: "request-1",
      };
      const first = yield* service.schedule(input);
      const retry = yield* service.schedule(input);
      assert.equal(retry.id, first.id);
      assert.deepEqual((yield* service.findRequest(threadId, "request-1"))?.id, first.id);
      assert.deepEqual(
        (yield* service.list(threadId)).map((message) => message.id),
        [first.id],
      );

      yield* TestClock.adjust("60 seconds");
      assert.equal((yield* service.schedule(input)).id, first.id);
      assert.deepEqual(
        (yield* projection).messages.map((sent) => sent.text),
        ["once"],
      );
    }),
  ),
);
