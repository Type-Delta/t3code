import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";

import { ProjectMcpSection } from "../components/settings/ProjectMcpSection";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { ToolsSettingsPanel } from "../components/settings/ToolsSettingsPanel";

function SettingsToolsRoute() {
  const target = Route.useSearch();
  const navigate = Route.useNavigate();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (scope.kind === "project" || scope.kind === "checkout") {
    if (!environment) {
      return (
        <p className="p-8 text-sm text-muted-foreground">
          {gt`Connect an environment to see its MCP servers.`}
        </p>
      );
    }
    const members = scope.members.filter(
      (candidate) => candidate.environmentId === environment.environmentId,
    );
    const member = members[0];
    return (
      <SettingsPageContainer>
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {gt`Showing MCP servers for ${{ project: scope.group.displayName }}. Choose All projects to manage machine-wide MCP servers.`}
        </p>
        {member && members.length > 1 ? (
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            {gt`Changes apply to the checkout at ${{ path: member.workspaceRoot }}. Choose a checkout to edit another.`}
          </p>
        ) : null}
        {member ? (
          <ProjectMcpSection
            key={`${member.environmentId}:${member.id}`}
            environmentId={member.environmentId}
            projectId={member.id}
            workspaceRoot={member.workspaceRoot}
            providerFilter={target.provider ?? null}
            onProviderFilterChange={(provider) =>
              void navigate({
                search: ({ provider: _previous, ...rest }) =>
                  provider ? { ...rest, provider } : rest,
                replace: true,
                resetScroll: false,
              })
            }
          />
        ) : null}
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsSettingsPanel
      providerFilter={target.provider ?? null}
      onProviderFilterChange={(provider) =>
        void navigate({
          search: ({ provider: _previous, ...rest }) => (provider ? { ...rest, provider } : rest),
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/settings/tools")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.provider === "string" && raw.provider.trim()
      ? { provider: ProviderInstanceId.make(raw.provider) }
      : {}),
  }),
  component: SettingsToolsRoute,
});
