import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { checkCodexProviderStatus } from "./CodexProvider.ts";

/** Fake the spawn-time originator and account entitlement used to refresh Codex model caches. */
const FAKE_CODEX_APP_SERVER = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const cachePath = path.join(process.env.CODEX_HOME, "models_cache.json");
const originator = process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? "codex_cli_rs";
const ultrafast = process.env.FAKE_ULTRAFAST_ENTITLED === "1" && originator !== "codex_cli_rs";
const model = (tiers) => ({
  id: "gpt-6.1-sol", model: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", description: "",
  hidden: false, isDefault: true, defaultReasoningEffort: "high",
  supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }],
  serviceTiers: tiers.map((id) => ({ id, name: id, description: "" })),
});
setTimeout(() => {
  const tiers = ultrafast ? ["priority", "ultrafast"] : ["priority"];
  fs.writeFileSync(cachePath, JSON.stringify({ fetched_at: new Date().toISOString(), models: [model(tiers)] }));
}, Number(process.env.FAKE_REFRESH_DELAY_MS ?? 300));
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if ((process.env.FAKE_FAIL_METHODS ?? "").split(",").includes(method)) {
    write({ id, error: { code: -32603, message: method + " failed" } });
  } else if (method === "initialize") {
    write({ id, result: { userAgent: "codex/0.162.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } });
  } else if (method === "account/read") {
    write({ id, result: { account: { type: "chatgpt", email: "test@example.com", planType: "promax" }, requiresOpenaiAuth: false } });
  } else if (method === "skills/list") {
    const skill = (name, scope, pluginId) => ({ name, description: name, enabled: true, path: "/skills/" + name + "/SKILL.md", scope, pluginId });
    write({ id, result: { data: [{ cwd: process.cwd(), errors: [], skills: [
      skill("imagegen", "system", null),
      skill("business-review", "user", "openai-templates@openai-curated"),
      skill("gmail-triage", "user", "gmail@openai-curated"),
    ] }] } });
  } else if (method === "plugin/list") {
    const plugin = (name, installPolicy) => ({ id: name + "@openai-curated", name, installed: true, enabled: true, installPolicy, authPolicy: "ON_INSTALL", source: { type: "local", path: "/plugins/" + name } });
    write({ id, result: { marketplaces: [{ name: "openai-curated", plugins: [
      plugin("openai-templates", "INSTALLED_BY_DEFAULT"),
      plugin("gmail", "AVAILABLE"),
    ] }] } });
  } else if (method === "model/list") {
    write({ id, result: { data: JSON.parse(fs.readFileSync(cachePath, "utf8")).models, nextCursor: null } });
  } else {
    write({ id, error: { code: -32601, message: "unsupported" } });
  }
});
`;

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const probeFakeCodex = Effect.fn("probeFakeCodex")(function* (
  ultrafastEntitled: boolean,
  refreshDelayMs = 300,
  failMethods = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-catalog-" });
  const binaryPath = path.join(dir, "codex");
  yield* fs.writeFileString(binaryPath, FAKE_CODEX_APP_SERVER);
  yield* fs.chmod(binaryPath, 0o755);

  yield* fs.writeFileString(
    path.join(dir, "models_cache.json"),
    JSON.stringify({
      fetched_at: DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 1 })),
      models: [
        {
          id: "gpt-6.1-sol",
          model: "gpt-6.1-sol",
          displayName: "GPT-6.1 Sol",
          description: "",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }],
          serviceTiers: (ultrafastEntitled ? ["priority"] : ["priority", "ultrafast"]).map(
            (id) => ({ id, name: id, description: "" }),
          ),
        },
      ],
    }),
  );

  const { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: _ambient, ...environment } = process.env;
  return yield* checkCodexProviderStatus(
    decodeCodexSettings({ binaryPath, homePath: dir }),
    undefined,
    {
      ...environment,
      FAKE_ULTRAFAST_ENTITLED: ultrafastEntitled ? "1" : "0",
      FAKE_REFRESH_DELAY_MS: String(refreshDelayMs),
      FAKE_FAIL_METHODS: failMethods,
    },
  );
});

const solServiceTiers = Effect.fn("solServiceTiers")(function* (
  ultrafastEntitled: boolean,
  refreshDelayMs?: number,
) {
  const provider = yield* probeFakeCodex(ultrafastEntitled, refreshDelayMs);
  const serviceTier = provider.models
    .find((model) => model.slug === "gpt-6.1-sol")
    ?.capabilities?.optionDescriptors?.find((descriptor) => descriptor.id === "serviceTier");
  return serviceTier?.type === "select" ? serviceTier.options.map((option) => option.id) : [];
});

it.layer(NodeServices.layer, { excludeTestServices: true })("Codex catalog discovery", (it) => {
  it.effect("keeps Ultrafast when another Codex client wrote the shared catalog cache", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* solServiceTiers(true), ["default", "priority", "ultrafast"]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops Ultrafast once the account is no longer entitled to it", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* solServiceTiers(false), ["default", "priority"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the initial cached catalog when refresh is slow", () =>
    Effect.gen(function* () {
      const tiers = yield* solServiceTiers(true, 3_500);
      assert.deepStrictEqual(tiers, ["default", "priority"]);
    }).pipe(Effect.scoped),
  );

  it.effect("marks system skills and skills from default-installed plugins as built in", () =>
    Effect.gen(function* () {
      const provider = yield* probeFakeCodex(true);
      assert.deepStrictEqual(
        provider.skills.map((skill) => [skill.name, skill.builtIn === true]),
        [
          ["imagegen", true],
          ["business-review", true],
          ["gmail-triage", false],
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a signed-in Codex when skills or model discovery fails", () =>
    Effect.gen(function* () {
      const skillsFailed = yield* probeFakeCodex(true, 300, "skills/list");
      assert.strictEqual(skillsFailed.status, "ready");
      assert.strictEqual(skillsFailed.auth.status, "authenticated");
      assert.deepStrictEqual(skillsFailed.skills, []);
      assert.isTrue(skillsFailed.models.some((model) => model.slug === "gpt-6.1-sol"));

      const pluginsFailed = yield* probeFakeCodex(true, 300, "plugin/list");
      assert.deepStrictEqual(
        pluginsFailed.skills.map((skill) => [skill.name, skill.builtIn === true]),
        [
          ["imagegen", true],
          ["business-review", false],
          ["gmail-triage", false],
        ],
      );

      const modelsFailed = yield* probeFakeCodex(true, 300, "model/list");
      assert.strictEqual(modelsFailed.status, "warning");
      assert.strictEqual(modelsFailed.auth.status, "authenticated");
      assert.strictEqual(modelsFailed.message, "Codex did not return its model catalog.");
    }).pipe(Effect.scoped),
  );
});
