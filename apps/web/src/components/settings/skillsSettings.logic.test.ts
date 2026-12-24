import type { McpServers, ToolsInventoryProvider } from "@t3tools/contracts/agentTools";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import type { ProjectSettingsOverrides } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  countProviderTools,
  countSkillNameProviders,
  isBuiltInSkill,
  isProjectSkill,
  machineSkills,
  machineSkillsSource,
  missingSettingsScope,
  normalizeProviderFilter,
  projectSkillOverride,
  resolveMachineSkills,
  searchSettingsItems,
  skillSearchTerms,
  projectSkills,
  resolveSkillSwitch,
  withProjectSkillOverride,
  withSkillEnabled,
} from "./skillsSettings.logic";

const skill = (
  overrides: Partial<ServerProviderSkill> & { name: string },
): ServerProviderSkill => ({
  path: `/home/me/.claude/skills/${overrides.name}/SKILL.md`,
  enabled: true,
  ...overrides,
});

const inventory = (overrides: Partial<ToolsInventoryProvider> = {}): ToolsInventoryProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  nativeMcpSupported: true,
  nativeMcpServers: [],
  receivesT3McpServers: true,
  appliesDisabledSkills: true,
  scansProjectFolders: false,
  ...overrides,
});

describe("isProjectSkill", () => {
  it("uses the scope when the provider reports one", () => {
    expect(isProjectSkill(skill({ name: "a", scope: "project" }), null)).toBe(true);
    expect(isProjectSkill(skill({ name: "a", scope: "user", path: "/repo/x" }), "/repo")).toBe(
      false,
    );
  });

  it("falls back to the path for unscoped skills", () => {
    expect(isProjectSkill(skill({ name: "a", path: "/repo/.agents/a/SKILL.md" }), "/repo")).toBe(
      true,
    );
    expect(isProjectSkill(skill({ name: "a", path: "/repository/a" }), "/repo")).toBe(false);
    expect(isProjectSkill(skill({ name: "a", path: "/repo/a" }), null)).toBe(false);
  });

  it("splits machine and project skills", () => {
    const skills = [
      skill({ name: "user", scope: "user" }),
      skill({ name: "proj", scope: "project" }),
      skill({ name: "loose", path: "/repo/.codex/skills/loose/SKILL.md" }),
    ];
    expect(machineSkills(skills).map((entry) => entry.name)).toEqual(["user", "loose"]);
    expect(projectSkills(skills, "/repo").map((entry) => entry.name)).toEqual(["proj", "loose"]);
  });
});

describe("resolveSkillSwitch", () => {
  it("reports provider config and unsupported providers before settings", () => {
    expect(resolveSkillSwitch(skill({ name: "a", enabled: false }), [], true)).toEqual({
      kind: "config-off",
    });
    expect(resolveSkillSwitch(skill({ name: "a" }), ["a"], false)).toEqual({
      kind: "unsupported",
    });
    expect(resolveSkillSwitch(skill({ name: "Grill" }), ["grill"], true)).toEqual({
      kind: "switch",
      on: false,
    });
  });
});

describe("withSkillEnabled", () => {
  it("adds and removes names ignoring case", () => {
    expect(withSkillEnabled(["other"], "grill", false)).toEqual(["other", "grill"]);
    expect(withSkillEnabled(["Grill", "other", "grill"], "grill", true)).toEqual(["other"]);
  });
});

describe("withProjectSkillOverride", () => {
  it("stores the opposite of the environment and keeps other overrides", () => {
    const next = withProjectSkillOverride(
      { defaultProjectScripts: [], disabledSkills: { other: true } },
      "grill",
      false,
      true,
    );
    expect(next).toEqual({
      defaultProjectScripts: [],
      disabledSkills: { other: true, grill: true },
    });
    expect(projectSkillOverride(next ?? undefined, "GRILL")).toBe(true);
  });

  it("re-enables a skill the environment disabled", () => {
    expect(withProjectSkillOverride(undefined, "grill", true, false)).toEqual({
      disabledSkills: { grill: false },
    });
  });

  it("drops the override when it matches the environment or is reset", () => {
    const entry = { disabledSkills: { Grill: true } };
    expect(withProjectSkillOverride(entry, "grill", true, true)).toBeNull();
    expect(withProjectSkillOverride(entry, "grill", null, false)).toBeNull();
    expect(
      withProjectSkillOverride({ ...entry, defaultProjectScripts: [] }, "grill", null, true),
    ).toEqual({ defaultProjectScripts: [] });
  });
});

describe("countSkillNameProviders", () => {
  it("counts each provider once per name", () => {
    const counts = countSkillNameProviders([
      [skill({ name: "a" }), skill({ name: "A" })],
      [skill({ name: "a" }), skill({ name: "b" })],
    ]);
    expect(counts.get("a")).toBe(2);
    expect(counts.get("b")).toBe(1);
  });
});

describe("countProviderTools", () => {
  const skills = [
    skill({ name: "on" }),
    skill({ name: "hidden" }),
    skill({ name: "config-off", enabled: false }),
  ];
  const mcpServers = {
    t3: { enabled: true, transport: { type: "http", url: "https://x" } },
    off: { enabled: false, transport: { type: "http", url: "https://y" } },
  } as unknown as McpServers;
  const native = (scope: "user" | "project", enabled: boolean) => ({
    name: `${scope}-${enabled}`,
    scope,
    source: "/x",
    transport: "stdio" as const,
    summary: "npx",
    enabled,
  });

  it("counts machine skills and the servers a provider's sessions get", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: ["hidden"],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: inventory({
          nativeMcpServers: [native("user", true), native("user", false), native("project", true)],
        }),
      }),
    ).toEqual({
      skills: { available: 3, on: 1 },
      mcpServers: { kind: "known", available: 4, on: 2, t3Only: false },
    });
  });

  it("counts the agents' own servers turned off in Settings → Tools as off", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        disabledAgentMcpServers: ["user-true", "t3"],
        inventory: inventory({
          nativeMcpServers: [native("user", true), { ...native("user", true), name: "t3" }],
        }),
      }).mcpServers,
    ).toEqual({ kind: "known", available: 4, on: 2, t3Only: false });
  });

  it("ignores settings where the provider cannot hide skills or get T3 servers", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: ["hidden"],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: inventory({ appliesDisabledSkills: false, receivesT3McpServers: false }),
      }),
    ).toEqual({
      skills: { available: 3, on: 2 },
      mcpServers: { kind: "known", available: 0, on: 0, t3Only: false },
    });
  });

  it("leaves skills-on and MCP counts unknown until the inventory loads", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: undefined,
      }),
    ).toEqual({ skills: { available: 3, on: null }, mcpServers: { kind: "unknown" } });
  });

  it("reports the MCP count as unknown when reading the provider's config failed", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: inventory({ nativeMcpServers: [native("user", true)], error: "bad toml" }),
      }).mcpServers,
    ).toEqual({ kind: "unknown", error: "bad toml" });
  });

  it("leaves the skill counts unknown while a scan lists them", () => {
    expect(
      countProviderTools({
        skills: null,
        disabledSkills: [],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: inventory(),
      }).skills,
    ).toEqual({ available: null, on: null });
  });

  it("counts only T3 servers for providers whose own config T3 cannot read", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        disabledAgentMcpServers: [],
        inventory: inventory({ nativeMcpSupported: false }),
      }).mcpServers,
    ).toEqual({ kind: "known", available: 2, on: 1, t3Only: true });
  });
});

describe("machine skills from a project scan", () => {
  const user = skill({ name: "mine", scope: "user" });
  const local = skill({ name: "repo-only", scope: "project", path: "/repo/.claude/skills/x" });
  type Provider = Pick<
    ServerProvider,
    "enabled" | "skills" | "slashCommands" | "workspaceSnapshots"
  >;
  const claude = (overrides: Partial<Provider> = {}): Provider => ({
    enabled: true,
    skills: [],
    slashCommands: [],
    ...overrides,
  });
  const scannedIn = (
    cwd: string,
    skills: ServerProviderSkill[],
    slashCommands: ServerProvider["slashCommands"] = [],
  ) =>
    claude({
      workspaceSnapshots: [{ cwd, checkedAt: "2026-12-02T00:00:00.000Z", slashCommands, skills }],
    });

  it("keeps the machine list for providers that report one or cannot scan", () => {
    expect(machineSkillsSource(claude({ skills: [user] }), true, ["/repo"])).toEqual({
      kind: "machine",
    });
    expect(machineSkillsSource(claude(), false, ["/repo"])).toEqual({ kind: "machine" });
    expect(machineSkillsSource(claude(), undefined, ["/repo"])).toEqual({ kind: "machine" });
    expect(machineSkillsSource(claude({ enabled: false }), true, ["/repo"])).toEqual({
      kind: "machine",
    });
  });

  it("reuses a folder the provider already scanned before the first project", () => {
    expect(machineSkillsSource(scannedIn("/other", []), true, ["/repo"])).toEqual({
      kind: "scan",
      cwd: "/other",
    });
    expect(machineSkillsSource(claude(), true, ["/repo"])).toEqual({ kind: "scan", cwd: "/repo" });
    expect(machineSkillsSource(claude(), true, [])).toEqual({ kind: "no-project" });
  });

  it("lists only the user skills from the scan, and nothing until it lands", () => {
    const source = { kind: "scan", cwd: "/repo" } as const;
    expect(resolveMachineSkills(claude(), source)).toBeNull();
    expect(resolveMachineSkills(scannedIn("/repo", [user, local]), source)).toEqual([user]);
  });

  it("lists the skills Claude Code ships as commands as built-in skills", () => {
    const commands = [
      { name: "usage", description: "Show usage" },
      { name: "simplify", description: "Clean up code", builtInSkill: true },
      { name: "mine", builtInSkill: true },
    ];
    const skills = resolveMachineSkills(scannedIn("/repo", [user], commands), {
      kind: "scan",
      cwd: "/repo",
    });
    expect(skills?.map((entry) => [entry.name, isBuiltInSkill(entry)])).toEqual([
      ["mine", false],
      ["simplify", true],
    ]);
  });
});

describe("skill search", () => {
  const skills = [
    skill({ name: "tdd", description: "Test-driven development, red green refactor" }),
    skill({ name: "imagegen", displayName: "Image Gen", description: "Generate images" }),
    skill({ name: "syncfork", description: "Update a fork from upstream" }),
  ];
  const names = (query: string) =>
    searchSettingsItems(skills, query, skillSearchTerms).map((item) => item.name);

  it("keeps every skill, in order, for an empty query", () => {
    expect(names("  ")).toEqual(["tdd", "imagegen", "syncfork"]);
  });

  it("matches the name, the display name and the description", () => {
    expect(names("sync")).toEqual(["syncfork"]);
    expect(names("image gen")).toEqual(["imagegen"]);
    expect(names("upstream")).toEqual(["syncfork"]);
    expect(names("zzz")).toEqual([]);
  });

  it("tolerates a typo when nothing matches exactly", () => {
    expect(names("syncfrok")).toEqual(["syncfork"]);
  });
});

describe("isBuiltInSkill", () => {
  it("sets the harness's system skills apart from installed ones", () => {
    expect(isBuiltInSkill(skill({ name: "imagegen", scope: "system" }))).toBe(true);
    expect(isBuiltInSkill(skill({ name: "tdd", scope: "user" }))).toBe(false);
    expect(isBuiltInSkill(skill({ name: "repo", scope: "project" }))).toBe(false);
  });

  it("trusts the server's mark for skills a harness installs by default", () => {
    const template = skill({
      name: "artifact-template-business-review",
      path: "/home/me/.codex/plugins/cache/openai-curated-remote/openai-templates/SKILL.md",
    });
    expect(isBuiltInSkill(template)).toBe(false);
    expect(isBuiltInSkill({ ...template, builtIn: true })).toBe(true);
  });
});

describe("normalizeProviderFilter", () => {
  const ids = [ProviderInstanceId.make("codex"), ProviderInstanceId.make("claudeAgent")];

  it("keeps a filter naming a current instance", () => {
    expect(normalizeProviderFilter(ids[0]!, ids)).toBe(ids[0]);
  });

  it("drops a filter naming a removed instance", () => {
    expect(normalizeProviderFilter(ProviderInstanceId.make("gone"), ids)).toBeNull();
    expect(normalizeProviderFilter(null, ids)).toBeNull();
  });
});

describe("missingSettingsScope", () => {
  const only =
    (...scopes: string[]) =>
    (scope: string) =>
      scopes.includes(scope);
  const projectPatch = (entry: ProjectSettingsOverrides) => ({
    projectSettingsOverrides: { p1: entry },
  });

  it("needs only settings:write to switch a skill", () => {
    expect(
      missingSettingsScope({ disabledSkills: ["a"] }, only(AuthSettingsWriteScope)),
    ).toBeNull();
    expect(missingSettingsScope({ disabledSkills: ["a"] }, only())).toBe(AuthSettingsWriteScope);
  });

  it("needs providers:manage when the resent project entry defines its own MCP server", () => {
    const entry = {
      disabledSkills: { a: true },
      mcpServers: { local: { enabled: true, transport: { type: "http", url: "https://x" } } },
    } as unknown as ProjectSettingsOverrides;
    expect(missingSettingsScope(projectPatch(entry), only(AuthSettingsWriteScope))).toBe(
      AuthProvidersManageScope,
    );
    expect(
      missingSettingsScope(
        projectPatch(entry),
        only(AuthSettingsWriteScope, AuthProvidersManageScope),
      ),
    ).toBeNull();
  });

  it("needs orchestration:operate when the resent project entry carries scripts", () => {
    const entry = { disabledSkills: { a: true }, defaultProjectScripts: [] };
    expect(missingSettingsScope(projectPatch(entry), only(AuthSettingsWriteScope))).toBe(
      AuthOrchestrationOperateScope,
    );
  });
});
