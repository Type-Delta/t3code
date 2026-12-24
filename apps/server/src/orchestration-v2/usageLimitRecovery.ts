import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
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
