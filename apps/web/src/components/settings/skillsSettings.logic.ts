import {
  type AuthEnvironmentScope,
  type McpServers,
  type ProjectSettingsOverrides,
  requiredScopesForServerSettingsPatch,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettingsPatch,
  type ToolsInventoryProvider,
} from "@t3tools/contracts";
import { resolveProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";

/**
 * A skill the project carries: scoped to the project, or, for providers that
 * report no scope, read from inside the workspace root.
 */
export function isProjectSkill(
  skill: Pick<ServerProviderSkill, "path" | "scope">,
  workspaceRoot: string | null,
): boolean {
  const kind = resolveProviderSkillSourceKind(skill);
  if (kind === "project" || kind === "repo") return true;
  if (skill.scope?.trim()) return false;
  return workspaceRoot !== null && workspaceRelativeFilePath(skill.path, workspaceRoot) !== null;
}

export function machineSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  return skills.filter((skill) => !isProjectSkill(skill, null));
}

export function projectSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
  workspaceRoot: string,
): ReadonlyArray<ServerProviderSkill> {
  return skills.filter((skill) => isProjectSkill(skill, workspaceRoot));
}

/** The skills a provider found in `cwd`, or null until that workspace has been scanned. */
export function workspaceSnapshotSkills(
  provider: Pick<ServerProvider, "workspaceSnapshots">,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> | null {
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills ?? null;
}

/** How many of these providers list a skill by each lowercased name. */
export function countSkillNameProviders(
  skillsByProvider: ReadonlyArray<ReadonlyArray<Pick<ServerProviderSkill, "name">>>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const skills of skillsByProvider) {
    for (const name of new Set(skills.map((skill) => skill.name.toLowerCase()))) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Where a skill stands for one provider. `config-off` is the provider's own
 * config and read-only here; `unsupported` means T3 cannot hide it there.
 */
export type SkillSwitchState =
  | { readonly kind: "config-off" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "switch"; readonly on: boolean };

export function resolveSkillSwitch(
  skill: Pick<ServerProviderSkill, "name" | "enabled">,
  disabledSkills: ReadonlyArray<string>,
  appliesDisabledSkills: boolean,
): SkillSwitchState {
  if (!skill.enabled) return { kind: "config-off" };
  if (!appliesDisabledSkills) return { kind: "unsupported" };
  return { kind: "switch", on: !isSkillDisabled(disabledSkills, skill.name) };
}

/** The environment's disabled list with one skill switched; names match ignoring case. */
export function withSkillEnabled(
  disabledSkills: ReadonlyArray<string>,
  name: string,
  on: boolean,
): string[] {
  const rest = disabledSkills.filter((entry) => entry.toLowerCase() !== name.toLowerCase());
  return on ? rest : [...rest, name];
}

/** A project's own switch for a skill: true is off, false is on, undefined inherits. */
export function projectSkillOverride(
  entry: Pick<ProjectSettingsOverrides, "disabledSkills"> | undefined,
  name: string,
): boolean | undefined {
  const lowered = name.toLowerCase();
  const match = Object.entries(entry?.disabledSkills ?? {}).find(
    ([key]) => key.toLowerCase() === lowered,
  );
  return match?.[1];
}

/**
 * The project's whole override entry with one skill switched. A switch that
 * matches the environment, or `on: null`, drops the override so the project
 * inherits again. Returns null when nothing is left to store.
 */
export function withProjectSkillOverride(
  entry: ProjectSettingsOverrides | undefined,
  name: string,
  on: boolean | null,
  environmentOn: boolean,
): ProjectSettingsOverrides | null {
  const lowered = name.toLowerCase();
  const rest = Object.fromEntries(
    Object.entries(entry?.disabledSkills ?? {}).filter(([key]) => key.toLowerCase() !== lowered),
  );
  const switches = on === null || on === environmentOn ? rest : { ...rest, [name]: !on };
  const { disabledSkills: _previous, ...others } = entry ?? {};
  const next: ProjectSettingsOverrides =
    Object.keys(switches).length === 0 ? others : { ...others, disabledSkills: switches };
  return Object.values(next).some((value) => value !== undefined) ? next : null;
}

/** A provider filter naming an instance that no longer exists reads as "all providers". */
export function normalizeProviderFilter<Id extends string>(
  filter: Id | null,
  instanceIds: ReadonlyArray<Id>,
): Id | null {
  return filter !== null && instanceIds.includes(filter) ? filter : null;
}

/** The first scope this session lacks to send `patch`, or null when it can send it. */
export function missingSettingsScope(
  patch: ServerSettingsPatch,
  granted: (scope: AuthEnvironmentScope) => boolean,
): AuthEnvironmentScope | null {
  return requiredScopesForServerSettingsPatch(patch).find((scope) => !granted(scope)) ?? null;
}

export interface ProviderToolCounts {
  /** `on` is null until the inventory says whether the provider applies `disabledSkills`. */
  readonly skills: { readonly available: number; readonly on: number | null };
  /** `t3Only`: the provider's own config is unreadable, so only T3 Code's servers count. */
  readonly mcpServers:
    | { readonly kind: "unknown"; readonly error?: string }
    | {
        readonly kind: "known";
        readonly available: number;
        readonly on: number;
        readonly t3Only: boolean;
      };
}

/** The quick status for one provider card: machine skills and the MCP servers its sessions get. */
export function countProviderTools(input: {
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly disabledSkills: ReadonlyArray<string>;
  readonly mcpServers: McpServers;
  /** Undefined while the inventory loads or after it failed. */
  readonly inventory: ToolsInventoryProvider | undefined;
}): ProviderToolCounts {
  const { inventory } = input;
  const skills = machineSkills(input.skills);
  const skillsOn =
    inventory === undefined
      ? null
      : skills.filter((skill) => {
          const state = resolveSkillSwitch(
            skill,
            input.disabledSkills,
            inventory.appliesDisabledSkills,
          );
          return state.kind === "unsupported" || (state.kind === "switch" && state.on);
        }).length;
  const skillCounts = { available: skills.length, on: skillsOn };
  if (inventory === undefined) return { skills: skillCounts, mcpServers: { kind: "unknown" } };
  if (inventory.error !== undefined) {
    return { skills: skillCounts, mcpServers: { kind: "unknown", error: inventory.error } };
  }
  const native = inventory.nativeMcpSupported
    ? inventory.nativeMcpServers.filter((server) => server.scope === "user")
    : [];
  const t3 = inventory.receivesT3McpServers ? Object.values(input.mcpServers) : [];
  const servers = [...native, ...t3];
  return {
    skills: skillCounts,
    mcpServers: {
      kind: "known",
      available: servers.length,
      on: servers.filter((server) => server.enabled).length,
      t3Only: !inventory.nativeMcpSupported,
    },
  };
}
