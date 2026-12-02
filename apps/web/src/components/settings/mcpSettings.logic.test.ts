import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  ProjectId,
  ProviderInstanceId,
  type McpServerConfig,
  type McpServerProjectOverrides,
  type McpServers,
  type ToolsInventory,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canSendSettingsPatch,
  EMPTY_MCP_SERVER_DRAFT,
  mcpServerDraftFromConfig,
  mcpServerFromDraft,
  nativeMcpProviderGroups,
  newMcpVariableDraft,
  projectMcpServerRows,
  projectMcpServerSavePatch,
  projectMcpSettingsPatch,
  t3McpServerReach,
  withInheritedMcpServerSwitch,
  withProjectMcpServer,
} from "./mcpSettings.logic";

const stdio = (command: string, enabled = true): McpServerConfig => ({
  enabled,
  transport: { type: "stdio", command, args: [], env: [] },
});

const servers = (entries: Record<string, McpServerConfig>) => entries as McpServers;
const overrides = (entries: Record<string, unknown>) => entries as McpServerProjectOverrides;

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

const inventory: ToolsInventory = {
  providers: [
    {
      instanceId: codex,
      nativeMcpSupported: true,
      nativeMcpServers: [
        {
          name: "zeta",
          scope: "user",
          source: "/home/me/.codex/config.toml",
          transport: "stdio",
          summary: "zeta-mcp",
          enabled: true,
        },
        {
          name: "alpha",
          scope: "project",
          source: "/repo/.codex/config.toml",
          transport: "http",
          summary: "https://alpha.test",
          enabled: false,
        },
      ],
      receivesT3McpServers: true,
      appliesDisabledSkills: true,
      scansProjectFolders: false,
    },
    {
      instanceId: claude,
      nativeMcpSupported: false,
      nativeMcpServers: [],
      receivesT3McpServers: false,
      appliesDisabledSkills: false,
      scansProjectFolders: false,
    },
  ],
};

describe("projectMcpServerRows", () => {
  it("merges the project's switches and servers over the environment's", () => {
    const rows = projectMcpServerRows(
      servers({ docs: stdio("docs"), search: stdio("search", false), shared: stdio("env") }),
      overrides({
        docs: { enabled: false },
        shared: { enabled: true, transport: { type: "http", url: "https://p.test", headers: [] } },
        own: { enabled: true, transport: { type: "stdio", command: "own", args: [], env: [] } },
        gone: { enabled: true },
      }),
    );
    expect(rows.map((row) => [row.name, row.kind])).toEqual([
      ["docs", "inherited"],
      ["own", "project"],
      ["search", "inherited"],
      ["shared", "project"],
    ]);
    expect(rows[0]).toMatchObject({ enabled: false, environmentEnabled: true, overridden: true });
    expect(rows[2]).toMatchObject({ enabled: false, overridden: false });
    expect(rows[3]).toMatchObject({ replacesEnvironment: true, summary: "https://p.test" });
    expect(rows[1]).toMatchObject({ replacesEnvironment: false });
  });
});

describe("withInheritedMcpServerSwitch", () => {
  it("stores a switch that differs from the environment and drops one that matches", () => {
    const off = withInheritedMcpServerSwitch(undefined, "docs", false, true);
    expect(off).toEqual({ docs: { enabled: false } });
    expect(withInheritedMcpServerSwitch(off, "docs", true, true)).toEqual({});
  });
});

describe("withProjectMcpServer", () => {
  it("renames by dropping the previous name", () => {
    const entry = { enabled: true, transport: stdio("x").transport };
    expect(
      withProjectMcpServer(
        overrides({ old: entry, keep: { enabled: false } }),
        "new",
        entry,
        "old",
      ),
    ).toEqual({ keep: { enabled: false }, new: entry });
  });
});

describe("projectMcpSettingsPatch", () => {
  const project = ProjectId.make("p1");

  it("keeps the project's other overrides and removes an emptied entry", () => {
    expect(
      projectMcpSettingsPatch(
        project,
        { defaultAutoPull: true, mcpServers: overrides({ a: { enabled: false } }) },
        overrides({}),
      ),
    ).toEqual({ projectSettingsOverrides: { p1: { defaultAutoPull: true } } });
    expect(
      projectMcpSettingsPatch(project, { mcpServers: overrides({ a: { enabled: false } }) }, {}),
    ).toEqual({ projectSettingsOverrides: { p1: null } });
    expect(
      projectMcpSettingsPatch(project, undefined, overrides({ a: { enabled: false } })),
    ).toEqual({ projectSettingsOverrides: { p1: { mcpServers: { a: { enabled: false } } } } });
  });
});

describe("canSendSettingsPatch", () => {
  const project = ProjectId.make("p1");
  const settingsOnly = new Set([AuthSettingsWriteScope]);
  const switchOff = overrides({ docs: { enabled: false } });

  it("lets a switch through with settings authority unless the resent entry needs more", () => {
    expect(
      canSendSettingsPatch(projectMcpSettingsPatch(project, undefined, switchOff), settingsOnly),
    ).toBe(true);
    const withOwnServer = {
      mcpServers: overrides({ own: { enabled: true, transport: stdio("own").transport } }),
    };
    const resent = projectMcpSettingsPatch(
      project,
      withOwnServer,
      withProjectMcpServer(withOwnServer.mcpServers, "docs", { enabled: false }),
    );
    expect(canSendSettingsPatch(resent, settingsOnly)).toBe(false);
    expect(
      canSendSettingsPatch(resent, new Set([AuthSettingsWriteScope, AuthProvidersManageScope])),
    ).toBe(true);
    const withScripts = { defaultProjectScripts: [] };
    expect(
      canSendSettingsPatch(projectMcpSettingsPatch(project, withScripts, switchOff), settingsOnly),
    ).toBe(false);
    expect(
      canSendSettingsPatch(
        projectMcpSettingsPatch(project, withScripts, switchOff),
        new Set([AuthSettingsWriteScope, AuthOrchestrationOperateScope]),
      ),
    ).toBe(true);
  });

  it("asks provider authority for any project server save", () => {
    expect(canSendSettingsPatch(projectMcpServerSavePatch(project, undefined), settingsOnly)).toBe(
      false,
    );
    expect(
      canSendSettingsPatch(
        projectMcpServerSavePatch(project, undefined),
        new Set([AuthSettingsWriteScope, AuthProvidersManageScope]),
      ),
    ).toBe(true);
  });
});

describe("nativeMcpProviderGroups", () => {
  it("filters by provider and scope, sorts by name, and sets unreadable providers apart", () => {
    const all = nativeMcpProviderGroups(inventory, [codex, claude], ["user"]);
    expect(
      all.groups.map((group) => [
        group.provider.instanceId,
        group.servers.map((server) => server.name),
      ]),
    ).toEqual([[codex, ["zeta"]]]);
    expect(all.unreadable).toEqual([claude]);
    expect(
      nativeMcpProviderGroups(inventory, [codex], ["project", "local"]).groups.map((group) =>
        group.servers.map((server) => server.name),
      ),
    ).toEqual([["alpha"]]);
    expect(nativeMcpProviderGroups(inventory, [claude], ["user"])).toEqual({
      groups: [],
      unreadable: [claude],
    });
    expect(nativeMcpProviderGroups(null, [codex], ["user"])).toEqual({
      groups: [],
      unreadable: [],
    });
    expect(nativeMcpProviderGroups(inventory, [], ["user"])).toEqual({
      groups: [],
      unreadable: [],
    });
  });
});

describe("t3McpServerReach", () => {
  it("answers for the filtered provider or lists the providers that skip T3 servers", () => {
    const shown = [codex, claude];
    expect(t3McpServerReach(inventory, claude, shown)).toEqual({
      kind: "filtered",
      receives: false,
    });
    expect(t3McpServerReach(inventory, null, shown)).toEqual({ kind: "all", skipped: [claude] });
    expect(t3McpServerReach(inventory, null, [codex])).toEqual({ kind: "all", skipped: [] });
    expect(t3McpServerReach(null, null, shown)).toEqual({ kind: "unknown" });
  });
});

describe("mcpServerFromDraft", () => {
  const options = { savedServerName: null, takenNames: new Set(["taken"]) };

  it("builds a stdio server with one argument per line", () => {
    const result = mcpServerFromDraft(
      {
        ...EMPTY_MCP_SERVER_DRAFT,
        name: " docs ",
        command: "npx",
        args: "-y\n\n@acme/docs mcp\n",
        env: [{ ...newMcpVariableDraft(), name: "TOKEN", value: "x", sensitive: true }],
      },
      options,
    );
    expect(result).toEqual({
      ok: true,
      name: "docs",
      config: {
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@acme/docs mcp"],
          env: [{ name: "TOKEN", value: "x", sensitive: true }],
        },
      },
    });
  });

  it("rejects names the schema rejects, taken names, and missing commands or URLs", () => {
    const issues = (draft: Partial<typeof EMPTY_MCP_SERVER_DRAFT>) => {
      const result = mcpServerFromDraft({ ...EMPTY_MCP_SERVER_DRAFT, ...draft }, options);
      return result.ok ? [] : result.issues.server;
    };
    expect(issues({ name: "", command: "x" })).toEqual(["name-empty"]);
    expect(issues({ name: "Docs", command: "x" })).toEqual(["name-invalid"]);
    expect(issues({ name: "t3-code", command: "x" })).toEqual(["name-invalid"]);
    expect(issues({ name: "a".repeat(49), command: "x" })).toEqual(["name-invalid"]);
    expect(issues({ name: "taken", command: "x" })).toEqual(["name-taken"]);
    expect(issues({ name: "ok" })).toEqual(["command-empty"]);
    expect(issues({ name: "ok", type: "http" })).toEqual(["url-empty"]);
    expect(issues({ name: "ok", type: "http", url: "not a url" })).toEqual(["url-invalid"]);
  });

  it("drops blank variable rows and flags unnamed or duplicate ones", () => {
    const blank = newMcpVariableDraft();
    const unnamed = { ...newMcpVariableDraft(), value: "v" };
    const first = { ...newMcpVariableDraft(), name: "A" };
    const duplicate = { ...newMcpVariableDraft(), name: "A" };
    const result = mcpServerFromDraft(
      {
        ...EMPTY_MCP_SERVER_DRAFT,
        name: "ok",
        command: "x",
        env: [blank, unnamed, first, duplicate],
      },
      options,
    );
    expect(result.ok ? null : result.issues.variables).toEqual({
      [unnamed.id]: "name-empty",
      [duplicate.id]: "name-duplicate",
    });
  });

  it("keeps a stored secret and points the save at it after a rename", () => {
    const saved: McpServerConfig = {
      enabled: false,
      transport: {
        type: "http",
        url: "https://mcp.test",
        headers: [
          { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
          { name: "X-Plain", value: "1", sensitive: false },
        ],
      },
    };
    const draft = mcpServerDraftFromConfig("api", saved);
    expect(draft.headers[0]).toMatchObject({
      stored: true,
      value: "",
      savedName: "Authorization",
    });

    const unchanged = mcpServerFromDraft(draft, {
      savedServerName: "api",
      takenNames: new Set(["api"]),
    });
    expect(unchanged.ok && unchanged.config).toEqual(saved);

    const renamed = mcpServerFromDraft(
      {
        ...draft,
        name: "api2",
        headers: draft.headers.map((variable, index) =>
          index === 0 ? { ...variable, name: "Auth" } : variable,
        ),
      },
      { savedServerName: "api", takenNames: new Set(["api"]) },
    );
    expect(renamed.ok && renamed.config.transport).toMatchObject({
      headers: [
        {
          name: "Auth",
          value: "",
          sensitive: true,
          valueRedacted: true,
          storedAs: { server: "api", variable: "Authorization" },
        },
        { name: "X-Plain", value: "1", sensitive: false },
      ],
    });

    const replaced = mcpServerFromDraft(
      {
        ...draft,
        headers: draft.headers.map((variable, index) =>
          index === 0 ? { ...variable, value: "new", stored: false } : variable,
        ),
      },
      { savedServerName: "api", takenNames: new Set(["api"]) },
    );
    expect(replaced.ok && replaced.config.transport).toMatchObject({
      headers: [
        { name: "Authorization", value: "new", sensitive: true },
        { name: "X-Plain", value: "1", sensitive: false },
      ],
    });
  });

  it("restores a transport's saved fields and secrets after switching away and back", () => {
    const saved: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.test",
        headers: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
      },
    };
    const draft = mcpServerDraftFromConfig("api", saved);
    const asStdio = { ...draft, type: "stdio" as const, command: "x" };
    const stdioResult = mcpServerFromDraft(asStdio, {
      savedServerName: "api",
      takenNames: new Set(),
    });
    expect(stdioResult.ok && stdioResult.config.transport).toEqual({
      type: "stdio",
      command: "x",
      args: [],
      env: [],
    });
    const back = mcpServerFromDraft(
      { ...asStdio, type: "http" },
      { savedServerName: "api", takenNames: new Set() },
    );
    expect(back.ok && back.config).toEqual(saved);
  });

  it("sends saved arguments untouched until the Arguments field is edited", () => {
    const args = ["", "  padded  ", "multi\nline"];
    const draft = mcpServerDraftFromConfig("tool", {
      enabled: true,
      transport: { type: "stdio", command: "run", args, env: [] },
    });
    const options = { savedServerName: "tool", takenNames: new Set<string>() };
    const unrelated = mcpServerFromDraft({ ...draft, enabled: false }, options);
    expect(unrelated.ok && unrelated.config.transport).toMatchObject({ args });
    const edited = mcpServerFromDraft({ ...draft, args: "a\n b ", savedArgs: null }, options);
    expect(edited.ok && edited.config.transport).toMatchObject({ args: ["a", "b"] });
  });
});
