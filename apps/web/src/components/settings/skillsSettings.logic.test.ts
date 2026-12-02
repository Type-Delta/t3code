import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type McpServers,
  type ProjectSettingsOverrides,
  ProviderInstanceId,
  type ServerProviderSkill,
  type ToolsInventoryProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countProviderTools,
  countSkillNameProviders,
  isProjectSkill,
  machineSkills,
  missingSettingsScope,
  normalizeProviderFilter,
  projectSkillOverride,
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
    skill({ name: "proj", scope: "project" }),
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
        inventory: inventory({
          nativeMcpServers: [native("user", true), native("user", false), native("project", true)],
        }),
      }),
    ).toEqual({
      skills: { available: 3, on: 1 },
      mcpServers: { kind: "known", available: 4, on: 2, t3Only: false },
    });
  });

  it("ignores settings where the provider cannot hide skills or get T3 servers", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: ["hidden"],
        mcpServers,
        inventory: inventory({ appliesDisabledSkills: false, receivesT3McpServers: false }),
      }),
    ).toEqual({
      skills: { available: 3, on: 2 },
      mcpServers: { kind: "known", available: 0, on: 0, t3Only: false },
    });
  });

  it("leaves skills-on and MCP counts unknown until the inventory loads", () => {
    expect(
      countProviderTools({ skills, disabledSkills: [], mcpServers, inventory: undefined }),
    ).toEqual({ skills: { available: 3, on: null }, mcpServers: { kind: "unknown" } });
  });

  it("reports the MCP count as unknown when reading the provider's config failed", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        inventory: inventory({ nativeMcpServers: [native("user", true)], error: "bad toml" }),
      }).mcpServers,
    ).toEqual({ kind: "unknown", error: "bad toml" });
  });

  it("counts only T3 servers for providers whose own config T3 cannot read", () => {
    expect(
      countProviderTools({
        skills,
        disabledSkills: [],
        mcpServers,
        inventory: inventory({ nativeMcpSupported: false }),
      }).mcpServers,
    ).toEqual({ kind: "known", available: 2, on: 1, t3Only: true });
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
