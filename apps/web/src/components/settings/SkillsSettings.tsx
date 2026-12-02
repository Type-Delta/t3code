import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  countSkillNameProviders,
  machineSkills,
  missingSettingsScope,
  normalizeProviderFilter,
  resolveSkillSwitch,
  withSkillEnabled,
} from "./skillsSettings.logic";

/** Whether each provider applies `disabledSkills`, from the environment's shared tools inventory. */
export function useSkillsInventory(environmentId: EnvironmentId, projectId?: ProjectId) {
  const result = useAtomValue(
    serverEnvironment.toolsInventory({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
  );
  const inventory = result._tag === "Success" ? result.value : null;
  return {
    appliesDisabledSkills: (instanceId: ProviderInstanceId) =>
      inventory?.providers.find((provider) => provider.instanceId === instanceId)
        ?.appliesDisabledSkills,
    failed: result._tag === "Failure",
  };
}

/** Whether this connection holds each scope on the environment, for gating a control by its patch. */
export function useScopeGrants(environmentId: EnvironmentId) {
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  return (scope: AuthEnvironmentScope) => sessionHasScope(session, scope);
}

/** Locks a page's switches while one save is in flight, so the next patch reads the saved state. */
// One lock per environment: project skill and MCP sections rewrite the same whole override entry.
const settingsSaveLockAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`settings-save-lock:${environmentId}`)),
);

export function useSaveLock(environmentId: EnvironmentId) {
  const [saving, setSaving] = useAtom(settingsSaveLockAtom(environmentId));
  const unlock = () => setSaving(false);
  return {
    saving,
    run: (save: (options: { onSaved: () => void; onFailed: () => void }) => void) => {
      setSaving(true);
      save({ onSaved: unlock, onFailed: unlock });
    },
  };
}

export function MissingScopeNote(props: { scope: AuthEnvironmentScope }) {
  return (
    <p className="px-3 text-xs text-muted-foreground sm:px-4">
      {props.scope === AuthProvidersManageScope ? (
        <T>
          Switches are locked: saving resends this project's own MCP servers, which needs permission
          to manage providers.
        </T>
      ) : props.scope === AuthOrchestrationOperateScope ? (
        <T>
          Switches are locked: saving resends this project's scripts, which needs permission to run
          commands.
        </T>
      ) : (
        <T>Switches are locked: this connection can't change settings here.</T>
      )}
    </p>
  );
}

export function SkillsSettings(props: {
  environmentId: EnvironmentId;
  providerFilter: ProviderInstanceId | null;
  onProviderFilterChange: (next: ProviderInstanceId | null) => void;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const disabledSkills = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledSkills,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const granted = useScopeGrants(environmentId);
  const lock = useSaveLock(environmentId);
  const inventory = useSkillsInventory(environmentId);
  const entries = deriveProviderInstanceEntries(providers ?? []);
  const providerFilter = normalizeProviderFilter(
    props.providerFilter,
    entries.map((entry) => entry.instanceId),
  );
  const skillsByInstance = new Map(
    entries.map((entry) => [entry.instanceId, machineSkills(entry.snapshot.skills)] as const),
  );
  const nameCounts = countSkillNameProviders([...skillsByInstance.values()]);
  const visible =
    providerFilter === null
      ? entries
      : entries.filter((entry) => entry.instanceId === providerFilter);

  const setting = useSearchableSetting();
  // Every switch sends only `disabledSkills`, so one check covers the page.
  const missingScope = missingSettingsScope({ disabledSkills }, granted);
  const setSkillOn = (name: string, on: boolean) =>
    lock.run((options) =>
      updateSettings({ disabledSkills: withSkillEnabled(disabledSkills, name, on) }, options),
    );

  return (
    <SettingsPageContainer>
      <div
        {...setting("skills")}
        className="flex flex-wrap items-center justify-between gap-3 px-3 sm:px-4"
      >
        <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">
          <T>
            Skills each provider finds on this machine. Switching one off hides it from every
            provider that has a skill with that name.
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
      {missingScope !== null && providers !== null ? (
        <MissingScopeNote scope={missingScope} />
      ) : null}
      {inventory.failed ? (
        <p className="px-3 text-xs text-destructive-foreground sm:px-4">
          <T>
            Could not read which providers can hide skills. Switches stay locked until it loads.
          </T>
        </p>
      ) : null}
      {providers === null ? (
        <SettingsSection title={gt("Skills")} hideTitle>
          <EmptyRow>
            <T>Loading providers…</T>
          </EmptyRow>
        </SettingsSection>
      ) : visible.length === 0 ? (
        <SettingsSection title={gt("Skills")} hideTitle>
          <EmptyRow>
            <T>No providers on this environment.</T>
          </EmptyRow>
        </SettingsSection>
      ) : (
        visible.map((entry) => {
          const skills = skillsByInstance.get(entry.instanceId) ?? [];
          const applies = inventory.appliesDisabledSkills(entry.instanceId);
          return (
            <ProviderSkillsGroup key={entry.instanceId} entry={entry} count={skills.length}>
              {applies === false && skills.length > 0 ? (
                <EmptyRow>
                  <T>
                    <Var>{entry.displayName}</Var> can't hide skills, so they all stay available to
                    it.
                  </T>
                </EmptyRow>
              ) : null}
              {skills.length === 0 ? (
                <EmptyRow>
                  <T>No skills found.</T>
                </EmptyRow>
              ) : (
                skills.map((skill) => {
                  // Until the inventory loads, show the setting with its switch locked.
                  const state = resolveSkillSwitch(skill, disabledSkills, applies ?? true);
                  const shared = (nameCounts.get(skill.name.toLowerCase()) ?? 1) - 1;
                  return (
                    <SkillRow
                      key={skill.path}
                      skill={skill}
                      note={
                        state.kind === "switch" && shared > 0
                          ? gt(
                              "{count, plural, one {Also switches it for {count} other provider} other {Also switches it for {count} other providers}}",
                              { count: shared },
                            )
                          : null
                      }
                      control={
                        state.kind === "config-off" ? (
                          <ConfigOffLabel provider={entry.displayName} />
                        ) : state.kind === "switch" ? (
                          <Switch
                            checked={state.on}
                            disabled={missingScope !== null || lock.saving || applies === undefined}
                            onCheckedChange={(checked) => setSkillOn(skill.name, Boolean(checked))}
                            aria-label={gt("Enable skill {name}", { name: skill.name })}
                          />
                        ) : null
                      }
                    />
                  );
                })
              )}
            </ProviderSkillsGroup>
          );
        })
      )}
    </SettingsPageContainer>
  );
}

export function ProviderSkillsGroup(props: {
  entry: ProviderInstanceEntry;
  count: number | null;
  children: ReactNode;
}) {
  const gt = useGT();
  const { entry } = props;
  return (
    <SettingsSection
      title={entry.displayName}
      icon={
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          badgeContent="none"
        />
      }
      headerAction={
        props.count === null ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt("{count, plural, one {{count} skill} other {{count} skills}}", {
              count: props.count,
            })}
          </span>
        )
      }
    >
      {props.children}
    </SettingsSection>
  );
}

export function SkillRow(props: {
  skill: ServerProviderSkill;
  note?: ReactNode;
  status?: ReactNode;
  control: ReactNode;
}) {
  const { skill } = props;
  const description = skill.shortDescription ?? skill.description;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 text-sm font-medium wrap-anywhere text-foreground">
              {skill.displayName ?? skill.name}
            </span>
            {skill.scope ? (
              <Badge variant="outline" size="sm">
                {skill.scope}
              </Badge>
            ) : null}
            {props.status}
          </div>
          {description ? (
            <p className="line-clamp-2 text-xs text-muted-foreground">{description}</p>
          ) : null}
          <SharedTooltipTrigger
            render={<p className="truncate font-mono text-2xs text-muted-foreground/70" />}
            label={<span className="break-all">{skill.path}</span>}
          >
            {skill.path}
          </SharedTooltipTrigger>
          {props.note ? <p className="text-xs text-muted-foreground">{props.note}</p> : null}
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

export function ConfigOffLabel(props: { provider: string }) {
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Off in <Var>{props.provider}</Var> config
      </T>
    </span>
  );
}

export function EmptyRow(props: { children: ReactNode; className?: string }) {
  return (
    <p className={cn("px-3 py-2.5 text-xs text-muted-foreground sm:px-4", props.className)}>
      {props.children}
    </p>
  );
}
