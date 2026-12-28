import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { ProjectSettingsOverrides, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { Switch } from "../ui/switch";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { SettingResetButton } from "./settingsLayout";
import {
  ConfigOffLabel,
  EmptyRow,
  MissingScopeNote,
  ProviderSkillsGroup,
  SkillRow,
  ToolsSearchInput,
  useSaveLock,
  useScopeGrants,
  useSkillsInventory,
} from "./SkillsSettings";
import {
  missingSettingsScope,
  normalizeProviderFilter,
  projectSkillOverride,
  projectSkills,
  resolveSkillSwitch,
  searchSettingsItems,
  skillSearchTerms,
  withProjectSkillOverride,
  workspaceSnapshotSkills,
} from "./skillsSettings.logic";

/** The project's own skills per provider, with per-project switches over the environment's. */
export function ProjectSkillsSection(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workspaceRoot: string;
}) {
  const { environmentId, projectId, workspaceRoot } = props;
  const gt = useGT();
  const [filterChoice, setFilter] = useState<ProviderInstanceId | null>(null);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const providerInstances = useEnvironmentSettings(
    environmentId,
    (settings) => settings.providerInstances,
  );
  const projectSettingsOverrides = useEnvironmentSettings(
    environmentId,
    (settings) => settings.projectSettingsOverrides,
  );
  const disabledSkills = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledSkills,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const granted = useScopeGrants(environmentId);
  const lock = useSaveLock(environmentId);
  const inventory = useSkillsInventory(environmentId, projectId);
  const overrides = projectSettingsOverrides[projectId];
  // Disabled instances are not scanned, so they have no project skills to show.
  const entries = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers ?? []),
    { providerInstances, projectSettingsOverrides },
    projectId,
  ).filter((entry) => entry.enabled);
  const filter = normalizeProviderFilter(
    filterChoice,
    entries.map((entry) => entry.instanceId),
  );
  const visible =
    filter === null ? entries : entries.filter((entry) => entry.instanceId === filter);
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const listed = visible.flatMap((entry) => {
    const snapshot = workspaceSnapshotSkills(entry.snapshot, workspaceRoot);
    if (snapshot === null) return [];
    const skills = projectSkills(snapshot, workspaceRoot);
    const matches = searchSettingsItems(skills, query, skillSearchTerms);
    return searching && matches.length === 0 ? [] : [{ entry, skills, matches }];
  });
  const unlisted = visible.filter(
    (entry) => workspaceSnapshotSkills(entry.snapshot, workspaceRoot) === null,
  );

  // The server replaces the project's whole entry, so every switch resends it.
  const overridePatch = (name: string, on: boolean | null, environmentOn: boolean) =>
    ({
      projectSettingsOverrides: {
        [projectId]: withProjectSkillOverride(overrides, name, on, environmentOn),
      },
    }) satisfies ServerSettingsPatch;
  const missingScope = missingSettingsScope(
    { projectSettingsOverrides: { [projectId]: overrides ?? null } },
    granted,
  );

  return (
    <section id="project-skills" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 sm:px-4">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-base font-semibold text-foreground">{gt`Skills`}</h2>
          <p className="text-xs text-muted-foreground">
            <T>Skills in this project. A switch here applies to this project only.</T>
          </p>
        </div>
        <div className="w-full sm:w-56">
          <ProviderFilterSelect
            environmentId={environmentId}
            value={filter}
            onChange={setFilter}
            instanceIds={entries.map((entry) => entry.instanceId)}
          />
        </div>
        <div className="basis-full">
          <ToolsSearchInput value={query} onChange={setQuery} label={gt`Search skills`} />
        </div>
      </div>
      {missingScope !== null && listed.length > 0 ? (
        <MissingScopeNote scope={missingScope} />
      ) : null}
      {providers === null ? (
        <EmptyRow>
          <T>Loading providers…</T>
        </EmptyRow>
      ) : visible.length === 0 ? (
        <EmptyRow>
          <T>No enabled providers on this environment.</T>
        </EmptyRow>
      ) : (
        <>
          {searching && listed.length === 0 ? (
            <EmptyRow>
              <T>
                No skills match <Var>{query.trim()}</Var>.
              </T>
            </EmptyRow>
          ) : null}
          {listed.map(({ entry, skills, matches }) => {
            const applies = inventory.appliesDisabledSkills(entry.instanceId);
            return (
              <ProjectProviderSkills
                key={entry.instanceId}
                environmentId={environmentId}
                workspaceRoot={workspaceRoot}
                entry={entry}
                skills={skills}
                matches={matches}
                query={query}
                applies={applies}
                disabledSkills={disabledSkills}
                overrides={overrides}
                isLocked={(name, on, environmentOn) =>
                  lock.saving ||
                  applies === undefined ||
                  missingSettingsScope(overridePatch(name, on, environmentOn), granted) !== null
                }
                onSwitch={(name, on, environmentOn) =>
                  lock.run((options) =>
                    updateSettings(overridePatch(name, on, environmentOn), options),
                  )
                }
              />
            );
          })}
          <UnlistedProviders
            environmentId={environmentId}
            workspaceRoot={workspaceRoot}
            pending={unlisted}
            scanning={[]}
            idle={[]}
          />
        </>
      )}
    </section>
  );
}

/** `on: null` resets the skill to the environment's setting. */
type SkillSwitchHandler<Result> = (
  name: string,
  on: boolean | null,
  environmentOn: boolean,
) => Result;

function ProjectProviderSkills(props: {
  environmentId: EnvironmentId;
  workspaceRoot: string;
  entry: ProviderInstanceEntry;
  skills: ReadonlyArray<ServerProviderSkill>;
  /** The skills a search matches, best first; all of them without one. */
  matches: ReadonlyArray<ServerProviderSkill>;
  query: string;
  applies: boolean | undefined;
  disabledSkills: ReadonlyArray<string>;
  overrides: ProjectSettingsOverrides | undefined;
  isLocked: SkillSwitchHandler<boolean>;
  onSwitch: SkillSwitchHandler<void>;
}) {
  const { entry, skills, applies } = props;
  const gt = useGT();
  // Keeps the snapshot current; the refresh atom skips the scan while it is.
  useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.workspaceRoot,
    instanceId: entry.instanceId,
  });

  return (
    <ProviderSkillsGroup entry={entry} count={skills.length}>
      {skills.length === 0 ? (
        <EmptyRow>
          <T>No project skills found.</T>
        </EmptyRow>
      ) : (
        <>
          {applies === false ? (
            <EmptyRow>
              <T>
                <Var>{entry.displayName}</Var> can't hide skills, so they all stay available to it.
              </T>
            </EmptyRow>
          ) : null}
          {props.matches.map((skill) => {
            const state = resolveSkillSwitch(skill, props.disabledSkills, applies ?? true);
            if (state.kind !== "switch") {
              return (
                <SkillRow
                  key={skill.path}
                  skill={skill}
                  query={props.query}
                  control={
                    state.kind === "config-off" ? (
                      <ConfigOffLabel provider={entry.displayName} />
                    ) : null
                  }
                />
              );
            }
            const override = projectSkillOverride(props.overrides, skill.name);
            const on = override === undefined ? state.on : !override;
            return (
              <SkillRow
                key={skill.path}
                skill={skill}
                query={props.query}
                status={
                  <span className="text-2xs text-muted-foreground">
                    {override === undefined
                      ? gt({ context: "setting source" })`Inherited`
                      : gt`Project override`}
                  </span>
                }
                control={
                  <>
                    {override !== undefined ? (
                      <SettingResetButton
                        ariaLabel={gt`Reset ${{ name: skill.name }} to the environment setting`}
                        tooltip={gt`Reset to the environment setting`}
                        disabled={props.isLocked(skill.name, null, state.on)}
                        onClick={() => props.onSwitch(skill.name, null, state.on)}
                      />
                    ) : null}
                    <Switch
                      checked={on}
                      disabled={props.isLocked(skill.name, !on, state.on)}
                      onCheckedChange={(checked) =>
                        props.onSwitch(skill.name, Boolean(checked), state.on)
                      }
                      aria-label={gt`Enable skill ${{ name: skill.name }} in this project`}
                    />
                  </>
                }
              />
            );
          })}
        </>
      )}
    </ProviderSkillsGroup>
  );
}

/**
 * Scans the project with each provider that has no snapshot for it yet, one
 * hook per nested level, then summarizes the ones that never produced one.
 */
function UnlistedProviders(props: {
  environmentId: EnvironmentId;
  workspaceRoot: string;
  pending: ReadonlyArray<ProviderInstanceEntry>;
  scanning: ReadonlyArray<ProviderInstanceEntry>;
  idle: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const [next, ...rest] = props.pending;
  if (next !== undefined) {
    return <UnlistedProviderScan key={next.instanceId} {...props} next={next} rest={rest} />;
  }
  const names = (entries: ReadonlyArray<ProviderInstanceEntry>) =>
    entries.map((entry) => entry.displayName).join(", ");
  return (
    <>
      {props.scanning.length > 0 ? (
        <EmptyRow>
          <T>
            Scanning this project with <Var>{names(props.scanning)}</Var>…
          </T>
        </EmptyRow>
      ) : null}
      {props.idle.length > 0 ? (
        <EmptyRow className="text-muted-foreground/70">
          <T>
            Can't list project skills for <Var>{names(props.idle)}</Var>.
          </T>
        </EmptyRow>
      ) : null}
    </>
  );
}

function UnlistedProviderScan(
  props: Parameters<typeof UnlistedProviders>[0] & {
    next: ProviderInstanceEntry;
    rest: ReadonlyArray<ProviderInstanceEntry>;
  },
) {
  const { scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.workspaceRoot,
    instanceId: props.next.instanceId,
  });
  return (
    <UnlistedProviders
      environmentId={props.environmentId}
      workspaceRoot={props.workspaceRoot}
      pending={props.rest}
      scanning={scanning ? [...props.scanning, props.next] : props.scanning}
      idle={scanning ? props.idle : [...props.idle, props.next]}
    />
  );
}
