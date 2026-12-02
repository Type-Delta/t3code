import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { McpSettings } from "../components/settings/McpSettings";
import { ProjectMcpSection } from "../components/settings/ProjectMcpSection";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

function SettingsMcpRoute() {
  const target = Route.useSearch();
  const navigate = Route.useNavigate();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to see its MCP servers.", { label: scope.label })
          : gt("Connect an environment to see its MCP servers.")}
      </p>
    );
  }
  if (scope.kind === "project" || scope.kind === "checkout") {
    const members = scope.members.filter(
      (candidate) => candidate.environmentId === environment.environmentId,
    );
    const member = members[0];
    return (
      <SettingsPageContainer>
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          <T>
            Showing servers for <Var>{scope.group.displayName}</Var>. Choose All projects to manage
            machine-wide servers.
          </T>
        </p>
        {member && members.length > 1 ? (
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            <T>
              Changes apply to the checkout at <Var>{member.workspaceRoot}</Var>. Choose a checkout
              to edit another.
            </T>
          </p>
        ) : null}
        {member ? (
          <ProjectMcpSection
            key={`${member.environmentId}:${member.id}`}
            environmentId={member.environmentId}
            projectId={member.id}
            workspaceRoot={member.workspaceRoot}
          />
        ) : null}
      </SettingsPageContainer>
    );
  }
  return (
    <McpSettings
      key={environment.environmentId}
      environmentId={environment.environmentId}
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

export const Route = createFileRoute("/_chat/settings/mcp")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.provider === "string" && raw.provider.trim()
      ? { provider: ProviderInstanceId.make(raw.provider) }
      : {}),
  }),
  component: SettingsMcpRoute,
});
