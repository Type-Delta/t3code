import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchRecency } from "@t3tools/client-runtime/state/thread-search";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { SquarePenIcon } from "lucide-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { use, useId, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { resolveShortcutCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { readPagePanelRef } from "../../state/pagePanel";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { registerCommands } from "../../shortcuts/dispatcher";
import { prepareSplitViewThreadNavigation } from "../../splitViewNavigation";
import { findSplitViewGroupForThread, useSplitViewStore } from "../../splitViewStore";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import {
  buildThreadRouteParams,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectLookups } from "../CommandPaletteLookups";
import { ProjectFavicon } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt, threadShortcutContext } from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  SidebarProviderStack,
  ThreadTopStatusLabel,
  type SidebarProviderEntry,
} from "../sidebar/SidebarThreadRow";
import { draftPreview } from "../sidebar/SidebarDraftBlock";
import { draftPenClassName } from "../sidebar/SidebarThreadRow";
import { CommandFooter, CommandListHeading, CommandOverlayPopup } from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  openSwitcher,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherEvent,
  type SwitcherOpen,
  type SwitcherResult,
} from "./recentThreadSwitcher.logic";
import { recentThreadList } from "./recentThreadVisits.logic";
import {
  readThreadVisits,
  recordThreadVisit,
  setRecentThreadSwitcherOpen,
} from "./recentThreadVisitsStore";

const SHOW_DELAY_MS = 200;
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

interface SwitcherView {
  readonly open: SwitcherOpen;
  // Read once, when the switcher opens.
  readonly now: string;
}

type Dispatch = (event: SwitcherEvent) => void;

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

// Closed popups can stay mounted, so only open ones count.
const MODAL_SELECTOR =
  '[data-slot="dialog-popup"][data-open],[data-slot="media-dialog-popup"][data-open],[data-slot="alert-dialog-popup"][data-open],[data-slot="sheet-popup"][data-open]';

// Window listeners added after the dispatcher's, such as the chat's while the terminal is
// focused, act on handled keys too.
function takeEvent(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function createRecentThreadSwitcher(router: AnyRouter, registry: AtomRegistry.AtomRegistry) {
  let view: SwitcherView | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseKeys: (() => void) | null = null;
  let stop: (() => void) | null = null;
  const listeners = new Set<() => void>();

  /**
   * Persisted, non-archived, non-hidden, non-moved threads (includes subagents opened in main view),
   * then unsent drafts with composer content. A draft is keyed by the thread it becomes and maps to
   * its draft id; a thread maps to null.
   */
  const openableTargets = () => {
    const active = registry
      .get(environmentThreadShells.visibleThreadShellsAtom)
      .filter((t) => t.archivedAt === null);
    const moved = movedThreadCopyKeys(active);
    const targets = new Map<string, DraftId | null>(
      active
        .filter((t) => !moved.has(threadKey(scopeThreadRef(t.environmentId, t.id))))
        .map((t) => [threadKeyOf(t), null]),
    );
    const drafts = useComposerDraftStore.getState();
    for (const [draftId, session] of Object.entries(drafts.draftThreadsByThreadKey)) {
      const key = threadKeyOf({ environmentId: session.environmentId, id: session.threadId });
      if (
        session.promotedTo == null &&
        !targets.has(key) &&
        composerDraftHasUserContent(drafts.draftsByThreadKey[draftId])
      ) {
        targets.set(key, DraftId.make(draftId));
      }
    }
    return targets;
  };

  const routeThreadRef = () => resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  const readShortcutContext = () =>
    threadShortcutContext(routeThreadRef() ?? readPagePanelRef(router.state.location.pathname));
  // A draft's route stands for the thread it becomes, so its visit carries over once sent.
  const routeViewRef = (location: AnyRouter["latestLocation"]) => {
    const target = resolveThreadRouteTarget(router.matchRoutes(location).at(-1)?.params ?? {});
    if (target?.kind !== "draft") return target?.threadRef ?? null;
    const session = useComposerDraftStore.getState().getDraftSession(target.draftId);
    return session ? scopeThreadRef(session.environmentId, session.threadId) : null;
  };

  const navigateTo = (key: string, draftId: DraftId | null) => {
    const ref = parseScopedThreadKey(key);
    if (ref === null) return;
    const replace = prepareSplitViewThreadNavigation(ref);
    void (draftId === null
      ? router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
          replace,
        })
      : router.navigate({ to: "/draft/$draftId", params: { draftId }, replace }));
  };

  const apply = (result: SwitcherResult, now = view?.now ?? "") => {
    view = result.state === null ? null : { open: result.state, now };
    setRecentThreadSwitcherOpen(view !== null);
    for (const listener of listeners) listener();
    if (view === null) {
      clearTimeout(showTimer ?? undefined);
      showTimer = null;
      releaseKeys?.();
      releaseKeys = null;
    }
    // A thread archived or deleted, or a draft sent or discarded, while the list was open is not opened.
    if (result.switchTo === null) return;
    const targets = openableTargets();
    const draftId = targets.get(result.switchTo);
    if (draftId !== undefined) navigateTo(result.switchTo, draftId);
  };

  const dispatch: Dispatch = (event) => {
    if (view !== null) apply(updateSwitcher(view.open, event));
  };

  const readList = (backwards: boolean) => {
    // A failed send can give the open draft a new thread id, so count where the window is now.
    recordVisit(router.latestLocation);
    const splitView = useSplitViewStore.getState();
    const targets = openableTargets();
    const { keys, ownCount } = recentThreadList(
      readThreadVisits(),
      targets,
      () =>
        registry.get(environmentThreadShells.liveNavigationThreadShellsAtom).map((thread) => ({
          key: threadKeyOf(thread),
          // Not `threadSearchSubject`: its cache holds one subject per shell, the palette's.
          recentUse: threadRecentUse(threadSearchRecency(thread)),
        })),
      (key) => {
        const group = findSplitViewGroupForThread(splitView, key);
        return group ? `group:${group.id}` : key;
      },
    );
    // The first row is covered unless the window is on its thread. The latest location already
    // names a switch that has not resolved yet, so a quick second tap sees where the first went.
    const currentRef = routeViewRef(router.latestLocation);
    const covered = currentRef === null || scopedThreadKey(currentRef) !== keys[0];
    return { keys, targets, options: { backwards, covered, ownCount } };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    takeEvent(event);
    const command = resolveShortcutCommand(event, registry.get(primaryServerKeybindingsAtom), {
      matchCommand: (candidate) =>
        candidate === "thread.recent.next" || candidate === "thread.recent.previous",
      readContext: () => ({
        ...readShortcutContext(),
        editableFocus: isEditableFocused(event.target),
      }),
    });
    const switcherEvent = switcherKeyEvent(event, command);
    if (switcherEvent !== null) dispatch(switcherEvent);
    return true;
  };

  const open = (event: KeyboardEvent, backwards: boolean) => {
    if (isCommandPaletteOpen() || document.querySelector(MODAL_SELECTOR) !== null) return false;
    takeEvent(event);
    const list = readList(backwards);
    // Only Ctrl is held for the list; any other binding switches at once.
    if (!event.ctrlKey) {
      const target = tapTarget(list.keys, list.options);
      if (target !== null) navigateTo(target, list.targets.get(target) ?? null);
      return;
    }
    apply(openSwitcher(list.keys, list.options), new Date().toISOString());
    if (view === null) return;
    // Capture scopes run newest first, so this one beats any a component (the composer's stash)
    // registered since mount.
    releaseKeys = registerCommands({}, { capture: true, onKeyDown });
    showTimer = setTimeout(() => dispatch({ type: "show" }), SHOW_DELAY_MS);
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Control") dispatch({ type: "commit" });
  };
  const onBlur = () => dispatch({ type: "cancel" });
  // Once shown, the list's own backdrop takes outside presses.
  const onPointerDown = () => {
    if (view !== null && !view.open.shown) dispatch({ type: "cancel" });
  };
  const recordVisit = (location: AnyRouter["latestLocation"]) => {
    const ref = routeViewRef(location);
    if (ref !== null) recordThreadVisit(scopedThreadKey(ref));
  };

  const start = () => {
    recordVisit(router.state.location);
    const disposers = [
      // onBeforeLoad counts a visit before its route resolves and still fires after redirects like /settings.
      router.subscribe("onBeforeLoad", ({ toLocation }) => recordVisit(toLocation)),
      registerCommands(
        {
          "thread.recent.next": (event) => open(event, false),
          "thread.recent.previous": (event) => open(event, true),
        },
        {
          capture: true,
          context: readShortcutContext,
          keybindings: () => registry.get(primaryServerKeybindingsAtom),
        },
      ),
    ];
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      for (const dispose of disposers) dispose();
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", onPointerDown, true);
      onBlur();
    };
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) stop = start();
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      stop?.();
      stop = null;
    };
  };

  return { subscribe, getSnapshot: () => view, dispatch };
}

/** With a Ctrl shortcut, a tap switches threads and a hold shows the list. */
export function RecentThreadSwitcher() {
  const router = useRouter();
  const registry = use(RegistryContext);
  const [liveRegion, setLiveRegion] = useState<HTMLElement | null>(null);
  const [switcher] = useState(() => createRecentThreadSwitcher(router, registry));
  const view = useSyncExternalStore(switcher.subscribe, switcher.getSnapshot, switcher.getSnapshot);

  return (
    <>
      {/* Focus stays where it was, so the highlighted row is read out here. Mounted while closed:
          screen readers often skip a live region that arrives already holding text. */}
      <div ref={setLiveRegion} aria-live="polite" aria-atomic="true" className="sr-only" />
      {view?.open.shown ? (
        <RecentThreadList view={view} liveRegion={liveRegion} dispatch={switcher.dispatch} />
      ) : null}
    </>
  );
}

const scrollIntoView = (node: HTMLElement | null) => node?.scrollIntoView({ block: "nearest" });

function RecentThreadList(props: {
  readonly view: SwitcherView;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { open } = props.view;
  const headingId = useId();
  const projectLookups = useProjectLookups();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const environmentMachineById = useEnvironmentMachines();
  const environmentLabelById = new Map(
    useEnvironmentIdentities().map((environment) => [environment.environmentId, environment.label]),
  );

  return (
    <div
      className="fixed inset-0 z-[130] [-webkit-app-region:no-drag]"
      onPointerDown={(event) => {
        event.preventDefault();
        props.dispatch({ type: "cancel" });
      }}
    >
      {/* Pressing on the list keeps focus where it was. */}
      <CommandOverlayPopup
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="flex min-h-0 flex-col p-2">
          <CommandListHeading id={headingId}>
            <T>Recent threads</T>
          </CommandListHeading>
          <div
            role="listbox"
            aria-labelledby={headingId}
            className="min-h-0 overflow-y-auto overscroll-contain"
          >
            {open.order.map((key, index) => (
              <RecentThreadRow
                key={key}
                threadKey={key}
                index={index}
                view={props.view}
                projectLookups={projectLookups}
                environmentLabelById={environmentLabelById}
                environmentMachineById={environmentMachineById}
                providerEntriesByEnvironment={providerEntriesByEnvironment}
                liveRegion={props.liveRegion}
                dispatch={props.dispatch}
              />
            ))}
          </div>
        </div>
        <CommandFooter>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <KbdGroup>
              <Kbd>{isMacPlatform(navigator.platform) ? "⌃" : "Ctrl"}</Kbd>
              <span>
                <T>Release to open</T>
              </span>
            </KbdGroup>
            <KbdGroup>
              <Kbd>Esc</Kbd>
              <span>
                <T>Cancel</T>
              </span>
            </KbdGroup>
          </div>
        </CommandFooter>
      </CommandOverlayPopup>
    </div>
  );
}

function RecentThreadRow(props: {
  readonly threadKey: string;
  readonly index: number;
  readonly view: SwitcherView;
  readonly projectLookups: ReturnType<typeof useProjectLookups>;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly environmentMachineById: ReadonlyMap<string, EnvironmentMachineKind>;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, SidebarProviderEntry>
  >;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { threadKey, index, view, dispatch } = props;
  const ref = parseScopedThreadKey(threadKey);
  const thread = useQuietThreadShell(ref);
  const draft = useComposerDraftStore(
    useShallow((state) => {
      const draftId = thread === null && ref !== null ? state.getDraftIdByRef(ref) : null;
      return draftId === null
        ? null
        : {
            session: state.draftThreadsByThreadKey[draftId],
            composer: state.draftsByThreadKey[draftId] ?? null,
          };
    }),
  );
  const gt = useGT();
  const resolve = useMessages();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const current = index === 0 && !view.open.covered;
  const selected = index === view.open.highlight;
  const currentLabel = gt({ context: "the thread you are on now" })`Current`;
  const row = (() => {
    if (thread !== null && thread.archivedAt === null) {
      const { status, topStatus } = resolveSidebarThreadStatus(
        thread,
        resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
        threadWokeAt(thread, { now: view.now }),
        gt,
      );
      return {
        title: thread.title,
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        spokenStatus: topStatus?.label ?? null,
        trailing: topStatus ? (
          <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
        ) : current ? (
          currentLabel
        ) : (
          <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
        ),
        providers: (
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={
              props.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
            }
          />
        ),
      };
    }
    if (draft?.session === undefined || draft.session.promotedTo != null) return null;
    const unsent = gt`Unsent draft`;
    return {
      title: draftPreview(draft.composer, null, gt, resolve),
      environmentId: draft.session.environmentId,
      projectId: draft.session.projectId,
      spokenStatus: unsent,
      trailing: current ? (
        currentLabel
      ) : (
        <>
          <SquarePenIcon aria-hidden className={draftPenClassName} />
          <span className="ms-1">{unsent}</span>
        </>
      ),
      providers: null,
    };
  })();
  if (row === null) return null;
  const projectKey = `${row.environmentId}:${row.projectId}`;
  const project = props.projectLookups.projectByKey.get(projectKey) ?? null;
  const environmentLabel = props.environmentLabelById.get(row.environmentId) ?? null;
  const spoken = [
    row.title,
    project?.title,
    environmentLabel,
    row.spokenStatus,
    current ? gt({ context: "the thread you are on now" })`current` : null,
    gt`${{ position: index + 1 }} of ${{ count: view.open.order.length }}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div
      ref={selected ? scrollIntoView : undefined}
      role="option"
      aria-selected={selected}
      aria-label={spoken}
      className="flex cursor-default select-none items-center gap-2.5 rounded-sm px-2 py-1.5 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
      onClick={() => dispatch({ type: "choose", index })}
      // On macOS a primary click with Ctrl held, as the list is, is a context menu.
      onContextMenu={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dispatch({ type: "choose", index });
      }}
    >
      {project ? (
        <ProjectFavicon
          project={project}
          fallbackProjects={props.projectLookups.projectIconFallbacksByKey.get(projectKey) ?? []}
          className="size-4 shrink-0"
        />
      ) : null}
      <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" dir={textDirection(row.title)}>
            {row.title}
          </span>
          <span className="flex shrink-0 items-center text-muted-foreground text-xs tabular-nums">
            {row.trailing}
          </span>
        </span>
        <span className="flex h-4 min-w-0 items-center gap-1.5 text-secondary-label text-xs">
          {project ? (
            <span className="max-w-[40%] shrink-0 truncate" dir={textDirection(project.title)}>
              {project.title}
            </span>
          ) : null}
          {environmentLabel !== null ? (
            <>
              {project ? <span className="shrink-0 text-muted-foreground/70">·</span> : null}
              <EnvironmentMachineIcon
                aria-hidden
                kind={props.environmentMachineById.get(row.environmentId) ?? "server"}
                className="size-3.5 shrink-0 text-icon-muted"
              />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(environmentLabel)}>
                {environmentLabel}
              </span>
            </>
          ) : (
            <span className="flex-1" />
          )}
          <span className="inline-flex shrink-0 items-center gap-1">{row.providers}</span>
        </span>
      </span>
      {selected && props.liveRegion ? createPortal(spoken, props.liveRegion) : null}
    </div>
  );
}
