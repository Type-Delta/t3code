import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { checkClaudeProviderStatus, makePendingClaudeProvider } from "./ClaudeProvider.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

it.effect(
  "keeps an enabled Claude gateway inventory authoritative before and after unsuccessful auth checks",
  () =>
    Effect.gen(function* () {
      const settings = decodeClaudeSettings({ enabled: true, binaryPath: process.execPath });
      const catalog = { source: "network", models: [] } as const;
      const pending = yield* makePendingClaudeProvider(settings, catalog);
      expect(pending.models).toEqual([]);
      expect(pending.modelsAuthoritative).toBe(true);

      for (const [capabilities, authStatus] of [
        [undefined, "unknown"],
        [
          {
            email: undefined,
            subscriptionType: undefined,
            tokenSource: "none",
            apiKeySource: undefined,
            apiProvider: "firstParty",
            slashCommands: [],
            settingsBaseUrl: "https://api.anthropic.com",
          },
          "unauthenticated",
        ],
      ] as const) {
        const checked = yield* checkClaudeProviderStatus(
          settings,
          () => Effect.succeed(capabilities),
          {},
          undefined,
          undefined,
          catalog,
        );
        expect(checked.status).toBe(capabilities === undefined ? "warning" : "error");
        expect(checked.auth.status).toBe(authStatus);
        expect(checked.models).toEqual([]);
        expect(checked.modelsAuthoritative).toBe(true);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
