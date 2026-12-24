import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ApiGatewaySettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import {
  makeGatewayModelCatalog,
  mergeCodexCatalog,
  mergeGatewayModelCatalog,
  parseGatewayModelCatalog,
  type GatewayCatalogSnapshot,
  usableModelContextWindows,
} from "./GatewayModelCatalog.ts";

const decodeGatewaySettings = Schema.decodeSync(ApiGatewaySettings);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const httpClientLayer = (handler: (request: Request) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          handler(new Request(request.url.toString(), { method: request.method })),
        ),
      ),
    ),
  );

const gatewayTestLayer = (handler: (request: Request) => Response) =>
  ServerConfig.layerTest(process.cwd(), { prefix: "gateway-model-catalog-test-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(httpClientLayer(handler)),
  );

describe("gateway model catalog parsing", () => {
  it("reads the rich Codex catalog used by CLIProxyAPI", () => {
    const catalog = parseGatewayModelCatalog({
      models: [
        {
          slug: "gpt-private",
          tool_mode: "code_mode_only",
          supports_search_tool: false,
          display_name: "GPT Private",
          description: "Private routed model",
          context_window: 200_000,
          max_context_window: 1_000_000,
          max_tokens: 64_000,
          default_reasoning_level: "high",
          supported_reasoning_levels: [
            { effort: "low", description: "Fast" },
            { effort: "high", description: "Deep" },
          ],
        },
        { slug: "hidden", display_name: "Hidden", visibility: "hide" },
      ],
    });

    expect(catalog?.format).toBe("codex");
    expect(catalog?.models).toEqual([
      {
        slug: "gpt-private",
        name: "GPT Private",
        toolMode: "code_mode_only",
        supportsHostedWebSearch: false,
        description: "Private routed model",
        metadata: {
          contextWindowTokens: 200_000,
          maxContextWindowTokens: 1_000_000,
          maxOutputTokens: 64_000,
          source: "gateway",
        },
        reasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      },
    ]);
    expect(catalog?.rawCodexCatalog).toBeDefined();
  });

  it("reads Anthropic and extended OpenAI metadata", () => {
    expect(
      parseGatewayModelCatalog(
        {
          data: [
            {
              id: "claude-private",
              display_name: "Claude Private",
              max_input_tokens: 200_000,
              max_tokens: 32_000,
            },
          ],
        },
        "anthropic",
      )?.models[0],
    ).toMatchObject({
      slug: "claude-private",
      metadata: {
        contextWindowTokens: 200_000,
        maxOutputTokens: 32_000,
      },
    });

    expect(
      parseGatewayModelCatalog(
        {
          data: [
            {
              id: "openai-private",
              context_length: 128_000,
              max_context_length: 256_000,
              max_completion_tokens: 16_000,
              thinking: { levels: ["minimal", "high"] },
            },
          ],
        },
        "openai",
      )?.models[0],
    ).toMatchObject({
      slug: "openai-private",
      reasoningEfforts: ["minimal", "high"],
      metadata: {
        contextWindowTokens: 128_000,
        maxContextWindowTokens: 256_000,
        maxOutputTokens: 16_000,
      },
    });
  });

  it("reads supported Anthropic effort capabilities for an unknown model", () => {
    expect(
      parseGatewayModelCatalog(
        {
          data: [
            {
              id: "claude-gateway-private",
              display_name: "Claude Gateway Private",
              max_input_tokens: 200_000,
              capabilities: {
                effort: {
                  low: { supported: true },
                  medium: { supported: false },
                  high: { supported: true, is_default: true },
                  max: { supported: true },
                },
              },
            },
          ],
        },
        "anthropic",
      )?.models[0],
    ).toMatchObject({
      slug: "claude-gateway-private",
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
    });
  });
});

const launchModel = {
  slug: "chat-only",
  display_name: "Chat only",
  supports_search_tool: false,
  supported_reasoning_levels: [{ effort: "high", description: "High" }],
  shell_type: "unified_exec",
  visibility: "list",
  supported_in_api: true,
  priority: 1,
  support_verbosity: true,
  truncation_policy: { mode: "tokens", limit: 10000 },
  experimental_supported_tools: [],
  base_instructions: "Test only",
};

describe("Codex catalog generation", () => {
  it("deep-merges custom models without dropping configured metadata", () => {
    expect(
      mergeCodexCatalog({
        base: {
          metadata: { revision: 3, nested: { keep: true } },
          models: [
            {
              slug: "existing",
              display_name: "Existing",
              context_window: 200_000,
              capabilities: { tools: { shell: true } },
            },
          ],
        },
        customModels: [
          { slug: "existing", name: "Renamed" },
          { slug: "custom-model", name: "Custom Model" },
        ],
      }),
    ).toEqual({
      metadata: { revision: 3, nested: { keep: true } },
      models: [
        {
          slug: "existing",
          display_name: "Existing",
          context_window: 200_000,
          capabilities: { tools: { shell: true } },
        },
        { slug: "custom-model", display_name: "Custom Model" },
      ],
    });
  });

  it.effect("keeps a stale native cache and manual Astra entry out of Codex launch overrides", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const nativeHome = `${serverConfig.providerStatusCacheDir}/native-codex-home`;
      yield* fileSystem.makeDirectory(nativeHome, { recursive: true });
      yield* fileSystem.writeFileString(
        `${nativeHome}/models_cache.json`,
        encodeUnknownJson({
          models: [
            { slug: "gpt-6-astra", supported_reasoning_levels: [], supports_search_tool: false },
          ],
        }),
      );
      const catalog = yield* makeGatewayModelCatalog({
        instanceId: ProviderInstanceId.make("codex_native_cache_fallback_test"),
        settings: undefined,
        environment: {},
        nativeCodexHomePath: nativeHome,
        customModels: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
      });
      const snapshot = yield* catalog.current;
      expect(snapshot.models.map((model) => model.slug)).toEqual(["gpt-6-astra", "gpt-6.3-astra"]);
      expect(snapshot.models[0]?.supportsHostedWebSearch).toBeUndefined();
      expect(snapshot.codexCatalogPath).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(() => Response.json({ models: [] })))),
  );

  it.effect(
    "preserves the gateway search flag and keeps manual rows out of the CLI catalog",
    () => {
      const raw = { models: [launchModel] };
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const input = {
          instanceId: ProviderInstanceId.make("codex_gateway_search_test"),
          settings: decodeGatewaySettings({
            enabled: true,
            baseUrl: "https://gateway.example/v1",
            catalogFormat: "auto",
            authMode: "bearer",
          }),
          environment: {},
          customModels: ["manual"],
        };
        const catalog = yield* makeGatewayModelCatalog(input);
        const fresh = yield* catalog.refresh;
        const cached = yield* (yield* makeGatewayModelCatalog(input)).current;
        for (const snapshot of [fresh, cached]) {
          expect(snapshot.models[0]?.supportsHostedWebSearch).toBe(false);
          expect(decodeUnknownJson(yield* fs.readFileString(snapshot.codexCatalogPath!))).toEqual(
            raw,
          );
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayTestLayer((request) =>
            Response.json(
              new URL(request.url).searchParams.has("client_version")
                ? raw
                : { data: [{ id: "chat-only", context_length: 100_000 }] },
            ),
          ),
        ),
      );
    },
  );
});

describe("gateway model catalog merging", () => {
  it("uses gateway inventory and applies manual metadata last", () => {
    const catalog: GatewayCatalogSnapshot = {
      source: "network",
      models: [
        {
          slug: "model-a",
          name: "Gateway A",
          metadata: { contextWindowTokens: 200_000, source: "gateway" },
          reasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "low",
        },
      ],
    };
    const merged = mergeGatewayModelCatalog({
      baseModels: [
        {
          slug: "model-a",
          name: "Built-in A",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { id: "fastMode", label: "Fast Mode", type: "boolean" },
              {
                id: "effort",
                label: "Reasoning",
                type: "select",
                options: [{ id: "medium", label: "Medium", isDefault: true }],
              },
            ],
          },
        },
        { slug: "not-routed", name: "Not Routed", isCustom: false, capabilities: null },
      ],
      catalog,
      customModels: ["manual-only"],
      modelOverrides: {
        "model-a": {
          displayName: "Manual A",
          contextWindowTokens: 300_000,
          reasoningEfforts: ["high", "max"],
          defaultReasoningEffort: "max",
        },
      },
      reasoningOptionId: "effort",
      emptyCustomCapabilities: { optionDescriptors: [] },
    });

    expect(merged.map((model) => model.slug)).toEqual(["model-a", "manual-only"]);
    expect(merged[0]?.name).toBe("Manual A");
    expect(merged[0]?.metadata).toEqual({
      contextWindowTokens: 300_000,
      source: "gateway",
    });
    expect(merged[0]?.capabilities?.optionDescriptors).toEqual([
      { id: "fastMode", label: "Fast Mode", type: "boolean" },
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "high", label: "High" },
          { id: "max", label: "Max", isDefault: true },
        ],
        currentValue: "max",
      },
    ]);
  });

  it("treats successful empty catalogs as authoritative", () => {
    const baseModels = [
      { slug: "built-in", name: "Built-in", isCustom: false, capabilities: null },
    ];
    const input = {
      baseModels,
      customModels: [],
      modelOverrides: {},
      reasoningOptionId: "effort",
    };

    expect(
      mergeGatewayModelCatalog({
        ...input,
        catalog: { source: "network", models: [] },
      }),
    ).toEqual([]);
    expect(
      mergeGatewayModelCatalog({
        ...input,
        catalog: { source: "cache", models: [] },
      }),
    ).toEqual([]);
    expect(
      mergeGatewayModelCatalog({
        ...input,
        catalog: { source: "none", models: [] },
      }),
    ).toEqual(baseModels);
    expect(
      mergeGatewayModelCatalog({
        ...input,
        catalog: { source: "disabled", models: [] },
      }),
    ).toEqual(baseModels);
  });

  it("keeps detected provenance for display and reasoning-only overrides", () => {
    const catalog: GatewayCatalogSnapshot = {
      source: "network",
      models: [
        {
          slug: "display-only",
          name: "Detected display",
          metadata: { contextWindowTokens: 200_000, source: "gateway" },
        },
        {
          slug: "reasoning-only",
          name: "Detected reasoning",
          metadata: { contextWindowTokens: 180_000, source: "gateway" },
          reasoningEfforts: ["low", "high"],
        },
      ],
    };

    const merged = mergeGatewayModelCatalog({
      baseModels: [],
      catalog,
      customModels: [],
      modelOverrides: {
        "display-only": { displayName: "Manual display" },
        "reasoning-only": {
          reasoningEfforts: ["medium", "high"],
          defaultReasoningEffort: "high",
        },
      },
      reasoningOptionId: "effort",
    });

    expect(merged[0]?.metadata).toEqual({
      contextWindowTokens: 200_000,
      source: "gateway",
    });
    expect(merged[1]?.metadata).toEqual({
      contextWindowTokens: 180_000,
      source: "gateway",
    });
  });

  it("marks list-only catalog models as gateway sourced without inventing limits", () => {
    const merged = mergeGatewayModelCatalog({
      baseModels: [],
      catalog: {
        source: "network",
        models: [{ slug: "list-only", name: "List only" }],
      },
      customModels: [],
      modelOverrides: {},
      reasoningOptionId: "effort",
    });

    expect(merged[0]?.metadata).toEqual({ source: "gateway" });
  });

  it("does not duplicate manual provenance for an otherwise unknown model", () => {
    const [model] = mergeGatewayModelCatalog({
      baseModels: [],
      catalog: { source: "none", models: [] },
      customModels: ["manual-only"],
      modelOverrides: { "manual-only": { contextWindowTokens: 96_000 } },
      reasoningOptionId: "effort",
    });

    expect(model?.metadata).toEqual({ contextWindowTokens: 96_000 });
  });

  it("keeps structured custom model presentation and capabilities", () => {
    const [model] = mergeGatewayModelCatalog({
      baseModels: [],
      catalog: { source: "none", models: [] },
      customModels: [
        {
          slug: "manual-only",
          name: "Manual model",
          capabilities: {
            optionDescriptors: [{ id: "fastMode", label: "Fast mode", type: "boolean" }],
          },
        },
      ],
      modelOverrides: {},
      reasoningOptionId: "effort",
    });

    expect(model).toMatchObject({
      slug: "manual-only",
      name: "Manual model",
      capabilities: {
        optionDescriptors: [{ id: "fastMode", label: "Fast mode", type: "boolean" }],
      },
    });
  });

  it("relays only usable context and includes overrides for models outside the catalog", () => {
    expect(
      usableModelContextWindows({
        models: [
          {
            slug: "catalog-model",
            name: "Catalog model",
            isCustom: true,
            capabilities: null,
            metadata: {
              contextWindowTokens: 180_000,
              maxContextWindowTokens: 1_000_000,
              source: "gateway",
            },
          },
          {
            slug: "max-only",
            name: "Max only",
            isCustom: true,
            capabilities: null,
            metadata: { maxContextWindowTokens: 500_000, source: "gateway" },
          },
        ],
        modelOverrides: {
          "manual-only": { contextWindowTokens: 220_000 },
          "manual-max-only": { maxContextWindowTokens: 900_000 },
        },
      }),
    ).toEqual({
      "catalog-model": 180_000,
      "manual-only": 220_000,
    });
  });
});

describe("gateway model catalog cache and URL validation", () => {
  it.effect("requests the largest Anthropic catalog page without dropping query parameters", () => {
    let requestUrl: URL | undefined;
    return Effect.gen(function* () {
      const catalog = yield* makeGatewayModelCatalog({
        instanceId: ProviderInstanceId.make("anthropic_gateway_request_test"),
        settings: decodeGatewaySettings({
          enabled: true,
          baseUrl: "https://gateway.example/v1",
          catalogUrl: "https://catalog.example/models?region=apac&limit=25",
          catalogFormat: "anthropic",
          authMode: "bearer",
        }),
        environment: {},
      });

      expect((yield* catalog.refresh).source).toBe("network");
      expect(requestUrl?.searchParams.get("region")).toBe("apac");
      expect(requestUrl?.searchParams.get("limit")).toBe("1000");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        gatewayTestLayer((request) => {
          requestUrl = new URL(request.url);
          return Response.json({ data: [] });
        }),
      ),
    );
  });

  it.effect("binds cached catalogs to connection settings and resolved credentials", () => {
    const initial = decodeGatewaySettings({
      enabled: true,
      baseUrl: "https://gateway.example/v1",
      catalogUrl: "https://catalog.example/models",
      catalogFormat: "openai",
      authMode: "bearer",
      apiKeyEnvironmentVariable: "GATEWAY_TOKEN",
    });
    const changedSettings = [
      { ...initial, baseUrl: "https://other-gateway.example/v1" },
      { ...initial, catalogUrl: "https://other-catalog.example/models" },
      { ...initial, catalogFormat: "anthropic" as const },
      { ...initial, authMode: "x-api-key" as const },
      { ...initial, apiKeyEnvironmentVariable: "OTHER_GATEWAY_TOKEN" },
    ];

    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_gateway_cache_test");
      const catalog = yield* makeGatewayModelCatalog({
        instanceId,
        settings: initial,
        environment: { GATEWAY_TOKEN: "secret" },
      });
      expect((yield* catalog.refresh).source).toBe("network");
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const rawCache = yield* fileSystem.readFileString(
        `${serverConfig.providerStatusCacheDir}/${instanceId}.gateway-models.json`,
      );
      expect(rawCache).not.toContain('"secret"');

      const matchingCatalog = yield* makeGatewayModelCatalog({
        instanceId,
        settings: initial,
        environment: { GATEWAY_TOKEN: "secret" },
      });
      expect(yield* matchingCatalog.current).toMatchObject({
        source: "cache",
        models: [{ slug: "cached-model" }],
      });

      const rotatedCredentialCatalog = yield* makeGatewayModelCatalog({
        instanceId,
        settings: initial,
        environment: { GATEWAY_TOKEN: "different-secret" },
      });
      expect(yield* rotatedCredentialCatalog.current).toEqual({ models: [], source: "none" });

      for (const settings of changedSettings) {
        const changedCatalog = yield* makeGatewayModelCatalog({
          instanceId,
          settings,
          environment: {
            GATEWAY_TOKEN: "secret",
            OTHER_GATEWAY_TOKEN: "secret",
          },
        });
        expect(yield* changedCatalog.current).toEqual({ models: [], source: "none" });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        gatewayTestLayer(() =>
          Response.json({ data: [{ id: "cached-model", context_length: 128_000 }] }),
        ),
      ),
    );
  });

  it.effect.each([
    { name: "empty", models: [], warning: undefined },
    {
      name: "invalid reasoning levels",
      models: [{ ...launchModel, supported_reasoning_levels: ["high"] }],
      warning: `${launchModel.slug}: Expected object`,
    },
    {
      name: "incomplete",
      models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", supported_reasoning_levels: [] },
      ],
      warning: 'gpt-6.3-astra: Missing key at ["shell_type"]',
    },
  ])("keeps an $name catalog out of Codex launch arguments", ({ models, warning }) => {
    const warnings: string[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    });
    return Effect.gen(function* () {
      const catalog = yield* makeGatewayModelCatalog({
        instanceId: ProviderInstanceId.make("codex_gateway_empty_catalog_test"),
        settings: decodeGatewaySettings({
          enabled: true,
          baseUrl: "https://gateway.example/v1",
          catalogFormat: "codex",
          authMode: "bearer",
        }),
        environment: {},
      });

      const fresh = yield* catalog.refresh;
      expect(fresh.source).toBe("network");
      expect(fresh.models.map((model) => model.slug)).toEqual(models.map((model) => model.slug));
      expect((yield* catalog.current).codexCatalogPath).toBeUndefined();
      if (warning === undefined) expect(warnings).toEqual([]);
      else expect(warnings.join("\n")).toContain(JSON.stringify(warning).slice(1, -1));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          gatewayTestLayer(() => Response.json({ models })),
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("does not publish stale native models for an empty OpenAI gateway", () =>
    Effect.gen(function* () {
      const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(providerStatusCacheDir, { recursive: true });
      yield* fs.writeFileString(
        `${providerStatusCacheDir}/models_cache.json`,
        encodeUnknownJson({ models: [{ slug: "gpt-6-astra", supports_search_tool: false }] }),
      );
      const input = {
        instanceId: ProviderInstanceId.make("codex_empty_gateway"),
        nativeCodexHomePath: providerStatusCacheDir,
        settings: decodeGatewaySettings({
          enabled: true,
          baseUrl: "https://gateway.example/v1",
          catalogFormat: "openai",
          authMode: "bearer",
        }),
        environment: {},
      };
      const catalog = yield* makeGatewayModelCatalog(input);
      expect((yield* catalog.current).models[0]?.supportsHostedWebSearch).toBeUndefined();
      expect(yield* catalog.refresh).toMatchObject({ source: "network", models: [] });
      expect(yield* (yield* makeGatewayModelCatalog(input)).current).toMatchObject({
        source: "cache",
        models: [],
      });
    }).pipe(Effect.scoped, Effect.provide(gatewayTestLayer(() => Response.json({ data: [] })))),
  );

  it.effect("rejects non-HTTP and credential-bearing gateway URLs before fetching", () => {
    let fetchCount = 0;
    const invalidSettings = [
      decodeGatewaySettings({
        enabled: true,
        baseUrl: "file:///tmp/gateway",
        catalogFormat: "openai",
        authMode: "bearer",
      }),
      decodeGatewaySettings({
        enabled: true,
        baseUrl: "https://admin:top-secret@gateway.example/v1",
        catalogFormat: "openai",
        authMode: "bearer",
      }),
      decodeGatewaySettings({
        enabled: true,
        baseUrl: "https://gateway.example/v1",
        catalogUrl: "https://admin:top-secret@catalog.example/models",
        catalogFormat: "openai",
        authMode: "bearer",
      }),
      decodeGatewaySettings({
        enabled: true,
        baseUrl: "https://gateway.example/v1",
        catalogUrl: "ftp://catalog.example/models",
        catalogFormat: "openai",
        authMode: "bearer",
      }),
    ];

    return Effect.gen(function* () {
      for (const [index, settings] of invalidSettings.entries()) {
        const catalog = yield* makeGatewayModelCatalog({
          instanceId: ProviderInstanceId.make(`invalid_gateway_${index}`),
          settings,
          environment: {},
        });
        const snapshot = yield* catalog.refresh;
        expect(snapshot.source).toBe("none");
        expect(snapshot.lastError).not.toContain("top-secret");
        expect(snapshot.lastError).not.toContain("gateway.example");
      }
      expect(fetchCount).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        gatewayTestLayer(() => {
          fetchCount += 1;
          return Response.json({ data: [] });
        }),
      ),
    );
  });
});
