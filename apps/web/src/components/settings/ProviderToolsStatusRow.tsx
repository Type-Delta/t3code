import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";
import { countProviderTools, resolveMachineSkills } from "./skillsSettings.logic";
import { useMachineSkillsScan, useMachineSkillsSource } from "./SkillsSettings";

/** A provider card's quick count of its skills and MCP servers, linking to their pages. */
export function ProviderToolsStatusRow(props: {
  environmentId: EnvironmentId;
  provider: ServerProvider;
}) {
  const { environmentId, provider } = props;
  const { instanceId } = provider;
  const gt = useGT();
  const disabledSkills = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledSkills,
  );
  const mcpServers = useEnvironmentSettings(environmentId, (settings) => settings.mcpServers);
  const disabledAgentMcpServers = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledAgentMcpServers,
  );
  const projectSettingsOverrides = useEnvironmentSettings(
    environmentId,
    (settings) => settings.projectSettingsOverrides,
  );
  // One query per environment, shared with the Skills page and project MCP section.
  const result = useAtomValue(serverEnvironment.toolsInventory({ environmentId, input: {} }));
  const source = useMachineSkillsSource(environmentId)(provider);
  const scanning = useMachineSkillsScan(environmentId, instanceId, source);
  const counts = countProviderTools({
    skills: resolveMachineSkills(provider, source),
    disabledSkills,
    mcpServers,
    disabledAgentMcpServers,
    projectSettingsOverrides,
    inventory:
      result._tag === "Success"
        ? result.value.providers.find((provider) => provider.instanceId === instanceId)
        : undefined,
  });
  const search = { environmentId, provider: instanceId };
  return (
    <SettingsRow
      title={gt`Skills and MCP servers`}
      description={
        <span className="tabular-nums">
          {counts.skills.available === null
            ? scanning
              ? gt`Skills: …`
              : gt`Skills: ?`
            : counts.skills.on === null
              ? gt`Skills: ${{ available: counts.skills.available }} (… on)`
              : gt`Skills: ${{ available: counts.skills.available }} (${{ on: counts.skills.on }} on)`}
          {" · "}
          {counts.mcpServers.kind === "known" ? (
            counts.mcpServers.t3Only ? (
              gt`MCP servers: ${{ available: counts.mcpServers.available }} from T3 Code (${{ on: counts.mcpServers.on }} on)`
            ) : (
              gt`MCP servers: ${{ available: counts.mcpServers.available }} (${{ on: counts.mcpServers.on }} on)`
            )
          ) : result._tag === "Failure" || counts.mcpServers.error !== undefined ? (
            <SharedTooltipTrigger
              render={<span tabIndex={0} className="underline decoration-dotted" />}
              label={counts.mcpServers.error ?? gt`Could not read MCP servers.`}
            >
              {gt`MCP servers: ?`}
            </SharedTooltipTrigger>
          ) : (
            gt`MCP servers: …`
          )}
        </span>
      }
      control={
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/settings/skills" search={search} />}
          >
            <T>Skills</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/settings/tools" search={search} />}
          >
            <T>MCP servers</T>
          </Button>
        </div>
      }
    />
  );
}
