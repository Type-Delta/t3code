import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { McpServerProjectOverrides, NativeMcpServer } from "@t3tools/contracts/agentTools";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { refreshToolsEnvironment } from "@t3tools/client-runtime/tools-matrix";
import { RefreshIcon } from "../ui/refresh-icon";
import { useContext, useState, type ReactNode } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Switch } from "../ui/switch";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { McpServerEditorDialog } from "./McpServerEditorDialog";
import {
  canSendSettingsPatch,
  nativeMcpProviderGroups,
  projectMcpServerRows,
  projectMcpServerSavePatch,
  projectMcpSettingsPatch,
  withInheritedMcpServerSwitch,
  withProjectMcpServer,
  type NativeMcpProviderGroup,
} from "./mcpSettings.logic";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { normalizeProviderFilter, searchSettingsItems } from "./skillsSettings.logic";
import { SettingResetButton } from "./settingsLayout";
import { SettingsGroup } from "./SettingsGroup";
import { EmptyRow, HighlightedText, ToolsSearchInput, useSaveLock } from "./SkillsSettings";

const PROJECT_SCOPES = ["project", "local"] as const;

/**
 * Saves for one MCP section. Patches resend whole entries computed from the last render, so the
 * section stays locked (`saving`) until a save settles; `allows` asks if a patch would be denied.
 */
function useMcpSettingsSave(environmentId: EnvironmentId) {
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const lock = useSaveLock(environmentId);
  const settingsWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const providersManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const orchestrationOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const granted = new Set([
    ...(settingsWrite ? [AuthSettingsWriteScope] : []),
    ...(providersManage ? [AuthProvidersManageScope] : []),
    ...(orchestrationOperate ? [AuthOrchestrationOperateScope] : []),
  ]);
  return {
    saving: lock.saving,
    allows: (patch: ServerSettingsPatch) => canSendSettingsPatch(patch, granted),
    save: (patch: ServerSettingsPatch, onSaved?: () => void) =>
      lock.run((done) =>
        updateSettings(patch, {
          onSaved: () => {
            done.onSaved();
            onSaved?.();
          },
          onFailed: done.onFailed,
        }),
      ),
  };
}

/** T3 Code's servers as this project gets them, plus the providers' own project servers. */
export function ProjectMcpSection(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workspaceRoot: string;
  providerFilter?: ProviderInstanceId | null;
  onProviderFilterChange?: (next: ProviderInstanceId | null) => void;
}) {
  const { environmentId, projectId } = props;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [localProviderFilter, setLocalProviderFilter] = useState<ProviderInstanceId | null>(
    props.providerFilter ?? null,
  );
  const selectedFilter = props.onProviderFilterChange
    ? (props.providerFilter ?? null)
    : localProviderFilter;
  const setFilter = props.onProviderFilterChange ?? setLocalProviderFilter;
  const environmentServers = useEnvironmentSettings(
    environmentId,
    (settings) => settings.mcpServers,
  );
  const projectEntry = useEnvironmentSettings(
    environmentId,
    (settings) => settings.projectSettingsOverrides[projectId],
  );
  const { saving, allows, save } = useMcpSettingsSave(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const providerInstances = useEnvironmentSettings(
    environmentId,
    (settings) => settings.providerInstances,
  );
  const projectSettingsOverrides = useEnvironmentSettings(
    environmentId,
    (settings) => settings.projectSettingsOverrides,
  );
  const entries = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers ?? []),
    { providerInstances, projectSettingsOverrides },
    projectId,
  ).filter((entry) => entry.enabled);
  const enabledIds = entries.map((entry) => entry.instanceId);
  const filter = normalizeProviderFilter(selectedFilter, enabledIds);
  const [query, setQuery] = useState("");
  const inventory = useEnvironmentQuery(
    serverEnvironment.toolsInventory({ environmentId, input: { projectId } }),
  );
  const [editing, setEditing] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly name: string }
  >(null);
  const overrides = projectEntry?.mcpServers;
  const rows = projectMcpServerRows(environmentServers, overrides);
  const matchedRows = searchSettingsItems(rows, query, (row) => [row.name, row.summary]);
  const projectOwnNames = new Set(
    rows.flatMap((row) => (row.kind === "project" ? [row.name] : [])),
  );
  const editingRow =
    editing?.mode === "edit"
      ? rows.find((row) => row.kind === "project" && row.name === editing.name)
      : undefined;
  // Each control is gated on the patch it sends: the project's whole entry rides along.
  const patchFor = (next: McpServerProjectOverrides) =>
    projectMcpSettingsPatch(projectId, projectEntry, next);
  const canDefine = allows(projectMcpServerSavePatch(projectId, projectEntry));
  const receivesT3 =
    filter === null
      ? null
      : (inventory.data?.providers.find((provider) => provider.instanceId === filter)
          ?.receivesT3McpServers ?? null);
  const filterName = entries.find((entry) => entry.instanceId === filter)?.displayName ?? filter;

  return (
    <section id="project-mcp-servers" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 sm:px-4">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-base font-semibold text-foreground">{gt`MCP servers`}</h2>
          <p className="text-xs text-muted-foreground">
            <T>
              T3 Code's servers as new threads in this project get them, and servers the project's
              provider config adds.
            </T>
          </p>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-56">
          <ProviderFilterSelect
            environmentId={environmentId}
            value={filter}
            onChange={setFilter}
            instanceIds={enabledIds}
          />
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={inventory.isPending}
            aria-busy={inventory.isPending}
            aria-label={gt`Refresh MCP servers`}
            onClick={() => {
              refreshToolsEnvironment(registry, serverEnvironment, {
                environmentId,
                projects: new Map(),
              });
              inventory.refresh();
            }}
          >
            <RefreshIcon refreshing={inventory.isPending} />
            <span className="hidden sm:inline">
              {inventory.isPending ? <T>Checking…</T> : <T>Refresh</T>}
            </span>
          </Button>
        </div>
        <div className="basis-full">
          <ToolsSearchInput value={query} onChange={setQuery} label={gt`Search MCP servers`} />
        </div>
      </div>
      <SettingsGroup>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3 pb-1 sm:px-4">
          <h3 className="text-sm font-semibold text-foreground">
            <T>T3 Code servers</T>
          </h3>
          {canDefine ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => setEditing({ mode: "add" })}
            >
              <PlusIcon aria-hidden />
              <T>Add project server</T>
            </Button>
          ) : null}
        </div>
        {receivesT3 === false ? (
          <EmptyRow>
            <T>
              <Var>{filterName}</Var> doesn't take T3 Code's servers, so none of these reach it.
            </T>
          </EmptyRow>
        ) : null}
        {matchedRows.length === 0 ? (
          <EmptyRow>
            {rows.length === 0 ? (
              <T>
                No servers. Add one here for this project only, or in Settings → Tools for every
                project.
              </T>
            ) : (
              <T>No servers match.</T>
            )}
          </EmptyRow>
        ) : (
          matchedRows.map((row) => {
            const removePatch = patchFor(withProjectMcpServer(overrides, row.name, null));
            if (row.kind === "inherited") {
              const switchPatch = patchFor(
                withInheritedMcpServerSwitch(
                  overrides,
                  row.name,
                  !row.enabled,
                  row.environmentEnabled,
                ),
              );
              return (
                <McpServerRow
                  key={row.name}
                  name={row.name}
                  summary={row.summary}
                  query={query}
                  transport={environmentServers[row.name]!.transport.type}
                  badges={
                    row.overridden ? (
                      <Badge variant="info" size="sm">
                        {gt({ context: "MCP server switched for this project" })`This project`}
                      </Badge>
                    ) : null
                  }
                  control={
                    <>
                      {row.overridden ? (
                        <SettingResetButton
                          ariaLabel={gt`Follow the environment for ${{ name: row.name }}`}
                          tooltip={gt`Reset to inherited value`}
                          disabled={saving || !allows(removePatch)}
                          onClick={() => save(removePatch)}
                        />
                      ) : null}
                      <Switch
                        checked={row.enabled}
                        disabled={saving || !allows(switchPatch)}
                        onCheckedChange={() => save(switchPatch)}
                        aria-label={gt`Enable MCP server ${{ name: row.name }} in this project`}
                      />
                    </>
                  }
                />
              );
            }
            const switchPatch = patchFor(
              withProjectMcpServer(overrides, row.name, {
                ...row.config,
                enabled: !row.config.enabled,
              }),
            );
            return (
              <McpServerRow
                key={row.name}
                name={row.name}
                summary={row.summary}
                query={query}
                transport={row.config.transport.type}
                badges={
                  <Badge variant="secondary" size="sm">
                    {row.replacesEnvironment
                      ? gt`Replaces environment server`
                      : gt({ context: "MCP server scope badge" })`project`}
                  </Badge>
                }
                control={
                  <>
                    <Switch
                      checked={row.config.enabled}
                      disabled={saving || !allows(switchPatch)}
                      onCheckedChange={() => save(switchPatch)}
                      aria-label={gt`Enable MCP server ${{ name: row.name }} in this project`}
                    />
                    {canDefine ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => setEditing({ mode: "edit", name: row.name })}
                        aria-label={gt`Edit ${{ name: row.name }}`}
                      >
                        <T>Edit</T>
                      </Button>
                    ) : null}
                    {allows(removePatch) ? (
                      <RemoveMcpServerButton
                        name={row.name}
                        disabled={saving}
                        onConfirm={() => save(removePatch)}
                      />
                    ) : null}
                  </>
                }
              />
            );
          })
        )}
      </SettingsGroup>
      <SettingsGroup>
        <h3 className="px-3 pt-3 pb-1 text-sm font-semibold text-foreground sm:px-4">
          <T>From provider config</T>
        </h3>
        <NativeMcpServerGroups
          {...nativeMcpProviderGroups(
            inventory.data,
            filter === null ? enabledIds : [filter],
            PROJECT_SCOPES,
          )}
          entries={entries}
          query={query}
          error={inventory.error}
          loading={inventory.data === null && inventory.error === null}
          projectScoped
        />
      </SettingsGroup>
      {editing !== null &&
      canDefine &&
      (editing.mode === "add" || editingRow?.kind === "project") ? (
        <McpServerEditorDialog
          {...(editingRow?.kind === "project"
            ? { existing: { name: editingRow.name, config: editingRow.config } }
            : {})}
          takenNames={projectOwnNames}
          description={
            <T>
              Only threads in this project get it. A server named like one from Settings → Tools
              replaces it here.
            </T>
          }
          saving={saving}
          onSave={({ name, config, previousName }) =>
            save(
              patchFor(withProjectMcpServer(overrides, name, config, previousName ?? undefined)),
              () => setEditing(null),
            )
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}

/** One MCP server: its name, transport and command line or URL, then whatever `control` holds. */
function McpServerRow(props: {
  name: string;
  summary: string;
  /** A search whose words the name and command line or URL highlight. */
  query?: string;
  transport: NativeMcpServer["transport"];
  badges?: ReactNode;
  detail?: ReactNode;
  control?: ReactNode;
}) {
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 font-mono text-sm font-medium wrap-anywhere text-foreground">
              <HighlightedText text={props.name} query={props.query ?? ""} />
            </span>
            <Badge variant="outline" size="sm">
              {props.transport}
            </Badge>
            {props.badges}
          </div>
          <p className="font-mono text-xs wrap-anywhere text-muted-foreground">
            <HighlightedText text={props.summary} query={props.query ?? ""} />
          </p>
          {props.detail}
        </div>
        {props.control ? (
          <div className="flex shrink-0 items-center gap-1 self-end sm:self-center">
            {props.control}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Each provider's own servers, read-only, under the provider's name. */
function NativeMcpServerGroups(props: {
  groups: ReadonlyArray<NativeMcpProviderGroup>;
  /** Providers whose config T3 can't read, named on one line after the rest. */
  unreadable: ReadonlyArray<ProviderInstanceId>;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  error: string | null;
  loading: boolean;
  /** Lists project and local servers, so an empty list says the project has none. */
  projectScoped: boolean;
  /** A search: providers with no matching server drop out. */
  query: string;
}) {
  const gt = useGT();
  if (props.error !== null) {
    return (
      <EmptyRow className="text-destructive-foreground">
        <T>
          Could not read the providers' MCP config: <Var>{props.error}</Var>
        </T>
      </EmptyRow>
    );
  }
  if (props.loading) {
    return (
      <EmptyRow>
        <T>Reading provider config…</T>
      </EmptyRow>
    );
  }
  if (props.groups.length === 0 && props.unreadable.length === 0) {
    return (
      <EmptyRow>
        <T>No providers on this environment.</T>
      </EmptyRow>
    );
  }
  const providerName = (instanceId: ProviderInstanceId) =>
    props.entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;
  const searching = props.query.trim() !== "";
  const groups = props.groups.flatMap(({ provider, servers }) => {
    const matched = searchSettingsItems(servers, props.query, (server) => [
      server.name,
      server.summary,
    ]);
    if (searching && matched.length === 0) return [];
    const entry = props.entries.find((candidate) => candidate.instanceId === provider.instanceId);
    const name = entry?.displayName ?? provider.instanceId;
    return [
      <NativeMcpProviderGroup key={provider.instanceId} entry={entry} name={name}>
        {provider.error !== undefined ? (
          <EmptyRow className="text-destructive-foreground">{provider.error}</EmptyRow>
        ) : null}
        {matched.length === 0 ? (
          <EmptyRow>
            {props.projectScoped ? (
              <T>
                No project MCP servers in <Var>{name}</Var>'s config.
              </T>
            ) : (
              <T>
                No MCP servers in <Var>{name}</Var>'s config.
              </T>
            )}
          </EmptyRow>
        ) : (
          matched.map((server) => (
            <McpServerRow
              key={`${server.scope}:${server.source}:${server.name}`}
              name={server.name}
              summary={server.summary}
              query={props.query}
              transport={server.transport}
              badges={
                <>
                  {server.scope !== "user" ? (
                    <Badge variant="secondary" size="sm">
                      {server.scope === "project"
                        ? gt({ context: "MCP server scope badge" })`project`
                        : gt({ context: "MCP server scope badge" })`local`}
                    </Badge>
                  ) : null}
                  {server.enabled ? null : (
                    <Badge variant="warning" size="sm">
                      {gt({ context: "MCP server disabled in provider config" })`Off`}
                    </Badge>
                  )}
                </>
              }
              detail={
                <p className="font-mono text-2xs wrap-anywhere text-muted-foreground/70">
                  {server.source}
                </p>
              }
            />
          ))
        )}
      </NativeMcpProviderGroup>,
    ];
  });
  return (
    <>
      {searching && groups.length === 0 ? (
        <EmptyRow>
          <T>No servers match.</T>
        </EmptyRow>
      ) : null}
      {groups}
      {props.unreadable.length > 0 ? (
        <EmptyRow className="pt-3">
          <T>
            T3 Code can't read MCP config for{" "}
            <Var>{props.unreadable.map(providerName).join(", ")}</Var>.
          </T>
        </EmptyRow>
      ) : null}
    </>
  );
}

/** One provider's servers under its name, which folds them away. */
function NativeMcpProviderGroup(props: {
  entry: ProviderInstanceEntry | undefined;
  name: string;
  children: ReactNode;
}) {
  const { entry } = props;
  const [open, setOpen] = useState(true);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <h3 className="px-3 pt-3 pb-1 sm:px-4">
        <CollapsibleTrigger className="flex min-h-7 min-w-0 items-center gap-2 rounded-md text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          {entry ? (
            <ProviderInstanceIcon
              driverKind={entry.driverKind}
              displayName={entry.displayName}
              accentColor={entry.accentColor}
              acpRegistryIconUrl={entry.acpRegistryIconUrl}
              badgeContent="none"
              size="compact"
            />
          ) : null}
          <span className="truncate">{props.name}</span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel>{props.children}</CollapsiblePanel>
    </Collapsible>
  );
}

function RemoveMcpServerButton(props: { name: string; disabled?: boolean; onConfirm: () => void }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        aria-label={gt`Remove ${{ name: props.name }}`}
      >
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{props.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>New sessions stop getting its tools. Its stored secrets are deleted.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                props.onConfirm();
              }}
            >
              <T>Remove server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
