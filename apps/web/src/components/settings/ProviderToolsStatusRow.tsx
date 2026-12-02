import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, ServerProviderSkill } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";
import { countProviderTools } from "./skillsSettings.logic";

/** A provider card's quick count of its skills and MCP servers, linking to their pages. */
export function ProviderToolsStatusRow(props: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  skills: ReadonlyArray<ServerProviderSkill>;
}) {
  const { environmentId, instanceId } = props;
  const gt = useGT();
  const disabledSkills = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledSkills,
  );
  const mcpServers = useEnvironmentSettings(environmentId, (settings) => settings.mcpServers);
  // One query per environment, shared with the Skills and MCP pages.
  const result = useAtomValue(serverEnvironment.toolsInventory({ environmentId, input: {} }));
  const counts = countProviderTools({
    skills: props.skills,
    disabledSkills,
    mcpServers,
    inventory:
      result._tag === "Success"
        ? result.value.providers.find((provider) => provider.instanceId === instanceId)
        : undefined,
  });
  const search = { environmentId, provider: instanceId };
  return (
    <SettingsRow
      title={gt("Skills and MCP servers")}
      description={
        <span className="tabular-nums">
          {counts.skills.on === null
            ? gt("Skills: {available} (… on)", { available: counts.skills.available })
            : gt("Skills: {available} ({on} on)", {
                available: counts.skills.available,
                on: counts.skills.on,
              })}
          {" · "}
          {counts.mcpServers.kind === "known" ? (
            counts.mcpServers.t3Only ? (
              gt("MCP servers: {available} from T3 Code ({on} on)", counts.mcpServers)
            ) : (
              gt("MCP servers: {available} ({on} on)", counts.mcpServers)
            )
          ) : result._tag === "Failure" || counts.mcpServers.error !== undefined ? (
            <SharedTooltipTrigger
              render={<span tabIndex={0} className="underline decoration-dotted" />}
              label={counts.mcpServers.error ?? gt("Could not read MCP servers.")}
            >
              {gt("MCP servers: ?")}
            </SharedTooltipTrigger>
          ) : (
            gt("MCP servers: …")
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
          <Button size="xs" variant="outline" render={<Link to="/settings/mcp" search={search} />}>
            <T>MCP servers</T>
          </Button>
        </div>
      }
    />
  );
}
