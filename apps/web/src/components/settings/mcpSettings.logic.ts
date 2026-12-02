import {
  McpServerName,
  mcpServerTransportSummary,
  requiredScopesForServerSettingsPatch,
  type AuthEnvironmentScope,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerProjectOverrides,
  type McpServers,
  type McpServerTransport,
  type McpServerVariable,
  type NativeMcpServer,
  type NativeMcpServerScope,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ProviderInstanceId,
  type ServerSettingsPatch,
  type ToolsInventory,
  type ToolsInventoryProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isMcpServerName = Schema.is(McpServerName);
const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

// ── Rows ─────────────────────────────────────────────────────────────

export interface T3McpServerRow {
  readonly name: string;
  readonly summary: string;
  readonly config: McpServerConfig;
}

/** The environment's own servers, by name. */
export function t3McpServerRows(servers: McpServers): ReadonlyArray<T3McpServerRow> {
  return Object.entries(servers)
    .map(([name, config]) => ({
      name,
      summary: mcpServerTransportSummary(config.transport),
      config,
    }))
    .toSorted(byName);
}

export type ProjectMcpServerRow =
  | {
      /** An environment server; the project can only switch it. */
      readonly kind: "inherited";
      readonly name: string;
      readonly summary: string;
      readonly environmentEnabled: boolean;
      readonly enabled: boolean;
      /** The project stores its own on/off for it. */
      readonly overridden: boolean;
    }
  | {
      /** Defined by the project, possibly in place of the environment's server of that name. */
      readonly kind: "project";
      readonly name: string;
      readonly summary: string;
      readonly config: McpServerConfig;
      readonly replacesEnvironment: boolean;
    };

/** What a new thread in the project gets from T3, mirroring the server's project merge. */
export function projectMcpServerRows(
  environment: McpServers,
  overrides: McpServerProjectOverrides | undefined,
): ReadonlyArray<ProjectMcpServerRow> {
  const own = overrides ?? {};
  const rows: ProjectMcpServerRow[] = [];
  for (const [name, entry] of Object.entries(own)) {
    if (entry.transport === undefined) continue;
    rows.push({
      kind: "project",
      name,
      summary: mcpServerTransportSummary(entry.transport),
      config: { enabled: entry.enabled, transport: entry.transport },
      replacesEnvironment: Object.hasOwn(environment, name),
    });
  }
  for (const [name, config] of Object.entries(environment)) {
    const entry = Object.hasOwn(own, name) ? own[name] : undefined;
    if (entry?.transport !== undefined) continue;
    rows.push({
      kind: "inherited",
      name,
      summary: mcpServerTransportSummary(config.transport),
      environmentEnabled: config.enabled,
      enabled: entry?.enabled ?? config.enabled,
      overridden: entry !== undefined,
    });
  }
  return rows.toSorted(byName);
}

export interface NativeMcpProviderGroup {
  readonly provider: ToolsInventoryProvider;
  readonly servers: ReadonlyArray<NativeMcpServer>;
}

/**
 * Each provider's own servers in `scopes`, only the filtered provider when one is picked.
 * Providers whose config T3 can't read are listed apart, so they can share one line.
 */
export function nativeMcpProviderGroups(
  inventory: ToolsInventory | null,
  /** The providers on screen: enabled, and the filtered one when a filter is set. */
  shown: ReadonlyArray<ProviderInstanceId>,
  scopes: ReadonlyArray<NativeMcpServerScope>,
): {
  readonly groups: ReadonlyArray<NativeMcpProviderGroup>;
  readonly unreadable: ReadonlyArray<ProviderInstanceId>;
} {
  const providers = (inventory?.providers ?? []).filter((provider) =>
    shown.includes(provider.instanceId),
  );
  return {
    groups: providers
      .filter((provider) => provider.nativeMcpSupported)
      .map((provider) => ({
        provider,
        servers: provider.nativeMcpServers
          .filter((server) => scopes.includes(server.scope))
          .toSorted(byName),
      })),
    unreadable: providers
      .filter((provider) => !provider.nativeMcpSupported)
      .map((provider) => provider.instanceId),
  };
}

/** Who T3's servers reach: `filtered` answers for the picked provider, `skipped` lists the rest that don't take them. */
export function t3McpServerReach(
  inventory: ToolsInventory | null,
  providerFilter: ProviderInstanceId | null,
  shown: ReadonlyArray<ProviderInstanceId>,
):
  | { readonly kind: "unknown" }
  | { readonly kind: "filtered"; readonly receives: boolean }
  | { readonly kind: "all"; readonly skipped: ReadonlyArray<ProviderInstanceId> } {
  if (inventory === null) return { kind: "unknown" };
  if (providerFilter !== null) {
    const provider = inventory.providers.find(
      (candidate) => candidate.instanceId === providerFilter,
    );
    return provider === undefined
      ? { kind: "unknown" }
      : { kind: "filtered", receives: provider.receivesT3McpServers };
  }
  return {
    kind: "all",
    skipped: inventory.providers
      .filter((provider) => shown.includes(provider.instanceId) && !provider.receivesT3McpServers)
      .map((provider) => provider.instanceId),
  };
}

// ── Project override patches ─────────────────────────────────────────

/** The project's servers with one entry set, or removed with `null`; `previousName` drops a renamed one. */
export function withProjectMcpServer(
  overrides: McpServerProjectOverrides | undefined,
  name: string,
  entry: McpServerProjectOverride | null,
  previousName?: string,
): McpServerProjectOverrides {
  const next: Record<string, McpServerProjectOverride> = { ...overrides };
  if (previousName !== undefined) delete next[previousName];
  delete next[name];
  if (entry !== null) next[name] = entry;
  return next as McpServerProjectOverrides;
}

/**
 * A project's switch for an inherited server. Matching the environment drops the switch, so the
 * project follows the environment again.
 */
export function withInheritedMcpServerSwitch(
  overrides: McpServerProjectOverrides | undefined,
  name: string,
  enabled: boolean,
  environmentEnabled: boolean,
): McpServerProjectOverrides {
  return withProjectMcpServer(overrides, name, enabled === environmentEnabled ? null : { enabled });
}

/**
 * The settings patch for one project's servers. The patch replaces a project's whole entry, so the
 * rest of it rides along; an entry left empty becomes `null`, which removes it.
 */
export function projectMcpSettingsPatch(
  projectId: ProjectId,
  entry: ProjectSettingsOverrides | undefined,
  mcpServers: McpServerProjectOverrides,
): ServerSettingsPatch {
  const { mcpServers: _previous, ...rest } = entry ?? {};
  const next: ProjectSettingsOverrides =
    Object.keys(mcpServers).length > 0 ? { ...rest, mcpServers } : rest;
  return { projectSettingsOverrides: { [projectId]: Object.keys(next).length > 0 ? next : null } };
}

const ANY_PROJECT_SERVER: McpServerProjectOverride = {
  enabled: true,
  transport: { type: "stdio", command: "", args: [], env: [] },
};

/** Shaped like any add or edit save for the project, to ask whether one would be allowed. */
export function projectMcpServerSavePatch(
  projectId: ProjectId,
  entry: ProjectSettingsOverrides | undefined,
): ServerSettingsPatch {
  return projectMcpSettingsPatch(
    projectId,
    entry,
    withProjectMcpServer(entry?.mcpServers, "", ANY_PROJECT_SERVER),
  );
}

/** Whether a session holding `granted` may send `patch`; the server checks the same scopes. */
export function canSendSettingsPatch(
  patch: ServerSettingsPatch,
  granted: ReadonlySet<AuthEnvironmentScope>,
): boolean {
  return requiredScopesForServerSettingsPatch(patch).every((scope) => granted.has(scope));
}

// ── Editor draft ─────────────────────────────────────────────────────

export interface McpVariableDraft {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** A saved secret, untouched; the server keeps it while the value stays empty. */
  readonly stored: boolean;
  /** The name it was saved under, to move its secret after a rename. */
  readonly savedName: string | null;
}

/** Each transport keeps its own fields, so switching away and back restores them untouched. */
export interface McpServerDraft {
  readonly name: string;
  readonly type: McpServerTransport["type"];
  readonly command: string;
  /** One argument per line, so spaces inside an argument survive. */
  readonly args: string;
  /** The saved arguments, sent as they are until `args` is edited; clear it on edit. */
  readonly savedArgs: ReadonlyArray<string> | null;
  readonly env: ReadonlyArray<McpVariableDraft>;
  readonly url: string;
  readonly headers: ReadonlyArray<McpVariableDraft>;
  readonly enabled: boolean;
}

let nextVariableId = 0;
export function newMcpVariableDraft(): McpVariableDraft {
  nextVariableId += 1;
  return {
    id: `mcp-variable-${nextVariableId}`,
    name: "",
    value: "",
    sensitive: false,
    stored: false,
    savedName: null,
  };
}

export const EMPTY_MCP_SERVER_DRAFT: McpServerDraft = {
  name: "",
  type: "stdio",
  command: "",
  args: "",
  savedArgs: null,
  env: [],
  url: "",
  headers: [],
  enabled: true,
};

export function mcpServerDraftFromConfig(name: string, config: McpServerConfig): McpServerDraft {
  const transport = config.transport;
  const drafts = (variables: ReadonlyArray<McpServerVariable>) =>
    variables.map((variable) => ({
      ...newMcpVariableDraft(),
      name: variable.name,
      value: variable.valueRedacted === true ? "" : variable.value,
      sensitive: variable.sensitive,
      stored: variable.valueRedacted === true,
      savedName: variable.name,
    }));
  return {
    ...EMPTY_MCP_SERVER_DRAFT,
    name,
    type: transport.type,
    ...(transport.type === "stdio"
      ? {
          command: transport.command,
          args: transport.args.join("\n"),
          savedArgs: transport.args,
          env: drafts(transport.env),
        }
      : { url: transport.url, headers: drafts(transport.headers) }),
    enabled: config.enabled,
  };
}

export type McpServerDraftIssue =
  | "name-empty"
  | "name-invalid"
  | "name-taken"
  | "command-empty"
  | "url-empty"
  | "url-invalid";

export type McpVariableDraftIssue = "name-empty" | "name-duplicate";

export interface McpServerDraftIssues {
  readonly server: ReadonlyArray<McpServerDraftIssue>;
  /** By variable draft id. */
  readonly variables: Readonly<Record<string, McpVariableDraftIssue>>;
}

export type McpServerDraftResult =
  | { readonly ok: true; readonly name: McpServerName; readonly config: McpServerConfig }
  | { readonly ok: false; readonly issues: McpServerDraftIssues };

/**
 * The server a draft saves, or what blocks it. `savedServerName` is the name it was saved under:
 * a redacted variable whose server or own name changed carries `storedAs` so the save moves it.
 */
export function mcpServerFromDraft(
  draft: McpServerDraft,
  options: {
    readonly savedServerName: string | null;
    /** Names another server already uses where this one is saved. */
    readonly takenNames: ReadonlySet<string>;
  },
): McpServerDraftResult {
  const serverIssues: McpServerDraftIssue[] = [];
  const name = draft.name.trim();
  if (name.length === 0) serverIssues.push("name-empty");
  else if (!isMcpServerName(name)) serverIssues.push("name-invalid");
  else if (name !== options.savedServerName && options.takenNames.has(name)) {
    serverIssues.push("name-taken");
  }
  const command = draft.command.trim();
  const url = draft.url.trim();
  if (draft.type === "stdio" && command.length === 0) serverIssues.push("command-empty");
  if (draft.type === "http") {
    if (url.length === 0) serverIssues.push("url-empty");
    else if (!URL.canParse(url)) serverIssues.push("url-invalid");
  }

  const variableIssues: Record<string, McpVariableDraftIssue> = {};
  const seen = new Set<string>();
  const variables: McpServerVariable[] = [];
  for (const variable of draft.type === "stdio" ? draft.env : draft.headers) {
    const variableName = variable.name.trim();
    if (variableName.length === 0) {
      // A row left completely blank is dropped rather than blocking the save.
      if (variable.value.length === 0 && !variable.stored) continue;
      variableIssues[variable.id] = "name-empty";
      continue;
    }
    if (seen.has(variableName)) {
      variableIssues[variable.id] = "name-duplicate";
      continue;
    }
    seen.add(variableName);
    if (variable.stored && variable.sensitive && variable.value.length === 0) {
      const moved =
        options.savedServerName !== null &&
        variable.savedName !== null &&
        (options.savedServerName !== name || variable.savedName !== variableName);
      variables.push({
        name: variableName,
        value: "",
        sensitive: true,
        valueRedacted: true,
        ...(moved
          ? { storedAs: { server: options.savedServerName!, variable: variable.savedName! } }
          : {}),
      });
      continue;
    }
    variables.push({ name: variableName, value: variable.value, sensitive: variable.sensitive });
  }

  if (serverIssues.length > 0 || Object.keys(variableIssues).length > 0) {
    return { ok: false, issues: { server: serverIssues, variables: variableIssues } };
  }
  const args =
    draft.savedArgs ??
    draft.args
      .split("\n")
      .map((arg) => arg.trim())
      .filter((arg) => arg.length > 0);
  const transport: McpServerTransport =
    draft.type === "stdio"
      ? { type: "stdio", command, args, env: variables }
      : { type: "http", url, headers: variables };
  return { ok: true, name: name as McpServerName, config: { enabled: draft.enabled, transport } };
}
