import { useAtomValue } from "@effect/atom-react";
import {
  findTaggedPromptSuggestion,
  offeredPromptSuggestion,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2PromptSuggestion,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { environmentThreadDetails } from "../../state/threads.ts";

const NO_SUGGESTION = Atom.make(AsyncResult.initial<OrchestrationV2PromptSuggestion>()).pipe(
  Atom.withLabel("nitro-prompt-suggestion:none"),
);

/**
 * The agent's predicted next prompt, while the run that produced it is the latest completed one.
 * Claude's native prediction streams separately; otherwise the reply's tagged suggestion is used.
 */
export function usePromptSuggestion(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2PromptSuggestion | null {
  const { environmentId } = threadRef;
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      presentations.get(environmentId)?.serverConfig?.settings.promptSuggestionsEnabled === true,
  );
  const result = useAtomValue(
    enabled && shell?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: shell.id },
        })
      : NO_SUGGESTION,
  );
  // Primitive selections, so the screen re-renders only when the tagged suggestion changes.
  const rowsAtom = environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef);
  const taggedRunId = useAtomValue(rowsAtom, (rows) => findTaggedPromptSuggestion(rows)?.runId);
  const taggedText = useAtomValue(rowsAtom, (rows) => findTaggedPromptSuggestion(rows)?.text);
  if (!enabled) return null;
  return (
    offeredPromptSuggestion(
      AsyncResult.getOrElse(result, () => null),
      shell?.latestRun,
      runs,
    ) ??
    offeredPromptSuggestion(
      taggedRunId === undefined || taggedText === undefined
        ? null
        : { runId: taggedRunId, text: taggedText },
      shell?.latestRun,
      runs,
    )
  );
}
