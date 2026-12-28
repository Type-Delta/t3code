import type { ToolsInventoryProvider } from "@t3tools/contracts/agentTools";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Browser app flow uses the fake environment driver.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const inventoryProvider = (id: string, name: string): ToolsInventoryProvider => ({
  instanceId: ProviderInstanceId.make(id),
  nativeMcpSupported: true,
  receivesT3McpServers: true,
  appliesDisabledSkills: false,
  scansProjectFolders: false,
  nativeMcpServers: [
    {
      name,
      scope: "project",
      source: "/workspace/render/config.json",
      transport: "stdio",
      summary: "test-mcp",
      enabled: true,
    },
  ],
});

it("keeps the linked provider selected and refreshes the selected project's MCP inventory", async () => {
  let codexServer = "codex-project-server";
  using _environment = installFakeEnvironment([], {
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    toolsInventory: ({ projectId }) => ({
      providers:
        projectId === PROJECT_ID
          ? [
              inventoryProvider("codex", codexServer),
              inventoryProvider("claudeAgent", "claude-project-server"),
            ]
          : [],
    }),
  });
  const search = new URLSearchParams({
    project: `${ENVIRONMENT_ID}:/workspace/render`,
    provider: "codex",
  });
  await using _app = await openApp(`/settings/tools?${search}`);
  await expect.element(page.getByText("codex-project-server", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("claude-project-server", { exact: true }))
    .not.toBeInTheDocument();

  codexServer = "refreshed-codex-project-server";
  await page.getByRole("button", { name: "Refresh MCP servers" }).click();
  await expect.element(page.getByText(codexServer, { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("claude-project-server", { exact: true }))
    .not.toBeInTheDocument();
});
