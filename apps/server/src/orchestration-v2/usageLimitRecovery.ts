import { CommandId, MessageId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const DELEGATED_USAGE_LIMIT_NOTIFY_THRESHOLD_MS = 60 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function formatUsageLimitDelay(ms: number): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY_MS);
  const hours = Math.floor((remaining % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${remaining > 0 ? Math.max(1, minutes) : 0}m`;
}

export function formatDelegatedUsageLimitNotice(input: {
  readonly taskId: NodeId;
  readonly childThreadId: ThreadId;
  readonly duration: string;
  readonly resetAt: string;
}): string {
  return [
    `Delegated task ${input.taskId} (thread ${input.childThreadId}) hit a provider usage limit and is scheduled to resume automatically in ${input.duration} (at ${input.resetAt}).`,
    `You can:`,
    `- Wait: end your turn and the task will resume automatically at ${input.resetAt} and notify you when it finishes.`,
    `- Switch this thread to another model using context handoff (preferred over cancelling): call t3_thread_send with threadId "${input.childThreadId}", a short continuation message, and a different providerInstanceId/model from orchestrator_capabilities (leave freshContext unset so its conversation history carries over and the same task continues).`,
    `- Cancel and start over: if handoff is not suitable, call task_cancel with taskId "${input.taskId}" and delegate a fresh task with delegate_task.`,
  ].join("\n");
}

export function hasExhaustedUsageLimitRetry(
  run: OrchestrationV2Run | null | undefined,
  failure: OrchestrationV2ProviderFailure | null | undefined,
  runs?: ReadonlyArray<OrchestrationV2Run>,
  turnItems?: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  if (
    failure?.class !== "usage_limit" ||
    failure.resetAtSource !== "retry_after" ||
    run?.usageLimitContinuationOfRunId === undefined
  ) {
    return false;
  }
  if (runs === undefined || turnItems === undefined) return true;
  const previousRun = runs.find((candidate) => candidate.id === run.usageLimitContinuationOfRunId);
  if (previousRun === undefined) return false;
  return latestRootProviderFailure(previousRun, turnItems)?.resetAtSource === "retry_after";
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (thread.autoArmBlocked || nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: `[T3 Code automatic resume]

The previous turn stopped because the provider usage limit was reached. The limit has now reset.

Resume only the work already requested in this thread. Inspect current workspace, artifacts and any subagent status. Identify incomplete checklist items or interrupted operations, repair any partial state, and continue from where the turn stopped.

Do not repeat completed work, start new work, or expand the user's requested scope. If the requested work is already complete, report completion and stop.`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
