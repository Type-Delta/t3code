import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import {
  assertThreadRollbackOutput,
  ROLLBACK_REASONING_TURN,
  ROLLBACK_TURN,
} from "./codex_output.ts";

export function assertClaudeThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertThreadRollbackOutput(result, transcript, [
    ROLLBACK_TURN,
    ROLLBACK_TURN,
    ROLLBACK_REASONING_TURN,
  ]);
  const projection = projectionFor(result, transcript.scenario);
  const providerThread = projection.providerThreads[0];
  const originalSource = projection.checkpoints.find(
    (checkpoint) => checkpoint.appRunOrdinal === 1,
  )?.nativeThreadRef;
  assert.exists(originalSource);
  assert.equal(originalSource.nativeId, transcript.metadata?.nativeSessionId);
  assert.equal(
    providerThread?.nativeThreadRef?.nativeId,
    transcript.metadata?.forkedNativeSessionId,
  );
  assert.notEqual(providerThread?.nativeThreadRef?.nativeId, originalSource.nativeId);
  assert.equal(providerThread?.nativeConversationHeadRef, null);
}
