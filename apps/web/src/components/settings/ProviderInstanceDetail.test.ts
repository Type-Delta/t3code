import { describe, expect, it } from "vite-plus/test";
import type { ServerProviderModel } from "@t3tools/contracts/server";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { withCustomModelsAndPrunedOverrides } from "./ProviderInstanceDetail";
import {
  deriveProviderModelsForDisplay,
  readConfigModelOverrides,
} from "@t3tools/client-runtime/provider-instance-settings";

describe("deriveProviderModelsForDisplay", () => {
  it("uses current config custom models instead of stale live custom rows", () => {
    const liveModels: ReadonlyArray<ServerProviderModel> = [
      {
        slug: "server-model",
        name: "Server Model",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "removed-custom",
        name: "Removed Custom",
        isCustom: true,
        capabilities: null,
      },
      {
        slug: "kept-custom",
        name: "Kept Custom",
        isCustom: true,
        capabilities: null,
      },
    ];

    expect(
      deriveProviderModelsForDisplay({
        liveModels,
        customModels: [{ slug: "kept-custom", name: "kept-custom", capabilities: null }],
      }).map((model) => model.slug),
    ).toEqual(["server-model", "kept-custom"]);
  });

  it("prefers the entry's name and capabilities over the stale live custom row", () => {
    const liveCapabilities = { optionDescriptors: [] };
    const customCapabilities = {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select" as const,
          options: [{ id: "high", label: "High", isDefault: true }],
          currentValue: "high",
        },
      ],
    };
    const liveModels: ReadonlyArray<ServerProviderModel> = [
      { slug: "bare", name: "bare", isCustom: true, capabilities: liveCapabilities },
      { slug: "named", name: "named", isCustom: true, capabilities: liveCapabilities },
    ];

    const display = deriveProviderModelsForDisplay({
      liveModels,
      customModels: [
        { slug: "bare", name: "bare", capabilities: null },
        { slug: "named", name: "My Model", capabilities: customCapabilities },
      ],
    });

    expect(display[0]).toEqual({
      slug: "bare",
      name: "bare",
      isCustom: true,
      capabilities: liveCapabilities,
    });
    expect(display[1]).toEqual({
      slug: "named",
      name: "My Model",
      isCustom: true,
      capabilities: customCapabilities,
    });
  });

  it("keeps gateway-discovered rows without reviving stale configured custom rows", () => {
    const liveModels: ReadonlyArray<ServerProviderModel> = [
      {
        slug: "gateway-model",
        name: "Gateway Model",
        isCustom: true,
        capabilities: null,
        metadata: { contextWindowTokens: 200_000, source: "gateway" },
      },
      {
        slug: "list-only-gateway-model",
        name: "List-only Gateway Model",
        isCustom: true,
        capabilities: null,
        metadata: { source: "gateway" },
      },
      { slug: "stale-custom", name: "Stale Custom", isCustom: true, capabilities: null },
    ];

    expect(
      deriveProviderModelsForDisplay({
        liveModels,
        customModels: [],
        includeDiscoveredModels: true,
      }).map((model) => model.slug),
    ).toEqual(["gateway-model", "list-only-gateway-model"]);
    expect(
      deriveProviderModelsForDisplay({
        liveModels,
        customModels: [],
        includeDiscoveredModels: false,
      }).map((model) => model.slug),
    ).toEqual([]);
    expect(
      deriveProviderModelsForDisplay({
        liveModels: [
          { ...liveModels[0]!, metadata: { contextWindowTokens: 180_000, source: "manual" } },
        ],
        customModels: [],
        includeDiscoveredModels: true,
        modelOverrides: { "gateway-model": { contextWindowTokens: 180_000 } },
      }).map((model) => model.slug),
    ).toEqual(["gateway-model"]);

    const withOverride = deriveProviderModelsForDisplay({
      liveModels: [
        {
          slug: "builtin-gateway",
          name: "Built-in Gateway",
          isCustom: false,
          capabilities: null,
          metadata: { source: "gateway" },
        },
        liveModels[0]!,
      ],
      customModels: [{ slug: "user-custom", name: "User Custom", capabilities: null }],
      includeDiscoveredModels: true,
      modelOverrides: { "gateway-model": { displayName: "Renamed Gateway Model" } },
    });
    expect(withOverride.map((model) => [model.slug, model.name])).toEqual([
      ["builtin-gateway", "Built-in Gateway"],
      ["gateway-model", "Renamed Gateway Model"],
      ["user-custom", "User Custom"],
    ]);

    expect(
      deriveProviderModelsForDisplay({
        liveModels: [
          {
            slug: "builtin-gateway",
            name: "Built-in Gateway",
            isCustom: false,
            capabilities: null,
            metadata: { source: "gateway" },
          },
          liveModels[0]!,
        ],
        customModels: [],
        includeDiscoveredModels: false,
      }).map((model) => model.slug),
    ).toEqual(["builtin-gateway"]);
  });

  it("reads only the model override record from provider config", () => {
    expect(
      readConfigModelOverrides({
        customModels: ["custom"],
        modelOverrides: {
          custom: { displayName: "Custom Model", contextWindowTokens: 200_000 },
        },
      }),
    ).toEqual({
      custom: { displayName: "Custom Model", contextWindowTokens: 200_000 },
    });
    expect(readConfigModelOverrides({ modelOverrides: [] })).toEqual({});
    expect(readConfigModelOverrides(undefined)).toEqual({});
  });
});

it("prunes removed custom model overrides in the same config update", () => {
  const updated = withCustomModelsAndPrunedOverrides(
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: {
        customModels: ["removed", "kept"],
        modelOverrides: {
          removed: { displayName: "Removed" },
          kept: { displayName: "Kept" },
          gateway: { displayName: "Gateway" },
        },
      },
    },
    [{ slug: "kept", name: "Kept", capabilities: null }],
  );
  expect(updated.config).toMatchObject({
    customModels: [{ slug: "kept", name: "Kept" }],
    modelOverrides: {
      kept: { displayName: "Kept" },
      gateway: { displayName: "Gateway" },
    },
  });
  expect(updated.config).not.toMatchObject({
    modelOverrides: { removed: expect.anything() },
  });
});
