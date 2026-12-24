import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, Var } from "gt-react";
import { findSearchTokenRanges } from "@t3tools/shared/paletteSearch";
import { ChevronRightIcon, SearchIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { textDirection } from "~/textDirection";
import { HighlightedSearchText } from "../ThreadSearchMatch";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { ProviderFilterSelect } from "./ProviderFilterSelect";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  countSkillNameProviders,
  isBuiltInSkill,
  type MachineSkillsSource,
  machineSkillsSource,
  missingSettingsScope,
  normalizeProviderFilter,
  resolveMachineSkills,
  resolveSkillSwitch,
  searchSettingsItems,
  skillSearchTerms,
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
  const find = (instanceId: ProviderInstanceId) =>
    inventory?.providers.find((provider) => provider.instanceId === instanceId);
  return {
    appliesDisabledSkills: (instanceId: ProviderInstanceId) =>
      find(instanceId)?.appliesDisabledSkills,
    scansProjectFolders: (instanceId: ProviderInstanceId) => find(instanceId)?.scansProjectFolders,
    failed: result._tag === "Failure",
  };
}

/** Where each provider's machine skills come from on this environment; see `machineSkillsSource`. */
export function useMachineSkillsSource(environmentId: EnvironmentId) {
  const inventory = useSkillsInventory(environmentId);
  const projectRoots = useProjects()
    .filter((project) => project.environmentId === environmentId)
    .map((project) => project.workspaceRoot);
  return (provider: ServerProvider) =>
    machineSkillsSource(provider, inventory.scansProjectFolders(provider.instanceId), projectRoots);
}

/** Runs the project scan a provider's machine skills come from; true while it is in flight. */
export function useMachineSkillsScan(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  source: MachineSkillsSource,
) {
  return useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: source.kind === "scan" ? source.cwd : null,
    instanceId,
  }).scanning;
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
  const [query, setQuery] = useState("");
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const disabledSkills = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disabledSkills,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const granted = useScopeGrants(environmentId);
  const lock = useSaveLock(environmentId);
  const inventory = useSkillsInventory(environmentId);
  const sourceOf = useMachineSkillsSource(environmentId);
  const entries = deriveProviderInstanceEntries(providers ?? []).filter((entry) => entry.enabled);
  const providerFilter = normalizeProviderFilter(
    props.providerFilter,
    entries.map((entry) => entry.instanceId),
  );
  const listings = entries.map((entry) => {
    const source = sourceOf(entry.snapshot);
    return { entry, source, skills: resolveMachineSkills(entry.snapshot, source) };
  });
  const nameCounts = countSkillNameProviders(
    listings.flatMap(({ skills }) => (skills === null ? [] : [skills])),
  );
  const searching = query.trim() !== "";
  const visible = listings
    .filter(({ entry }) => providerFilter === null || entry.instanceId === providerFilter)
    .map((listing) => ({
      ...listing,
      matches:
        listing.skills === null
          ? null
          : searchSettingsItems(listing.skills, query, skillSearchTerms),
    }))
    .filter(({ matches }) => !searching || (matches !== null && matches.length > 0));

  const setting = useSearchableSetting();
  // Every switch sends only `disabledSkills`, so one check covers the page.
  const missingScope = missingSettingsScope({ disabledSkills }, granted);
  const setSkillOn = (name: string, on: boolean) =>
    lock.run((options) =>
      updateSettings({ disabledSkills: withSkillEnabled(disabledSkills, name, on) }, options),
    );

  return (
    <SettingsPageContainer>
      <div {...setting("skills")} className="space-y-3 px-3 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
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
        <ToolsSearchInput value={query} onChange={setQuery} label={gt`Search skills`} />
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
        <SettingsSection title={gt`Skills`} hideTitle>
          <EmptyRow>
            <T>Loading providers…</T>
          </EmptyRow>
        </SettingsSection>
      ) : visible.length === 0 ? (
        <SettingsSection title={gt`Skills`} hideTitle>
          <EmptyRow>
            {searching ? (
              <T>
                No skills match <Var>{query.trim()}</Var>.
              </T>
            ) : (
              <T>No enabled providers on this environment.</T>
            )}
          </EmptyRow>
        </SettingsSection>
      ) : (
        visible.map(({ entry, source, skills, matches }) => {
          const applies = inventory.appliesDisabledSkills(entry.instanceId);
          const row = (skill: ServerProviderSkill) => {
            // Until the inventory loads, show the setting with its switch locked.
            const state = resolveSkillSwitch(skill, disabledSkills, applies ?? true);
            const shared = (nameCounts.get(skill.name.toLowerCase()) ?? 1) - 1;
            return (
              <SkillRow
                key={skill.path}
                skill={skill}
                query={query}
                note={
                  state.kind === "switch" && shared > 0
                    ? gt`${plural(
                        { count: shared },
                        {
                          one: part`Also switches it for ${{ count: shared }} other provider`,
                          other: part`Also switches it for ${{ count: shared }} other providers`,
                        },
                      )}`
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
                      aria-label={gt`Enable skill ${{ name: skill.name }}`}
                    />
                  ) : null
                }
              />
            );
          };
          const builtIn = matches?.filter(isBuiltInSkill) ?? [];
          return (
            <ProviderSkillsGroup
              key={entry.instanceId}
              entry={entry}
              count={skills?.length ?? null}
            >
              {skills === null || source.kind === "no-project" ? (
                <MachineSkillsStatus environmentId={environmentId} entry={entry} source={source} />
              ) : null}
              {matches !== null && applies === false && matches.length > 0 ? (
                <EmptyRow>
                  <T>
                    <Var>{entry.displayName}</Var> can't hide skills, so they all stay available to
                    it.
                  </T>
                </EmptyRow>
              ) : null}
              {matches !== null && matches.length === 0 && source.kind !== "no-project" ? (
                <EmptyRow>
                  <T>No skills found.</T>
                </EmptyRow>
              ) : null}
              {matches?.filter((skill) => !isBuiltInSkill(skill)).map(row)}
              {builtIn.length > 0 ? (
                <BuiltInSkills count={builtIn.length} searching={searching}>
                  {builtIn.map(row)}
                </BuiltInSkills>
              ) : null}
            </ProviderSkillsGroup>
          );
        })
      )}
    </SettingsPageContainer>
  );
}

/** The skills a provider ships with, folded away unless a search matches them or the user opens it. */
function BuiltInSkills(props: { count: number; searching: boolean; children: ReactNode }) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? props.searching;
  return (
    <Collapsible open={open} onOpenChange={setChoice}>
      <CollapsibleTrigger className="flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-left text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4">
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <T>Built-in skills</T>
        <span className="tabular-nums text-muted-foreground/70">{props.count}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="border-t border-border/50 *:not-first:border-t *:not-first:border-border/50">
          {props.children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** Narrows a Skills or MCP list by name and description; Escape clears it. */
export function ToolsSearchInput(props: {
  value: string;
  onChange: (next: string) => void;
  label: string;
}) {
  return (
    <InputGroup className="**:[input]:h-9 sm:**:[input]:h-8">
      <InputGroupAddon>
        <SearchIcon aria-hidden className="size-3.5" />
      </InputGroupAddon>
      <InputGroupInput
        type="text"
        role="searchbox"
        enterKeyHint="search"
        value={props.value}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || props.value === "") return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          // Clearing the search must not also close the settings dialog.
          event.preventDefault();
          event.stopPropagation();
          props.onChange("");
        }}
        placeholder={props.label}
        aria-label={props.label}
        size="sm"
      />
    </InputGroup>
  );
}

/** `text` with the words of a settings search tinted, so they show on names that are already bold. */
export function HighlightedText(props: { text: string; query: string }) {
  return (
    <HighlightedSearchText
      markClassName="rounded-xs bg-primary/15 text-foreground"
      text={props.text}
      direction={textDirection(props.text)}
      ranges={props.query.trim() === "" ? [] : findSearchTokenRanges(props.text, props.query)}
    />
  );
}

/** Why a provider's machine skills aren't listed yet: a project scan in flight, failed, or impossible. */
function MachineSkillsStatus(props: {
  environmentId: EnvironmentId;
  entry: ProviderInstanceEntry;
  source: MachineSkillsSource;
}) {
  const { entry, source } = props;
  const scanning = useMachineSkillsScan(props.environmentId, entry.instanceId, source);
  return (
    <EmptyRow>
      {source.kind === "no-project" ? (
        <T>
          <Var>{entry.displayName}</Var> lists skills per project. Add a project to see them here.
        </T>
      ) : scanning && source.kind === "scan" ? (
        <T>
          Listing <Var>{entry.displayName}</Var> skills from <Var>{source.cwd}</Var>…
        </T>
      ) : (
        <T>
          Can't list skills for <Var>{entry.displayName}</Var>.
        </T>
      )}
    </EmptyRow>
  );
}

/** One provider's skills under its name, which folds them away. */
export function ProviderSkillsGroup(props: {
  entry: ProviderInstanceEntry;
  count: number | null;
  children: ReactNode;
}) {
  const gt = useGT();
  const { entry } = props;
  const [open, setOpen] = useState(true);
  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<section className="space-y-2.5" />}>
      <div className="flex min-h-7 items-center justify-between gap-4 px-3 sm:px-4">
        <h2 className="min-w-0">
          <CollapsibleTrigger className="flex min-h-7 min-w-0 items-center gap-2 rounded-md text-base font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ProviderInstanceIcon
              driverKind={entry.driverKind}
              displayName={entry.displayName}
              accentColor={entry.accentColor}
              acpRegistryIconUrl={entry.acpRegistryIconUrl}
              badgeContent="none"
            />
            <span className="truncate">{entry.displayName}</span>
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          </CollapsibleTrigger>
        </h2>
        {props.count === null ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`${plural(
              { count: props.count },
              {
                one: part`${{ count: props.count }} skill`,
                other: part`${{ count: props.count }} skills`,
              },
            )}`}
          </span>
        )}
      </div>
      <CollapsiblePanel>
        <SettingsGroup>{props.children}</SettingsGroup>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function SkillRow(props: {
  skill: ServerProviderSkill;
  /** A search whose words the name and description highlight. */
  query?: string;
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
              <HighlightedText text={skill.displayName ?? skill.name} query={props.query ?? ""} />
            </span>
            {skill.scope ? (
              <Badge variant="outline" size="sm">
                {skill.scope}
              </Badge>
            ) : null}
            {props.status}
          </div>
          {description ? (
            <p className="line-clamp-2 text-xs text-muted-foreground">
              <HighlightedText text={description} query={props.query ?? ""} />
            </p>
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
