import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type McpServerProjectOverrides,
  type ProjectId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { McpServerEditorDialog } from "./McpServerEditorDialog";
import {
  McpServerRow,
  NativeMcpServerGroups,
  RemoveMcpServerButton,
  useMcpSettingsSave,
} from "./McpSettings";
import {
  nativeMcpProviderGroups,
  projectMcpServerRows,
  projectMcpServerSavePatch,
  projectMcpSettingsPatch,
  withInheritedMcpServerSwitch,
  withProjectMcpServer,
} from "./mcpSettings.logic";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { normalizeProviderFilter } from "./skillsSettings.logic";
import { SettingResetButton } from "./settingsLayout";
import { SettingsGroup } from "./SettingsGroup";
import { EmptyRow } from "./SkillsSettings";

const PROJECT_SCOPES = ["project", "local"] as const;

/** T3 Code's servers as this project gets them, plus the providers' own project servers. */
export function ProjectMcpSection(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workspaceRoot: string;
}) {
  const { environmentId, projectId } = props;
  const gt = useGT();
  const [selectedFilter, setFilter] = useState<ProviderInstanceId | null>(null);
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
  const entries = deriveProviderInstanceEntries(providers ?? []);
  const filter = normalizeProviderFilter(
    selectedFilter,
    entries.map((entry) => entry.instanceId),
  );
  const inventory = useEnvironmentQuery(
    serverEnvironment.toolsInventory({ environmentId, input: { projectId } }),
  );
  const [editing, setEditing] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly name: string }
  >(null);
  const overrides = projectEntry?.mcpServers;
  const rows = projectMcpServerRows(environmentServers, overrides);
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
    <section className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 sm:px-4">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-base font-semibold text-foreground">{gt("MCP servers")}</h2>
          <p className="text-xs text-muted-foreground">
            <T>
              T3 Code's servers as new threads in this project get them, and servers the project's
              provider config adds.
            </T>
          </p>
        </div>
        <div className="w-full sm:w-56">
          <ProviderFilterSelect
            environmentId={environmentId}
            value={filter}
            onChange={setFilter}
            {...(inventory.data
              ? { instanceIds: inventory.data.providers.map((provider) => provider.instanceId) }
              : {})}
          />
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
        {rows.length === 0 ? (
          <EmptyRow>
            <T>
              No servers. Add one here for this project only, or in MCP settings for every project.
            </T>
          </EmptyRow>
        ) : (
          rows.map((row) => {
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
                  transport={environmentServers[row.name]!.transport.type}
                  badges={
                    row.overridden ? (
                      <Badge variant="info" size="sm">
                        {gt("This project", { $context: "MCP server switched for this project" })}
                      </Badge>
                    ) : null
                  }
                  control={
                    <>
                      {row.overridden ? (
                        <SettingResetButton
                          ariaLabel={gt("Follow the environment for {name}", { name: row.name })}
                          tooltip={gt("Reset to inherited value")}
                          disabled={saving || !allows(removePatch)}
                          onClick={() => save(removePatch)}
                        />
                      ) : null}
                      <Switch
                        checked={row.enabled}
                        disabled={saving || !allows(switchPatch)}
                        onCheckedChange={() => save(switchPatch)}
                        aria-label={gt("Enable MCP server {name} in this project", {
                          name: row.name,
                        })}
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
                transport={row.config.transport.type}
                badges={
                  <Badge variant="secondary" size="sm">
                    {row.replacesEnvironment
                      ? gt("Replaces environment server")
                      : gt("project", { $context: "MCP server scope badge" })}
                  </Badge>
                }
                control={
                  <>
                    <Switch
                      checked={row.config.enabled}
                      disabled={saving || !allows(switchPatch)}
                      onCheckedChange={() => save(switchPatch)}
                      aria-label={gt("Enable MCP server {name} in this project", {
                        name: row.name,
                      })}
                    />
                    {canDefine ? (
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
      </SettingsGroup>
      <SettingsGroup>
        <h3 className="px-3 pt-3 pb-1 text-sm font-semibold text-foreground sm:px-4">
          <T>From provider config</T>
        </h3>
        <NativeMcpServerGroups
          {...nativeMcpProviderGroups(inventory.data, filter, PROJECT_SCOPES)}
          entries={entries}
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
              Only threads in this project get it. A server named like one from MCP settings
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
