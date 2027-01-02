import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

// Modern Codex approval replies have no feedback field, so guidance travels with the turn.
export const CODEX_FULL_ACCESS_CONTEXT = {
  t3_code_full_access: {
    kind: "application",
    value: `In Full access, T3 Code automatically approves eligible command requests and declines other command, file-change, and permission approval requests. A "rejected by user" result can be automatic. Continue the task with a permitted approach and complete any independent work. Use the rejection reason to choose your next action:
- For an unnecessary sandbox escalation, omit sandbox_permissions or use use_default and remove escalation-only options. Use permissions already granted; do not request broader permissions or change policy.
- For Codex's forced-rm check, changing to literal absolute paths alone is insufficient: -f and --force trigger the check too, including combined flags such as -rf or -fr. Inspect the exact targets first. If the authorized cleanup does not need force, use rm -r -- /absolute/directory, rm -- /absolute/file, or rmdir -- /absolute/empty-directory as appropriate. Keep targets narrow and literal; do not delete the current directory or its parents.
- For an explicit policy or access denial, respect the restriction. Do not disguise a rejected operation with reordered flags, another executable, a script, or a different execution channel. If no permitted approach works, report the concrete blocker.
Do not repeat the same rejected request. Always honor an explicit user refusal or cancellation.`,
  },
} satisfies Record<string, V2AdditionalContextEntry>;

/** Keep transient provider failures from being mistaken for completed work. */
export const CODEX_PROVIDER_RECOVERY_CONTEXT = {
  t3_code_provider_recovery: {
    kind: "application",
    value: `When a provider reports overload, HTTP 503, a transient stream disconnect, or reconnecting, treat it as a temporary failure. Preserve the user's original request and completed work. Do not claim success or abandon the task solely because of that response.

T3 Code may automatically continue the same turn. Let that continuation finish before taking another action. Do not resend the original prompt, duplicate a tool call, start a parallel attempt, or switch models because of one transient provider failure.

A 429 or explicit quota-limit response is different from transient overload. Do not loop on it. Preserve the work and report the limit and reset time when the provider supplies one. If T3 reports that continuation is exhausted or the failure is non-retryable, explain what completed and the exact remaining blocker without claiming the task finished.`,
  },
} satisfies Record<string, V2AdditionalContextEntry>;

/** Some Codex models end turns early with a plan or an unresolved error instead of finishing. */
export const CODEX_TASK_PERSISTENCE_CONTEXT = {
  t3_code_task_persistence: {
    kind: "application",
    value: `Keep working until the user's request is fully resolved before ending your turn. Unless the user asked only for a plan, an answer, or a review, do not stop after a plan, a partial change, a progress update, or a promise to continue; carry out the next step yourself.

When a command, test, build, or tool fails, read the error, find the cause, and try a fix or another permitted approach. Do not end the turn just because something failed, and do not repeat an approach that already failed the same way. Do not ask the user a question you can answer by reading the code, docs, or output, or by running a command.

End the turn only when the work is done and verified, the user asked you to stop or wait, or a real blocker remains that only the user can resolve, such as missing credentials, a decision outside the request, or a denied permission. In that case, state what is done, what remains, and the exact blocker. Never claim success for work you did not finish.`,
  },
} satisfies Record<string, V2AdditionalContextEntry>;

const T3_CODE_THREAD_TOOL_INSTRUCTIONS = `

## T3 Code threads

When \`t3-code\` exposes thread tools, they create and manage durable, user-visible T3 threads. Use them for work the user should see or continue. Use native subagents for private, short-lived fan-out.
`;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
  /** Its brief comes with its messages, so it gets none of the general sections. */
  readonly captain?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.browser ? T3_CODE_THREAD_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly runtimeMode?: RuntimeMode;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const captain = availability.captain === true;
  const tools = captain ? "" : toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...(runtime.runtimeMode === "full-access" ? CODEX_FULL_ACCESS_CONTEXT : {}),
    ...(!captain ? { ...CODEX_PROVIDER_RECOVERY_CONTEXT, ...CODEX_TASK_PERSISTENCE_CONTEXT } : {}),
    ...Object.fromEntries(
      (captain
        ? []
        : t3CodeOrchestrationSections(availability.nativeSubagents, {
            themeRouting: true,
            widgetRouting: availability.homeWidgets === true,
          })
      ).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({
        harness: "Codex",
        ...runtime,
        pullRequestLinking: !captain,
      }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
