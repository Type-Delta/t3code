import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { ProjectSkillsSection } from "../components/settings/ProjectSkillsSection";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { SkillsSettings } from "../components/settings/SkillsSettings";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsSkillsRoute() {
  const target = Route.useSearch();
  const navigate = Route.useNavigate();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to see its skills.", { label: scope.label })
          : gt("Connect an environment to see its skills.")}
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
          {gt("Showing skills for {project}. Choose All projects to manage machine-wide skills.", {
            project: scope.group.displayName,
          })}
        </p>
        {member && members.length > 1 ? (
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            {gt("Changes apply to the checkout at {path}. Choose a checkout to edit another.", {
              path: member.workspaceRoot,
            })}
          </p>
        ) : null}
        {member ? (
          <ProjectSkillsSection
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
    <SkillsSettings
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

export const Route = createFileRoute("/_chat/settings/skills")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.provider === "string" && raw.provider.trim()
      ? { provider: ProviderInstanceId.make(raw.provider) }
      : {}),
  }),
  component: SettingsSkillsRoute,
});
