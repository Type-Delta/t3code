import type { McpServers, ToolsInventoryProvider } from "@t3tools/contracts/agentTools";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type {
  ServerProvider,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import {
  type ProjectSettingsOverrides,
  requiredScopesForServerSettingsPatch,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import { isAgentMcpServerOff, isSkillDisabled } from "@t3tools/shared/agentTools";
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

/**
 * Where a provider's machine skills come from. A provider that lists skills
 * only per folder (Claude) reports none machine-wide, so its user skills come
 * from a project scan: one it already has, else the environment's first project.
 */
export type MachineSkillsSource =
  | { readonly kind: "machine" }
  | { readonly kind: "scan"; readonly cwd: string }
  | { readonly kind: "no-project" };

export function machineSkillsSource(
  provider: Pick<ServerProvider, "enabled" | "skills" | "workspaceSnapshots">,
  scansProjectFolders: boolean | undefined,
  projectRoots: ReadonlyArray<string>,
): MachineSkillsSource {
  if (!provider.enabled || scansProjectFolders !== true || provider.skills.length > 0) {
    return { kind: "machine" };
  }
  const cwd = provider.workspaceSnapshots?.[0]?.cwd ?? projectRoots[0];
  return cwd === undefined ? { kind: "no-project" } : { kind: "scan", cwd };
}

/** Adds the skills a harness ships as commands, which have no SKILL.md, after its listed skills. */
function withBuiltInSkillCommands(
  skills: ReadonlyArray<ServerProviderSkill>,
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSkill> {
  const names = new Set(skills.map((skill) => skill.name.toLowerCase()));
  const shipped = commands.flatMap((command) =>
    command.builtInSkill === true && !names.has(command.name.toLowerCase())
      ? [
          {
            name: command.name,
            path: `bundled:${command.name}`,
            enabled: true,
            builtIn: true,
            ...(command.description ? { description: command.description } : {}),
          } satisfies ServerProviderSkill,
        ]
      : [],
  );
  return shipped.length === 0 ? skills : [...skills, ...shipped];
}

/** The provider's machine skills, or null until the folder it is listed from has been scanned. */
export function resolveMachineSkills(
  provider: Pick<ServerProvider, "skills" | "slashCommands" | "workspaceSnapshots">,
  source: MachineSkillsSource,
): ReadonlyArray<ServerProviderSkill> | null {
  if (source.kind !== "scan") {
    return withBuiltInSkillCommands(machineSkills(provider.skills), provider.slashCommands);
  }
  const snapshot = provider.workspaceSnapshots?.find((entry) => entry.cwd === source.cwd);
  return snapshot === undefined
    ? null
    : withBuiltInSkillCommands(machineSkills(snapshot.skills), snapshot.slashCommands);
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
/** A skill the harness ships, such as Codex's system skills, rather than one the user installed. */
/** Servers before `builtIn` only marked built-ins with the `system` scope. */
export function isBuiltInSkill(
  skill: Pick<ServerProviderSkill, "path" | "scope" | "builtIn">,
): boolean {
  return skill.builtIn === true || resolveProviderSkillSourceKind(skill) === "system";
}

/** A skill's searchable text: the shown name first, so its matches rank highest. */
export function skillSearchTerms(skill: ServerProviderSkill): ReadonlyArray<string | undefined> {
  return [skill.displayName ?? skill.name, skill.name, skill.shortDescription, skill.description];
}

/** The items a settings search matches, best first; all of them, in order, for an empty query. */
export function searchSettingsItems<T>(
  items: ReadonlyArray<T>,
  query: string,
  terms: (item: T) => ReadonlyArray<string | undefined>,
): ReadonlyArray<T> {
  const normalized = foldSearchQuery(query);
  if (normalized === "") return items;
  return rankSearchItems(items, (item, options) =>
    scoreSearchTerms(
      normalized,
      terms(item).filter((term): term is string => term !== undefined && term !== ""),
      options,
    ),
  ).map(({ item }) => item);
}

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
  /** `available` is null while a scan lists them; `on` until the inventory says whether the provider applies `disabledSkills`. */
  readonly skills: { readonly available: number | null; readonly on: number | null };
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
  /** Machine skills, from `resolveMachineSkills`. */
  readonly skills: ReadonlyArray<ServerProviderSkill> | null;
  readonly disabledSkills: ReadonlyArray<string>;
  readonly mcpServers: McpServers;
  /** The agents' own servers T3's sessions skip, from Settings → Tools. */
  readonly disabledAgentMcpServers: ReadonlyArray<string>;
  readonly projectSettingsOverrides?: ProjectSettingsOverrides;
  /** Undefined while the inventory loads or after it failed. */
  readonly inventory: ToolsInventoryProvider | undefined;
}): ProviderToolCounts {
  const { inventory } = input;
  const { skills } = input;
  const skillsOn =
    inventory === undefined || skills === null
      ? null
      : skills.filter((skill) => {
          const state = resolveSkillSwitch(
            skill,
            input.disabledSkills,
            inventory.appliesDisabledSkills,
          );
          return state.kind === "unsupported" || (state.kind === "switch" && state.on);
        }).length;
  const skillCounts = { available: skills?.length ?? null, on: skillsOn };
  if (inventory === undefined) return { skills: skillCounts, mcpServers: { kind: "unknown" } };
  if (inventory.error !== undefined) {
    return { skills: skillCounts, mcpServers: { kind: "unknown", error: inventory.error } };
  }
  const mcpSettings = {
    mcpServers: input.mcpServers,
    disabledAgentMcpServers: input.disabledAgentMcpServers,
    projectSettingsOverrides: input.projectSettingsOverrides ?? {},
  };
  const native = inventory.nativeMcpSupported
    ? inventory.nativeMcpServers
        .filter((server) => server.scope === "user")
        .map((server) => ({
          enabled: server.enabled && !isAgentMcpServerOff(mcpSettings, server.name),
        }))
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
