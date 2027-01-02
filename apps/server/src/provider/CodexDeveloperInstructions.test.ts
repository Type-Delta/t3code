import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with browser and device tools", () => {
    const context = buildCodexAdditionalContext(
      {
        model: "custom-model",
        modelName: "Custom 🦊 Model",
        reasoningEffort: "xhigh",
        runtimeMode: "full-access",
      },
      { browser: true, device: true },
    );

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });

  it("includes recovery guidance without merging it into the full-access context", () => {
    const context = buildCodexAdditionalContext({
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
      runtimeMode: "full-access",
    });
    const recovery = context.t3_code_provider_recovery?.value ?? "";

    NodeAssert.match(recovery, /HTTP 503/);
    NodeAssert.match(recovery, /Do not resend the original prompt/);
    NodeAssert.match(recovery, /A 429 or explicit quota-limit response/);
    NodeAssert.notEqual(context.t3_code_provider_recovery, context.t3_code_full_access);
  });

  it("tells regular Codex turns to finish the task instead of stopping early", () => {
    const context = buildCodexAdditionalContext({
      model: "gpt-6.3-astra",
      runtimeMode: "approval-required",
    });
    const persistence = context.t3_code_task_persistence?.value ?? "";

    NodeAssert.match(persistence, /until the user's request is fully resolved/);
    NodeAssert.match(persistence, /find the cause, and try a fix/);
    NodeAssert.match(persistence, /the user asked you to stop or wait/);
    NodeAssert.match(persistence, /asked only for a plan/);
  });
  it("omits general recovery and persistence guidance for captains", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.3-astra" },
      { browser: true, device: true, captain: true },
    );

    NodeAssert.equal(context.t3_code_provider_recovery, undefined);
    NodeAssert.equal(context.t3_code_task_persistence, undefined);
  });
});
