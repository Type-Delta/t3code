import {
  CommandId,
  MessageId,
  PlanId,
  ScheduledMessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  PromptSuggestionPreference,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type {
  ScheduledMessage,
  ScheduledMessageDeliveryMode,
  ScheduledMessageStatus,
  ThreadScheduledMessagesScheduleInput,
} from "@t3tools/contracts/scheduledMessage";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { routineSpan } from "@t3tools/shared/observability";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";

// Everything the fire-time dispatch needs besides the ids and timing columns.
const ScheduledMessagePayload = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  promptSuggestion: Schema.optional(PromptSuggestionPreference),
  sourcePlanRef: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
  interactionMode: Schema.optional(ProviderInteractionMode),
  runtimeMode: Schema.optional(RuntimeMode),
});
type ScheduledMessagePayload = typeof ScheduledMessagePayload.Type;
const PayloadJson = Schema.fromJsonString(ScheduledMessagePayload);
const encodePayload = Schema.encodeSync(PayloadJson);
const decodePayload = Schema.decodeUnknownSync(PayloadJson);

interface ScheduledMessageRow {
  readonly id: ScheduledMessageId;
  readonly thread_id: ThreadId;
  readonly command_id: CommandId;
  readonly message_id: MessageId;
  readonly send_at: string;
  readonly delivery_mode: ScheduledMessageDeliveryMode;
  readonly payload_json: string;
  // `dispatching` is a server-only claim; list never returns it.
  readonly status: ScheduledMessageStatus | "dispatching";
  readonly error_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const toScheduledMessage = (row: ScheduledMessageRow): ScheduledMessage => {
  const payload = decodePayload(row.payload_json);
  return {
    id: row.id,
    threadId: row.thread_id,
    sendAt: row.send_at,
    deliveryMode: row.delivery_mode,
    text: payload.text,
    attachmentCount: payload.attachments.length,
    status: row.status === "dispatching" ? "pending" : row.status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const failure = (message: string, cause?: unknown) =>
  new OrchestrationDispatchCommandError({
    message,
    ...(cause === undefined ? {} : { cause }),
  });

export class ScheduledMessageService extends Context.Service<
  ScheduledMessageService,
  {
    /** Pending and failed messages; a failed one stays visible until the user dismisses it. */
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ScheduledMessage>, OrchestrationDispatchCommandError>;
    /** The message a retried request with this `clientRequestId` already scheduled. */
    readonly findRequest: (
      threadId: ThreadId,
      clientRequestId: string,
    ) => Effect.Effect<ScheduledMessage | null, OrchestrationDispatchCommandError>;
    /**
     * Attachments must already be claimed for the thread; pending uploads are swept.
     * A repeated `clientRequestId` returns the first request's message.
     */
    readonly schedule: (
      input: ThreadScheduledMessagesScheduleInput,
    ) => Effect.Effect<ScheduledMessage, OrchestrationDispatchCommandError>;
    readonly cancel: (
      threadId: ThreadId,
      id: ScheduledMessageId,
    ) => Effect.Effect<boolean, OrchestrationDispatchCommandError>;
    readonly sendNow: (
      threadId: ThreadId,
      id: ScheduledMessageId,
    ) => Effect.Effect<boolean, OrchestrationDispatchCommandError>;
  }
>()("t3/scheduledMessages/ScheduledMessageService") {}

export const layer = Layer.effect(
  ScheduledMessageService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const scheduler = yield* Scheduler.Scheduler;
    const due = DueHint.make();

    const sqlFailure = (cause: unknown) => failure("Scheduled message storage failed.", cause);
    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    const readRow = (threadId: ThreadId, id: ScheduledMessageId) =>
      sql<ScheduledMessageRow>`
        SELECT * FROM orchestration_v2_scheduled_messages WHERE id = ${id} AND thread_id = ${threadId}
      `.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(sqlFailure),
      );

    /** Moves a row out of `from` only if it is still there, so exactly one caller wins it. */
    const transition = (
      id: ScheduledMessageId,
      from: ReadonlyArray<ScheduledMessageRow["status"]>,
      status: Exclude<ScheduledMessageRow["status"], "pending">,
      errorMessage: string | null = null,
    ) =>
      nowIso.pipe(
        Effect.flatMap(
          (updatedAt) => sql<{ readonly id: string }>`
            UPDATE orchestration_v2_scheduled_messages
            SET status = ${status}, error_message = ${errorMessage}, updated_at = ${updatedAt}
            WHERE id = ${id} AND ${sql.in("status", from)}
            RETURNING id
          `,
        ),
        Effect.map((rows) => rows.length === 1),
        Effect.mapError(sqlFailure),
      );

    // A crash mid-send leaves a claim behind; its stored ids make the resend replay one receipt.
    yield* sql`
      UPDATE orchestration_v2_scheduled_messages SET status = 'pending' WHERE status = 'dispatching'
    `.pipe(Effect.orDie);

    /**
     * Claims a pending row, then sends it with its stored ids. Returns `sent: false` when cancel
     * or another sender claimed it first.
     */
    const dispatchRow = Effect.fn("ScheduledMessageService.dispatchRow")(function* (
      row: ScheduledMessageRow,
    ) {
      if (!(yield* transition(row.id, ["pending"], "dispatching"))) {
        return { sent: false, error: null } as const;
      }
      const payload = decodePayload(row.payload_json);
      const base = { threadId: row.thread_id } as const;
      const sent = yield* Effect.gen(function* () {
        if (payload.runtimeMode !== undefined) {
          yield* threads.dispatch({
            ...base,
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`${row.command_id}:runtime-mode`),
            runtimeMode: payload.runtimeMode,
          });
        }
        if (payload.interactionMode !== undefined) {
          yield* threads.dispatch({
            ...base,
            type: "thread.interaction-mode.set",
            commandId: CommandId.make(`${row.command_id}:interaction-mode`),
            interactionMode: payload.interactionMode,
          });
        }
        yield* threads.dispatch({
          ...base,
          type: "message.dispatch",
          commandId: row.command_id,
          messageId: row.message_id,
          createdBy: "user",
          creationSource: "web",
          text: payload.text,
          attachments: payload.attachments,
          ...(payload.context === undefined ? {} : { context: payload.context }),
          ...(payload.modelSelection === undefined
            ? {}
            : { modelSelection: payload.modelSelection }),
          ...(payload.titleSeed === undefined ? {} : { titleSeed: payload.titleSeed }),
          ...(payload.promptSuggestion === undefined
            ? {}
            : { promptSuggestion: payload.promptSuggestion }),
          ...(payload.sourcePlanRef === undefined ? {} : { sourcePlanRef: payload.sourcePlanRef }),
          // Both start an idle thread; they differ only in how they join a running one.
          ...(row.delivery_mode === "steer"
            ? { dispatchMode: { type: "start_immediately" }, deliveryIntent: "steer" }
            : { dispatchMode: { type: "queue_after_active" }, explicitQueue: true }),
        });
      }).pipe(
        Effect.as(null),
        Effect.catchCause((cause) =>
          Effect.logWarning("scheduled-message.dispatch-failed", { id: row.id, cause }).pipe(
            Effect.as(
              userFacingDispatchErrorMessage(cause) ?? "The scheduled message could not be sent.",
            ),
          ),
        ),
      );
      yield* transition(row.id, ["dispatching"], sent === null ? "dispatched" : "failed", sent);
      return { sent: sent === null, error: sent };
    });

    const runDueMessages = Effect.fn("ScheduledMessageService.runDueMessages", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (yield* due.isIdle(nowMs)) return;
      const readVersion = yield* due.version;
      const nowText = DateTime.formatIso(now);
      const rows = yield* sql<ScheduledMessageRow>`
        SELECT * FROM orchestration_v2_scheduled_messages
        WHERE status = 'pending' AND send_at <= ${nowText}
        ORDER BY send_at ASC
      `;
      for (const row of rows) yield* dispatchRow(row);
      if (rows.length > 0) return;
      const next = yield* sql<{ readonly send_at: string }>`
        SELECT send_at FROM orchestration_v2_scheduled_messages
        WHERE status = 'pending' ORDER BY send_at ASC LIMIT 1
      `;
      yield* due.record(readVersion, next[0] ? Date.parse(next[0].send_at) : Infinity, nowMs);
    });

    yield* scheduler.register("scheduled-messages", runDueMessages());

    const requestIds = (threadId: ThreadId, clientRequestId: string) => {
      const key = `scheduled-message:${threadId}:${clientRequestId}`;
      return {
        id: ScheduledMessageId.make(key),
        command_id: CommandId.make(key),
        message_id: MessageId.make(key),
      };
    };

    const findRequest = (threadId: ThreadId, clientRequestId: string) =>
      readRow(threadId, requestIds(threadId, clientRequestId).id).pipe(
        Effect.map((row) => (row === null ? null : toScheduledMessage(row))),
      );

    return ScheduledMessageService.of({
      findRequest,
      list: Effect.fn("ScheduledMessageService.list")(function* (threadId) {
        const rows = yield* sql<ScheduledMessageRow>`
          SELECT * FROM orchestration_v2_scheduled_messages
          WHERE thread_id = ${threadId} AND status IN ('pending', 'failed')
          ORDER BY send_at ASC
        `.pipe(Effect.mapError(sqlFailure));
        return rows.map(toScheduledMessage);
      }),
      schedule: Effect.fn("ScheduledMessageService.schedule")(function* (input) {
        if (input.clientRequestId !== undefined) {
          const existing = yield* findRequest(input.threadId, input.clientRequestId);
          if (existing !== null) return existing;
        }
        const sendAtMs = Date.parse(input.sendAt);
        const now = yield* DateTime.now;
        if (!Number.isFinite(sendAtMs)) return yield* failure("The send time is not a valid date.");
        if (sendAtMs <= DateTime.toEpochMillis(now)) {
          return yield* failure("The send time must be in the future.");
        }
        if (input.text.trim().length === 0 && (input.attachments ?? []).length === 0) {
          return yield* failure("A scheduled message needs text or an attachment.");
        }
        const { thread } = yield* threads
          .getThreadRecords(input.threadId, [])
          .pipe(Effect.mapError(() => failure("The thread could not be found.")));
        if (thread.deletedAt !== null) return yield* failure("The thread has been deleted.");

        const ids =
          input.clientRequestId === undefined
            ? requestIds(input.threadId, yield* random.uuidV4().pipe(Effect.mapError(sqlFailure)))
            : requestIds(input.threadId, input.clientRequestId);
        const payload: ScheduledMessagePayload = {
          text: input.text,
          attachments: input.attachments ?? [],
          ...(input.context === undefined ? {} : { context: input.context }),
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
          ...(input.promptSuggestion === undefined
            ? {}
            : { promptSuggestion: input.promptSuggestion }),
          ...(input.sourcePlanRef === undefined ? {} : { sourcePlanRef: input.sourcePlanRef }),
          ...(input.interactionMode === undefined
            ? {}
            : { interactionMode: input.interactionMode }),
          ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        };
        const createdAt = DateTime.formatIso(now);
        const row: ScheduledMessageRow = {
          ...ids,
          thread_id: input.threadId,
          send_at: DateTime.formatIso(DateTime.makeUnsafe(sendAtMs)),
          delivery_mode: input.deliveryMode,
          payload_json: encodePayload(payload),
          status: "pending",
          error_message: null,
          created_at: createdAt,
          updated_at: createdAt,
        };
        // The id is the request key, so a concurrent retry inserts nothing and reads the first row.
        const inserted = yield* sql<{ readonly id: string }>`
          INSERT INTO orchestration_v2_scheduled_messages ${sql.insert({ ...row })}
          ON CONFLICT (id) DO NOTHING RETURNING id
        `.pipe(Effect.mapError(sqlFailure));
        if (inserted.length === 0) {
          const existing = yield* readRow(input.threadId, row.id);
          if (existing === null) return yield* failure("The scheduled message id is taken.");
          return toScheduledMessage(existing);
        }
        yield* due.invalidate;
        return toScheduledMessage(row);
      }),
      cancel: Effect.fn("ScheduledMessageService.cancel")(function* (threadId, id) {
        const row = yield* readRow(threadId, id);
        // Dismissing a failed send is a cancel too; a claimed (dispatching) row is not cancellable.
        if (row === null || !(yield* transition(id, ["pending", "failed"], "cancelled"))) {
          return false;
        }
        yield* due.invalidate;
        return true;
      }),
      sendNow: Effect.fn("ScheduledMessageService.sendNow")(function* (threadId, id) {
        const row = yield* readRow(threadId, id);
        if (row === null || row.status !== "pending") return false;
        const result = yield* dispatchRow(row);
        yield* due.invalidate;
        if (result.error !== null) return yield* failure(result.error);
        return result.sent;
      }),
    });
  }),
);
