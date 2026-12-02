import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type NativeMcpServer,
  type ProviderInstanceId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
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
  t3McpServerReach,
  t3McpServerRows,
  type NativeMcpProviderGroup,
} from "./mcpSettings.logic";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { EmptyRow, HighlightedText, ToolsSearchInput, useSaveLock } from "./SkillsSettings";
import { normalizeProviderFilter, searchSettingsItems } from "./skillsSettings.logic";

const USER_SCOPE = ["user"] as const;

/**
 * Saves for one MCP section. Patches resend whole entries computed from the last render, so the
 * section stays locked (`saving`) until a save settles; `allows` asks if a patch would be denied.
 */
export function useMcpSettingsSave(environmentId: EnvironmentId) {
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

/** The environment's T3 Code MCP servers, editable, and each provider's own, read-only. */
export function McpSettings(props: {
  environmentId: EnvironmentId;
  providerFilter: ProviderInstanceId | null;
  onProviderFilterChange: (next: ProviderInstanceId | null) => void;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const setting = useSearchableSetting();
  const servers = useEnvironmentSettings(environmentId, (settings) => settings.mcpServers);
  const { saving, allows, save } = useMcpSettingsSave(environmentId);
  const canAdd = allows({ mcpServers: {} });
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const entries = deriveProviderInstanceEntries(providers ?? []).filter((entry) => entry.enabled);
  const inventory = useEnvironmentQuery(
    serverEnvironment.toolsInventory({ environmentId, input: {} }),
  );
  const enabledIds = entries.map((entry) => entry.instanceId);
  const providerFilter = normalizeProviderFilter(props.providerFilter, enabledIds);
  const shown = providerFilter === null ? enabledIds : [providerFilter];
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly name: string }
  >(null);
  const rows = t3McpServerRows(servers);
  const matchedRows = searchSettingsItems(rows, query, (row) => [row.name, row.summary]);
  const reach = t3McpServerReach(inventory.data, providerFilter, shown);
  const providerName = (instanceId: ProviderInstanceId) =>
    entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;
  const editingConfig = editing?.mode === "edit" ? servers[editing.name] : undefined;

  return (
    <SettingsPageContainer>
      <div className="space-y-3 px-3 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">
            <T>
              MCP servers give agents extra tools. Add servers here to hand them to every provider
              that supports it; servers in a provider's own config are listed below and stay as they
              are.
            </T>
          </p>
          <div className="w-full sm:w-56">
            <ProviderFilterSelect
              environmentId={environmentId}
              value={providerFilter}
              onChange={props.onProviderFilterChange}
            />
          </div>
        </div>
        <ToolsSearchInput value={query} onChange={setQuery} label={gt("Search MCP servers")} />
      </div>
      <SettingsSection
        {...setting("mcp-servers")}
        headerAction={
          canAdd ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => setEditing({ mode: "add" })}
            >
              <PlusIcon aria-hidden />
              <T>Add server</T>
            </Button>
          ) : null
        }
      >
        <EmptyRow>
          {reach.kind === "filtered" ? (
            reach.receives ? (
              <T>
                Every <Var>{providerName(providerFilter!)}</Var> session gets the servers that are
                on.
              </T>
            ) : (
              <T>
                <Var>{providerName(providerFilter!)}</Var> doesn't take T3 Code's servers, so none
                of these reach it.
              </T>
            )
          ) : reach.kind === "all" && reach.skipped.length > 0 ? (
            <T>
              Every session gets the servers that are on, except on{" "}
              <Var>{reach.skipped.map(providerName).join(", ")}</Var>, which can't take them.
            </T>
          ) : (
            <T>Every session of every provider gets the servers that are on.</T>
          )}
        </EmptyRow>
        {matchedRows.length === 0 ? (
          <EmptyRow>
            {rows.length === 0 ? <T>No servers yet.</T> : <T>No servers match.</T>}
          </EmptyRow>
        ) : (
          matchedRows.map((row) => {
            const switchPatch = {
              mcpServers: { [row.name]: { ...row.config, enabled: !row.config.enabled } },
            };
            const canEdit = allows({ mcpServers: { [row.name]: row.config } });
            const removePatch = { mcpServers: { [row.name]: null } };
            return (
              <McpServerRow
                key={row.name}
                name={row.name}
                summary={row.summary}
                query={query}
                transport={row.config.transport.type}
                control={
                  <>
                    <Switch
                      checked={row.config.enabled}
                      disabled={saving || !allows(switchPatch)}
                      onCheckedChange={() => save(switchPatch)}
                      aria-label={gt("Enable MCP server {name}", { name: row.name })}
                    />
                    {canEdit ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => setEditing({ mode: "edit", name: row.name })}
                        aria-label={gt("Edit {name}", { name: row.name })}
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
      </SettingsSection>
      <SettingsSection
        {...setting("mcp-provider-servers")}
        headerAction={
          inventory.error !== null ? (
            <Button size="xs" variant="outline" onClick={inventory.refresh}>
              <T>Retry</T>
            </Button>
          ) : null
        }
      >
        <NativeMcpServerGroups
          {...nativeMcpProviderGroups(inventory.data, shown, USER_SCOPE)}
          entries={entries}
          query={query}
          error={inventory.error}
          loading={inventory.data === null && inventory.error === null}
          projectScoped={false}
        />
      </SettingsSection>
      {editing !== null && canAdd && (editing.mode === "add" || editingConfig !== undefined) ? (
        <McpServerEditorDialog
          {...(editing.mode === "edit" && editingConfig !== undefined
            ? { existing: { name: editing.name, config: editingConfig } }
            : {})}
          takenNames={new Set(Object.keys(servers))}
          description={
            <T>Saved on this environment and handed to every provider that supports it.</T>
          }
          saving={saving}
          onSave={({ name, config, previousName }) =>
            save(
              {
                mcpServers: {
                  ...(previousName !== null && previousName !== name
                    ? { [previousName]: null }
                    : {}),
                  [name]: config,
                },
              },
              () => setEditing(null),
            )
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

/** One MCP server: its name, transport and command line or URL, then whatever `control` holds. */
export function McpServerRow(props: {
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
export function NativeMcpServerGroups(props: {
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
                        ? gt("project", { $context: "MCP server scope badge" })
                        : gt("local", { $context: "MCP server scope badge" })}
                    </Badge>
                  ) : null}
                  {server.enabled ? null : (
                    <Badge variant="warning" size="sm">
                      {gt("Off", { $context: "MCP server disabled in provider config" })}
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

export function RemoveMcpServerButton(props: {
  name: string;
  disabled?: boolean;
  onConfirm: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        aria-label={gt("Remove {name}", { name: props.name })}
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
