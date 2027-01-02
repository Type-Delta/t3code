import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { isDelegatedAppThread, type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { getClientSettings, useClientSettings } from "../../hooks/useSettings";
import { promptSuggestionPreference } from "../../promptSuggestion.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  offeredPromptSuggestion,
  type PromptSuggestionCandidate,
} from "@t3tools/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

/** The suggestion preference for a turn sent now to `environmentId`. */
export function readPromptSuggestionPreference(environmentId: EnvironmentId) {
  return promptSuggestionPreference(
    getClientSettings(),
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings,
  );
}

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * The agent's predicted next prompt while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it. Native predictions arrive over an unpersisted
 * subscription; the reply's tagged suggestion is the fallback. Delegated threads show none.
 */
export function usePromptSuggestion(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Thread | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly tagged: PromptSuggestionCandidate | null;
  /** The thread runs on Claude, whose native suggestions follow a client setting. */
  readonly claudeThread: boolean;
}): { readonly suggestion: PromptSuggestionCandidate | null; readonly dismiss: () => void } {
  const { environmentId, thread, runs } = input;
  const claudeNative = useClientSettings((settings) => settings.claudeNativePromptSuggestions);
  const serverConfig = useServerConfigs().get(environmentId);
  // Older servers decode the missing setting as false.
  const enabled =
    serverConfig?.settings.promptSuggestionsEnabled === true &&
    thread !== undefined &&
    !isDelegatedAppThread({
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom ?? undefined,
    });
  // Claude streams native suggestions only while its setting is on; other providers decide server-side.
  const native = enabled && (claudeNative || !input.claudeThread);
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    native && thread?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offered = enabled
    ? (offeredPromptSuggestion(native ? data : null, thread?.latestRun, runs) ??
      offeredPromptSuggestion(input.tagged, thread?.latestRun, runs))
    : null;
  return {
    suggestion:
      offered && !dismissed.has(dismissKey(environmentId, offered.runId)) ? offered : null,
    dismiss: () => {
      if (offered === null) return;
      dismissedKeys = new Set(dismissedKeys).add(dismissKey(environmentId, offered.runId));
      for (const listener of listeners) listener();
    },
  };
}
