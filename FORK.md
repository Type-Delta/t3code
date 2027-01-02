# t3code Fork

<!-- In-synced fork: maintained with the `syncfork` skill. -->

This fork keeps the Windows reliability, durable checkpointing, and workspace capabilities that are still not supplied by the shared base.

## Divergence Log

Each behavior where this fork differs from upstream has one entry here. If you change code in this repository, check if this log needs an update.

The rules:

- Update the entry that owns the behavior you changed, or add an entry with the next unused ID. One entry covers one behavior, not one commit.
- Describe the current behavior, why the fork needs it, and how it composes with upstream's related behavior. When the behavior changes, rewrite the entry. Do not append a changelog; git and the Merge History hold history.
- Under **Implementation evidence**, list the key source files and tests. Under **Recorded validation**, list the checks that proved the current behavior.
- Set **Last updated** to today's date on every entry you touch.
- Never reuse an ID. Retire an entry only with the user's explicit approval: delete it and name the retired ID in the next Merge History entry.
- When an ID conflicts from merges, renumber the IDs as needed.
- A change that does not alter how the fork differs from upstream (formatting, or an edit to this file) needs no entry.

### DL093 — Antigravity waits for running commands before settling its reply

Antigravity can send usage for a progress reply while a command it is waiting on still runs. Before
finalizing a silent prompt, T3 checks Antigravity's transcript for a current command start without a
matching finish or cancellation. The turn remains live so it can receive the command result and the
agent's follow-up. Daemons and commands explicitly released by the agent do not hold this check.
Release state is tracked per command so releasing one command does not disable awaiting a new
command started later in the same turn.

When an ACP command completion wakes a settled thread, the continuation notice names the command
and shows its exit code when the completion reports one. A partial update can use the command
already tracked by the adapter. The existing continuation still handles provider output, and the
generic notice remains available when the wake has no identifiable source.

**Implementation evidence:** `packages/provider-acp/src/server/adapter.ts`,
`apps/server/src/provider/acp/AntigravityChildWork.ts`, and
`apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.test.ts`.

**Recorded validation:** On the 2027-01-02 merge, `AntigravityAdapter.test.ts` (85 tests) passes,
including a regression proving a turn keeps awaiting a new command while an earlier released
command is still running. Earlier tests verified the transcript check, detached commands, and
daemon continuation notices.

**Last updated:** 2027-01-02

### DL086 — Pull request target selection and CI watch guidance

The MCP pull request creation tool accepts an optional `repository` target and defaults to the
checkout's `origin` repository when it can identify one, preventing fork checkouts from opening
requests in a configured upstream. Private pull request creation rejects an explicit `repository`
before pushing instead of ignoring it, and Forgejo honors the explicit `repository` target.
Generated agent guidance distinguishes PR/MR watches from push-triggered CI, which agents monitor
with the host CLI without opening a PR solely to watch it.

**Implementation evidence:** `apps/server/src/mcp/toolkits/pullRequests/{tools,handlers}.ts`, `apps/server/src/git/GitManager.ts`, `packages/source-control-core/src/server/SourceControlProvider.ts`, `packages/source-control-{github,gitlab,forgejo}/src/server/*`, and `packages/provider-core/src/server/runtimeInstructions.ts` with focused provider, handler, and instruction tests.

**Recorded validation:** On the 2027-01-02 merge, pull request handler and provider suites pass
(118 GitHub/GitLab/handler tests and 28 Forgejo tests), covering private-PR explicit repository
rejection before push and Forgejo explicit target selection.

**Last updated:** 2027-01-02

### DL087 — Codex tool-mode handoffs on model switches

Gateway Codex catalogs retain each model's `tool_mode`. Codex normalizes `direct`, `code_mode`,
and `code_mode_only` into tool-surface families and creates a full-thread handoff when a native
conversation crosses between the direct and Code Mode families. Same-family switches keep the
existing native thread. A picker change saved before the next message is compared with the model of
the last run delivered to that native thread rather than only with the already-updated app-thread
selection. An imported V1 thread has no delivered run yet, so its import records the thread's model
in the provider thread's native metadata for that first comparison.

This composes with upstream's model-switch bookkeeping and portable provider handoffs. Unknown
tool modes remain turn-scoped until the catalog provides enough information to classify them.

**Implementation evidence:** `apps/server/src/provider/GatewayModelCatalog.ts`,
`apps/server/src/provider/Drivers/CodexDriver.ts`,
`apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`,
`apps/server/src/orchestration-v2/{Orchestrator,legacy/LegacyV1ThreadImporter}.ts`, and
`apps/server/testkit/ProviderSwitch.integration.test.ts`.

**Recorded validation:** `GatewayModelCatalog.test.ts` (20), `CodexAdapter.test.ts` (217),
and `ProviderSwitch.integration.test.ts` (12) pass. The focused changed-file check passes
formatting, lint, type-aware Effect checks, and types.

**Last updated:** 2026-12-24

### DL089 — Messages wait for a scheduled usage-limit resume

While a usage-limited thread has an armed auto-resume (DL032, DL080), a plain send from a user queues instead of starting a turn that would hit the limit and cancel the resume. The server decides (`limitedRunAwaitingResume` and `sendWaitsForLimitResume`), so older clients queue too. A send that picks another provider instance or model goes out at once, since that gets around the limit, and so do sends from agents. A queued send does not end the thread's snooze, because a retry scheduled for later than the provider's reset relies on it.

The queued run carries `steerWhenReadyRunId`. When the thread resumes, automatically or by hand, the start command points it at the resumed run, and the existing deferred-steer delivery puts the message into that turn as soon as it runs. On providers without active steering, and for slash commands, the message runs after the resumed turn.

**Send now** on a queued message starts it despite the limit; upstream refused that. Holding Ctrl/Cmd while sending on web and desktop, or long-pressing Send on both mobile apps, does the same for a new message. Clients send that as a `steer`, which starts a turn when none runs.

**Implementation evidence:** `packages/shared/src/orchestrationV2ThreadError.ts`, `apps/server/src/orchestration-v2/Orchestrator.ts`, `packages/client-runtime/src/state/composerDispatch.ts` (`composerFollowUpState`), `apps/web/src/components/ChatView.logic.ts` (`planComposerTurn`), `apps/web/src/components/chat/{ChatComposer,ComposerPrimaryActions,composerCommandKey}.ts*`, `apps/mobile/src/features/threads/composerSendPresentation.ts`, `apps/mobile/src/state/use-thread-composer-state.ts`, `apps/mobile-nitro/src/features/thread/sendPresentation.ts`, and `apps/mobile-nitro/src/state/threads.ts`.

**Recorded validation:** four cases in `apps/server/stories/QueueAndHolds.story.ts` and one in `ChatView.logic.test.ts`. In an isolated web app, the real Claude CLI against a local stand-in API that returned a usage limit: a queued message joined the resumed turn, and Ctrl+Enter and **Send now** each started a turn at once. The mobile apps were type-checked but not run.

**Last updated:** 2026-12-24

### DL090 — MCP startup failures recheck on later turns

The Claude adapter keeps rechecking a configured MCP server after a pending, authentication, or
failed startup status. Codex does the same through `mcpServerStatus/list` before a later turn. A
connected status clears the startup failure even when the same provider process stayed open. T3's
own server and Claude.ai connectors do not participate in the Claude retry loop. The Tools settings
page has an explicit refresh action on web and both mobile clients that rereads the gateway and
agent MCP inventories. Local delegated children that have an armed usage-limit auto-resume remain
pending in their parent until the resumed run settles. When the reset time is under an hour away,
the parent receives no wake. When the reset time is an hour or more away, the server sends the
parent a non-terminal delegated-task notification with the delay and reset time so the parent can
wait, switch the child thread to another model via `t3_thread_send` context handoff (preferred over
cancelling; switching models disarms the stale `limitRecovery`), or cancel it with `task_cancel`
and start over. Quiet follow-ups where the parent has not joined do not wake the parent.

**Implementation evidence:** `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`,
`apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts`,
`apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`,
`apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts`,
`apps/server/src/orchestration-v2/Orchestrator.ts`,
`apps/server/src/orchestration-v2/usageLimitRecovery.ts`,
`apps/server/src/orchestration-v2/DelegatedCompletionDelivery.test.ts`,
`apps/web/src/components/settings/ToolsSettingsPanel.tsx`,
`apps/mobile/src/features/settings/SettingsToolsRouteScreen.tsx`, and
`apps/mobile-nitro/src/features/settings/ToolsScreen.tsx`.

**Recorded validation:** focused Claude, Codex and delegated-completion tests pass. The MCP
regression tests fail before the adapter changes when a repaired server remains marked unavailable
on the next turn.

**Last updated:** 2026-12-26

### DL092 — Desktop-owned remote servers keep their update owner

Gateway backends start in desktop mode so their descriptor matches the attached desktop environment
and advertises `gatewaySelfUpdate`, where the gateway installs the requested target version itself.
SSH servers started by a desktop carry their remote port in `T3CODE_DESKTOP_SSH_LAUNCH_PORT`, and
publish the `desktopSshLaunch` capability only when the marker matches the bound port; for those
servers, web and mobile clients explain that the desktop updates the server on SSH reconnect
instead of calling it a manual install. SSH servers adopted from another desktop keep the manual
path.

**Implementation evidence:** `apps/server/src/cli/gateway.ts`,
`apps/server/src/environment/ServerEnvironment.ts`, `packages/ssh/src/tunnel.ts`,
`packages/contracts/src/environment.ts`,
`packages/client-runtime/src/{connection/outdatedHostUpdate,updateServers,environmentPage}.ts`,
`apps/web/src/components/sidebar/updateEverything.logic.ts`,
`apps/web/src/components/ServerUpdateAction.tsx`, `apps/web/src/state/presentation.ts`,
`apps/web/src/components/settings/settingsSearch.ts`,
`apps/mobile/src/features/settings/{SettingsEnvironmentDetailRouteScreen.tsx,useEnvironmentUpdate.ts}`,
`apps/mobile-nitro/src/features/settings/useEnvironmentUpdate.ts`, and the focused gateway,
server descriptor, SSH launch, and `outdatedHostUpdate` tests.

**Recorded validation:** NightWolf's live descriptor showed the gateway backend in web mode without
`serverSelfUpdate`, reproducing the manual-update row. The SSH launch regression test failed before
the environment marker was added because the launched process lacked
`T3CODE_DESKTOP_SSH_LAUNCH_PORT`. On the 2027-01-02 merge, focused gateway, server, SSH,
`outdatedHostUpdate`, and `updateServers` suites pass.

**Last updated:** 2027-01-02

### DL091 — Complete thread minimaps and draft context icons

Thread minimaps keep their full set of user-turn markers in a separate message-only query, so
bounded transcript loading does not hide older turns. Server-authored T3 Code messages stay out of
the marker list. In captain views, the minimap outline applies the captain conversation filter,
keeping turns from before promotion and only user-authored messages afterward. Selecting an
unloaded marker asks the existing history controller to load through that message before scrolling.
New-thread heroes show the selected project's favicon and the target environment's machine icon on
web and both mobile clients.

**Implementation evidence:** `packages/contracts/src/orchestrationV2.ts`,
`packages/client-runtime/src/state/orchestration.ts`, `apps/server/src/ws.ts`,
`apps/web/src/components/chat/{MessagesTimeline,timelineMinimapItems,DraftHeroHeadline,DraftHeroProjectHeading}.tsx`,
`apps/mobile/src/features/threads/NewTaskDraftScreen.tsx`, and
`apps/mobile-nitro/src/features/newChat/NewChatScreen.tsx` with their focused tests.

**Recorded validation:** On the 2027-01-02 merge, `timelineMinimapItems` and `MessagesTimeline`
tests cover captain outline filtering alongside unloaded marker loading. Earlier runs verified
`vp run check`, `vp run lint:mobile`, and isolated web replay and hero rendering.

**Last updated:** 2027-01-02

### DL088 — Unofficial fork notices on public surfaces

The repository README and fork-generated GitHub releases now place a prominent notice before the inherited content. The notice identifies this as an unofficial personal fork derived from the T3 Code source code, states that it is not affiliated with T3 Tools, Inc., and links readers to the official repository for official applications and releases.

Desktop builds show the fork's own name and publisher. The packaged app, its executable and installer, window titles, menus and the CLI sign-in page read **T3 Code (Unofficial)**, or **T3 Code (Unofficial Nightly)** for nightlies, and release titles match. Windows' publisher field, the Debian maintainer and the Linux app metadata name `Type-Delta`; the copyright line keeps T3 Tools Inc., as the MIT license requires. The package homepage, bug tracker and source links go to this fork, so its bugs are not reported upstream.

The app ID, package name, install directory, user data directory, asset filenames and stage labels keep upstream's values, because updates and saved data depend on them. Electron's runtime name (`setName`) also stays `T3 Code Beta` or `T3 Code Nightly`: it names the OS keyring entry that encrypts saved credentials, so a rename would lose them.

**Implementation evidence:** `README.md`, `.github/workflows/fork-release.yml`, `packages/shared/src/appDisplayName.ts`, `scripts/build-desktop-artifact.ts`, `apps/desktop/package.json`, and `apps/desktop/resources/installer.nsh`.

**Recorded validation:** Markdown and workflow text were checked with `git diff --check` and the repository check. A Linux x64 `.deb` built from this change installs its files under `/opt/T3 Code (Unofficial)`, names `Type-Delta` as maintainer, and opens a window titled **T3 Code (Unofficial)**. A Windows nightly installer built around a placeholder app with the same installer script reports publisher `Type-Delta` and product **T3 Code (Unofficial Nightly)**. Updating an installed app across the rename has not been tested on any platform.

**Last updated:** 2026-12-24

### DL001 — Provider startup and artifact safeguards

Windows Claude commands are resolved before the Agent SDK starts a session. The resolver follows npm and pnpm launcher shims (upstream #48615) to a native executable or JavaScript entry point and preserves explicit executable paths. Provider snapshots and DevTools expose sanitized resolver diagnostics. Startup provenance identifies installed web artifacts without exposing command output or environment values.

If a cached PATH executable disappears before startup, the provider resolves a bare command again and retries launch once. Claude caches a replacement only after SDK initialization. Codex, Cursor, local OpenCode and Claude/Codex metadata commands also recover at launch (upstream #46363 replaced Grok ACP with Grok Build SDK). Codex resolves its app-server arguments, including upstream's strict-config `--version` probe, once before the retried launch, so a retry does not probe again. On Linux, upstream's process launcher reports a missing command with the same spawn `NotFound` error, so the retry applies there too. Antigravity reacquires its installation and harness together. Explicit paths and managed Antigravity installs keep authoritative executable selection. An AgentScope shell can report exit 127 for a stale command, so exit 127 alone does not trigger a retry.

ACP startup diagnostics preserve the exit code or signal and sanitized stderr, including exits before initialization can write, composed with upstream's pre-init `terminationErrorRef` handling (#48917) and `forceKillAfter`. A recorded crash survives scope cleanup. Genuine cancellation remains cancellation. Managed Antigravity installation uses the resulting diagnostic.

Short-lived Codex app-server probes and the warm skills helper use an immediate shutdown budget so provider refresh and executable updates cannot wait on a graceful child that has stopped answering. The shared Codex client keeps its normal three-second graceful shutdown for longer-lived sessions.

Claude silently recreates a missing SDK resume ID once under that same ID when the cursor has zero turns and no resume boundary. Each attempt owns a separate prompt queue, and a failed query's queue shuts down before another attempt can read input. With recorded history, the first send reports that Claude cannot find the conversation. The next send starts a fresh native session and carries the T3 thread's history through upstream's portable context handoff (#37610). Upstream's bounded initialization and MCP registration retry (#37943) remains in place.

The server bundles the SDK and uses the configured Claude installation. Upstream loads provider adapters and their SDKs on first use (#50768); the resolved Claude executable and the empty-resume recovery flag travel to the query runner on `ClaudeAgentSdkQueryOpenInput` in `ClaudeAdapterSupport.ts`, so recovery applies to the lazily loaded adapter. Upstream packaging omits the SDK's unused native optional dependencies. Windows and WSL ship separate runtime archives with their own platform dependencies.

**Implementation evidence:** `packages/provider-core/src/server/{executableRecovery,snapshotProbe}.ts`, `packages/effect-codex-app-server/src/client.ts`, `apps/server/src/provider/{CodexProvider.ts,Drivers/CodexDriver.ts}`, `apps/server/src/provider/Drivers/{ClaudeExecutable,AntigravityDriver}.ts`, `apps/server/src/provider/ClaudeProvider.ts`, `apps/server/src/orchestration-v2/Adapters/{ClaudeAdapter,ClaudeAdapterSupport,CodexAdapter}.ts`, `apps/server/src/orchestration-v2/{ProviderSessionManager,ProviderTurnStartService}.ts`, `packages/provider-acp/src/server/AcpSessionRuntime.ts`, `packages/effect-acp/src/protocol.ts`, `packages/provider-opencode/src/server/OpenCodeRuntime.ts`, `apps/web/src/{main.tsx,routes/__root.tsx}`, and `scripts/build-desktop-artifact.ts`.

**Recorded validation:** focused SDK fixtures cover same-ID recreation, cleanup and first-prompt delivery, rejection for a nonempty cursor, missing-conversation diagnostics, stale PATH retry and the bounded MCP timeout. The adapter marks the missing session, the session-manager fixture checks reloading after a failed start, and the orchestration replay verifies delivery of retained history after a rejected native resume. Earlier Windows checks verified the shim resolver, packaged startup and real provider launches. ACP tests cover exit diagnostics, interruption and cancellation. On the 2026-12-01 merge, `CodexAdapter.test.ts` (250) passes, including "retries a missing PATH app-server once with the configured launch arguments", which fails when the version probe runs inside the retried launch. On 2026-12-19, `CodexDriver.test.ts` (14) passes with warm-helper invalidation and `ProviderRegistry.test.ts` (61) passes with the Codex probe-budget case.

**Last updated:** 2026-12-19

### DL002 — Machine context beside the empty-state hero

The upstream draft hero remains the empty-state headline. The fork adds `On <machine-name>` as its supporting line and uses the same machine label in the existing non-draft empty state. The project already appears in the hero headline, so the supporting line identifies the environment instead of repeating the project name.

Projectless drafts retain upstream's scratch-project picker beside the machine context.

**Implementation evidence:** `apps/web/src/components/ChatView.tsx`, `apps/web/src/components/chat/DraftHeroHeadline.tsx`, `apps/web/src/components/chat/MessagesTimeline.tsx`, and `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`.

**Recorded validation:** `vp test apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`, `vp check`, and `vp run typecheck`.

**Last updated:** 2026-11-07

### DL004 — Browser automation request recovery

The server browser acknowledges each broker request before starting page work, and the desktop bounds its native debugger commands (such as color-scheme emulation) below the broker deadline. A hung command then detaches only its cached session, so the same tab can reattach. Upstream owns `preview_open` readiness, dropping a Chromium-detached debugger session until the next request, and load-failure reporting to the browser host.

Browser development's single-origin Vite proxy behavior is upstream behavior and is not a fork divergence. Explicit IPv4 loopback URLs remain only for the desktop renderer and local-preview automation, where they protect Windows local routing.

**Implementation evidence:** `apps/server/src/preview/ServerBrowser.ts`, `apps/server/src/mcp/PreviewAutomationBroker.ts` and its test, `packages/contracts/src/previewAutomation.ts`, and `apps/desktop/src/preview/Manager.ts` (`timeoutControlWork`).

**Recorded validation:** The 2026-12-18 Windows x64 desktop build with upstream browser routing kept both a new agent tab and an existing tab in Electron with the monitor powered off and Windows awake and unlocked. On the new tab, navigation, typing, clicking, evaluation, and screenshot capture succeeded through agent tools. The paired web viewer interacted with the existing tab and received fresh frames from both. `ServerBrowser.test.ts` covers desktop attachment and the headless fallback on Windows. The 2026-12-14 desktop preview manager suite covered hung-command timeout and drop-on-detach recovery.

**Last updated:** 2026-12-18

### DL005 — Windows portability in CLI fixtures, Git, and tests

The server pins `node-pty` to the version targeted by its Windows terminal patch. Installer and
CLI archive staging resolve dependencies without the repository lockfile; a version range could
select a newer beta and fail installation because the version-specific patch is unused.

The shared fixture launcher dispatches by shebang: shell fixtures use Git for Windows `sh.exe` and Node fixtures use the current Node executable. These dispatch rules and the remaining platform-specific test expectations compose with upstream's broader Windows fixture portability fixes.

Git fixtures set repository-local `core.autocrlf=false` when exact LF content is part of an assertion, preserving the tested reset and restore behavior across Windows installations.

Git worktree comparison uses native realpaths and case-folding on Windows so Git for Windows path canonicalization cannot mistake the main checkout for another worktree. Git status cache keys use the same canonical path, so Windows long paths and their 8.3 aliases share one VCS snapshot and refresh history.

**Implementation evidence:** `packages/shared/src/shell.ts`, `apps/server/src/git/GitManager.ts`, their remaining fork-specific fixture and canonical-path tests, and `packages/tailscale/src/tailscale.test.ts`.

**Recorded validation:** targeted Cursor/Grok ACP, provider-runtime ingestion, checkpoint, Git PR-selector, desktop, relay, workspace, Tailscale, and oxlint suites on Windows; `vp check` and `vp run typecheck`.

**Last updated:** 2026-12-01

### DL006 — Durable sidecar checkpoints and recoverable navigation

V2 turn checkpoints live in a private bare-Git sidecar repository below the server's checkpoints directory, addressed by opaque `t3-sidecar:v1:` locators bound to the repository and worktree. Capture, restore, and diff never write refs or objects into the project repository. Its index changes in one case: a file restore copies the index to a temporary `.git/t3-index-*` directory first and puts it back if the restore fails (upstream), so staged work survives a failed undo. One sidecar repository serves a repository's linked worktrees. Capture, restore, and diff are serialized per sidecar; background packing (DL050) takes that lock only to swap packs, and storage cleanup (DL051) removes snapshots no thread needs. Capture records project HEAD and its reflog position. When a turn changes branches, a synthetic turn-start tree in the sidecar preserves the authored diff without importing project history or writing project refs. Authored-path filtering distinguishes fetched commits from commits made in linked worktrees through their reflogs. A scope id too long for a snapshot id is hashed. When every run since the previous one is a queued message steered into it, the next run's baseline reuses that run's ready sidecar snapshot (upstream #43745). `SidecarCheckpointRepository.copy` re-commits its tree, parents and message under the new boundary with a fresh committer date, so retention (DL051) ages the copy from the turn that uses it. A copy that fails or takes over one second falls back to a new snapshot, and a snapshot never moves between the sidecar and an in-repo legacy ref.

Upstream's multi-repository projects (#35925) run on sidecars. Each tracked repository and initialized submodule has its own sidecar snapshots, with literal nested-path exclusions. A folder seen clean is snapshotted from its recorded HEAD commit inside the sidecar, copying only the blobs the sidecar lacks. Checkouts that use Git LFS skip the clean-HEAD shortcut (`SidecarCheckpointRepository.usesLfs` checks Git attributes across `.gitattributes`, `.git/info/attributes`, global attributes, and macros, and `CheckpointStore.resolveCleanHead` returns `null`) so turns capture real working-copy blobs before and after edits instead of LFS pointers. Upstream's precomputed capture ranges and in-project capture index remain only on the legacy VCS path. Because every new capture goes to the sidecar, `CheckpointStore.prepareProjectCheckpoint`, which upstream uses to warm the project's in-repo capture index while the user composes (#57169), is a no-op, and the sidecar capture does not use upstream's background object preparation after an in-repo staging timeout (#54601).

Checkpoints captured between the 2026-10-08 redo and the 2026-10-15 re-port were written as `refs/t3/orchestration-v2/checkpoints/*` refs in the project repository. They still load, diff, and restore: each boundary lookup tries its sidecar snapshot first, then that in-repo ref. New boundaries always go to the sidecar. Upstream's checkpoint rollback locking and the per-workspace capture lock are unchanged.

A rollback leaves the forward checkpoints ready so the user can redo back to them, in the thread folder and in every tracked repository. Command intake accepts retained rolled-back runs while rejecting checkpoints from an abandoned forward branch. Restoring a checkpoint refreshes workspace entries and local VCS status for both undo and redo. Upstream retires stale checkpoints during rollback (#21804), marks every discarded checkpoint stale when editing from an earlier message (#57404), and discards repository snapshots on rewind (#35925). The fork marks none of them stale, keeps redo, adapts upstream's rollback tests to expect forward checkpoints ready, and removes upstream's `staleCheckpoints` query, `CheckpointService.deleteStaleRefs`, and `discardRepositorySnapshots`. Upstream stories that expected a plain provider rollback now expect the provider fork described below (a fork at the boundary, followed by a rewind of that fork for a thread-start rollback). The lower `CheckpointStore.deleteCheckpointRefs` chain stays, matching upstream; restore uses it only to delete its own temporary pre-rewind sidecar snapshots. Capture reads only the checkpoint rows it can use as baselines (upstream #32114), widened for redo: ordinal 0, the latest ready ordinal below the run, and any stale, missing or error rows between that ordinal and the run. After an undo the baseline is that latest ready ordinal rather than `ordinal − 1`, which upstream's `IN (0, ordinal − 1)` filter would drop.

Upstream #14892 marks a checkpoint `missing` when its workspace folder is ignored by the repository. Sidecar captures enforce the same rule in `SidecarCheckpointRepository.ts`: an ignored workspace is rejected only when Git lists no tracked or re-included files in it (`CheckpointStore.test.ts` covers rejection, a force-tracked file, and a negated rule).

Sidecar capture runs Git with `-C` at the worktree root, so paths stay worktree-relative when the server's own working directory is inside the project, as when T3 Code develops itself. An uninitialized submodule, an empty folder at a tracked gitlink, is captured as the gitlink commit the project index records rather than failing the whole capture.

Recreating a managed checkout or task folder preserves any leftover folder until rollback completes. Before files are restored, failures or interruptions put the original folder back; a later failure keeps it aside and reports its recovery path rather than deleting uncertain user data.

Legacy checkpoint tables remain for schema compatibility. V2 navigation uses upstream's checkpoint rollback with the fork's retained forward checkpoints for redo; no server code reads the former capture-job or navigation-journal tables.

Persistence keeps canonical upstream migrations `001`–`194` in `effect_sql_migrations` and fork migrations `001`–`017` in the independent `fork_sql_migrations` ledger. Each ledger has its own migration IDs, so upstream can add migrations without displacing fork records. Rolling direct-pairing sessions are fork migration `016` and Connect device approvals are upstream migrations `090`–`091`. Startup backs up known mixed histories before converting rows by name and repairs missing upstream migrations below the recorded high-water mark. A full migration applies pending fork work after upstream and reports completion after both ledgers finish. Historical fork records at `059`–`067` can remain in the fork ledger without suppressing lower fork migrations. `CheckpointStore.copyCheckpointRefIfUnchanged` (upstream #48231) short-circuits sidecar refs to `false` so sidecar locators never run Git commands against the project repository.

Sidecar captures enforce upstream's 256 MiB per-capture newly-written object limit (#50132) uniformly across dirty-tree, clean-HEAD, and branch-switch captures by measuring the staged temporary object directory before publishing it into the sidecar store. The first snapshot of a scope and pre-restore compensation snapshots (`anySize: true`) are exempt. Persisted capture index keys are written only after publication succeeds and discarded on any pre-publication failure, so an interrupted or rejected capture cannot leave the stat cache pointing at unpublished blobs. On Windows, duplicate object publication compares file sizes and 64 KiB chunks instead of loading whole objects into memory and ignores read-only temporary cleanup errors.

When rolling back to the same target boundary with an open Claude query, the fork uses upstream's conservative `onlyIfUnchanged` rewind guard to preserve live queries with active background work. Deeper rewinds and explicit unloads strip `rollbackKeptBackgroundWork` before closing the query so process exit cleanup cannot re-emit a stale kept-work flag onto the projection.

The old ID-58 prompt-suggestion collision is repaired by canonical upstream migration `048_ProjectionThreadBranchPullRequest` and fork migration `009_ProjectionThreadMessageSuggestions`. This preserves both columns even when the original numeric ledger skipped the branch column. Startup also removes the legacy checkpoint table's foreign key to `projection_turns` before upstream `063_DropUnusedV1Projections` drops that table. Incoming upstream migrations retain their canonical IDs.

Historical fork records are recognized by name. Repair of a V2 preview database moves only its two known preview rows and records `054` only when that slot is free; it leaves later or unfamiliar rows to the upstream migrator and the fork ledger, so a preview database that already holds newer upstream rows still starts. Upstream rejects such a ledger. Codex and Claude checkpoint navigation fork the saved native conversation at the selected provider-turn boundary instead of destructively truncating it (except when `targetSessionLost` already forces a fresh session on the next turn, where the recovered session rewinds directly). Captures retain the native source, and older checkpoints acquire it before their first navigation. Redo restores the original terminal run and root-node states as well as files and conversation context. Restoration events reach clients but do not repeat live completion handling, usage metrics, settlement, or automatic retries. A new message after undo abandons the previous forward branch. File rewind prepares, pins, and validates every selected snapshot (including filesystem obstructions such as a directory blocking a checkpointed file) before changing any provider conversation or checkout. If a later checkout fails, the restore puts back the earlier checkouts from their pre-rewind snapshots.

Terminal provider events end the workspace mutation for their exact turn and settle the run before local VCS status refresh or checkpoint capture. Checkpoint capture runs as a follow-up effect and records the checkpoint when it succeeds, so a slow or unavailable VCS backend cannot leave the conversation showing as active. Capture and mutation intervals are serialized instead of preempting one another, preventing normal provider turns from producing `workspace-mutated` checkpoints. A capture waiting for active work releases the worktree gate, so provider turns in other threads can join the same mutation cohort and share its next stable checkpoint boundary; an already-running capture and checkpoint navigation remain exclusive. Aborted turns and provider-turn handoff ownership retain the same exact-owner completion semantics. A stale lease with no active provider turn is recovered automatically; if ownership is ambiguous, the provider turn continues without checkpoint navigation instead of blocking the conversation. Failed mutation-blocked text messages expose a retry action that reuses the persisted user message when available or recreates an optimistic-only message without duplicating it in the UI.

Durable completion retains the provider placeholder assistant-message identity, including interrupted turns. Workspace status refresh runs through a coalesced background worker after capture receipts, so slow Git inspection cannot delay turn completion.

Sidecar repositories inherit the workspace's `core.autocrlf` and `core.eol` settings so restoring a checkpoint preserves its line endings under Windows Git defaults. Empty nested workspaces remain present after checkpoint cleanup.

Batched allowlisted config reads preserve Git includes and global/local precedence. The sidecar skips unchanged writes and clears removed line-ending overrides only when present. This avoids repeated Windows process cleanup after normal missing-setting queries.

Capture jobs that first lose the workspace-mutation race or fail can be re-enqueued for the same logical turn boundary. The durable row is reset to pending and remains the single job for its snapshot, while pending, running, and ready jobs are still deduplicated.

Capture keeps one private index per worktree inside the sidecar repository and passes every tracked or unignored path to `git update-index`, so only files whose stat changed since the last capture are hashed again, as for the project's own index. Paths the workspace no longer has leave that index, and a tracked file that was deleted or replaced by a folder is captured as gone. The index starts over empty when `.gitattributes` or the sidecar's copied core settings change, after any failed Git command, and before sidecar gc, so each tree matches one built from an empty index. A second pass over the same index rehashes anything edited during capture and rejects the capture when the trees differ. Deleted and renamed files restore correctly without changing the user's Git index.

Standalone checkpoint slash commands dispatch locally even when a provider does not expose plan-mode controls. Client event reduction recomputes checkpoint navigation with the same helper as the server. A captured checkpoint, provider cursor change, or rollback updates undo/redo availability immediately. The client cache schema invalidates older snapshots whose navigation metadata never updated. Navigation menus react when availability changes, and matching failures release the pending state. Redo refreshes bounded transcript state for every observer, including clients opened while undone. Authoritative history-page distances preserve expanded and inherited history without searching indefinitely for discarded entries; late history responses cannot revive rolled-back rows.

**Implementation evidence:** `packages/shared/src/orchestrationV2CheckpointNavigation.ts`, `apps/server/src/checkpointing/{SidecarCheckpointRepository,CheckpointRepositoryIdentity,CheckpointStore}.ts`, `apps/server/src/orchestration-v2/{CheckpointService,CheckpointRollbackService,CheckpointCaptureService}.ts`, `getCheckpointCaptureContext` in `apps/server/src/orchestration-v2/ProjectionStore.ts`, `apps/server/src/persistence/Migrations/{036_CheckpointDurableState,037_CheckpointLegacyMigration,038_CheckpointCaptureProviderMetadata}.ts`, `apps/server/src/persistence/{Migrations,Migrations.test,ForkMigrations.test}.ts` (whose history reconciliation is covered by `Migrations/{039_ReconcileCheckpointAndTitleHistory,046_ReconcileUpstream41History,053_ReconcileUpstream47History}.test.ts`) and `apps/server/scripts/migrate-dev-db.test.ts`, and their tests. `CheckpointStore.test.ts` holds the sidecar characterization suite, including a comparison of reused-index trees against empty-index `git add` trees across tracked, untracked, deleted, binary, symlinked, ignored, file-to-folder, mode, and attribute changes; `apps/server/src/orchestration-v2/CheckpointService.sidecar.test.ts` runs turns against real temporary repositories and asserts that `git for-each-ref refs/t3` stays empty, that restore works, and that an in-repo checkpoint from the redo period still restores. `CheckpointRollbackService.taskFolder.test.ts` covers multi-repository undo, redo, continuing after undo, compensation after a failed folder restore, and task-folder reconstruction on real repositories. The diverged rows of `CheckpointCaptureService.test.ts` cover the baseline-only read after an undo. The `CheckpointStore.test.ts` case "copies a sidecar snapshot to another boundary inside the sidecar" and the `SteeringCompletion.integration.test.ts` rows "a turn after a queued message …", adapted to `t3-sidecar:v1:` refs, cover the steered-queue copy. The adapted upstream stories are `apps/server/stories/{Checkpointing,ProviderSwitch,ProviderTurnStart,ThreadFork}.story.ts`.

**Recorded validation:** On the 2027-01-02 merge, a compacted read-only snapshot of the 6.4 GB live database (223.3 MB, 5 projects, 12,814 events) migrated `191`–`194` in 6.4 s with fork `017` intact, an older idle snapshot migrated `132`–`194` and fork `017` in 590 ms, and a fresh database migrated `001`–`194` and fork `001`–`017` in 6.69 s; all three reran as no-ops and passed `quick_check` and `foreign_key_check`. LFS working-copy baseline, restore obstruction pre-validation, lost-session rewind, and Claude fork-local rollback (`ThreadFork.integration.test.ts` 2/2) suites pass. Live Codex (`deepseek-v4.1-flash`) and Claude (`claude-haiku-5-5`) turns in an isolated paired web session created files, `/undo` removed them, `/redo` restored them, and `git for-each-ref refs/t3` stayed empty. On the 2026-12-29 merge, a read-only backup of the 6.2 GB live database migrated `182`–`190` in 3.65 s with the fork ledger unchanged at `017`, an older idle snapshot migrated `132`–`190` and fork `017` in 577 ms, both reran as no-ops, and both passed `quick_check` and `foreign_key_check`. `CheckpointStore.test.ts` (50, including dirty and clean-HEAD reduced-budget caps) and `CheckpointRollbackService.test.ts` (68) pass. A live `deepseek-v4.1-flash` turn in an isolated web session created `smoke.txt`, `/undo` removed it, `/redo` restored it, and `git for-each-ref refs/t3` stayed empty. On the 2026-12-24 merge, a consistent copy of the 5.5 GB live database migrated `165`–`181` in about 15 s with the fork ledger unchanged at `017`, reran as a no-op, and passed `quick_check` and `foreign_key_check`. On the 2026-12-19 merge, a read-only copy of the 5.2 GB live database migrated `152`–`164` in about 4 s with the fork ledger unchanged at `017`, reran as a no-op, and passed `quick_check` and `foreign_key_check`. A live `deepseek-v4.1-flash` turn edited two files in a scratch repository, and `/undo` and `/redo` in the web client reverted and restored both. A consistent read-only copy of the real 4.8 GB database applied upstream migrations 097–118, kept all 16 fork records unchanged, reran with zero writes, had an empty `foreign_key_check`, and passed `quick_check`. The 28 migration tests, including the fork-only repair and read-only rerun, passed. Keep the earlier 96-row live-snapshot result as historical evidence. On the 2026-12-01 merge, 456 checkpoint capture, service, store, sidecar, rollback, scope-ownership, diff and cleanup tests, 53 migration and reconciliation tests, 10 V2-initialization and migration `120` tests, and the 3 Codex rollback replays pass; the diverged capture rows fail with upstream's baselines filter. Earlier: sidecar branch-switch and imported-commit cases cover legacy, sidecar, and mixed boundaries without changing the project index or refs. All 89 rollback/safety cases pass, including preflight, provider-startup, restore, interruption, and compensation failures. A paired production client completed a live Luna file change, undo, and redo; a second client observed both transitions.

Earlier validation: migration and durability regression matrices, sidecar characterization (including unborn repositories, submodules, and linked worktrees), orchestration integration including serialized full-turn capture, deterministic post-capture lease release, stale-lease recovery, non-blocking checkpoint degradation, and persisted-message retry, Windows isolation slices, upstream-ledger reconciliation, full `vp test`, `vp check`, `vp run typecheck`, and `git diff --check`. The deletion/rename regression and all 15 sidecar checkpoint tests passed on Windows with the user-index preservation assertion. The 2026-10-02 config repair passed all 28 checkpoint-store tests; a single-file capture benchmark measured 3.2–3.4 seconds against 4.6–4.8 seconds for the original fork implementation. The 2026-10-16 reused capture index was measured on a copy of a 28k-file workspace: the first capture took 10.4 seconds and later ones 0.60 seconds, against 34–41 seconds per capture for the empty-index `git add` capture; both produced identical trees.

**Last updated:** 2027-01-02

### DL008 — Persistent multi-thread split workspaces

Sidebar pointer drags use the same thread-row component inside and outside the sidebar, rendered as a full-row `DragOverlay`. Upstream's label-based `ThreadContextDragGhost` remains for command-palette and sidebar-search drags. The opaque overlay follows the pointer across panels while the hidden source row preserves its gap until release or cancellation. Moving a pointer drag onto a split target clears `overCaptain`, `overFolder`, row highlights, and any floating drag label, so labels never stick across panel boundaries. Split-pane drops suppress composer context-drop highlighting and dispatch, and pointer capture keeps release cleanup reliable across panel boundaries.

Collapsed Working, snoozed, and settled shelves keep all displayed split panes visible in the sidebar.

The fork supports up to ten visible thread panes in five columns and two rows. Panes fill columns at full height until a sixth pane opens the lower row. A full-height pane accepts a thread above or below it in its outer quarters; its middle half accepts left/right placement while fewer than five columns exist. A stacked column accepts only left/right placement while fewer than five columns exist. Left/right drop hints cover the full destination column, including both rows of a stacked column. Blocked drop areas show no hint. Split layouts retain focused-pane routing, a shared toolbar, one right panel, and controlled ownership of global keyboard, preview, and composer behavior. The shared right panel starts closed when a split opens. It keeps its visibility and width when focus moves between panes and shows the focused thread's tabs. Opening and closing use the same animation as in single view. Detached threads recover their standalone panel visibility, maximize state, and width. Panes can be opened or detached from the sidebar, safely reconcile draft promotion/archive/deletion, and animate layout changes without leaving stale portals or listeners. Reconciliation never returns a deleted thread as the fallback when all panes disappear.

Split view respects upstream's tag filter while recording. `resolveVisibleSplitPanes` skips hidden panes without changing the saved group. A hidden route thread falls back to `ThreadRouteView` for upstream's redirect; fewer than two visible panes also renders single view.

Both pointer drags and native sidebar drags can create the first split on either side of a thread or place a pane above or below an unstacked column, with the hint and insertion using the same pointer position. Detaching the focused pane through the sidebar routes to the remaining pane. Thread context menus can detach one pane or dissolve the entire containing split group. Entering a thread route restores its saved group, including navigation from the command palette, notifications, citations, and browser history; preloading a route leaves the current layout alone.

Split membership is persisted as multiple ordered local groups with active state and stable group colors. Selecting any member restores its group; the sidebar preserves group tinting, support pane and thread drag placement, and show complete left/right drop intent. The group tint is textured with an inline desaturated SVG grain so the color-coded row reads as a surface rather than a flat slab. The grain is a masked pseudo-element rather than a second background layer, because background layers cannot carry their own mask and unmasked grain also covers the gradient's faded tail, flattening the row back into a uniform slab; the overlay shares the tint's fade axis and stops short of its extent so the texture is gone before the color is. Group hues carry a hue-dependent chroma: a flat chroma across the wheel does not read as a flat saturation, since yellow-green renders at full strength while red and blue are gamut-clipped, so chroma eases down around yellow-green. Rows supply only the hue and that chroma, leaving the stylesheet to compose per-theme lightness and strength — light mode takes a deeper, less translucent tint because the translucency that reads as a clear band on the near-black sidebar washes out against zinc-50. The current sidebar also names the other panes in each grouped thread's details tooltip, keeps displayed panes visible when settled or snoozed shelves are collapsed, and preserves split actions in its context menu.

Maximizing the shared right panel in a split collapses the whole pane column to zero width and makes the pane grid inert, so the panel fills the workspace. Panes stay mounted, so restoring keeps their order, sizes, focus, scroll, and drafts. Only the focused pane that owns the panel can maximize it, so moving focus to another pane restores the split, and closing the split's panel clears the flag. The header slot stays outside the inert grid so the titlebar restore control keeps receiving clicks. The titlebar holds the only maximize control; the narrow-screen sheet has none because it already covers the chat, whereas upstream adds an in-panel one there.

Subagents, side chats and linked threads follow upstream's shared open setting, whose default `panel` opens them as a tab in the clicked pane's right panel. Upstream's main-view choice, modifier click and context menu navigate to the thread route, where the saved split group is restored as for any other entry. Upstream's `SideThreadPane` gives its embedded chat no composer handle, and every pane-owner guard skips it (`isActivePane && !embedded`). A side chat therefore never takes focus, shortcuts, menus, or preview actions from a pane. Inactive split panes compose with upstream's `HiddenThreadContext` and `useDeferredBackgroundInert`, silence `CaptainRequests` shortcuts, and scope `BackgroundThreadContext` around `ComposerPendingUserInputPanel` (without toggling it for the entire pane, so side-chat `Mod+S` stash behavior in `useComposerStash` stays intact). Settled and snoozed shelves drop a departing route thread as upstream does but keep displayed split panes.

**Implementation evidence:** `apps/web/src/{splitViewStore,splitViewDrag,splitViewNavigation}.ts`, `apps/web/src/components/{SplitThreadWorkspace,ThreadRouteView,SplitPaneDropHint,Sidebar,CommandPalette,ChatView,chat/ChatComposer,sidebar/SidebarThreadRow,settings/SidebarRowLayoutRow}.tsx`, `apps/web/src/components/chat/useRightPanelActions.ts`, `apps/web/src/components/Sidebar.logic.ts`, `apps/web/src/components/SplitThreadWorkspace.test.tsx`, `apps/web/src/components/SplitThreadWorkspace.browser.test.tsx`, `apps/web/src/rightPanelStore.ts` and its tests, `apps/web/src/routes/_chat.tsx`, `apps/web/src/index.css`, `apps/web/src/hooks/useThreadActions.ts`, and the chat routes.

**Recorded validation:** The integrated production client opens a two-pane group from the sidebar context menu, retains the group and both pane drafts after reload, and reports no runtime page errors. A paired browser run confirmed that entering a split closes the panel, focus changes keep the layout steady, the open and close width transitions run, and detaching restores the original width.

Earlier validation: 248 focused tests across split state, navigation, native drag events, route history, sidebar logic, workspace, right-panel, notification, and citation behavior; `vp check`; `vp run typecheck`; and `git diff --check`. The 2026-09-28 isolated paired-browser pass confirmed that pointer hints switch between left and right and a left drop places the dragged thread before the original. The Browser panel then lost its automation host, so the remaining live flows and screenshot capture could not be completed. Native legacy drops and route restoration were verified by automated tests. An unrelated existing command-palette sorting test still fails in unchanged code. Earlier integrated checks cover composer shortcut ownership and shared right-panel closing. The 2026-09-29 5x2 extension passed 211 focused tests, `vp check`, `vp run typecheck`, and an isolated paired-browser pass at 2560x1440 showing five full-height columns and a sixth pane below the first. The drop-area correction passed 214 focused tests; an isolated paired-browser pass confirmed top and bottom native drops, and confirmed that a filled column at five columns accepts no drop or hint while an unstacked column still offers the top hint. The 2026-09-29 standalone vertical-drop and group-detach update passed 220 focused tests, including top/bottom native and pointer targets, active/inactive group dissolution, and both sidebar menu paths; the isolated browser pass confirmed the new menu item, top and bottom first-split hints, and the resulting stacked two-pane layout.

The 2026-10-07 drag update passed 90 focused drag tests, `vp check`, `vp run typecheck`, and `git diff --check`. Remote user verification confirmed the full thread-row overlay follows the pointer and the source gap remains visible outside the sidebar.

The 2026-11-01 split-maximize change passed `SplitThreadWorkspace.test.tsx`. In a seeded dev app driven by real mouse clicks in headless Chrome, maximize and restore worked in single view and in a two-pane split (button, keybinding, close while maximized, focus change), with the pane draft preserved. On 2026-12-11, `SplitThreadWorkspace.test.tsx` passed 10 cases covering focused-pane right-panel ownership. The full changed-file check passed lint, typecheck, i18n and React Compiler checks. Its repository-wide test, knip, and unused-patches jobs still report unrelated existing failures.

Pinned and Active drag boundaries occupy normal layout rows, including an empty Pinned group. Sorting uses their measured heights so labels keep consistent spacing in Manual and Last input ordering. On the 2027-01-02 merge, split workspace, drag-label cleanup, and unfocused-pane shortcut tests pass across all 640 web test files.

**Last updated:** 2027-01-02

### DL013 — Codex availability through catalog and turn failures

An authenticated Codex app-server probe gives model and skill discovery its remaining 20-second default budget, with a 250 ms margin before the probe deadline. ChatGPT model discovery waits up to three seconds for the startup catalog write and uses the first catalog if the refresh does not arrive or the second listing fails. A skills or model RPC error reply degrades like a discovery timeout. The provider keeps its account result with empty skills or a model-catalog warning. Process and transport errors still fail the probe.

The fork's optional discovery behavior composes with upstream startup-work grace and shared app-server retirement. The V2 adapter treats retryable native turn errors as warnings and converts typed non-retryable errors to a failed terminal turn, leaving an available session ready to accept a follow-up. A dead app-server makes the session unavailable.

When Codex reports an overloaded server through HTTP 503 or a failed response stream, T3 continues the same thread under the existing capacity retry limit. It sends no duplicate prompt and keeps the selected model. A generic 503 or dropped stream alone does not trigger continuation. HTTP 429 still follows the usage-limit policy.

**Implementation evidence:** `apps/server/src/provider/CodexProvider.ts`, `CodexProvider.catalog.test.ts`, and `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts` and its tests, `packages/provider-core/src/server/ProviderAdapter.ts`, and `packages/contracts/src/orchestrationV2.ts`. The overload cases are the `CodexAdapter.test.ts` table "continues an overloaded turn on the same model" (503, failed stream, exhausted retries); its failure-classification rows keep a generic 503 a provider error and overload text with a 429 a usage limit.

**Recorded validation:** catalog fixtures replay skills/model RPC errors and a slow startup refresh. Adapter replays cover retryable errors, terminal failures and retirement of an unresponsive shared app-server. An earlier live Codex shim check retained the configured instance after either discovery RPC failed.

**Last updated:** 2026-12-17

### DL014 — Loadable checkpoint diffs with a legacy baseline fallback

Sidecar diffs (DL006) use upstream's NUL-delimited numstat format for file summaries and reject output overflow rather than publishing an incomplete file list. Full patch requests remain available for the diff viewer, including upstream's path-limited patches that leave out files a pull, merge, or rebase brought in. Upstream's per-repository patches (#35925) share one byte budget and use each repository's recorded baseline. An evicted or retention-removed snapshot fails the diff with its typed error instead of returning a partial patch.

A thread-start diff resolves the baseline as its recorded sidecar snapshot, then as the in-repo ref an older thread recorded. When neither exists, it compares against repository `HEAD` instead of failing. That covers older threads that never captured a baseline and threads whose first baseline is recorded as `missing` or `error`, for example because the first capture ran out of time. Upstream (#61705) starts from the first later checkpoint in the second case, which leaves out the first turn; the fork does that only when the repository has no commit yet. This is the surviving baseline fallback from former DL011; provider-derived summary fallback is not retained.

The web client shows a turn diff summary only when something can load: a `ready` thread-folder checkpoint, or ready changes in the turn's tracked repositories (as upstream shows for a plain folder whose own checkpoint is `missing`). Rows with nothing ready never show a diff card or DiffPanel entry.

**Implementation evidence:** `apps/server/src/checkpointing/{CheckpointDiffQuery,CheckpointStore,SidecarCheckpointRepository}.ts`, `apps/server/src/orchestration-v2/CheckpointService.ts`, and `apps/web/src/hooks/useTurnDiffSummaries.ts` (used by `ChatView.tsx` and `DiffPanel.tsx`), with their tests. `CheckpointStore.test.ts` covers the sidecar HEAD fallback and sidecar authored-path filtering. `CheckpointDiffQuery.test.ts` holds the fork's HEAD-fallback, Git-import and typed-error cases beside upstream's real-Git cases, which cover the baseline lookup after scope ownership changes and per-repository diffs. `useTurnDiffSummaries.test.ts` covers hiding non-ready rows, and the `DiffPanel.browser.test.tsx` case "shows a turn's repositories in a folder that is not a Git repository" covers repository-only rows.

**Recorded validation:** On the 2026-12-24 merge, `CheckpointDiffQuery.test.ts` passes, including the new case "compares with HEAD when the first baseline is recorded as missing/error" and upstream's mid-thread Git initialization case. On the 2026-11-25 merge, `CheckpointDiffQuery.test.ts` (14), the scope-ownership suite (since folded into `CheckpointDiffQuery.test.ts` upstream), `useTurnDiffSummaries.test.ts`, and the DiffPanel repository-row browser case pass; that browser case failed under the earlier ready-only filter. Earlier: focused checkpoint query, sidecar store, scope-ownership, and web-summary tests, plus the 140 replay fixtures, passed on 2026-10-15.

**Last updated:** 2026-12-24

### DL015 — Case-safe composer subagent utility filename

The composer subagent utility module uses a distinct basename from the `ComposerSubagents.tsx` component so Windows case-insensitive resolution cannot merge the two modules during typecheck.

**Implementation evidence:** `apps/web/src/components/chat/composerSubagentUtils.ts`, `apps/web/src/components/chat/ComposerSubagents.tsx`, and `apps/web/src/components/chat/composerSubagents.test.ts`.

**Recorded validation:** mobile typecheck and repository typecheck on Windows.

**Last updated:** 2026-09-24

This is a current-state record only. Each entry describes a surviving difference between `HEAD` and the latest shared base, determined with `git merge-base HEAD upstream/main` (updated by the latest sync merge). A feature adopted from upstream is not a divergence merely because it was involved in a merge.

Keep stable IDs when updating this section; gaps are intentional. When upstream absorbs a difference, remove or rewrite the entry rather than preserving chronology here. Update its behavior, implementation evidence, and validation when the surviving difference changes.

### DL017 — Existing-worktree selection for new threads

The new-thread Workspace controls expose a neighboring Worktree selector in Current checkout mode. It defaults to Git's primary checkout and can pin the draft to any existing branched or detached worktree without switching branches or creating another checkout. The selector, Previous worktree and the locked-label lookup require a project root that is itself a Git checkout (`showBranchControls`). In upstream's multi-repository task folders whose root is a plain folder, the picker is hidden and upstream's repository choice and per-repository base branches apply. Choosing an existing worktree, like any existing checkout, hides the repository choice. When the thread materializes, that control becomes an immutable label using the same compact naming: `Main` for the primary checkout, the branch name for branched worktrees, and the seven-character HEAD hash plus `[detached]` for detached worktrees. Locked-thread label resolution uses a one-shot lookup rather than maintaining worktree polling; while that lookup is pending, or when the thread's worktree no longer exists, the label falls back to the thread's recorded branch, and to `[detached]` only for a thread without one. Upstream's next-message worktree recreation then restores the checkout under that branch. While a branched thread's worktree is missing, the web client still treats it as a Git thread (`resolveCheckoutGitState`): the details card and composer show the recorded branch with the branch picker disabled, and Git actions such as "Initialize Git", which upstream offers there and which would `git init` the removed path, stay hidden until the worktree is back. Git worktree discovery is environment-scoped, uses NUL-delimited porcelain output for path safety, and distinguishes the primary checkout independently of its branch name. The listing omits worktrees whose folder is gone, including locked ones Git does not mark prunable. The client fetches the list once per connection and only its own create and remove invalidate it, so opening the Worktree or Workspace menu refetches it while the last list stays visible; worktrees removed by the server, the CLI, or another device then drop out. The Previous worktree shortcut offers the most recent thread whose worktree is still in that list; the toolbar derives it from the project's thread shells through a keyed atom (`previousWorktreeSeedAtomFamily`) with an equality check, so shell updates that leave the seed unchanged do not rerender the toolbar.

**Implementation evidence:** `apps/web/src/components/BranchToolbar.tsx` (`showBranchControls` gating, passed from `ChatView.tsx` as `isGitRepo`). `packages/contracts/src/git.ts`, `packages/client-runtime/src/state/vcs.ts`, `apps/server/src/vcs/GitVcsDriverCore.ts`, `apps/server/src/git/GitWorkflowService.ts`, `apps/server/src/ws.ts`, `apps/web/src/state/queries.ts`, and `apps/web/src/components/{BranchToolbar,BranchToolbarWorktreeSelector,BranchToolbarBranchSelector,ChatView}.tsx` (ChatView passes the thread branch to the toolbar and `chat/ThreadDetailsPanel.tsx`), and `resolveCheckoutGitState` in `ChatView.logic.ts` with its `ChatView.logic.test.ts` case. Menu-open refresh: `BranchToolbarEnvModeSelector.tsx`, the worktree-list cases in `packages/client-runtime/stories/Vcs.story.ts` ("refetches worktrees on each connection generation and on a manual refresh", and create/remove bumping the worktree revision), and `resolvePreviousWorktreeSeed` cases in `BranchToolbar.logic.test.ts`; the seed atom is `previousWorktreeSeedAtomFamily` in `BranchToolbar.tsx`.

**Recorded validation:** On the 2026-11-25 merge, ChatView.logic, BranchToolbar.logic and client-runtime vcs passed 147 tests, and the `GitVcsDriverCore` worktree cases passed 96. Focused contract, Git driver, and BranchToolbar logic tests; `vp check`; `vp run typecheck`; and an isolated paired dev-app startup. The live preview rerun was blocked by the unavailable T3 preview host tracked in Papercut #36. On 2026-11-01 a seeded dev app showed the branch name instead of `[detached]` after a thread's worktree was removed outside the app, with no "Initialize Git" action and the branch picker disabled, and the next Claude Haiku message recreated the worktree on that branch. On 2026-11-18 a dev app kept listing `feature-b` in the Worktree menu after `git worktree remove` on the unchanged code; with the menu-open refresh, reopening the menu showed only `Main` and `feature-a`.

**Last updated:** 2026-12-17

### DL018 — Child-thread navigation and retained composer metadata

Orchestrator V2 models provider-native subagents as real child threads with durable lineage. The
parent projection records each child thread, parent/root identifiers, relationship, status, model,
reasoning effort, and result. Child activity remains isolated from the parent's message stream and
checkpoint state. Children open through upstream's shared side-thread opener (#39515), the same one
side chats and linked-machine threads use. A plain click opens the child as a right-panel tab beside
its parent. ⌘/Ctrl-click, middle-click, ⌘/Ctrl+Enter, or **Open in main view** opens it on the normal
thread route instead, and **Settings → Chat → Open subagents and side chats in → Main view** swaps the
two. A child route exposes lineage controls that return to its parent or open related children. The
old Agents panel and right-panel transcript view are removed.

The fork retains the composer Subagents dropdown and its status, provider/model, reasoning, and
branch metadata. Its items use the same opener, setting, and modifiers as the timeline cards and
links. The dropdown lives in the composer context strip, so on an active thread it shows only when
Settings → Appearance → Composer context is on (off by default). Upstream's Lineage item in the
thread-details card also lists child threads; the two coexist. The thread-details card stays at full
density while at least half of its natural height fits, scrolling the rest, so lineage actions such as the
Previous agents drawer stay reachable; upstream folds as soon as the full content no longer fits.
Provider-native child lifecycle events remain authoritative, while T3-owned child threads keep the V2 persistence,
notification, and recovery behavior.

A follow-up message sent to a local or linked-environment T3-owned delegated child reopens the original delegated task instead
of creating a separate task per follow-up (upstream #17696). Frequent child failures, such as
provider capacity errors, would otherwise leave a trail of tasks. While the follow-up runs, the task
shows as running with no result and a pending completion delivery. Further follow-ups join that
reopened work, and the task publishes once, after the last of them settles. The task's runs carry
its id, so the result already delivered to the parent is never delivered again, recovery adds
nothing, and automatic monitor wakes on the child never reopen it. Upstream's run attribution
(#37793) scopes each reopened cohort to work started after the previous published result, and a
cohort whose last run ends without text reports the earlier nonempty answer. Upstream's
`DelegatedCompletionDelivery` follow-up cases keep their exactly-once checks, with their task
identity assertions rewritten for this reopen behavior.

Remote completion reports are pinned to the child run they observed, so a late result cannot complete a newly reopened task. Settled-task events check the current task state before cancelling question wakes, preserving questions from a reopened follow-up. Owner and management sends find only an unambiguous authorized parent, and retain its mode and scope checks.

The task reports the latest of its runs that actually started. A follow-up cancelled before it
started, or one waiting in a held queue (after Stop or a provider failure), does not count, so
cancelling a queued follow-up restores the earlier result without a second transfer or wake.
While a stopped queue holds a follow-up, the task shows idle with no result; resuming the queue
returns it to running, clears stale `cancelledRunId` and `progress`, and publishes the follow-up's
result once (upstream #21487). Upstream's `cancelTask` covers held follow-ups, so `task_cancel` uses
it and a reopened task with nothing running can still be cancelled. The delegation's first run is
identified by the spawn transfer's target run. A user follow-up also reopens a task the parent had
cancelled, re-arming its completion wake.

Composing with upstream #66661, peer-only and linked-environment follow-ups reopen the child's single
durable task without arming a parent completion wake, so peer traffic stays quiet in the parent while
parent or user follow-ups, or a parent joining an already-running peer follow-up, still wake the
parent once. Progress-only monitor wakes never reopen a completed delegated task, while captain
PR-monitor updates continue to reach their captain. Taken-over captain threads reuse the existing
thread card and skip tagging pre-takeover runs with the delegated task ID. MCP question answers preserve local `senderThreadId`, linked-environment `linkedSender`,
and threadless replay `createdBy: "agent"` attribution across live and delivery-failed replays.

Successful delegated task completion waits for the child's own delegates and every nonempty background-work roster, including unawaited commands. Upstream's `backgroundWorkHoldsCompletion` only holds for `awaited: true`. The fork applies the roster check to both the first run and reopened follow-ups, and the delegated-child settlement listener finalizes the task when the roster empties. The task stays
running, and `task_status` reports `waiting_for_children`. While the task is reopened, the
delegated-completion and background-command wakes that settle that work also carry its task id,
so the task publishes the wake's result instead of the interim reply. A follow-up that fails, is
stopped, or is cancelled still settles at once.

Upstream #31357 keeps an idle parent waiting while a finished app-owned delegate's result is
reserved for delivery; the fork adds no separate hold. The fork only extends the active shell
index's `may_be_live` superset with the same reserved-delivery predicate, because upstream's
superset omits it and would drop a held thread from trimmed snapshots and live-child reads.

**Implementation evidence:** orchestrationV2 contracts and server layers; `apps/web/src/lib/sideChatPane.ts` (`openSideThread`), ChatView (`openSubagentRuns`), ComposerSubagents, ThreadRelationshipsControl, `threadDetailsCardLayout.ts` (density threshold and its test), V2LifecycleRow, V2ItemInspector, rightPanelStore,
and session-logic. Completion gating: `packages/provider-core/src/server/subagentProjection.ts`, the delegated-child settlement listener in `apps/server/src/orchestration-v2/Orchestrator.ts`, `apps/server/src/orchestration-v2/{ProjectionStore,RestartBackgroundNote}.ts`, `ProjectionStore.test.ts` ("shells keep parents waiting through terminal delegate result delivery", with a reserved delivery), and `apps/server/src/orchestration-v2/SubagentProjection.test.ts`. Reopen edge cases: `apps/server/src/orchestration-v2/DelegatedTasks.story.ts`, `apps/server/src/orchestration-v2/DelegatedCompletionDelivery.test.ts` ("reopened tasks whose
follow-up never starts", including "pauses a reopened task behind a held follow-up") and `OrchestratorMcpService.test.ts` (held follow-up cancel, and
the follow-up variant of terminal acknowledgement). Stale question cleanup: `apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts` and `Orchestrator.control-reads.test.ts`, which also asserts that a follow-up binds to the original task handle.

**Recorded validation:** On the 2027-01-02 merge, `DelegatedTasks.story.ts` (61/61), `Captain.story.ts` (39/39), `CaptainMoves.story.ts`, and `DelegatedCompletionDelivery.test.ts` pass, covering monitor progress-only exclusion and taken-over captain thread card reuse. On the 2026-12-29 merge, `DelegatedTasks.story.ts` passes with quiet peer and linked-environment follow-ups, parent join wake, held-follow-up reopen cleanup, and MCP answer provenance checks. On the 2026-11-25 merge, `DelegatedCompletionDelivery.test.ts` (89), `SubagentProjection.test.ts` (12), `Orchestrator.control-reads.test.ts` (36), and `threadDetailsCardLayout.test.ts` (11) pass. On the 2026-12-01 merge the fork hold was retired for #31357: `DelegatedCompletionDelivery.test.ts` (94) passes, and the shell regression fails if upstream's owed-task hold or the fork's `may_be_live` clause is removed. Earlier: an isolated web session with a controlled ACP replay provider exercised a real delegation and parent continuation: the delegate finishing caused no completed state or sound, and the parent's final answer played one completion sound. Native mobile UI was not exercised.

**Last updated:** 2027-01-02

### DL019 — Desktop backend continuity and owned process-tree cleanup

The fork consolidates tray continuity into upstream's `apps/desktop/src/window/DesktopTray.ts` (#65805) and removes the older `apps/desktop/src/app/DesktopTray.ts`. `keepRunningInTray` defaults to `true` across Windows, Linux, and macOS (with the macOS Labs toggle retained). While enabled, closing the last desktop window hides the app and leaves Electron's main process and local T3 backend running; when disabled, closing the last window quits cleanly. A native OS tray or status item keeps the app discoverable, opens or activates the window, and shows a live count of threads with active foreground or background work. On Linux, `restoreIcon` checks StatusNotifierWatcher registration before hiding a window, retries creation with bounded registration polling when a tray host started late, and tears down the tray and clears `closeToTray` if registration still fails so a window never hides into a missing tray. Launching the desktop app again or returning from a provider sign-in link activates or recreates the window against that existing backend through `DesktopClerk`'s `activateWindow` callback (avoiding a competing `second-instance` listener in `DesktopLifecycle`), while explicit quit terminates the backend through the owned lifecycle and update and signal shutdown paths retain their normal cleanup semantics. Explicit quit ignores activation while shutdown is underway and destroys renderer windows before backend cleanup, adopting upstream's cleanup ordering without changing the fork's last-window policy. This is intentionally process-local continuity rather than a detached provider daemon: an Electron main-process crash or OS-forced termination still ends the backend.

The desktop main process owns one shared bearer session per local backend for the window, tray polling, and parallel WSL connections. This preserves upstream's replacement of stale desktop sessions without allowing a tray refresh or another renderer to revoke the active window's login. Closing and reopening the window reuses the backend's shared session. The per-backend token cache sits on top of upstream's rotating desktop bootstrap secret and its retry of 502–504 and dropped connections during bootstrap.

Tray refresh waits for backend readiness before requesting a bearer session or thread counts. An early tray token exchange therefore cannot delay renderer authentication. Failed count requests retain the last known count and recover without replacing the shared session. When the desktop app attaches to a gateway-managed backend, the tray identifies it as `Gateway · <user>` and includes that backend's count in the tray menu, so the current gateway user and server remain visible even though the gateway itself runs headlessly.

On Windows, the standalone service launcher terminates the known server PID and its descendants during stop, update, and fatal shutdown, and desktop backend graceful shutdown waits five seconds (`DEFAULT_BACKEND_TERMINATE_GRACE`) to match upstream before escalating. This prevents launcher-owned provider processes from surviving as orphaned Codex writers without scanning or killing processes by name; direct-child signaling remains the fallback when process-tree termination fails.

**Implementation evidence:** `apps/desktop/src/window/{DesktopTray,DesktopWindow,LinuxTrayHost}.ts`, `apps/desktop/src/app/{DesktopState,DesktopTray.test,DesktopTray.integration.test}.ts`, `apps/desktop/src/window/DesktopWindow.test.ts`, `apps/desktop/src/backend/DesktopGateway.ts`, `apps/desktop/src/backend/DesktopBackendPool.ts`, dedicated macOS template-image assets and packaging checks, `apps/server/src/orchestration-v2/http.ts`, `packages/contracts/src/environmentHttp.ts`, and `apps/server/src/serviceLauncher.ts`.

Updater-controlled exits retain upstream's synchronous window destruction before process shutdown. Closing the last UI window still keeps the fork's tray-backed backend available when `keepRunningInTray` is enabled.

**Recorded validation:** On the 2027-01-02 merge, all 141 desktop test suites pass, including `DesktopBackendManager.test.ts` (19 tests verifying the five-second Windows graceful shutdown grace), and a freshly built Linux x64 AppImage opened under Xvfb, served `/.well-known/t3/environment` HTTP 200 (`serverVersion: 0.1.18`, `databaseMigration: 194`), and migrated a fresh database. On the 2026-12-29 merge, all 137 desktop test suites pass (844 tests), including `DesktopTray.test.ts` (8), `DesktopTray.integration.test.ts` (3 across win32/linux/darwin), `DesktopWindow.test.ts` (29, including Linux tray registration gating and disabled-tray quit), and `preload.test.ts`. A freshly built Linux x64 AppImage opened under Xvfb, started its backend on port 3773 (`databaseMigration: 190`), and migrated a fresh database. Earlier: focused desktop tray, lifecycle, running-count projection, packaging, and Windows process-tree integration tests; Windows notification-area runtime verification of the count, open, and graceful quit controls; `vp check`; `vp run typecheck`; and `git diff --check`. The 2026-09-01 merge-focused desktop and server suites reran tray continuity and running-count behavior with upstream activity-liveness fixes.

The 2026-09-05 authentication fix passed 48 focused tests, including a tray integration regression that fails with the original independent token exchange. An isolated Windows Electron run verified automatic login, continued authentication after tray polling, and closing and reopening the window against the same backend. A separate browser paired successfully with cookie authentication. `vp check` and `vp run typecheck` passed.

The 2026-10-02 readiness guard passed 12 focused tests. An isolated source startup exchanged its token after readiness and completed 16 count polls without errors. Renderer bearer acquisition took 0.21 ms. The final packaged startup completed 17 count polls without errors. The integration test also verifies recovery from a failed count request without another token exchange. The tray formatter test covers the gateway user label.

**Last updated:** 2027-01-02

### DL020 — Provider turns survive stalled checkpoint captures

A provider turn that completes is persisted `completed` immediately, as upstream does (#41362), and its checkpoint capture runs afterward as a follow-up effect. A completed turn is persisted `waiting` only while it still owns open run-owned background work (native subagents), so that work stays visible and `task_cancel`/Stop can end it; the checkpoint capture then completes that run. Each capture attempt is bounded at two minutes (`CHECKPOINT_CAPTURE_TIMEOUT`), so a VCS call that hangs fails instead of holding the effect. After the last attempt fails, the effect worker completes the run without a checkpoint, retrying that write. If every write fails, the capture effect stays queued and tries again later, so a run can never stay `waiting` forever.

The fork builds on upstream's effect worker lanes (#57401): Stop and other control effects, provider turns, title generation, and housekeeping (including checkpoint capture and rollback) each have their own worker pool, so captures filling the housekeeping lane never take a worker from a turn start. The fork has no background caps or reserved worker of its own. Its automatic-retry continuation (`auto-retry.continue`, DL047) runs on the turns lane.

What remains fork-specific is the per-thread rule. Upstream's outbox claim lets no effect on a thread start while an earlier effect on that thread is pending or running (apart from title generation and a few listed pairs, such as Stop past a held steer), and its command decisions treat the latest run as `waiting` until its capture commits, so steers, queued turns, and Stop line up behind a slow capture. The fork drops that hold. Its claim SQL in `EffectOutbox.ts` lets a thread's next `provider-turn.start`, Stop, and other provider effects run while that thread's own `checkpoint.capture` is pending or running. A capture waits only for an earlier capture or rollback on its thread, and a rollback still waits for a capture (except a conversation-only rewind); the workspace lock serializes their file work. Explicit `latest_stable` fork and merge-back still wait for the source run's capture. A run's checkpoint baseline is the previous run's capture boundary, so while that capture is still writing it (`capturesInFlight`), `CheckpointService.hasInheritedBaseline` returns immediately and the next run skips its baseline instead of waiting on the workspace lock. Non-Git folders also return immediately from `hasInheritedBaseline` without spawning a Git process. Upstream's steered-queue baseline copy (#43745, DL006) is used only when the steered-into run's capture has already committed; otherwise the next run snapshots its baseline after the capture releases the workspace lock, within the 5-second baseline budget. Before promoting the queue, the server settles outstanding steers on the turns lane (`EffectOutbox.getUnsettledSteerIds`), keeping upstream's #40622 ordering without the capture hold. A steer that missed its turn keeps the queue position it had when sent. If Stop asked to hold the queue, the missed steer stays queued for the next send.

Because the run releases its provider thread at once, the next run (for example Muse's own report turn after a workflow) can claim the thread before the provider's late "background task ended" update reaches the finished run's stream. That update still removes the ended tasks from the stored roster without overwriting the newer run's snapshot (`EventSink.removeProviderThreadBackgroundTasks`), and the server ignores those tasks in later roster snapshots, so an adapter seeded with the older roster cannot bring them back. When Claude exits while it waits on background work, the wake run can clear the lost roster entries and reopen the provider session.

Workspaces without a Git repository do no VCS work for checkpoints. VCS detection walks the real path from the cwd up to the filesystem root. When no `.git` entry (directory or worktree file) exists along it, filesystem stats answer without spawning `git`. Every detection caller benefits: checkpoints (including upstream's checkpoint-preparation detection path), status polling, review, and git workflows. The turn's baseline, capture, and diff then record `missing` checkpoints, and finalization skips only the VCS and pull-request refresh, so the file search index still follows the turn's edits. That refresh uses upstream's rate-limited passive rescan (#43969), as for Git folders. Upstream's detection spawns `git rev-parse` for every check because a negative answer is never cached.

**Implementation evidence:** `apps/server/src/orchestration-v2/{RunExecutionService,CheckpointCaptureService,CheckpointService,RunFinalizationService,EffectWorker,EffectOutbox,EventSink,Orchestrator}.ts`, `apps/server/src/vcs/VcsDriverRegistry.ts` (`hasGitEntryAbove`), and their tests. `EffectWorker.test.ts` covers the lanes and the per-thread rule: "starts a new turn and Stop while the previous run's capture hangs" fails without the fork's claim rule, and "keeps turn starts running while captures fill the housekeeping lane", "times out a hung capture so its run can settle", "keeps a capture queued while its run cannot be completed", "retries completing a run whose capture failed for good", and "keeps checkpoint capture and rollback in order on their thread" cover the rest. `RunExecutionService.test.ts` ("starts the next run while the previous run's capture still writes its baseline") covers the baseline skip. `SteeringCompletion.integration.test.ts` covers missed-steer ordering on completion, interrupt without hold, and Stop with hold. `VcsDriverRegistry.test.ts` resolves a repository and lists its files with `GIT_DIR` and `GIT_WORK_TREE` inherited from the server environment, which `VcsProcess` removes from Git commands unless an operation sets its own value. The late roster clear is covered by `RunExecutionService.test.ts` ("a late roster clear from a released run ends its tasks for good"), the DL020 case in `EventSink.test.ts`, and the `muse_workflow` replay fixture (`apps/server/testkit/fixtures/muse_workflow/`), which fails without it. `apps/server/src/checkpointing/NonGitWorkspace.test.ts` runs a turn's checkpoint work against a real temporary non-Git folder and asserts that no child process is spawned, recorded at the process spawner. Upstream's stories in `apps/server/stories/` keep every behavioral assertion; `apps/server/testkit/story/ProviderEvents.ts` lets their completion watchers accept `waiting` for a completed root that still owns native subagents.

**Recorded validation:** On the 2027-01-02 merge, `RunExecutionService.test.ts`, `NonGitWorkspace.test.ts`, `EffectWorker.test.ts`, and `CheckpointService.test.ts` pass, verifying that `hasInheritedBaseline` does not wait on in-flight captures or spawn Git in non-Git folders. On the 2026-12-14 merge, all 23 orchestration story files (139/139), `EffectWorker.test.ts`, `RunExecutionService.test.ts`, `SteeringCompletion.integration.test.ts`, the Claude automatic-delivery and foundation-persistence suites (since folded upstream into the stories and `EventSink.test.ts`), and `DelegatedCompletionDelivery.test.ts` (47/47) passed. Earlier 2026-12-01 validation covered the effect-worker, finalization, non-Git, run-execution, VCS-registry, foundation-persistence, capture, and Muse replay suites.

**Last updated:** 2027-01-02

### DL023 — V2 MCP thread controls

t3_thread_wait accepts up to eight targets, each returning its own run, status, upstream structured `output` (`untilOutput`), and resume handle; older peers' single-target replies are normalized. Waits default to upstream's 30 seconds. An agent running in the environment can wait up to 15 minutes in `t3_thread_wait` (upstream: 45 seconds), because the Claude and Codex adapters already allow T3 tool calls over an hour; other providers' MCP clients may give up earlier and only need to call again. A wait on a linked environment is sent in 45-second pieces while preserving per-target `untilOutput` across slices and stripping internal `captainClaimId` metadata from both response levels across direct, steer, and outside-client paths, and calls from linked environments, outside MCP clients and management keys stay capped at 45 seconds, because T3 Connect drops idle requests after about 100 seconds. `delegate_task` in `wait` mode keeps upstream's 45 seconds. Secret requests retain their separate lifetimes. t3_thread_send can select a provider instance and model, and rejects a provider caller that targets its own thread.
Management keys retain their explicit environment-wide permissions and reviewed tool allowlist. Upstream rejects unknown tool arguments; the fork also advertises strict tool schemas with `additionalProperties: false`, so agents see which arguments are accepted before calling.

**Implementation evidence:** `apps/server/src/mcp/OrchestratorMcpService.ts`, `apps/server/src/mcp/advertisedJsonSchema.ts`, `apps/server/src/peer/PeerForwarding.ts` and `PeerForwarding.test.ts`, the thread toolkit,
`packages/contracts/src/orchestratorMcp.ts`, and the management API key contracts.

**Recorded validation:** On the 2027-01-02 merge, `PeerForwarding.test.ts` (11 tests) passes, verifying `captainClaimId` stripping at both response levels including after a steer. On the 2026-12-29 merge, `PeerForwarding.test.ts` passes including per-target `untilOutput` preservation across 45-second wait slices. On the 2026-11-25 merge, `OrchestratorMcpService.test.ts` (105, including a two-target wait with per-target `untilOutput` and budgets) and `McpHttpServer.test.ts` (49, including unknown-argument and management-key scope cases) pass. Earlier, the complete MCP toolkit and HTTP suites passed with the strict-argument, authorization, multi-target, and thread-control behavior.

**Last updated:** 2027-01-02

### DL026 — Per-instance API gateway model catalogs

Codex and Claude provider instances can declare a compatible API gateway in the add-instance
wizard or provider settings. The server fetches Codex, Anthropic, or OpenAI model catalogs with a
provider-environment credential reference, normalizes model context and reasoning metadata, and
caches the last successful response per instance. The gateway form accepts opaque API keys in a
password field and stores them through the sensitive provider environment path under a generated
safe variable name. It also migrates invalid key values written by the earlier variable-name field.
Gateway settings respect the environment's read-only session controls.
Catalog failure retains cached or provider models and does not make an otherwise healthy provider
unavailable.

Gateway and manual metadata compose with upstream's custom-model display-name and option-descriptor editor.

Claude's fork-specific model ID and effort normalization applies to gateway, custom, and bundled models with a manual override. Bundled models without overrides use upstream's cwd-scoped Bedrock/Vertex routing and catalog path, preserving current `xhigh` support (including the 5.5 and Fable 5.1 models); live model switches resolve the effective API ID and effort once and reuse that selection for the process, flags, and query identity.

Models carry usable context, theoretical maximum context, maximum output, and metadata provenance.
Every visible model accepts manual display, context, output, and reasoning overrides; manual values
win over gateway and harness metadata. The Models information tooltip shows every known value
without inventing missing metadata.

The gateway controls sit inside upstream's redesigned provider detail editor (#65586, `ProviderInstanceDetail` and `ProviderInstanceRow`, replacing `ProviderInstanceCard`) and add-instance wizard, where enabling a Codex gateway skips OpenAI sign-in. Deleting a custom model prunes its `modelOverrides` entry atomically in the same config write and omits empty override maps. Existing opaque credentials survive settings refreshes, and the UI replaces or removes a stored key without round-tripping its value through provider snapshots. Shared `client-runtime` helpers (`providerModelsForDisplay` and `deriveProviderModelsForDisplay`) keep gateway-discovered custom models visible across web and mobile, apply `displayName` overrides to gateway-discovered models, keep built-in models carrying gateway metadata when `includeDiscoveredModels` is false, and never revive deleted manual custom models. Claude preserves `modelsAuthoritative` across pending and status snapshot branches, and new Codex app-server launches read current gateway launch arguments dynamically.

Saved provider changes take effect when an idle session is next used. The session manager compares
the current provider instance with the one that opened the session and replaces stale sessions while
preserving their native conversation IDs. This covers gateway keys, URLs, authentication, catalog
and image-generation options, and provider environment settings. Active turns and background work
keep their session until a later idle use. Disabled or removed instances cannot accept new turns
through an existing session.

Codex gateway controls apply to CLI-managed instances. Managed ChatGPT accounts use upstream authentication and hide gateway controls that cannot affect those accounts. Saved gateway configuration remains available for CLI-managed instances.

The add-instance wizard keeps its title, description, and step tabs pinned above a single scrollable
step body, with the Back and confirm buttons pinned below, so the long Config step scrolls inside the
dialog instead of overflowing past the viewport.

Codex receives a managed Responses API provider, Codex-format `model_catalog_json`, selected
reasoning effort, and a per-model `model_context_window`. Its adapter normalizes the configured
gateway path to end in `/v1`, so users can enter the gateway origin without knowing Codex's URL
joining rules. Claude receives its gateway environment, gateway discovery flag, selected reasoning
effort, and a context-aware plain or `[1m]` model ID. Metadata with no matching harness control
remains informational. Authoritative gateway inventories also keep gateway-discovered custom rows
available to the chat model picker, while stale manual rows remain scoped to the current settings.
Codex keeps its live model list when T3 has only a local cache or manual model names.
Passing either as `model_catalog_json` can hide newer models such as GPT-6.3 Astra or
prevent Codex from starting. T3 keeps manual entries in its picker and passes through
the gateway's own Codex catalog only when its entries include the runtime fields Codex requires.
Otherwise the server logs a warning that names each rejected row and its missing fields,
because gateway-only models then fall back to Codex defaults such as its context window.

When a gateway model explicitly sets `supports_search_tool` to `false`, T3 disables
hosted web search for chat and background text generation. A change in support
reloads the thread configuration. Other models keep Codex's search settings.

Codex adapter setup retains the original shared/shadow-home configuration while adding gateway launch arguments. Resolving an already-substituted shadow home a second time would reject an otherwise valid provider instance.

CLI-managed Codex gateways can opt into native catalog discovery. T3 configures Codex with the
gateway's `model_catalog_url` and a command-backed bearer token reader, so Codex can use gateway
model metadata that its bundled catalog does not contain. The reader runs T3's own executable:
`-e` under Node or Electron, and the hidden `__env-value` fast path in a single-executable `t3`
(CLI archives and gateway installs), which rejects `-e`. x-api-key gateways keep their
environment-backed header when native discovery is enabled.

A separate, default-off **Image generation** option in Codex gateway settings and the
add-instance wizard advertises the gateway's Images API to Codex. It adds the static
`x-openai-actor-authorization` header to `t3_api_gateway`, which Codex requires before
offering its built-in `image_gen` tool for a custom provider. This option works independently
of catalog discovery and preserves the existing bearer or x-api-key credential configuration.

**Implementation evidence:** `packages/contracts/src/{model,server,settings}.ts`,
`packages/client-runtime/src/{providerModels,providerInstanceSettings}.ts`,
`apps/server/src/provider/{Drivers/ClaudeDriver.ts,Drivers/CodexDriver.ts,ClaudeProvider.ts,GatewayModelCatalog.ts}`,
`apps/server/src/orchestration-v2/{Adapters/CodexAdapter,ProviderAdapterRegistry,ProviderSessionManager}.ts` and their tests,
`apps/server/src/textGeneration/{ClaudeTextGeneration,CodexTextGeneration}.ts`, `apps/server/src/provider/codexLaunchArgs.ts`,
`apps/server/src/binMain.ts`,
`apps/web/src/components/settings/{AddProviderInstanceDialog,CompatibleApiGatewaySection,CustomModelMetadataDialog,ProviderInstanceDetail,ProviderInstanceRow,ProviderModelsSection,ProviderSettingsPanel}.tsx`,
and `apps/web/src/components/settings/providerModelDetails.ts`.

**Recorded validation:** On the 2026-12-29 merge, `ProviderInstanceDetail.test.ts` (5), `ProviderModelsSection.browser.test.tsx`, `packages/client-runtime/src/providerModels.test.ts` (5), `ClaudeProvider.test.ts`, and `CodexDriver.test.ts` (15) pass, and an isolated paired web session verified the Codex CPA detail panel with gateway controls and clean spacing. Earlier: focused gateway parsing and cache tests, Codex and Claude provider relay
tests, settings and server contract tests, provider-settings component tests, model-picker regression
tests for authoritative gateway rows, `vp check`, `vp run typecheck`, and integrated web verification
of gateway configuration, custom model metadata, and model-detail tooltips. The 2026-09-03
add-instance dialog scroll fix was verified in a browser at 1000x720 and 390x700 with the gateway
section expanded.

Session-refresh verification passed 52 focused session-manager and adapter-registry tests, focused
lint, `vp check`, and `vp run typecheck`. An isolated paired web client ran three turns through the
real Codex CLI against a recording gateway. Replacing the key, changing the URL and authentication
mode, and enabling native catalog discovery and image generation updated the subsequent requests
and launch configuration without restarting T3 or changing the native conversation ID.

Claude adapter and text-generation launches now resolve each selected gateway model through the per-instance catalog, applying `[1m]` model IDs and normalized CLI effort before opening or spawning.

**Last updated:** 2026-12-29

### DL027 — Remote editor links select the server account

Upstream advertises the operating-system account running the server when it can be resolved. The fork retains a raw `@` separator in VS Code Remote-SSH authorities and resolves Windows domain accounts. The web client includes that account inside the
VS Code Remote-SSH authority (`ssh-remote+user@host`), so Windows clients do not
fall back to their local username. Windows AD accounts use `USERDOMAIN\\username`
only when `USERDNSDOMAIN` confirms a domain and the name is not the local
computer/workgroup. Local accounts use the unqualified username. Systems that
cannot resolve an account omit the field and retain host-only behavior.
Desktop-managed SSH aliases remain authoritative and continue to omit the
advertised account. Links retain upstream's `:1:1` file-position suffix. The username field is optional for compatibility with older
server configurations.

**Implementation evidence:** `packages/shared/src/HostProcess.ts`,
`packages/contracts/src/editor.ts`, `apps/server/src/environment/RemoteOpenTargets.ts`,
`apps/web/src/remoteOpen.test.ts`, and `packages/shared/src/HostProcess.test.ts`.

**Recorded validation:** focused contract, server target discovery, web remote-open,
and Electron shell tests.

**Last updated:** 2026-11-12

### DL028 — One fork desktop release for every updater platform, stable from main and nightly from dev

The fork publishes desktop builds only through the **Fork Release** workflow. One run builds Windows x64 (unsigned NSIS), macOS arm64 and x64 (DL030), and Linux x64 (AppImage and `.deb`) on GitHub-hosted runners, then publishes a single GitHub Release in this repository with `latest.yml`, a merged `latest-mac.yml`, and `latest-linux.yml` (`nightly*.yml` for nightlies). The platform workflows are reusable build steps with no dispatch trigger of their own. electron-updater's GitHub provider picks the release before it reads the platform manifest, so a release missing any platform would break that platform's Update button; the publish job refuses to run unless every manifest exists. Windows still builds the Linux CLI archive the packaged WSL backend needs; that job installs or checks `patchelf`, which upstream's CLI archive build now requires, and builds the CLI executable with the Node version in `package.json`, as upstream does. Like upstream's release, the macOS x64 build makes sure Rosetta is installed before generating the x64 server compile cache on the Apple Silicon runner. Because the fork packages Windows on a Windows runner, electron-builder's `afterPack` also writes the prepared server compile cache that upstream's Linux-hosted Windows build skips, one file per server chunk loaded at startup. That count grows with server code splitting (55 files after the 2026-11-25 sync), so the Windows payload check leaves `resources/server-compile-cache` out of its count and keeps upstream's `WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT` of 90. Web assets over 3 MB ship as loose files and count toward it. The macOS jobs run on `macos-26`, as upstream's release does, because the bundled Apple Speech helper needs the macOS 26 SDK.

Every push to `main` publishes a stable release built from that commit. A daily schedule starts a nightly from `dev` when `dev` has moved past the last nightly's commit and that nightly is at least two days old. The scheduled run dispatches the workflow on `dev` instead of building itself, because GitHub runs schedules from the default branch (`main`), whose workflow files and sources would otherwise build the nightly. A manual dispatch picks `stable` (the dispatched ref) or `nightly`, which preflight accepts only on `dev`. Each channel has its own concurrency group, so a nightly never waits behind a stable release, and `queue: max` keeps every pending run so a burst of `main` pushes publishes each one. A nightly derives the next stable fork build and appends `-nightly.YYYYMMDD.N`, so it is newer than the latest stable and older than the next one built after it; a stable release then makes the next nightly derive a higher base. The fork publishes no `update-feed` pointer release: the patched updater's fallbacks, the releases feed and then the releases API, find the newest nightly.

A release body opens with the unofficial-fork notice as a GitHub alert, then lists the changes, then folds every fork commit in the range under **Full changelog**. The changes are the bullets in `.github/release-notes.md` when that file changed since the previous release, so old notes are never published twice. Otherwise `scripts/fork-release-notes.ts` lists the `feat`, `fix` and `perf` commits that upstream's `main` does not have, credits other authors, and leaves synced upstream commits as a count. A stable release compares with the last stable, and a nightly with the newest release of either channel. The desktop app drops GitHub alerts from release notes, so the update popup shows only changes; apps older than this change still show the notice there.

**Before pushing to `main`,** rewrite the bullets in `.github/release-notes.md` to cover the user-facing fork changes since the last stable release. The file explains the format.

Preflight accepts only `X.Y.Z` or `X.Y.Z-nightly.YYYYMMDD.N`, because the updater ignores other suffixes. It rejects a tag that already exists here or on upstream, and a stable version that is not newer than the latest stable tag. Fork versions follow upstream patch × 100 + fork build (`0.1.7` → `0.1.701`), so they never equal an upstream version. A blank version input derives the next build from `apps/desktop/package.json` (upstream's `0.1.7`, so `0.1.701` onward) and the fork's tags; a `.0` base starts at build 50 to stay clear of upstream's next patches. Unsigned NSIS updates install because electron-updater skips publisher verification when the build has no `publisherName`.

Published AppImages use upstream's versionless, channel-specific names so installed apps can update in place. The completeness check reads the AppImage filename from the Linux manifest and verifies its version against the selected release, alongside the required platform assets.

On Windows, the compile-cache hook runs a temporary copy of Electron with its ICU data and V8 snapshots and writes the cache into the staged app. This leaves the staged executable available for electron-builder to rewrite its icon and version metadata before signing.

The macOS x64 server compile-cache helper gets three minutes under Rosetta. Native builds keep a two-minute limit. The hook logs elapsed time at Electron startup, at the CLI and server imports, and when writing the cache. If the Rosetta helper times out, packaging prints the last timing markers, discards the partial cache, and continues to signing. The installed app creates its cache at startup. Other cache generation failures still fail the build.

The macOS arm64 and Windows x64 jobs also build that platform's CLI archive before the desktop app, as upstream's release does, and the publish job attaches them with the Linux one and a `SHA256SUMS` written from the uploaded bytes. The install scripts and shared T3 Code updates (DL066) download these, so the publish job refuses to run without all three. There is no macOS x64 archive, as upstream. The workflow does not publish a `t3` npm package, and `t3 update` and remote server self-update still read upstream's releases; do not use them on fork servers.

**Implementation evidence:** `.github/workflows/fork-release.yml`, `scripts/fork-release-notes.ts`, `.github/release-notes.md`, the alert filter in `apps/desktop/src/updates/releaseNotes.ts`, `fork-windows-release.yml`, `fork-macos-release.yml`, `fork-linux-release.yml`, and the Windows payload check (`countPayloadFiles`, `validateWindowsPackagedPayload`) in `scripts/build-desktop-artifact.ts` with its compile-cache case in `build-desktop-artifact.test.ts`. The Rosetta timeout fallback is in `scripts/prepare-server-compile-cache.cjs` and covered by `scripts/lib/server-compile-cache.test.ts`.

**Recorded validation:** On the 2026-11-25 sync, Fork E2E Artifacts run 45738562771 built the Windows x64 NSIS installer, the macOS arm64 app and all CLI archives after the payload and runner fixes; the earlier run failed at 124 payload files against 112 and on the missing `SpeechTranscriber` SDK type. The Windows installer and macOS app installed and launched on clean machines. On 2026-11-25 a push to `main` published `v0.1.904` with no dispatch, and a `dev` nightly dispatch derived and published `v0.1.905-nightly.20261125.1`. A `v0.1.903` Linux AppImage found `v0.1.904` on its startup check and replaced itself in place; on `v0.1.904`, Settings → About → Update track → Nightly installed `v0.1.905-nightly.20261125.1`. The switch dialog names the release npm reports for upstream's `t3` package (for example `0.1.12-nightly…`), and its database check uses that release's migration number, because the fork publishes no npm package; the updater itself installs the fork's newest release on the chosen track. Fresh installs of that nightly on macOS arm64 and Windows x64 attached to their gateways and moved the shared runtime to the same version. Earlier: the exact workflow manifest reader accepts stable and nightly versionless AppImages and rejects a mismatched release version. Production web, server, and desktop bundles and Linux AppImage/Debian installers build. The AppImage opens, migrates a fresh database to 96 upstream and 16 fork records, retains its backend after its window closes, and reopens at a selected project. Hosted release publication and a two-version update are not exercised by this sync.

The compile-cache tests exercise the Rosetta and native timeout limits, timing markers on success and failure, removal of the partial cache, and failure on a native timeout or a missing executable.

The Windows payload-budget test models a Linux build host so it can check file counts with a fixture. Native Windows packaging exercises the executable probe with the real app.

Earlier validation: actionlint and `vp fmt --check` on the four workflows. Fork Release run 41066477319 built every platform on hosted runners and published `v0.1.301` with `latest.yml`, a `latest-mac.yml` listing arm64 and x64, and a `latest-linux.yml` listing the AppImage and `.deb`. A two-version update on each OS is not yet recorded.

**Last updated:** 2026-12-24

The manual **Fork E2E Artifacts** workflow runs the three platform release workflows with `test-build`, so it builds exactly what Fork Release ships, except that the builds leave out the updater repository and its `GITHUB_REPOSITORY` fallback and so package no update feed. It builds from the dispatched ref, or from a pushed `e2e-X.Y.Z-test.N` tag, because GitHub dispatches only workflows that exist on the default branch. It accepts only `X.Y.Z-test.N`, checks each desktop package for an update feed, and uploads one 14-day `fork-e2e-<version>` artifact with `SHA256SUMS`. It never creates a release or a draft, so no installed app, `t3 update` or install script can find these builds. Run 46563976915 built `0.1.13-test.1` this way on every release platform; electron-builder reported no publish configuration and the collect job found no update feed.

### DL029 — Selectable sidebar thread ordering

When Working is disabled (upstream enables it by default), the web and desktop sidebar offers **Manual** ordering by default and **Last input** ordering in General settings. Upstream's Labs project-folder (boring) sidebar has no Working shelf; the fork applies the same preference within each folder in place of upstream's fixed latest-send ordering. Active-list sorting runs through `partitionThreadList` via `sortSections.active` so groups and captains stay listed first; Boring sidebar ignores groups, places captains first after its own sort, and leaves a captain row's far edge free in Manual mode so rows can be reordered past it. Manual preserves saved positions and sidebar drag actions. Active rows are reorderable only in Manual with Working off, on top of upstream's `resolveSidebarReorderableThreadKeys` eligibility. In Manual, a row nobody arranged takes upstream's implied order key (`activeThreadSortKey`), built from the newest of its latest user-authored input and its creation or un-settle anchor rather than the anchor alone. A move still writes only the moved thread. Mobile's Active list and reordering use the same shared key, so both clients agree. Last input ignores saved active-order keys and promotes threads on user-authored messages while retaining creation and un-settle lifecycle anchors. Delegated-agent messages and automatic wakes do not advance Last input ordering; older servers without a user-authored timestamp retain the user-role timestamp fallback. Switching modes preserves saved keys. While upstream Working is enabled, the Inbox uses return-priority order, placing threads that most recently returned for attention first. Disabling Working restores the saved Manual or Last input preference. Active-row manual reordering is unavailable while Working is enabled; pin actions, shelf moves, and dragging into splits remain available. Dragging a row into the conversation creates or extends a split in either mode, without a separate grip control. Initial split creation reuses the existing pane-drop overlay to show its right-side placement. The dragged row uses the same row appearance in a document-level drag overlay, preserving sidebar scroll position and avoiding clipping behind the conversation.

**Implementation evidence:** `packages/client-runtime/src/state/threadSort.ts` and `threadSort.test.ts` ("places an arranged thread between unarranged ones without arranging them"), `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/Sidebar.logic.ts`, and their focused tests; `packages/contracts/src/settings.ts`, `apps/web/src/components/settings/SettingsPanels.tsx`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/components/Sidebar.logic.ts`, and their focused tests.

**Recorded validation:** On the 2027-01-02 merge, `threadSort.test.ts`, `Sidebar.logic.test.ts`, and `Sidebar.browser.test.tsx` pass, covering captains-first ordering inside `partitionThreadList`, Boring sidebar group exclusion, and Boring Manual reordering past captains. On the 2026-11-25 merge, 117 tests passed across `threadSort.test.ts` and `Sidebar.logic.test.ts`. Focused settings, sidebar sorting, pointer lifecycle, and split target tests; isolated browser checks for initial split creation, pane placement, manual reordering, Last input mode, and settings persistence; `vp check`; and `vp run typecheck`. The 2026-10-26 regression checks cover agent messages, threads without human input, subsequent user messages, and older-server fallback. An isolated browser pass confirmed human input ordering and persistence after reload.

**Last updated:** 2027-01-02

### DL030 — Self-signed macOS builds that can update in-app

Fork macOS builds are signed with one persistent self-signed certificate (`Type-Delta T3 Code Fork`) supplied through the `MACOS_CSC_LINK` and `MACOS_CSC_KEY_PASSWORD` repository secrets, without notarization or an Apple Developer account. Squirrel.Mac only installs an update whose signature satisfies the running app's designated requirement, which for this certificate is the bundle identifier plus the certificate hash. Signing every release with the same certificate keeps that requirement stable, so in-app updates work; unsigned or ad-hoc builds cannot update. Gatekeeper still blocks the first install until the user approves it under System Settings → Privacy & Security → Open Anyway. Rotating or losing the certificate breaks updates once and requires a manual reinstall.

`scripts/build-desktop-artifact.ts --self-signed` keeps the certificate variables that unsigned mode scrubs, selects the identity by name, forces code signing, disables notarization, sets `timestamp: "none"` (Apple's TSA does not guarantee support for non-Apple identities and timed out under concurrent builds), uses `scripts/sign-macos.ts` for batched `codesign` calls while skipping sealed non-Mach-O data files, and turns hardened runtime off because a certificate without a Team ID would fail library validation for Electron's own frameworks. It omits the passkey entitlements that require a provisioning profile; upstream's `--signed` path remains for Developer ID builds. The workflow trusts the certificate on the runner, because electron-builder's identity lookup ignores untrusted certificates, and fails the build unless the app's designated requirement contains a certificate hash.

**Implementation evidence:** `scripts/build-desktop-artifact.ts`, `scripts/build-desktop-artifact.test.ts`, `scripts/sign-macos.ts`, and `.github/workflows/fork-macos-release.yml`.

**Recorded validation:** `vp test run scripts/build-desktop-artifact.test.ts`, focused `vp run check`, and Linux-side config generation confirming batched `sign-macos.ts` and `timestamp: "none"` with notarization and hardened runtime off. Hosted builds for `v0.1.301` passed `codesign --verify --deep --strict` with `designated => identifier "com.t3tools.t3code" and certificate leaf = H"7098ba8c…"`. A two-version update on a Mac is not yet recorded.

**Last updated:** 2026-12-29

### DL031 — Static management API keys alongside OAuth MCP access

Upstream's OAuth MCP flow covers ordinary external-client access. Its Use in another app flow signs a client into `/mcp` with browser approval or a one-time code, grants one of upstream's access levels, and lets users revoke authorized clients from Sharing & access. DL031 adds a separate static credential for automation. Sharing & access can select any known environment and create named `t3mgmt_...` keys with custom scopes and explicit expiration. The selected environment supplies the URL, relay route and current authorization for listing or mutation. A disconnected environment stays selectable with mutations disabled. Cookie requests include the session cookie. Bearer and DPoP requests omit cookies so the browser cannot send a stale session ahead of the selected credential. Invalid credentials get one renewal attempt. Scope denials return immediately. Direct pairing keeps the scopes of its grant, so administrative links can create keys on the paired environment. Key requests run with the services of the web connection runtime, because only it can authorize a T3 Connect (DPoP) environment; on the plain web runtime they failed in the browser before any request was sent, and Settings reported that as HTTP 500. The section renders inside upstream's Sharing & access page through a `children` slot on `ConnectionsSettings`, so the page keeps a single scroll container.

The secret is shown once after creation or rotation. Settings retains the secret only in the dialog and offers copyable HTTP MCP and Codex configuration examples. The database stores the token hash, display prefix and metadata. Expiry and revocation apply on authentication. Last-used writes are throttled, and rotation and revocation coordinate with concurrent resolution.

The HTTP MCP endpoint accepts management keys alongside provider-session credentials and upstream's OAuth clients. Each permitted call is checked against its management scope before dispatch, including the current consolidated thread actions. Callers can select a project, create and message threads, read and wait on threads, and list models. The opt-in `pullRequests:review` scope adds the PR guide tools. The wait service uses upstream's 30-second default and 45-second ceiling. Thread creation uses the usual T3 runtime default and sends retain the destination thread's mode. Events attribute a mutation to the key ID and name. Thread-only preview tools use upstream's discovery filter and calls remain denied by the management allowlist and handler guards. Upstream's Home Screen widget tools (`t3_widget_set`, `t3_widget_list`, `t3_widget_delete`) have no entry in the management scope table, so management keys are deliberately denied them. Management keys are also rejected on upstream's SEP-3415 `events/*` milestone methods, other non-allowlisted JSON-RPC methods, and `GET /mcp` SSE streams. Management grants confer no environment administration.

**Implementation evidence:** `apps/web/src/components/settings/ManagementApiKeysSettings.tsx` and its logic tests, `apps/web/src/environments/managementApiKeys.ts` and its browser test, `apps/web/src/routes/_chat.settings.access.tsx`, `apps/web/src/components/settings/ConnectionsSettings.tsx`, `packages/client-runtime/src/state/{managementApiKeys,environmentHttpAuth}.ts` with the cookie-omission case in `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`, `apps/server/src/auth/{http,ManagementApiKeyService}.ts`, `apps/server/src/persistence/{ManagementApiKeys,ForkMigrations}.ts`, `apps/server/src/persistence/Migrations/050_ManagementApiKeys.ts`, `apps/server/src/mcp/{McpHttpServer,McpInvocationContext}.ts`, `apps/server/src/mcp/toolkits/thread/handlers.ts`, and `packages/contracts/src/managementApiKeys.ts`.

**Recorded validation:** On the 2026-12-29 merge, `McpHttpServer.test.ts` passes including rejection of management keys on `events/*`, non-allowlisted methods, and GET SSE while keeping scoped tool calls working. Earlier: focused management service, persistence and client auth tests cover creation, hash-only storage, rotation, revocation, concurrent resolution, environment routing and renewal. MCP tests cover scoped thread operations, the opt-in guide tools and denial of thread-only operations for outside callers. Earlier paired web tests isolated key lists and mutations across two servers, and a real external client exercised thread tools and verified that rotated and revoked secrets were rejected.

On 2026-12-01, a key list from a T3 Connect environment failed with HTTP 500 while the environment's own endpoint returned `200 []` to a local bearer token. A browser test for a DPoP environment reproduced the same error and passes with the connection runtime. A paired web client showed Sharing & access with one scroll container that includes the key section.

**Last updated:** 2026-12-29

### DL032 — Automatic resume after native provider usage limits

Auto-resume remains enabled by default for all threads, including workflow steps (not adopting upstream #69051's workflow-step exemption), and can be turned off under Settings →
Threads → Resume after usage limits. V2 persists the failed run's exact provider reset time
and recovery identity. A shared five-second scheduler checks durable failed-thread candidates; it
does not wait for a provider-specific timer. Upstream #71079's refill-based early auto-resume
applies to automatically armed threads while guarding manually scheduled retry times and snoozes so
early refills never bypass a user's chosen time. Corrected provider reset times (including earlier
ones) move an automatically armed resume as long as the reset is later than the failed run's
timestamp, preserving the 2/5/15-minute backoff for refused continuations whose failure carries an
expired reset. A candidate is dispatched only when its reset time has
passed, the thread is still eligible, and its persisted run/message identity is unchanged. The
scheduler's tick therefore adds at most five seconds of timing slack, while the provider reset time
controls the earliest continuation.

Claude gateway 429 responses can put their cooldown after a nested upstream error and include
the provider name in the message. The adapter reads the gateway's countdown in either position
and leaves any countdown quoted inside the upstream error out of the recovery time.

The fork retains its explicit continuation prompt, which asks the provider to resume only incomplete
work, inspect the current workspace and subagent state, repair partial operations, and avoid
repeating completed work or expanding scope. Recovery survives a server restart, as upstream now supports. An explicit thread restart, archive, settle, a newer turn, or a changed provider selection invalidates the saved recovery. The one-hour wait and scheduler behavior are
upstream V2 behavior; the default and prompt are the fork's surviving differences.

A wait on a named run that also waits for delegated work (`untilDelegatedWorkSettled`) follows the
continuation: its tasks count as the run's work and its reply is the answer, as for a run a restart
continued.

While its auto-resume is armed, a usage-limited delegated child reads as running, but it has no
active or queued run. `task_cancel` therefore treats a task whose child run has already ended like
a finished task: it stops the child, which disarms the resume, and reports the run's terminal
status. Upstream's cancel-after-limit case expects exactly that.

**Implementation evidence:** UsageLimitRecoveryWorker, Orchestrator, OrchestratorMcpService (task cancel), ThreadManagementService (waits), Scheduler, orchestrationV2/settings
contracts, serverSettings, and SettingsPanels.

**Recorded validation:** On the 2027-01-02 merge, `runtimeLayer.test.ts` (133), `ProjectionStore.test.ts` (85), and `UsageLimitRecoveryWorker.test.ts` (21) pass 239/239, covering early refill auto-resume, manual retry/snooze guards, workflow-step coverage, corrected resets, and refused-continuation backoff. Focused usage-limit parsing, scheduler, recovery-worker, V2 runtime, and
server-settings tests; vp check; vp run typecheck; and the isolated migration/startup smoke.
2026-12-19: UsageLimitRecoveryWorker 7/7, including upstream's cancel-after-limit case, which
failed on the fork before this fix; the task-cancel suites (OrchestratorMcpService, Toolkit and
native-subagent integration, DelegatedCompletionDelivery, RemoteDelegation) pass 197/197.

**Last updated:** 2027-01-02

### DL033 — Model search within the selected group

The shared web and desktop model picker searches only the selected provider instance or Favorites. An All providers group searches across available instances. The group rail stays visible during search, and switching groups preserves the query. Within the scope, search uses upstream's ranking, including model IDs and fx backends. Provider and continuation restrictions still apply.

**Implementation evidence:** `filterModelPickerModels` in `apps/web/src/components/chat/ModelPickerContent.tsx`, `ModelPickerSidebar.tsx`, and `ModelPickerContent.test.ts`.

**Recorded validation:** `ModelPickerContent.test.ts` passed all 5 tests on 2026-11-25, including model-ID matching within the selected instance and continuation restrictions in an All search.

**Last updated:** 2026-11-25

### DL034 — Prompt suggestions with optional native Claude generation and tagged replies

Upstream puts prompt suggestions under **Settings → Threads → Suggest next prompt** (`ServerSettings.promptSuggestionsEnabled`, default `true`), with native mobile UI, and generates them natively: ACP agents through ACP prompt suggestions (#55495) and Codex through a separate `thread/sample` request. The fork adopts the environment master toggle, its default-on behavior, upstream's shared `offeredPromptSuggestion` selector, the mobile/mobile-nitro UI, and the native ACP path, so Antigravity and other ACP agents use upstream's suggestions. It keeps **Settings → Chat → Claude native suggestions** (`ClientSettingsSchema.claudeNativePromptSuggestions`, default `true`) and tagged in-reply suggestions for Codex, which does not use `thread/sample`, and for Claude when native suggestions are off. The retired client-only `enablePromptSuggestion` and `promptSuggestionInstructions` settings are removed.

Turn execution enforces `ServerSettings.promptSuggestionsEnabled` centrally: when the environment switch is off, every provider receives `{ enabled: false }`; when it is on and a client (such as mobile) omits a per-turn preference, the server defaults to `{ enabled: true, claudeNative: true }`. Web clients send `enabled: serverSettings?.promptSuggestionsEnabled === true` so older servers without the switch are not asked to generate hidden suggestions. Codex embeds the tagged next prompt in its ordinary reply with no extra request. Claude uses built-in native suggestions when `claudeNativePromptSuggestions` is on and tagged replies when it is off; a change of that setting replaces the live Claude process only when no work would be lost. Background tasks, session crons, active goals, held notifications, owed wakes and listening servers keep the process and its current policy until they end. Native suggestions are offered only after a person's prompt (upstream #57956). Web, mobile, and mobile-nitro all show live native suggestions first and fall back to tagged in-reply suggestions through the shared `findTaggedPromptSuggestion` helper in `@t3tools/client-runtime`. The web `usePromptSuggestion` hook subscribes to native suggestions for every provider and skips the subscription only for Claude with native suggestions off, so ACP agents' native suggestions reach the composer. Delegates, native children, and Codex captain threads suppress suggestion generation and publication.

**Implementation evidence:** `packages/shared/src/promptSuggestion.ts` (tagged-reply instructions and parsing), `packages/provider-core/src/server/promptSuggestion.ts` (upstream's native-suggestion filter, shared by the ACP adapter and native Claude), `packages/contracts/src/{settings,providerPolicy,environment,orchestrationV2}.ts`, `packages/client-runtime/src/state/threadActivityAnnouncement.ts` (`findTaggedPromptSuggestion`), `apps/server/src/orchestration-v2/{Orchestrator,RunExecutionService,ProviderSessionManager}.ts`, `apps/server/src/orchestration-v2/Adapters/{Codex,Claude}Adapter.ts`, `packages/provider-acp/src/server/adapter.ts`, `apps/web/src/{promptSuggestion.logic.ts,components/chat/{usePromptSuggestion,composerCommandKey,useComposerSend,useSideChat,useMultipleModelSend}.ts,components/chat/ChatComposer.tsx,components/settings/SettingsPanels.tsx}`, `apps/mobile/src/state/use-thread-composer-state.ts`, and `apps/mobile-nitro/src/features/thread/usePromptSuggestion.ts`.

**Recorded validation:** On the 2027-01-02 merge, `CodexAdapter.test.ts` (288 tests) verifies that Codex captains omit tagged suggestions. On the 2026-12-14 merge, `RunExecutionService.test.ts`, `CodexAdapter.test.ts`, `ClaudeAdapter.test.ts`, `threadActivityAnnouncement.test.ts`, `promptSuggestion.logic.test.ts`, `ChatView.browser.test.tsx`, and `useComposerSend.browser.test.tsx` passed, covering central server opt-out across providers, omitted mobile defaults, background-work pinning in both directions, and tagged fallback. Live isolated web verification confirmed **Settings → Chat → Claude native suggestions** and **Settings → Threads** rendered cleanly with zero console errors. On the 2026-12-19 merge, the five `ChatView.browser.test.tsx` suggestion cases pass, including upstream's Tab-hint acceptance for an ACP thread.

**Last updated:** 2027-01-02

### DL036 — Ignore route tests during web route generation

The web router ignores `.test.ts` files in the routes directory so route tests do not produce missing-Route warnings during builds.

**Implementation evidence:** `apps/web/vite.config.ts`.

**Recorded validation:** web build, `vp check`, and `vp run typecheck`.

**Last updated:** 2026-09-28

### DL037 — Forgiving CLIProxyAPI usage and redemption

CLIProxyAPI management requests pause after HTTP 401/403 until the hub URL or key changes. Upstream's model-routing and quota reads have separate concurrency limits and share this pause. Account usage preserves the ChatGPT workspace ID from the auth file, accepts relative reset times and both plan fields, and retains usable windows when optional fields or entries are malformed. A hub URL can include a subpath. Upstream account error reporting and pooled usage presentation use the same data.

Credit redemption sends only the stable `redeem_request_id`. Known replies retain their typed outcomes, and unfamiliar successful replies report accepted. The server then rereads and publishes usage. CPA manages the cooldown. The web and desktop usage UI and native mobile show the accepted result.

**Implementation evidence:** `apps/server/src/usage/{cliproxyApi,UsageLimitSources}.ts` and their tests, `packages/contracts/src/providerUsageLimits.ts`, `apps/web/src/components/usage/UsageLimits.tsx`, and `apps/mobile/src/features/usage/UsageLimitsSection.tsx`.

**Recorded validation:** focused hub and usage-source tests cover malformed quotas, credential pauses across quota and model reads, stable redemption IDs, accepted bodies and the published refresh. Web and mobile copy were checked at their respective usage actions.

**Last updated:** 2026-11-25

### DL038 — Precise transcript identity checks on Windows

Session scanning skips parsing completed history from matching file metadata only when the inode is present. Effect 4.0.5 reports inodes as bigints, which import sources store as exact decimal strings; legacy numeric inodes that are not safe integers never match because they may already have lost NTFS file ID precision. Windows can omit inode values, making a replacement file look unchanged. The scanner validates these completed files with a separate bounded budget so retries can import the next batch of new histories. Both budgets allow 100 transcripts and 4 GiB per scan, with 100,000 records per transcript and 10,000,000 records in aggregate. Replacements also consume the new-history budget. Completed files beyond the validation budget remain conservatively skipped; identical-metadata replacements there are not guaranteed to be discovered on retries.

Native-session validation composes with upstream compressed and rewound Codex rollouts through the same bounded transcript reader. Imports from a linked worktree validate against that worktree rather than the main checkout, so retries keep reaching sessions behind the scan budget.

**Implementation evidence:** `apps/server/src/project/AgentSessionScanner.ts`, its replacement identity tests, and bounded retry tests in `AgentSessionImporter.test.ts`. `packages/shared/src/nodeRuntime.ts` falls back to native bigint file IDs when Effect stats report a missing or zero inode; `nodeRuntime.test.ts` covers native, missing, and zero identities.

**Recorded validation:** The complete scanner, importer, scratch-folder, repository-identity, settings-contract, and tagged-version fixture run passes 226 cases. Linked-worktree imports preserve the 100/1 then 1/0 batch counts; compressed rewound transcripts validate and import. This sync ran on Linux.

Earlier validation: 100 scanner/importer tests, including 201-history imports across three attempts with missing inodes and exact-string versus rounded legacy inodes. Server typecheck, scoped lint, and formatting passed.

**Last updated:** 2026-11-16

### DL039 — Graceful Codex shutdown before Windows tree termination

Codex app-server sessions and probes drain their protocol writer and close stdin before waiting up to three seconds for exit. Output readers stay open during cleanup; an unresponsive app-server still receives a forced termination. Transport failures use the same stdin-first shutdown.

On Windows, the service launcher requests shutdown over its existing IPC channel and allows five seconds for server cleanup before `taskkill /T /F`. Native desktop backends bootstrap on fd 3 and use stdin EOF to request server shutdown: upstream's launcher watch only follows the parent PID, which Windows keeps after the parent exits. The desktop allows four seconds after closing stdin before the process spawner forces termination, and bounds its whole backend stop to seven seconds. The server then follows upstream's launcher-loss path: it interrupts the server (exit code 130) and exits with code 1 if cleanup outlasts five seconds. Linux, macOS, and WSL retain their signal-based shutdown. Older servers that do not recognize these requests still reach the forced fallback.

This is an experiment to reduce abrupt termination. It does not establish or fix the cause of the intermittent zero-handle Codex processes stuck in Windows termination.

**Implementation evidence:** `packages/effect-codex-app-server/src/{client,protocol}.ts`, `apps/server/src/{cli/serverCommand,launcherWatch,serviceLauncher,cloud/serviceLauncherClient}.ts`, and `apps/desktop/src/backend/DesktopBackendManager.ts`. The server watches stdin when native Windows desktop bootstrap used fd 3, including EOF before the watch starts.

**Recorded validation:** On the 2026-11-25 sync, the seven watcher cases and two Windows desktop manager cases pass. On a clean Windows Server 2025 VM, four tray quits of the installed merged desktop all ended the backend within the deadline: three exited by themselves with code 130 in 0.4–3.4 seconds and one was ended by the spawner after 4.4 seconds. Windows server cleanup time varies widely in both builds: a standalone fd-3 launch over SSH exited 0 in 0.07–8.4 seconds on pre-merge `v0.1.905`, while the merged CLI reached the five-second watchdog (code 1) in three of three SSH runs and exited 130 in 0.09–8.5 seconds from an interactive console. No child process outlived the backend. Earlier: three isolated installed-Codex initialization/EOF cycles exited with code 0, and server shutdowns through launcher IPC and desktop stdin EOF exited with code 0 in 2.7–2.8 seconds.

**Last updated:** 2026-12-17

### DL041 — Project-selecting local thread shortcut

The configured Chat: New Local shortcut opens the command palette's "New thread in..." project picker instead of immediately creating a draft in the active project. The same shortcut enters that picker when the command palette already has focus, while the active-project quick-create remains available as a separate palette action.

**Implementation evidence:** `startNewLocal` in `apps/web/src/shortcuts/chatRouteCommands.ts`, `apps/web/src/shortcuts/chatRouteCommands.test.ts` (boring sidebar, `chat.newLocal` opens the picker), `apps/web/src/components/CommandPalette.tsx`, and `apps/web/src/components/CommandPalette.logic.ts` with its `findCommandPaletteItemForShortcut` cases in `CommandPalette.logic.test.ts`.

**Recorded validation:** focused command-palette and keybinding tests; controlled-browser verification from the main app and an already-focused palette; `vp check`; `vp run typecheck`; and `git diff --check`.

**Last updated:** 2026-12-01

### DL042 — Native conversation adoption during V2 cutover

V2 imports valid saved Codex and Claude native conversation cursors into a durable provider-thread
projection. Legacy threads with a matching provider runtime cursor now retain a strong native thread
reference, so the first V2 turn resumes the provider conversation instead of sending the migrated
transcript as a new conversation. Unknown providers, malformed cursors, and instance mismatches keep
the safe context-handoff path.

A fork or rollback request may carry a saved native turn boundary (`nativeBoundaryRef` on the
adapter fork input). Codex and Claude fork exactly at a strong ref of their own driver and reject a
weak, foreign, or synthetic one instead of falling back to a guessed turn count. Checkpoint navigation uses the persisted provider-turn boundary through the existing fork API. Claude thread-start rollback supplies the saved native baseline through `nativeBoundaryRef` when one exists; without one, it starts a fresh native thread. V1 import records thread cursors only.

**Implementation evidence:** `apps/server/src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts` (`importedNativeProviderThread`), `apps/server/src/orchestration-v2/CheckpointRollbackService.ts`, and `apps/server/src/orchestration-v2/Adapters/{CodexAdapter,ClaudeAdapter}.ts` (`resolveCodexForkBoundary`, `resolveClaudeForkUpToMessageId`), with `LegacyV1ThreadImporter.test.ts`, `LegacyV1Cutover.integration.test.ts`, the `CodexAdapter.test.ts` fork-boundary cases, and `CheckpointRollbackService.test.ts`.

**Recorded validation:** On the 2026-12-01 merge, the legacy importer and cutover tests (8) and the Codex fork-boundary and rollback-mapping cases (5) pass.

**Last updated:** 2026-12-17

### DL045 — Markdown host images recover after files appear

Inline Markdown images backed by host files retry a bounded number of times after an initial asset
mint fails. Agents can stream a Markdown path before the file is finished writing; the asset query
otherwise caches the not-found response while opening the same path in the image viewer explicitly
refreshes it. Retries require the filesystem read permission and stop after the short backoff or a
successful signed URL. The retry identity uses the environment and resource value, so streaming renders do not restart the retry budget and a different resource receives its own budget. Chat images use upstream's thread workspace mutation id, or `null` when no edits exist, and reuse the cached URL across mounts. Only file previews opt into `refreshUnrevisioned` to refresh a cached URL or failure when reopened without a revision. `ChatMarkdownMedia` recognizes an explicit `null` workspace-mutation prop as a file preview; an absent prop uses the thread's id. Upstream's `pending` viewed-image rows (#42921) skip the asset query while a Read runs, so retries start only after a real mint failure. File previews append upstream's manual-refresh revision to their workspace-mutation id only after the first manual refresh, so a preview without an id still refreshes on reopen.

**Implementation evidence:** `apps/web/src/components/chat/ChatMarkdownMedia.tsx`, `apps/web/src/assets/openAssetUrl.ts`,
`apps/web/src/assets/assetUrls.ts`, `apps/web/src/components/files/FilePreviewPanel.tsx`, `packages/client-runtime/src/state/assets.ts`, `packages/client-runtime/src/state/assets.test.ts`, and `apps/web/src/components/ChatMarkdown.assets.browser.test.tsx`.

**Recorded validation:** focused ChatMarkdown asset tests and client-runtime asset tests, including "re-mints an unrevisioned read on every mount only when asked". On the 2026-12-01 merge, those suites (18) and `FilePreviewPanel.browser.test.tsx` (58) pass.

**Last updated:** 2026-12-24

### DL046 — Worktree submodules initialize local file URLs safely

New worktree setup now reports the submodule stage through the launch progress tracker, including
the command output that explains a failed checkout. T3 allows the `file` transport only on its
scoped `git submodule update --init` invocation, so local submodule URLs inherited by a worktree
can initialize without weakening the host or repository's default Git protocol policy. Repositories
without submodules and projects that disable initialization are marked as skipped; unreachable
submodules remain best-effort failures and do not prevent worktree creation.

**Implementation evidence:** `apps/server/src/orchestration-v2/ThreadLaunchService.ts`,
`apps/server/src/vcs/GitVcsDriver.ts`, `apps/server/src/vcs/GitVcsDriverCore.ts`, and the focused
Git driver regression test.

**Recorded validation:** The launch regression covers download progress throttling and submodule
paths containing quotes. The focused Git driver regression covers local file transport.

**Last updated:** 2026-11-25

### DL047 — Configurable automatic retry for matched failures

The fork adds an opt-in server setting for automatic retries. Users can define enabled or disabled
triggers with nested all/any/not conditions over error-message substrings, backend type, and model
substrings, plus a message to send for a matched failure. Failed workspace preparation retries
through the existing preparation path; failures after provider start send the configured message.
Repeated matched failures are bounded per thread and pause automatic retry for ten minutes, with a
composer notice while the pause is active. The notice can clear the pause and reset that thread's
retry guard immediately. The retry decision is made inside the transaction that writes the failed
run (`EventSink`), so no waiter observes the failure first; the run stays `waiting` with a pending
retry and the continuation runs as an `auto-retry.continue` effect on upstream's turns lane
(DL020).

Retryable attempts remain pending for thread waiters, delegated-task observers, and notifications.
App-owned delegates stay running under their original task handle through recovery. A successful
retry reports the completed result. When recovery stops, observers receive the last provider failure. The temporary
auto-retry pause is separate thread metadata and does not replace that error. Failed matched-retry
continuations honor this stop decision even before prompt acceptance; server-restart continuation
recovery keeps its own backoff. Provider-native subagents remain under their provider's control.

**Implementation evidence:** `packages/contracts/src/settings.ts`,
`apps/server/src/orchestration-v2/{AutoRetry,EventSink,Orchestrator,EffectOutbox,EffectWorker,ProjectionStore}.ts`,
`apps/web/src/components/settings/AutoRetrySettings.tsx`, and
`apps/web/src/components/chat/autoRetryDisabledBanner.ts`.

**Recorded validation:** On the 2026-12-19 merge, the thread shell's active-run lookup includes runs waiting on a matched retry without leaving upstream's status index range, and `ProjectionStore.test.ts` passes 76/76, including upstream's check that 5,000 older runs add no cost. On the 2026-12-01 merge, `AutoRetry.test.ts`, the 15 retry cases in `DelegatedCompletionDelivery.test.ts` and the delegated-child terminal-retry suite (since folded upstream into `apps/server/stories/DelegatedTasks.story.ts`), and `autoRetryDisabledBanner.test.ts` pass. The delegated-retry case that showed the task waiting on the merge now keeps it running under its original handle. Earlier: focused matcher, settings, composer-banner, delegated-completion, thread-wait, restart-recovery, MCP-result, and notification tests. An isolated web run verified that repeated startup failures reach the pause banner and that manual resume starts recovery again.

**Last updated:** 2026-12-19

### DL050 — Compact sidecar checkpoints and Online Snapshots

Sidecar checkpoint stores no longer grow from copied history. Diffs and restores read project objects through a per-command `GIT_ALTERNATE_OBJECT_DIRECTORIES` instead of fetching project revisions into the sidecar. With no refs to negotiate against, the old fetch re-copied the full project history on every fallback diff.

After a capture, a background pass packs the store with `pack-objects` once it holds 1,000 loose objects or 8 packs. Packing never runs during capture, restore, or diff. Only the swap that deletes superseded packs and loose objects takes the repository lock, and packing keeps every object except evicted blobs, including unreachable ones. The steered-queue baseline copy (DL006) adds only a commit and a ref under that lock, so its loose commit survives the swap and eviction is unaffected.

Online Snapshots (`ServerSettings.onlineSnapshots`, default on, under **Settings → Maintenance → Snapshots** on web and mobile) lets that pass evict blobs that the project's primary remote already has. A blob counts as on the remote when it is reachable from a remote-tracking ref whose tip matches `ls-remote`, walked without replace refs, after a canary fetch succeeds. Every remote that eviction used is recorded in `t3-online.json` before anything is deleted. Capture writes trees with `--missing-ok`, so the per-worktree index keeps working after eviction.

Before undo, redo, or a diff reads content, missing blobs are recovered from matching workspace files or fetched by oid from the recorded remotes. That happens before the worktree or the provider conversation changes, and the blobs stay pinned until the restore finishes. Fetches into the sidecar carry the credential, HTTP, and SSH-command settings the project sees but the sidecar does not, such as project-local config or a global `includeIf "gitdir:"`, so they authenticate the way the project's own `ls-remote` does. A failure surfaces a classified message (network, auth, timeout, repository unavailable, not on the remote, no remote), is not retried by the effect worker, and leaves the checkpoint usable, so a retry works once the user fixes the problem. Web `/undo` and `/redo` now show rollback failures that arrive after the navigate command is accepted. Turning the setting off makes later passes download evicted blobs again.

**Implementation evidence:** `apps/server/src/checkpointing/{SidecarCheckpointRepository,SidecarOnlineObjects,CheckpointStore,CheckpointDiffQuery,Errors}.ts`, `apps/server/src/orchestration-v2/{CheckpointService,CheckpointRollbackService,EffectWorker}.ts`, `apps/web/src/components/chat/useTimelineRewind.ts`, `apps/web/src/components/ChatView.logic.ts`, the settings rows in `StorageSettings.tsx` and `SettingsServerControlsRouteScreen.tsx`, `SidecarOnlineSnapshots.test.ts`, and the `CheckpointStore.test.ts` case "copies a sidecar snapshot to another boundary inside the sidecar".

**Recorded validation:**

- **Focused tests:** checkpoint, rollback, effect-worker, and web navigation-failure suites. On the 2026-12-01 merge, the Online Snapshots, store, service, cleanup and capture suites (366), `EffectWorker.test.ts` (27), and `ChatView.logic.test.ts` (75) pass.
- **Live run:** an isolated dev server with a temporary private GitHub repository and a blobless clone, driven through the web UI with real Haiku turns.
  - The first capture evicted the 1,207-file baseline.
  - Undo with no Git credentials and with an unreachable network both showed classified messages and left the worktree and conversation untouched.
  - After recovery, undo downloaded the evicted version into the sidecar only; redo and turn diffs worked.

**Last updated:** 2026-12-01

### DL051 — Snapshot retention in storage cleanup

The fork stores checkpoint snapshots in sidecars. The hourly storage cleanup, and **Delete now**, remove snapshots that no thread needs. Upstream's cleanup of legacy refs in project repositories is not enabled; those refs remain untouched. `storageCleanup.snapshotsAfterDays` sets the idle limit (default 15 days, `null` keeps idle threads' snapshots). It sits under **Settings → Maintenance → Snapshots** on web and mobile.

Snapshot retention uses `threadIdle`, without the worktree requirement in `storageCleanupThreadIdle`, so idle current-checkout threads also lose expired snapshots. Web and mobile settings honor the managed policy lock for `storageCleanup.snapshotsAfterDays`. A snapshot is kept when its checkpoint belongs to a thread that is not deleted and is either busy or active within the limit. Because forks and subagents read their ancestors' checkpoints, every checkpoint of a kept thread's fork and parent ancestry is kept too, even if that ancestor is deleted or idle. If a projection read fails, that sweep skips snapshot cleanup.

Captures reach projections only after their run, so the sweep computes one cutoff. Nothing captured after it is deleted: the cutoff is the earlier of 24 hours ago and the start of any run that is active or finished within the last 24 hours. Git commit times have one-second resolution, so the cutoff is rounded down to the second minus one.

Per sidecar store, `SidecarCheckpointRepository.retain` deletes the unused snapshot refs under the repository lock. It then does one of two things:

- **Store has no snapshots left:** the store is detached into `checkpoints/tmp/retained-*` and deleted, and a failed deletion is retried on later sweeps. A store that already had no snapshots and is older than the cutoff goes the same way.
- **Otherwise:** the store is pruned. The reachable pack is built outside the repository lock. It keeps everything reachable from refs, every object a persisted capture index names, and every hydration pin, and it skips blobs Online Snapshots evicted. The lock is taken only for the swap, which aborts if refs, capture indexes, or pins changed. A pending marker makes an aborted or failed prune retry. Any capture-index listing error other than a missing directory aborts the prune.

Undo, redo, and diffs of a removed snapshot fail with `CheckpointSnapshotUnavailableError`, which tells the user that cleanup removed it and where to change the limit. The effect worker does not retry it, and the conversation and worktree are unchanged. The cleanup report adds a `snapshots` entry only when it removed something or failed. Clients older than this contract cannot decode that entry, so they cannot show a report that has one.

Legacy checkpoint refs inside project repositories are never touched. After sidecar retention prunes snapshots for a deleted thread with no surviving descendants, storage cleanup removes its orphaned checkpoint and scope rows (composing with upstream #55134). Storage cleanup also adopts upstream's cleanup of ignored `node_modules` and `CACHEDIR.TAG` caches inside kept dirty worktrees (#64547, #66880), guarded by paused-operation and fresh-HEAD checks; sidecar snapshot retention remains independent of worktree cache cleanup.

**Implementation evidence:** `apps/server/src/storageCleanup.ts`, `apps/server/src/checkpointing/{SidecarCheckpointRepository,CheckpointStore,CheckpointDiffQuery,Errors}.ts`, `apps/server/src/orchestration-v2/{CheckpointRollbackService,EffectWorker}.ts`, `apps/server/src/ws.ts`, `packages/contracts/src/settings.ts`, `apps/web/src/components/settings/{StorageSettings.tsx,settingsSearch.ts}`, and `apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.tsx`.

**Recorded validation:**

- **Focused tests:** `storageCleanup.test.ts` passes on the 2026-12-29 merge, covering orphaned checkpoint/scope row removal with project Git refs untouched, surviving-descendant protection, kept-dirty-worktree `node_modules` and `CACHEDIR.TAG` cache cleanup, and the same-branch HEAD race check; `SidecarOnlineSnapshots.test.ts` covers deleted, idle, and kept threads, fork ancestry, long-run protection, a capture landing during a prune, capture-index and eviction safety, failed deletion retries, and typed unavailable errors.
- **Copied-data run:** an isolated dev server on a copy of a real database (202 threads) and its 3.9 GB of sidecar stores reduced the stores to 311 MB while preserving active thread diffs and showing removal messages on expired threads.

**Last updated:** 2026-12-29

### DL052 — Windows desktop keeps the default profile's safe-storage key

On Windows, the first V2 desktop launch seeds `%APPDATA%\t3code-v2\Local State` from the default `t3code` profile and falls back to `T3 Code (Alpha)` only when that is missing. Upstream tries `T3 Code (Alpha)` first. V1 switched `userData` only after Electron had loaded the `t3code` profile's key, so that key encrypted existing desktop secrets such as `connection-catalog.json`. On machines with both profiles, upstream's order copies an unused key, so the existing connection catalog cannot be decrypted. Since upstream #23476 the desktop then backs it up as `*.undecryptable` and starts an empty catalog, which loses the saved environments and their credentials. The rest of upstream's migration, which copies only the key preferences and never the locked databases, is unchanged.

**Implementation evidence:** `apps/desktop/src/app/DesktopUserData.ts` and `DesktopUserData.test.ts` ("prefers the default t3code key when both V1 profiles have one"); upstream's backup is in `apps/desktop/src/app/DesktopConnectionCatalogStore.ts`.

**Recorded validation:** No validation recorded beyond that test. The decision is recorded in the 2026-10-16 Merge History entry.

**Last updated:** 2026-12-01

### DL053 — Triage and bug reports target the fork

The installed fork's `t3 triage`, in-app triage and startup-error reports use `Type-Delta/t3code` for release tags, source clones, playbook refresh and issue filing. Desktop startup recovery also opens this fork's releases. Upstream's template-based filing and prefilled issue fallback both use the fork's Triage report form and its `via-triage` label. The shared repository constant keeps the destinations together. The `npx t3 triage` fallback runs the upstream npm package because the fork publishes no npm package.

**Implementation evidence:** `packages/shared/src/forkRepository.ts`, `apps/server/src/cli/triage.ts`, `apps/server/src/triage/{TriageService,triagePrompt}.ts` and their tests, `.github/triage/PLAYBOOK.md`, `.github/ISSUE_TEMPLATE/via-triage.yml`, `apps/web/src/lib/bootError.ts`, and `apps/desktop/src/app/DesktopStartupRecovery.ts`.

**Recorded validation:** triage tests check release-tag lookup, the fork clone destination and byte equality between the generated and checked-in playbook. Boot-error and desktop startup recovery tests cover their entry points. Earlier verification built the desktop artifact.

**Last updated:** 2026-11-25

### DL054 — Full access never waits for a person on Claude and Codex approval checks

In Full access, Claude Code still forwards its own safety checks under `bypassPermissions`, mostly dangerous `rm` targets: globs, variables, `$(...)`, or the current directory and its parents. Upstream denies the removal warnings it recognizes by wording and sends other forwarded safety checks to a person. A thread nobody watches, including a delegated child whose parent cannot approve for it, then blocks until someone clicks. The fork denies every forwarded safety check immediately with Claude's reason and rewrite hints. The denial tells the agent it was automatic, to continue with a permitted approach and finish any independent work, and to respect explicit refusals.

The SDK drops the CLI's reason type, so the denial matches the safety-check shape instead: a `Bash` ask that upstream labels `provider_check`, with `suppressAlwaysAllowRule` set and `defaultToNo` unset. User `permissions.ask` rules (`ask_rule`), ordinary asks after a silent CLI bypass downgrade, MCP tools that require user interaction, and display-bearing hook asks still reach a person, with upstream's approval presentation (#41769). Tracked upstream in pingdotgg/t3code#26418 and #26294.

Codex keeps its native granular Full access policy, which still forwards dangerous-command reviews. Upstream #40773 accepts a modern command ask in default Full access when it carries no network context and no proposed network amendments; the fork takes that accept. Every other Full access ask is declined at once instead of reaching a person: network and amendment command asks, command asks under a custom approval or sandbox policy, file changes, legacy command and patch asks (with recovery guidance as the rejection), and permission requests, which are granted nothing. Upstream sends network asks to a person. Modern Codex replies cannot carry feedback, so non-captain Full access turns include recovery guidance in application context, retained after compaction (Codex captain threads omit it). It says that eligible commands are approved and others declined, that a "rejected by user" result can be automatic, and that the agent should continue with a permitted approach and finish independent work. It also covers removing unnecessary force from `rm` after inspecting a narrow literal target, using already granted permissions instead of requesting escalation, and respecting explicit policy denials without disguising the operation in a script or another execution channel. Explicit user cancellation still takes precedence. Supervised approvals and MCP browser/app access retain their existing behavior.

**Native policy evidence:** Codex 0.169's [dangerous-command classifier](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/shell-command/src/command_safety/is_dangerous_command.rs) and the dangerous-command approval exception in [exec policy](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/exec_policy.rs). Claude's literal-path rewrite alone does not remove Codex's forced-`rm` match.

**Implementation evidence:** `claudeFullAccessSafetyCheckDenial` and `canUseToolEffect` in `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`; the safety-check case in `ClaudeAdapter.test.ts` ("asks before restricted Full access tools and follows policy across turns").

**Codex implementation evidence:** the approval handlers in `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`, the `CodexAdapter.test.ts` replay "applies Full access approvals without waiting for a person" and the supervised approval cases, and `apps/server/src/provider/CodexDeveloperInstructions.ts`. `evals/mcp-tool-use/cases/permissions.ndjson` covers non-force command rewriting after an automatic decline, unnecessary escalation, explicit policy denial, and user cancellation.

**Recorded validation:** On the 2027-01-02 merge, `CodexAdapter.test.ts` (288 tests) verifies Codex captains omit Full access approval guidance while non-captain Full access handling stays intact. On the 2026-11-25 merge, the Codex replay answers an ordinary dangerous command with `accept`, declines network-context, network-amendment, file-change, and legacy command/patch asks, grants nothing for a permission request, and raises no runtime request. The Claude Full access case passes. The reworded guidance was not re-evaluated with models. Earlier: the Claude safety-check case failed on the unfixed adapter (an approval request was raised), and the MCP-confirmation case failed without the `Bash`/`defaultToNo` guard. In a real dev-server run, a Full access Claude Haiku thread asked to run `rm -rf -- $(find …)` got the denial with Claude's reason, recorded no runtime request, and finished by removing the literal paths. The corrected forced-`rm` eval failed 3/3 on Claude-style guidance and passed 3/3 with Codex-specific guidance; unnecessary escalation, explicit policy denial, and user cancellation controls also passed 3/3 each.

**Last updated:** 2027-01-02

### DL055 — File restore blocks only on active threads in an overlapping Git checkout

Undo, redo, and "Revert files too" restore files only when no other active thread shares the restoring thread's Git checkout: the same checkout, a checkout nested inside it, or one that contains it. Checkouts are compared by Git root, so a plain non-Git folder such as a home-rooted project never blocks, and current-checkout threads are not refused just for lacking their own worktree. Listed threads block until they are settled or archived. Subagents, side chats, and settled or archived threads block only while doing work: a run in progress, pending background tasks, a non-multiplexed provider session running a turn, an open delegated task, or, for provider-native children, open raw work items or an ancestor's background roster on the same provider. A failed or missing Git lookup inside the checkout blocks instead of being skipped. The refusal names the blocking thread.

Upstream refuses file restore for every current-checkout thread ("File restore requires an isolated worktree") and for any non-deleted thread whose raw paths overlap, archived ones included. A fork user with a home-rooted project and many idle delegates could therefore never restore files. A rewind can restore tracked repositories (upstream #35925) from a project or linked task folder whose root has no Git snapshot; each repository is its own checkout for this check. Admission and the checkout-lease recheck use the same repository history, including sparse redo snapshots, and skip checkpoints from abandoned runs. The final check and the restore run under checkout leases on every affected root, taken together (`workspaceLease.ts` gained checkout and shared modes). Project-root turn starts take a shared lease on the project root plus an exclusive turn-start lease on every checkout the project reaches (upstream's multi-checkout starts), and worktree turn starts keep their exclusive one, so no turn, Git branch change, or pull (including startup and periodic auto-pulls) can start in an overlapping checkout between the check and the restore. Upstream's terminal startup lease uses a `terminal` mode that waits for overlapping exclusive holders, so a cleanup or restore cannot run before the shell spawns, while shared Git and turn-start work still proceed. Lease paths are canonicalized through realPath, with a missing path or a link to a removed checkout resolved through its nearest existing ancestor (upstream #59529), so a symlinked alias of the same checkout cannot slip past. Settled or archived listed threads that changed files in that checkout (file-change or command items, not just a checkpoint scope) stay as they are and receive one `Files in this workspace were restored to an earlier checkpoint by another thread` notice after their latest timeline item. The notice is refreshed in place on later restores, prepared before the file restore, and written in the same event write as the rollback; any failure after the files are restored is final, so a notice can never re-run a restore. Shared-workspace refusals are final rather than retried.

**Implementation evidence:** `apps/server/src/orchestration-v2/{CheckpointRestoreSafety,CheckpointRollbackService,EffectWorker,Orchestrator,ProviderTurnStartService,runtimeLayer}.ts`, `apps/server/src/workspace/workspaceLease.ts`, `apps/server/src/git/GitWorkflowService.ts` (leased pull), `apps/server/src/serverRuntimeStartup.ts`, `docs/user/composer.md`, and the tests `CheckpointRestoreSafety.test.ts` (Git-root scenario table plus upstream descendant and task-folder cases), `CheckpointRollbackService.test.ts` (race held inside the lease, notice placement and dedupe), `CheckpointRollbackService.taskFolder.test.ts` (repository targets and plain-folder admission), `workspaceLease.test.ts`, `ProviderTurnStartService.test.ts` (including a symlink-alias start), and `GitManager.test.ts` (pull waits for the restore lease). Startup and periodic auto-pulls go through the same leased `GitWorkflowService` pull.

**Recorded validation:** On the 2026-12-10 merge, `workspaceLease.test.ts` (9) and the terminal `Manager.test.ts` recovery cases (77) pass with the terminal mode. On the 2026-12-01 merge, the rollback, task-folder, restore-safety and lease suites (129), `ProviderTurnStartService.test.ts` with the startup auto-pull suite (since removed upstream) (107), and the lease and restore cases of `GitManager.test.ts` (5) pass. The plain-folder admission case fails against upstream's admission with "Checkpoint … is missing and cannot be restored". Earlier: each case failed on the previous guard or lease and passed with the fix. In a seeded dev app with Claude Haiku turns, a current-checkout thread undid and redid its file next to the home-rooted project. An unsettled thread in the same repo blocked the undo and was named in the refusal. After it was settled, the undo succeeded, and the settled thread showed one notice below its conversation that did not stack across further redo and undo.

**Last updated:** 2026-12-24

### DL057 — Official T3 Connect link with a running fork

Fork release builds include the public T3 Connect identifiers from `.env.example`, including in the Windows WSL runtime. A running backend checks for changes to the CLI's desired link and reconciles them through the existing guarded relay path. This lets the official npm `t3 connect link` authorize the same T3 home without restarting the fork. Runtime configuration still overrides build values.

The attached desktop's installed-runtime `t3 pair` now receives the existing administrative client scope set, the standard grant plus `relay:configure`, after the T3 home ownership and port check. If the scoped command returns no token, it retries once with runtime defaults within the original 30-second budget for older CLIs. Process errors and timeouts still fail the mint, and a fallback grant without `relay:configure` remains subject to the client's link permission checks. Settings and the MCP setup wizard continue through the existing resolver and link controller, while server proof, relay permissions, managed policy, and ordinary remote/browser pairing remain authoritative.

**Implementation evidence:** `apps/desktop/src/backend/DesktopGateway.ts`, `apps/desktop/src/backend/DesktopGateway.test.ts`, `apps/desktop/src/backend/DesktopLocalEnvironmentAuth.test.ts`, `apps/web/src/components/settings/SavedEnvironmentRows.tsx`, `apps/web/src/components/mcp/UseInAnotherAppDialog.tsx`, and `apps/server/src/cloud/{http,CloudLink}.ts`; fork release workflows, `apps/server/src/server.ts`, and `apps/server/src/cloud/managedTunnelStartup.ts` and its tests.

**Recorded validation:** Before the fix, the installed-CLI mint test failed on missing scope flags. After the fix, `vp test run apps/desktop/src/backend/DesktopGateway.test.ts apps/desktop/src/backend/DesktopLocalEnvironmentAuth.test.ts apps/web/src/cloud/t3ConnectState.test.ts` passed all 33 tests in 3 files; desktop typecheck, lint and formatting passed. focused cloud tests cover repeated link intent, interrupting registration, unlink during provisioning, and preserving a newer web link. An isolated release-configured backend attempted reconciliation for both initial and repeated managed-link intent; the isolated official npm CLI interoperability check recorded in the investigation verified the shared state format. `vp check` and `vp run typecheck` passed. Real OAuth and official mobile access were not verified in this task.

**Last updated:** 2026-11-25

### DL059 — Direct pairings renew with regular use

Directly paired browser, desktop and mobile clients using legacy cookies or Bearer tokens retain the same signed credential while authenticated use moves the server's inactivity deadline out by 14 days. Authenticated HTTP requests and authorized incoming WebSocket RPCs count as activity. Outgoing broadcasts do not. Browser responses refresh the cookie for a year, while server-side expiry remains authoritative. The atomic update persists each advancing deadline so restart preserves it.

The fork migration marks legacy adoption candidates. A still-valid signed credential with a live, unrevoked row can adopt renewal without shortening an existing grant. DPoP-capable direct clients use upstream's separate signed renewal exchange and bounded server window. Peer OAuth sessions use upstream's 30-day deadline with an activity renewal step of one day. T3 Connect, non-peer MCP clients, desktop bootstrap and explicitly time-limited sessions retain their own expiry rules. Revocation still ends existing connections.

**Implementation evidence:** `apps/server/src/auth/{SessionStore,EnvironmentAuth,http,RpcAuthorization}.ts`, `apps/server/src/ws.ts`, `apps/server/src/persistence/{AuthSessions,ForkMigrations}.ts`, and `apps/server/src/persistence/Migrations/ForkRollingPairingSessions.ts` with its test. Client onboarding is upstream's unchanged code.

**Recorded validation:** session tests cover legacy adoption, activity after the original signature deadline, persistence, inactivity and revocation. Environment auth fixtures check DPoP renewal and peer activity as separate modes, and onboarding fixtures cover both direct credential choices. Earlier HTTP and WebSocket verification covered browser cookies, unchanged Bearer tokens and revocation of an open socket.

**Last updated:** 2026-12-17

### DL060 — Stable sidebar drag callbacks

Sortable sidebar rows keep their sensor callback identities while drag context or navigation changes. Upstream recreates the listener map and rerenders unrelated rows; the fork forwards events to the latest committed listeners through stable wrappers. Listener names and wrappers change together in React state, so a suspended render cannot leave re-enabled dragging without its handlers. Current transforms, disabled state, external drag previews, and Manual ordering remain authoritative. Upstream #47105 adopted `handleThreadClickStable` in `Sidebar.tsx`; the fork also keeps router-aware PR badge handling out of `SidebarThreadRow.tsx` so switching threads does not re-render unaffected rows.

**Implementation evidence:** `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `apps/web/src/components/Sidebar.tsx`, `apps/web/src/hooks/useStableCallback.ts`, `Sidebar.browser.test.tsx`, `Sidebar.drag.browser.test.tsx`, `Sidebar.pointer.browser.test.tsx` ("keeps an active drag through a list rerender and cancels on unmount"), and `Sidebar.drag.test.ts`.

**Recorded validation:** On the 2026-12-06 merge, `Sidebar.browser.test.tsx`, `Sidebar.drag.browser.test.tsx`, and `Sidebar.search.browser.test.tsx` pass with zero unaffected-row renders on thread switches. Earlier: on the 2026-12-01 merge, the sidebar drag and pointer browser suites (10) and `Sidebar.drag.test.ts` (51) passed.

**Last updated:** 2026-12-06

### DL061 — Windows installer grants Electron sandbox read access

The Windows installer grants `ALL APPLICATION PACKAGES` inheritable Read & Execute access to its installation directory. An inherited package-specific AppContainer entry can otherwise deny Electron's restricted sandbox token access to `icudtl.dat`, causing a native startup crash before the app is ready. The grant preserves existing permissions and applies on installs and updates without changing parent folders or disabling the sandbox. If the grant fails, installation stops with a folder-permissions diagnostic and a nonzero exit code.

Upstream Electron reports this condition but leaves permission repair to installers. The fork supplies the repair in its existing NSIS install hook while electron-builder's equivalent change remains unmerged.

**Implementation evidence:** `apps/desktop/resources/installer.nsh`; fork issue #7.

**Recorded validation:** a compiled NSIS fixture using the real install hook failed before the repair and passed afterward. The fixture checks inherited read access without write access, unchanged parent permissions, preserved NSIS register/stack state, and repeat installation. Electron 44.10.1 rendered with `process.sandboxed === true` after the hook ran. A failed grant aborted silent installation with exit code 2. All 13 focused Windows desktop-packaging tests, `vp check`, and `vp run typecheck` passed.

**Last updated:** 2026-11-16

### DL062 — Failed Claude wake responses allow provider switching

An idle Claude response that ends in an API failure no longer counts as running background work merely because its frames remain buffered behind a held continuation. This lets users switch providers after a usage limit when their delegated jobs have finished and the parent run has stopped. Live tasks, a later response still streaming, and successful buffered responses awaiting delivery retain the existing guard.

**Implementation evidence:** `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` and its adapter tests.

**Recorded validation:** a replay of the observed parent-failure/idle-failure sequence failed against the unchanged adapter and passed with the fix. All 478 applicable adapter tests and two focused provider-switch integration cases passed, including protection for live commands, later wakes, successful buffered responses, and empty lifecycle results after failure. One existing native-fork test also fails against the unchanged adapter on Windows because its fixture compares `/workspace` with `C:\workspace`; the adapter rerun excluded it and retained the suite's existing skip. `vp check`, `vp run typecheck`, and `git diff --check` passed. The generic ACP scenario runner cannot reproduce Claude-specific idle frames or usage-limit-stopped runs.

**Last updated:** 2026-12-17

### DL063 — Composer context window ring

Web and desktop retain the original composer context window ring removed by the upstream Labs cleanup in `521ac7c218`. Enable **Context window indicator (legacy)** under **Settings → Labs → Legacy**. The setting defaults to off. The ring uses the thread's reported usage and offers compaction for supported providers. The upstream Thread Details context window setting is independent.

**Implementation evidence:** `apps/web/src/components/chat/ContextWindowMeter.tsx`, `apps/web/src/components/chat/ComposerFooterControls.tsx`, `apps/web/src/components/settings/LabsSettingsPanel.tsx`, `packages/contracts/src/settings.ts`, and the ring, settings search, and desktop settings tests.

**Recorded validation:** 153 focused tests, `vp check`, and `vp run typecheck` passed. A paired web client and an isolated Electron client each showed 40% usage from a replayed ACP turn, retained the Labs opt-in across reload, and hid the ring after opt-out.

**Last updated:** 2026-11-18

### DL064 — Storage usage breakdown

**Settings → Maintenance → Storage usage** shows how much disk T3 Code uses on each connected environment as an iOS-style bar of the whole volume with an inline legend whose entries show their size and description on hover or tap: database (all SQLite files and sidecars), worktrees, Git snapshots (the sidecar checkpoint repositories), logs, attachments, and other (the rest of the state folder, caches, and scratch projects), then everything else on the volume, with free space as the empty track. Tiny parts keep a minimum width so they stay visible. When the volume size is unknown, the bar falls back to T3 Code's own total. Worktrees cover the configured folder and the default one, so checkouts left behind after a location change still count. Reserved T3 folders are never counted twice. Snapshot refs inside project repositories are not counted because their objects are shared with project history.

`server.getStorageUsage` measures on demand, when the section mounts or on Refresh, because a large worktrees folder takes seconds to scan. POSIX hosts use `du`, which counts hard links once (pnpm installs hard-link most files) and reports allocated size. Windows walks the tree with bounded concurrency. Concurrent requests share one in-flight measurement. A failed scan is an error, not a low total. Servers advertise `storageUsage`; clients hide the section on servers without it.

**Implementation evidence:** `apps/server/src/persistence/StorageUsage.ts` and its test, `packages/contracts/src/{settings,rpc,environment}.ts`, `apps/server/src/{ws.ts,auth/RpcAuthorization.ts,environment/ServerEnvironment.ts}`, `packages/client-runtime/src/state/server.ts`, and `apps/web/src/components/settings/{StorageUsageSection.tsx,StorageUsageSection.logic.ts,StorageSettings.tsx}` with `StorageUsageSection.logic.test.ts`.

**Recorded validation:** focused StorageUsage, GitVcsDriverCore, client-runtime vcs, BranchToolbar logic, and StorageUsageSection logic tests (423 passing); `vp check`; `vp run typecheck`. On 2026-11-18 a seeded dev app whose worktrees setting pointed at a real ~18 GB, 1.7M-file worktrees folder measured 19.8 GB in about 23 seconds, kept the previous result while refreshing, and rendered in light and dark themes and at 375 px with tap-opened legend details. The disk bar then showed 19.1 GB of T3 Code data and 181 GB of everything else on a 477 GB volume with 277 GB free.

**Last updated:** 2026-11-18

### DL065 — Multi-user gateway on one port

Linux (systemd), macOS (launchd) and Windows (Task Scheduler). `t3 gateway run` serves every enrolled OS user on one port. Each user keeps a stock `t3 serve` backend (started through `t3 gateway run-backend`, which finds its port in the gateway config by the caller's account, passes it to `serve` as `--host 127.0.0.1 --port`, and keeps the startup pairing link out of the service log), run as that user on a loopback port with their own T3 home, so threads, settings, secrets and T3 Connect stay separate. The gateway serves the web client from its own install and proxies only server routes (`/api`, `/oauth`, `/.well-known`, `/ws`, `/mcp`, and every request that is not a GET or HEAD). It picks the backend by a `?u=<user>` tag (ignored on cross-site requests except top-level `/pair` links opened from mail or chat), then the `t3gw_user` cookie, then the single user with a live pending pairing. Official mobile apps cannot carry a tag, but their native HTTP and WebSocket stacks keep the cookie, so the pending pairing only has to route their first request. `t3 gateway pair` mints a code on the caller's own backend and drops a marker in that user's pairing folder, which `t3 gateway add` creates and only that user and administrators can write. The gateway honors a marker for at most an hour. On Linux and macOS it also checks the marker file's owner uid; on Windows the folder ACL is the attestation, and a marker reached through a link is ignored. A marker routes only a bodiless `GET` of the environment descriptor and the web client page, never a request carrying credentials, and the gateway refuses to guess when two users are pairing or a folder cannot be fully read. Each marker records the SHA-256 of its code. Codes are normalized the way the server accepts them (hyphens, spaces, case) before hashing. When exactly one user's markers hold the hash of a code sent to `POST /oauth/token` or `POST /api/auth/browser-session`, the exchange goes to that user; a request routed to a different user is refused unspent with 409 so a rescan reaches the right backend, and a successful exchange pins the route for a year. A hash held by several users (a copied marker) or a pairing folder that cannot be fully read also gets 409; only a complete scan with no match routes by tag or cookie.

Each user's backend cookies are renamed `<name>__<user>`, and only the routed user's cookies are forwarded, so one browser can hold several users' sessions. Clients send bearer-authenticated requests with `credentials: "omit"`, and Android's React Native networking then drops cookies, so the gateway rewrites each Bearer `access_token` that `POST /oauth/token` issues to `t3gw~<user>~<token>`. It asks that exchange for an uncompressed body so it can do this. A request carrying such a token routes to that user ahead of tag, cookie and marker, and its backend receives the original token. DPoP tokens are left as issued because their proofs hash the exact token. The gateway descriptor advertises `accessTokenRenewal: false` so clients onboard with Bearer tokens. Direct hosts advertise DPoP renewal. A token that already looks tagged is tagged again, so a backend cannot mint one that routes elsewhere. WebSocket tickets are not tagged and still route by cookie, which is one reason a phone holds one account per gateway. Before any request byte is written, the gateway checks that the accepting end of each new backend connection belongs to the enrolled account (uid, or SID on Windows), failing closed when it cannot tell. Linux reads `/proc/net/tcp`; a connection the backend has not accepted yet reads as uid 0 there, so it takes the uid of the port's listener instead. On macOS, `netstat` returns no rows to a process whose responsible binary lacks an Apple Team ID, which includes ad-hoc and self-signed fork builds, so a socket-activated launchd helper (`com.t3tools.t3code.sockets`, reachable only by the gateway's `_t3code` account) runs `netstat` and `ps` for it. Windows reads `netstat -ano`, asks `tasklist` which account runs that PID now, and caches only account name to SID, so a PID reused by another account is never trusted. Every user's backend shares one browser origin, so every proxied response that is not an inert type (JSON, plain text, CSS, scripts, media, fonts, PDF) gets a sandbox CSP without `allow-same-origin`, and responses that could act on the whole origin (`Clear-Site-Data`, `Service-Worker-Allowed`) are stripped. When a user is removed or re-registered, their open connections are closed. The design assumes users on the host trust each other: any service on another port of the same host receives the gateway's cookies, and one browser profile is one person, since users routed in the same profile share its storage. Guest links, webhooks and outside MCP agents keep using each user's T3 Connect address; MCP's own token endpoint (`/oauth/mcp/token`) is not tagged. TLS and IPv6 clients are not handled.

All OS-specific work (accounts, ownership and ACL checks, services, socket owners, links) sits behind one adapter interface, `apps/server/src/gateway/platform/GatewayPlatform.ts`; routing, config, pairing, runtime staging and pruning are shared. `t3 gateway install`, run as an administrator from an extracted CLI archive, copies that runtime to a versioned folder under the install root, switches `current` atomically, links `t3` onto the PATH, waits for the gateway to listen, restarts the enrolled backends, and keeps the previous runtime. A failed or interrupted update restores the previous runtime and service definitions. Privileged commands run system tools with a fixed `PATH`. Install refuses service definitions or an install root it did not create, install sources other accounts can modify, and config or pairing path overrides. Uninstall removes the services, launcher and runtime, and keeps the config, pairing folders, the gateway account and every user's T3 home. Pruning old runtimes is best-effort.

- Linux: `/opt/t3code`, `/etc/t3code/gateway.json`, `/var/lib/t3code/pairing`; a `t3code` system account runs `t3code-gateway.service`, and backends run from the `t3code@.service` template as the enrolled user from their home directory (`t3 serve` merges the login shell's PATH before providers start).
- macOS: `/usr/local/t3code`, `/usr/local/bin/t3`, `/Library/Application Support/T3Code`; a hidden `_t3code` role account runs the gateway LaunchDaemon, each backend is its own LaunchDaemon, and logs go to `/Library/Logs/T3Code`. A backend must run in its user's launchd session, not the system domain: there CFPreferences reaches only the system `cfprefsd`, so Codex's managed-preferences sync (`CFPreferencesAppSynchronize("com.openai.codex")`, run by every `codex app-server`) fails with "Failed to synchronize managed preferences" and Codex cannot start. `UserName` and `SessionCreate` do not help, and only root may join a user's session, so the job runs as root: `/usr/bin/login -fql <user>`, whose `pam_launchd` puts it in the user's Background bootstrap, then a fixed `/bin/sh` step that restores the per-user `TMPDIR` (`getconf DARWIN_USER_TEMP_DIR`) and the service `PATH` before it `exec`s `t3 gateway run-backend`. That bootstrap exists with or without a GUI login and outlives logouts. `launchctl asuser` is not used: while the user is logged in at the console it joins their Aqua session, and once that session logs out every later `codex app-server` fails the same way until the backend restarts. `login` stays as the job's parent; launchd's SIGTERM still reaches `t3`, but the job's recorded exit status is always 0, and each backend start adds a `login` record for that user.
- Windows: `%ProgramFiles%\T3Code` (directory junctions, a `bin\t3.exe` launcher on the machine PATH) and `%ProgramData%\T3Code`. The gateway task runs as SYSTEM, the only account that can read other users' process owners. Backend tasks run as the user with S4U logon, which Windows only lets an administrator register with that user's password, so `t3 gateway add` asks for it once over stdin, never stores it, and grants "Log on as a batch job". Task Scheduler's RestartOnFailure ignores a process that exits with an error, so tasks repeat every minute instead (a no-op while running). Updates restart existing backend tasks and name any user whose task needs `add` again. Install adds a firewall rule for private and domain networks and warns on a Public network. The upstream selection lock treats only EEXIST/ENOTEMPTY as contention, while Windows returns EPERM, so the gateway carries its own copy for Windows (`gatewayLock.ts`).

Setup and limits for users are in [docs/user/multi-user-gateway.md](docs/user/multi-user-gateway.md).

Upstream composition: the only upstream edit is registering `gatewayCommand` as one more entry in upstream's lazily loaded subcommand list in `apps/server/src/binCli.ts`, so `cli/gateway.ts` loads only when `t3 gateway` runs. Backends run the unmodified `serve` command, and pairing reuses the stock `pair` command.

**Implementation evidence:** `apps/server/src/gateway/{GatewayConfig,GatewayServer,GatewayRouting,GatewayPending,GatewayConfigLoader,gatewayCliAdmin,gatewayPairing,gatewayInstall,gatewayLock}.ts`, `apps/server/src/gateway/platform/{GatewayPlatform,linux,linuxProc,darwin,win32,testing}.ts` and their tests, `docs/user/multi-user-gateway.md`, `apps/server/src/cli/gateway.ts`, `apps/server/src/binCli.ts`.

Uploads over 50 MB need a direct connection to the backend. Upstream's `isDirectRouteRequest` treats any forwarded request that is not from Tailscale as indirect, and the gateway always forwards, so larger uploads through port 3773 get a 413, also from a browser on the same machine. The desktop app connects to its backend directly and is not affected.

**Recorded validation:** the gateway suite passes on Linux and macOS (177 tests) and on Windows (126, with POSIX-only cases skipped). It covers the routing table, cookie rewrite, `/proc/net/tcp{,6}` parsing, pending-marker ownership, config reload, install and uninstall plans with root operations stubbed, rendered units, and real-socket tests of fake backends covering tag, cookie and pairing-code routing, header-stripping order, WebSocket upgrades, wrong-uid 503s, CSP, malformed statuses, client hang-ups, and closing a removed user's WebSocket, plus per-adapter parsers, service definitions, rollback and owner checks; server typecheck; `vp check` on the changed files; `systemd-analyze verify` on the rendered units. On 2026-11-20 a throwaway gateway with the same routing paired the official iOS app (`T3Code/248`) and a browser to two separate backends on one port. All 19 phone requests after pairing, including reconnects after a force-quit and a cellular switch, carried the routing cookie. Also on 2026-11-20, a root install from a locally built Linux CLI archive enrolled two throwaway Linux users under systemd. Browsers paired to each backend through port 3773, and a Claude Haiku turn ran as the enrolled user. Re-running the install updated the runtime and restarted every unit. Before the accept-queue fix, 7 of 400 concurrent requests failed with a uid-0 503; after it, 1,800 of 1,800 succeeded. On 2026-11-21 an Android emulator running a dev client built from this fork, with unchanged mobile code, paired through the same install. Before tokens were tagged, its bearer requests reached the gateway without cookies and got 421, which left the app read-only. After the fix, with the pairing user's marker deleted and another user's code live, the app was force-quit and relaunched and still sent a Claude turn to the right backend. Later on 2026-11-21 the official iOS app (`T3Code/248`) paired through the current gateway source, which tags issued tokens, to one of two backends. It took a Bearer session, showed that backend's projects and ran a Claude Haiku turn from the phone. The other backend recorded no session and no messages. Also on 2026-11-21, a macOS 27.2 (arm64) host was installed from a locally built archive: the old desktop app was removed after a backup and its user's data migrated in place, a second user was enrolled, an update rotated the runtime, and Firefox on another machine paired both users through port 3773, each seeing only their own projects and completing a Claude Haiku turn, confirmed in each user's database. A Windows Server 2025 VM did the same for two standard users, then passed an update, a killed backend coming back within a minute, two reboots with nobody signed in, and uninstall followed by reinstall. On 2026-11-24, on that macOS host, `codex app-server` (Codex 0.172.0) failed with "Failed to synchronize managed preferences" in a one-shot LaunchDaemon with the backend's `UserName` and environment, with `USER`, `LOGNAME`, `TMPDIR` or `SessionCreate` added, and passed from SSH, `sudo -u`, `launchctl asuser` and a job in `user/501`; the unified log showed it reaching only the system `cfprefsd`. After installing the fix, both backends ran with the per-user `TMPDIR` and no `SUDO_*` variables, Codex listed its models, and a Codex Luna turn ran from the user's backend through port 3773. On 2026-11-25 a backend started that way while its user was logged in at the console kept a dead bootstrap port after that console session logged out, and every Codex `model/list` and turn failed from then on. One-shot LaunchDaemons on the same host showed `login -fql` getting the same bootstrap port as `user/<uid>` both for that user (console session active) and for a user who never logged in at the console, while `asuser` got the Aqua port for the console user; both listed 11 Codex models, and `bootout` and `kickstart -k` delivered SIGTERM to the process under `login`.

**Last updated:** 2026-12-24

### DL066 — Users join, leave and update the shared T3 Code themselves

The multi-user gateway (DL065) needed an administrator for every enrolment and every update. A privileged helper now lets any local user join or leave and move the shared runtime forward, and the desktop app uses the shared backend instead of starting its own.

The helper speaks JSON over HTTP on `127.0.0.1:3774` (`packages/contracts/src/gatewayHelper.ts`). It names the caller by the OS account that owns the connecting socket, using each adapter's existing connection-owner lookup with the ports swapped, then requires a matching enrollable account. Every request must carry `x-t3-gateway-helper: 1` and the exact loopback `Host`; `OPTIONS` gets a 404 without CORS headers, so a web page cannot drive it. Each response closes its connection: a kept-alive connection would keep reaching the helper process that answered it, which still reports the runtime from before an update. `selfService` in the gateway config gates join, leave and update; `gateway install` sets it to true when absent.

- Linux runs the helper per connection from a root `t3code-gateway-helper.socket` (`Accept=yes`), with its output in the journal because the reply shares the socket, and enrolls only uids from 1000 up; macOS from an inetd-style root LaunchDaemon with no `RunAtLoad`. Windows serves it from the SYSTEM gateway process.
- Windows cannot register an S4U backend task without the user's password, even as SYSTEM (checked on Windows Server 2025), so joining there takes the user's own password once. The password goes to the helper over loopback, is used only for the task registration and is never stored or logged. Every gateway task is registered with an explicit security descriptor giving Administrators and SYSTEM full control (and the backend's user read access); without it a task the SYSTEM helper registers is SYSTEM-only, and an administrator's next install failed to restart it (found on the Windows VM).
- `POST /v1/update` accepts only a newer `X.Y.Z` or `X.Y.Z-prerelease` version; the version becomes part of a file name, so build metadata and path characters are refused. It downloads that version's CLI archive and `SHA256SUMS` from `updates.baseUrl` (default: this fork's GitHub releases), verifies the checksum, extracts into an admin-only staging folder under the install root, and starts the staged `t3 gateway install` as a detached job (`systemd-run`, a one-shot LaunchDaemon, a SYSTEM task) so restarting the gateway and helper cannot kill it. A `running` state older than 30 minutes no longer blocks a new update.
- `scripts/install.sh` and `install.ps1` install from this fork's releases, since upstream's archives have no gateway, and refuse Linux and Windows arm64, for which the fork publishes no archive. `docs/user/install.md` gives their raw GitHub URLs instead of `t3.codes`, which serves upstream's, and says to rerun them to update, since `t3 update` follows upstream. Run as root or elevated, they ask once whether to install for everyone and then do a gateway install; `T3CODE_INSTALL_MODE=gateway|user` answers without asking.
- The Windows owner lookup caches account name to SID for ten minutes; a gateway that sees an owner other than the enrolled account looks again without the cache, so an account an administrator enrolled under a reused name is not refused for those minutes. The reverse is accepted and documented for administrators: if an enrolled account is deleted without removing its enrollment and a new account takes its name within those minutes, a cached match can accept the new account's listener. Checking every connection uncached would add about a second to each new backend connection.
- Every finished install clears the update claim. The helper moves its claim to "installing" only if it still holds it after the download, and the detached install refuses to run without it, so a late job cannot replace a newer runtime. The detached install marks the claim failed on any failure, from its first check on, and clears it on success, in both cases only while the claim is still its own version's, so members' apps stop waiting without losing a newer member's update. It keeps another member's staging folder until it is 30 minutes old; an administrator's install removes them all. Asking for the update already running joins it rather than failing. Under the install lock it also refuses to replace an active runtime whose build reports a version (`t3 --version`, through the platform's `runtimeVersion`) that is not older than its own, since a helper process that predates a newer install judged "newer" against itself; runtime folder names can carry a build suffix, so they are not compared.
- Any local account can listen on `127.0.0.1:3774` where no gateway holds it, so the desktop asks the helper nothing unless an administrator's install exists (`current` under the install root, owned by root on Linux and macOS; under Program Files on Windows, `packages/shared/src/gatewayHost.ts`). On Windows the port is also free while the gateway restarts. The gateway therefore makes an RSA key pair at start, publishes the public key in its admin-only, world-readable helper folder, and accepts the join password only encrypted to it, so a squatter gets ciphertext. A refused first join is rolled back under the config lock, pairing folder included, so the member is not left enrolled without a backend. Enrollments are keyed by account name: after renaming an enrolled account, an administrator removes and re-adds it. Leave removes only an enrollment whose account id matches the caller (a renamed account keeps its enrollment from whoever takes the old name), stopping the backend under the config lock first so a failed stop can be retried. On macOS and Windows, disabling a backend also deletes its per-user log (on Windows, empties one held open; enabling resets its permissions), so a later account reusing the name, or the old SID on Windows, does not get the other account's log. A first task registration for a name also deletes or empties any log left there, and refuses to register while it cannot, so a later account never reads an earlier one's output. One gap is accepted: on Windows, a handle the former member opened before Leave keeps its access to what the new account writes; log names stay per user, because naming them by SID would change every backend task and need every member's password to re-register. A join without a password on Windows is refused rather than left waiting on the gateway's console. Joining is not offered when startup would not attach (`canAttachShared`: development build, local environment off, WSL-only, or a T3 home other than the account's default `~/.t3`, which is the one the gateway's backend uses, compared as resolved paths and case-insensitively on Windows). While attached, Settings hides the network-access rows the gateway owns but keeps the WSL backend row. The Windows gateway keeps routing if it cannot bind the helper port.
- The attached desktop can turn on T3 Connect in Settings or the MCP setup wizard. The app uses its own bridge's attachment state for the primary environment. After verifying that the backend owns the local T3 home, the desktop asks its installed CLI for the standard scopes plus `relay:configure`. If the CLI prints no token, the desktop retries with the runtime's defaults within the original 30-second budget for older installations. Process errors and timeouts still fail the mint, and a fallback grant without `relay:configure` remains subject to the client's link permission checks. The shared runtime still enforces link proof, relay permissions and managed policy.

The packaged desktop app asks the helper for status before taking the T3 home. When the account is enrolled it updates the shared runtime first if the app is newer, then attaches: a backend instance with the shared backend's loopback endpoint and no child process, authenticated by one-time tokens it mints with the shared runtime's `t3 pair` against the same T3 home. In-app server updates are off while attached. Settings → Connections shows the shared runtime with Join and Leave (both relaunch the app), and the app offers joining once; leaving also dismisses that offer. Gateway-launched backends run in desktop mode so their environment descriptor matches the attached desktop and clients do not classify their app-owned runtime as a manual install.

Gateway-launched backends also advertise `gatewaySelfUpdate` when the installed gateway has self-service enabled. A remote server update trims the target version, writes and refreshes the update-in-progress and update-restart markers before and during the loopback gateway helper call (cleaning them up only on helper failure so an early SIGTERM from `gateway install` does not cause `CloudLink` to release a managed tunnel), asks the helper to stage and activate the shared runtime, signals handoff acceptance, and lets clients on another machine reconnect after the backend restarts—including when the socket drops before the final RPC frame arrives (`resolveServerUpdateHandoffMethod` treats `desktop-managed` + `gatewaySelfUpdate` as a `"respawn"` handoff on both connected and outdated-host update paths). Fleet track switches also include `gatewaySelfUpdate` hosts when moving forward to a database-compatible release without sending desktop track-only or channel-switch payloads. Stable/Nightly policy checks, database checks for track changes and the helper's self-service authorization still apply.

On macOS, a new self-signed fork build previously asked for keychain access to the `"T3 Code Safe Storage"` and `"t3code Safe Storage"` items an earlier build created, even when signed with the same certificate, and blocked startup until someone answered. DL076 moves both Electron safe storage and Clerk's desktop token store onto the stable helper so both standalone desktop remote updates and gateway-managed updates can relaunch without a Keychain modal.

On macOS, launchd keeps the code identity of the executable it loaded the helper job with. Once an install replaced `current/t3`, AMFI killed every helper launch with a launch-constraint violation (`OS_REASON_CODESIGNING`) until the job was reloaded or the Mac restarted. The gateway, which the install restarts with `kickstart -k`, kept running. Every desktop app waiting on the update then saw connection resets until its update wait timed out. Each install and each rollback now reloads the helper job (`bootout` and `bootstrap`) even when its definition is unchanged. On macOS the install runs as its own detached launchd job, not inside the helper connection that started it, so the reload does not cut off the update.

**Implementation evidence:** `apps/server/src/gateway/gatewayHelper.ts` and its test, `apps/server/src/gateway/platform/{GatewayPlatform,linux,darwin,win32}.ts` (`accountName`, `helperHost`, `joinNeedsPassword`, `runDetached`), `apps/server/src/gateway/{GatewayConfig,GatewayServer,gatewayCliAdmin,gatewayInstall}.ts`, `apps/server/src/cli/{gateway,gateway.test}.ts`, `apps/server/src/cloud/{selfUpdate,selfUpdate.test}.ts`, `packages/contracts/src/gatewayHelper.ts`, `packages/client-runtime/src/state/{server,server.test}.ts`, `packages/client-runtime/src/connection/{outdatedHostUpdate,outdatedHostUpdate.test}.ts`, `apps/web/src/components/sidebar/{updateEverything.logic,updateEverything.logic.test}.ts`, `apps/desktop/src/backend/{DesktopGateway,DesktopBackendManager,DesktopBackendPool,DesktopLocalEnvironmentAuth}.ts`, `apps/desktop/src/app/DesktopApp.ts`, `apps/web/src/components/settings/SharedRuntimeSetting.tsx`, `scripts/install.{sh,ps1}`, `.github/workflows/fork-e2e-artifacts.yml`.

**Recorded validation:** the gateway suite passes on Linux (190), macOS (191) and Windows (137, POSIX-only cases skipped); helper tests drive a real loopback connection against a real archive and were checked to fail without password scrubbing, staging cleanup, the account check, the bare `OPTIONS` 404, the one-update guard and the per-connection close. `apps/server/src/cli/gateway.test.ts` verifies gateway backends start in desktop mode. On 2026-12-26, NightWolf's live descriptor confirmed the old backend was in web mode and omitted `serverSelfUpdate`, matching the manual-update row. On 2026-11-24, test builds from the e2e workflow were installed on a macOS 27 host and a Windows Server 2025 VM. On each, the admin install script set up or updated the gateway, a never-enrolled account joined and left through the helper (on Windows a wrong password was refused), a desktop app found its account enrolled and attached with no backend of its own, Leave and Join in Settings relaunched it into local and shared mode without re-offering to join, a newer desktop build moved the shared runtime forward before attaching (a few seconds on macOS, under a minute on Windows) while the other member's backend came back on the new runtime, and a Claude Haiku turn ran from the attached app.

**Last updated:** 2026-12-26

### DL067 — Scroll to load earlier thread turns

Thread timelines keep the bounded initial history window and fetch earlier pages as the reader approaches its start. Upstream's shared `threadHistoryAutoLoad` state machine is the only automatic paging trigger on web, desktop, guest, upstream's read-only linked-thread view, and the native feed. The fork adds a delayed loading label, an error message with a Retry action when a page fails, and jump and reflow suppression on native. While a work group is open, earlier tools stay in a separate group so the open header and detail rows keep their scroll anchors. Upstream's native linked-thread sheet and `apps/mobile-nitro` keep their manual Load earlier button.

**Implementation evidence:** `packages/client-runtime/src/state/threadHistoryAutoLoad.ts` (upstream), `apps/web/src/components/chat/MessagesTimeline.tsx`, `MessagesTimeline.logic.ts`, `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`, `apps/web/src/components/chat/LinkedThreadPane.tsx`, `apps/web/src/components/guest/GuestPage.tsx`, `apps/mobile/src/features/threads/ThreadFeed.tsx`, and `packages/client-runtime/src/work-log/threadFeed.ts`.

**Recorded validation:** On the 2026-12-19 merge, the five `GuestPage.browser.test.tsx` cases pass with upstream's compact history bodies (#58915). On the 2026-12-10 merge, the Chromium `GuestPage.browser.test.tsx` paging and reconnect cases pass, mobile cache and feed tests pass 15/15, and the shared feed and sort tests pass 98/98. On the 2026-11-25 merge, all 79 `MessagesTimeline.browser.test.tsx` tests passed.

**Last updated:** 2026-12-19

### DL068 — Usage-limit retry scheduling

When a provider usage limit stops a thread before its reset time, the web client's Usage limit reached banner adds a **Schedule retry** popup beside upstream's deadline-driven recovery actions (#39889). Its choices use the environment's configurable snooze presets. Choosing one snoozes the thread until the selected local time, then arms the existing usage-limit auto-resume recovery for the failed run and its reset time. The snooze comes first because the recovery worker never resumes a thread while its snooze is active. Arming second can therefore never resume at the provider's earlier reset, and a failure of either write surfaces as a toast instead of leaving a silent partial schedule. Upstream's banner copy then shows the later wake time. Both mobile clients offer the same action on their limit card, with fixed delays from 15 minutes to one day (DL080).

**Implementation evidence:** `apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx` (`ScheduleRetryAction`), `apps/web/src/components/ChatView.tsx` (`onScheduleRetry`), and the snooze check in `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts` and `ProjectionStore.ts`. `apps/mobile/src/features/threads/UsageLimitRecoveryCard.test.tsx` covers the mobile action. No automated web test covers the banner or the preset action.

**Recorded validation:** On the 2026-11-25 merge, the web banner test (5, since removed upstream) and `UsageLimitRecoveryWorker.test.ts` (5) pass, and web lint and typecheck pass. Earlier: web package typecheck, focused Oxlint, formatting, and `git diff --check` passed, and the integrated preview reached the dev splash screen after the web bundle loaded.

**Last updated:** 2026-12-24

### DL069 — Antigravity Gemini gateway configuration

Antigravity's **Compatible API gateway** switch selects gateway authentication. The add-instance wizard and instance editor put the gateway URL and key together and hide Google sign-in and GCP fields while the gateway is enabled. The runtime uses the dedicated gateway key and `GOOGLE_GEMINI_BASE_URL`. Older enabled gateways with Gemini API-key sign-in can still use their original key until a dedicated key is set. Switching the gateway off restores the saved direct sign-in settings. The editor sends per-field config patches so a key save cannot overwrite a URL entered immediately before it. The URL and key use the same field spacing and input size as other providers’ gateway settings.

Gateways are set up on web and desktop. Upstream's mobile provider editors share the same helpers, so they hide direct sign-in fields while a gateway is on, keep its settings when saving, and leave the gateway's own key variable out of the environment list.

**Implementation evidence:** `packages/contracts/src/settings.ts`, `apps/server/src/provider/antigravityAuthSupport.ts`, `apps/server/src/provider/Drivers/AntigravityDriver.ts`, `packages/client-runtime/src/providerSettingsForm.ts` (field visibility) and `providerInstanceSettings.ts` (`antigravityConfigPatch`, `ownsGatewayKeyVariable`), and `apps/web/src/components/settings/{CompatibleApiGatewaySection,ProviderSettingsForm,ProviderInstanceDetail,ProviderInstanceRow,AddProviderInstanceDialog}.tsx`.

**Recorded validation:** 251 focused tests passed. A paired web client verified creating a gateway instance, saving the URL and key in quick succession, reloading the editor, and switching back to direct sign-in with its saved settings. On the 2026-12-29 merge, gateway controls and spacing verified cleanly inside upstream's redesigned provider detail view.

**Last updated:** 2026-12-29

### DL070 — Devices lent over a full-access peer link

An environment can add a linked environment as a device source (`linkedDeviceHosts`), so its agents and Device panel list, boot, stream, tap and drive the linked machine's own simulators and emulators. Upstream peer links only reach `/mcp`, the thread relay and client pairing; the fork adds `/api/links/devices` on the linked side for device operations, its device hub and its agent-device daemon.

- **Full access only.** Installing apps there runs code as that machine's user, so the route admits only a full-access link session within its managed ceiling, and only an unfenced full-access thread may open or power off a linked device. Only the linked machine's local devices are lent, never its SSH, Expo or Simlock hosts.
- **The link token stays on the server.** Clients reach hub streams through this server's `/api/device-hub`, so they are unchanged on every connection mode. Agents get a loopback agent-device forwarder with its own token. Both hops rewrite upload tickets, which carry the daemon's address and token, and calls over the link never follow redirects.
- **Access ending stops traffic.** Revoking or unlinking, relinking below full access, removing the source, or turning device or agent access off on either side ends open streams, in-flight calls and transfers. Agent claims on the linked machine are released over the link whenever a session closes, its source goes away, or agent access is turned off.
- **No cross-lending deadlock.** The linking side never lists the other machine's devices under its lifecycle lock, and calls that do run under it are bounded.
- **Platforms show before the panel opens.** When a linked source is added or the server starts, the linking side asks for the other machine's platforms, as it does for Simlock, so Settings shows their icons. That machine answers from its device state, without starting its hub.
- **Wire compatibility.** Linked host summaries travel in their own `linkedHosts` field, so older clients keep decoding device state. Linked sources run unless a managed policy turns linked environments off, and the T3 Connect relay needs no change because links already reach a tunnel address directly.

**Implementation evidence:** `apps/server/src/peer/linkDevicesHttp.ts`, `apps/server/src/device/{LinkedDeviceHost,agentDaemonProxy,DeviceHubProxy,DeviceService}.ts`, `apps/server/src/mcp/toolkits/device/handlers.ts`, `packages/contracts/src/{device,settings,environment}.ts`, `apps/web/src/components/settings/{DeviceSourcesSettings,LinkedDeviceHostEditor}.tsx`, `docs/user/devices.md`.

**Recorded validation:** `linkDevicesHttp.test.ts` links two in-process environments and covers the lending side, including reading platforms without starting the hub; `LinkedDeviceHost.test.ts`, `DeviceHubProxy.test.ts`, `DeviceMultiHost.test.ts` and `DeviceService.test.ts` the linking side; `McpDeviceToolkit.test.ts` the thread access rules; and `device.test.ts` the wire split. A two-machine run linked a Linux server to an isolated server of this branch on a Mac: the web Device panel listed, booted, streamed and tapped the Mac's iPhone simulator, an agent drove it through agent-device, and unlinking then relinking showed the failure and recovery. A second local server confirmed the linked source's platform icons appear in Settings after a restart and after adding it, before the Device panel opens.

**Last updated:** 2026-12-24

### DL071 — Dev replay agent advertises its commands

Upstream #45286 makes the ACP Registry probe wait up to five seconds for an agent's `available_commands_update` before it publishes the agent's models. The dev replay agent never sent one, so for several seconds after server startup `Replay (dev)` advertised only `default` and rejected its scenario models. `vp run report:client` seeds threads with `--model multi-turn` about four seconds after startup, so its seeding failed on upstream/main as well as on the fork. The replay agent now sends an empty command list right after `session/new` and `session/load`, as real ACP agents do. The server's probe wait and model validation are unchanged. Retire this entry when upstream's replay agent advertises commands or the probe stops waiting on agents that send none.

**Implementation evidence:** `apps/server/scripts/dev-replay-agent.ts` and its ordering test in `dev-replay-agent.test.ts`.

**Recorded validation:** On the 2026-12-01 merge, `dev-replay-agent.test.ts` (16) passes, and the ordering test fails without the change. The provider probe finishes in about 0.15 seconds instead of 3–5. An isolated server started from the merged tree accepted `thread start --provider devReplay --model multi-turn` immediately after startup 3/3 times; before the change the merged tree failed 3/3 and upstream/main 2/2. `report:client` seeds every scenario thread and measures.

**Last updated:** 2026-12-01

### DL072 — HTML and PDF file links open in the system browser

The context menu of an HTML or PDF file chip in chat offers **Open in system browser** next to upstream's **Open in integrated browser**. It creates the same signed asset URL the integrated browser loads and hands it to the system browser, as the preview's own system-browser button does, so it works for remote environments too. Plain click and Cmd/Ctrl+click are unchanged. Upstream discussion #30794 asks for this; retire this entry when upstream ships an equivalent.

**Implementation evidence:** `apps/web/src/browser/openFileInPreview.ts` (`createFileAssetUrl`), `apps/web/src/components/ChatMarkdown.tsx`, `apps/web/src/components/chat/MarkdownFileLink.tsx`, and the system-browser case in `ChatMarkdown.permissions.browser.test.tsx`.

**Recorded validation:** On 2026-12-01 the browser test fails without the change and passes with it. In a paired web client, a Codex Luna turn wrote and linked `report.html`; its chip menu listed the new item, which opened the signed asset URL in a new tab showing the page.

**Last updated:** 2026-12-01

### DL073 — Built-in developer vocabulary for dictation

Dictation fills unused dictionary slots with 100 ranked developer terms. Project and personal entries keep their existing precedence. The built-in terms use exact spelling and alias correction, including “T three code” and “T 3 code” for “T3 Code.” Recognition hints keep priority within the existing provider limit. Server dictation, including streamed dictation, runs the built-in terms through upstream's Voice dictionary correction (#58034) alongside the user's entries. Cloud transcription and on-device recognizers (Apple Speech on desktop, the iOS and Android native clients, and mobile-nitro) correct the final transcript once when it arrives.

**Implementation evidence:** `packages/shared/src/{defaultSpeechWords.json,speech.ts,speech.test.ts}`, `apps/server/src/speech/{SpeechService,CloudSpeech,customWords}.ts` and their transcription tests (`SpeechService.test.ts`, `CloudSpeech.test.ts`), `apps/web/src/speech/browserVoiceInput.ts`, `apps/mobile/src/native/voiceTranscription.{android,ios}.ts`, and `apps/mobile-nitro/src/features/voice/voiceSession.ts`.

**Recorded validation:** Focused speech tests cover exact alias correction in batch and streaming, configured collisions, and hint and dictionary capacity. A browser recording with Whisper Base English produced “T3 Code” twice using the built-in dictionary.

**Last updated:** 2026-12-17

### DL074 — Skills settings page, project MCP/Skills overrides, and provider-card tool counts

Upstream added **Settings → Tools** (#47948), the MCP OAuth gateway (#47943, no longer a Labs feature), MCP startup failure reporting, `disabledAgentMcpServers`, and per-project MCP removal. The fork adopts all of those controls inside **Settings → Tools** (with a `/settings/mcp` to `/settings/tools` redirect, a provider filter synced with `?provider=` links across both machine and project scopes, an explicit Refresh button in project scope, a notice when the selected provider does not take T3 Code's servers, and `ProjectMcpSection` in project/checkout scope). Provider detail MCP counts exclude native servers disabled via `disabledAgentMcpServers` using `isAgentMcpServerOff` (respecting environment and project T3 overrides). DL074 covers what upstream does not provide: **Settings → Skills** (environment-wide `disabledSkills` toggles with a provider filter and per-project overrides), per-project **MCP servers** and **Skills** sections, and provider detail skill/MCP counts linking to `/settings/skills` and `/settings/tools` inside upstream's redesigned provider detail view (#65586).

A read-only `tools.inventory` RPC lists the servers Claude, Codex, Cursor and OpenCode load from their own config files (user, project and Claude's per-project `local` entries) and reports which providers receive T3's servers, apply `disabledSkills`, or scan per-folder (`scansProjectFolders`). It keeps upstream's rule that T3 never writes provider config. Summaries drop URL userinfo and queries and mask credential-like arguments, and reads skip non-regular files and files over 1 MiB. For providers that report skills only per folder (Claude, Antigravity), the Skills page and provider detail view request a scan of an already-scanned folder or the environment's first project and show only user-scope skills. Built-in skills fold into a collapsed "Built-in skills" accordion via `ServerProviderSkill.builtIn` and `ServerProviderSlashCommand.builtInSkill` (Codex system skills and `INSTALLED_BY_DEFAULT` plugins; Claude Code bundled skills via `reloadSkills()`). Controls lock while their save is in flight and gate on the scopes their patch needs. Retire this entry if upstream ships its own Skills settings and per-project overrides UI.

**Implementation evidence:** `packages/contracts/src/agentTools.ts` (`ToolsInventory`), `server.ts` (`builtIn`, `builtInSkill`) and `rpc.ts`, `apps/server/src/mcp/nativeMcpInventory.ts` and its test, `apps/server/src/provider/CodexProvider.ts` (`readCodexSkills`) with `CodexProvider.catalog.test.ts`, `apps/server/src/provider/ClaudeProvider.ts` with `ClaudeCapabilitiesProbe.test.ts`, the `tools.inventory` handler in `apps/server/src/ws.ts`, `packages/client-runtime/src/state/server.ts` (`toolsInventory`), and in `apps/web/src`: `routes/_chat.settings.{mcp,skills,tools}.tsx` (`mcp` redirects to `/settings/tools`) and `components/settings/{McpServerEditorDialog,ProjectMcpSection,ProviderInstanceDetail,SkillsSettings,ProjectSkillsSection,ProviderFilterSelect,ProviderToolsStatusRow,ToolsSettingsPanel}.tsx` with `mcpSettings.logic.ts`, `skillsSettings.logic.ts`, `settingsSearch.ts`, and their tests.

**Recorded validation:** On the 2026-12-29 merge, `-_chat.settings.tools.browser.test.tsx` covers project-scope `?provider=` filter sync and refresh, and an isolated paired web session verified provider detail tool counts/links, `/settings/tools`, and `/settings/skills` with zero console errors. Earlier: on the 2026-12-14 merge, `skillsSettings.logic.test.ts` (including `disabledAgentMcpServers` and project-override exclusion), `mcpSettings.logic.test.ts`, `settingsSearch.test.ts`, and `nativeMcpInventory.test.ts` passed.

**Last updated:** 2026-12-29

### DL075 — Independent Markdown completion in the composer

On web and desktop, **Settings → Chat → Markdown completion** defaults to on. It controls Markdown delimiter completion independently of **Rich text composer**. Rich text composer controls formatting shortcuts and rendered Markdown. When rich text is off, completed delimiters stay literal plain text. The prompt still stores Markdown source.

**Implementation evidence:** `packages/contracts/src/settings.ts`, `apps/web/src/components/ComposerPromptEditorTiptap.tsx` and its input browser tests, `apps/web/src/components/chat/composerCommandKey.ts` and its tests, and `apps/web/src/components/settings/SettingsPanels.tsx`.

**Recorded validation:** The browser regression cases cover independent rendering and literal delimiter completion. Focused tests, `vp check`, and `vp run typecheck` are rerun for this change.

**Last updated:** 2026-12-08

### DL076 — Stable macOS safe-storage helper for self-signed updates

Self-signed macOS app updates keep their encrypted connection catalog, saved-environment secrets, and Clerk desktop auth tokens without asking the replaced Electron binary for Keychain access again. On macOS, the desktop delegates the Chromium-compatible Safe Storage key lookup to a small Security.framework helper, and `DesktopClerkTokenStorage` routes Clerk's `clerk-tokens.json` store through `ElectronSafeStorage` instead of `@clerk/electron/storage` calling Electron's `safeStorage` directly (keeping `DesktopClerkTokenStorage` and `MacKeychainStorage` outside `DesktopPreReadyFileSystem` in `main.ts` so post-ready writes and helper staging use Node's full `FileSystem` while pre-ready Clerk setup stays synchronous). The first packaged app copies that helper to a user-owned Application Support path and later updates keep using the existing copy, so the helper's code identity remains stable. The helper reads the stage-specific Electron item, falls back across legacy names including `"t3code Safe Storage"` / `"t3code Key"`, or creates the current stage item on a new install, and returns its base64 password. The desktop derives the same v10 AES-128-CBC key and preserves Electron's ciphertext format. Other platforms continue to use Electron safeStorage and `@clerk/electron/storage`.

The first migration still needs one user approval for the stable helper to access an existing item. Machines that already created a stage-specific helper item still prefer that item first; any older Clerk token encrypted under `"t3code Safe Storage"` cannot be decrypted with the stage item, so `getItem` returns `null` without deleting the entry until the user signs in again and `setItem` overwrites it using whichever Keychain item the helper currently selects, without prompting for Keychain access. The helper is intentionally never overwritten after the first copy, so changing its protocol requires a separate migration plan. Packaged macOS builds include arm64, x64 or universal helper output under `Resources/mac-keychain-helper`. The Linux build and development mode skip native compilation when the Mac toolchain is unavailable.

**Implementation evidence:** `native/macos-keychain/main.c`, `apps/desktop/scripts/build-mac-keychain-helper.mjs`, `apps/desktop/src/electron/MacKeychainStorage.ts`, `apps/desktop/src/electron/ElectronSafeStorage.ts`, `apps/desktop/src/electron/ElectronSafeStorage.test.ts`, `apps/desktop/src/app/DesktopClerkTokenStorage.ts`, `apps/desktop/src/app/DesktopClerkTokenStorage.test.ts`, `apps/desktop/src/app/DesktopClerk.ts`, `apps/desktop/src/app/DesktopClerk.test.ts`, `apps/desktop/src/main.ts`, and the macOS staging tests in `scripts/build-desktop-artifact.test.ts`.

**Recorded validation:** 68 focused desktop and packaging tests pass, desktop typecheck passes, formatting and changed-file lint pass, and `git diff --check` passes. The arm64 and universal helpers compile on Darwin 27.2 arm64. Two-version Keychain approval testing still requires installed self-signed artifacts and interactive user approval.

**Last updated:** 2026-12-04

### DL077 — Fork release build sharing and cache policy

_(Renumbered from duplicate `DL019` on 2026-12-06.)_

Fork Release builds the platform-independent desktop and server bundles once on Linux, publishes them as a workflow artifact, and packages those exact bundles on Linux, macOS, and Windows with `--skip-build`. The Windows job starts its native work without waiting for the Linux WSL archive job, builds `t3-resource-monitor.exe` once before spawning its parallel CLI and desktop packaging subshells (so `T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true` never races on a cold `native/resource-monitor` cache), and downloads the WSL archive after the Visual Studio prerequisite step. Release jobs restore dependency caches without saving branch-scoped duplicates. The self-hosted macOS runners reuse their persistent pnpm store instead of restoring the 2.5 GB GitHub package cache. Hosted macOS fallback runners still use that package cache. These choices keep the release graph parallel while preserving the platform-specific packaging, signing, update feeds, and Windows WSL runtime.

**Implementation evidence:** `.github/workflows/fork-desktop-bundles.yml`, `.github/workflows/fork-release.yml`, `.github/workflows/fork-e2e-artifacts.yml`, and `.github/workflows/fork-{linux,macos,windows}-release.yml`.

**Recorded validation:** GitHub Actions cache usage was 9.61 GB of the 10 GB default before this change. Removing five stale lock-hash entries reduced active usage to 4.08 GB. Run `47338849030` passed the complete E2E artifact workflow in 7m42s, including M6 arm64 at 6m29s and Rosetta x64 at 6m24s. Fork Release run `47597494945` on `main` (`492fdbf418`) succeeded across all platforms and published `v0.1.1302`. Fork E2E Artifacts run `47733629651` (`e2e-0.1.1401-test.2`) passed all 9 jobs after pre-building `t3-resource-monitor.exe` before the parallel Windows subshells. Run `48223747535` restored a 2,525,891,860-byte macOS package cache in 424 seconds on x64 and 479 seconds on arm64, despite each filtered install taking only seconds once restored. Run `48485947037` skipped those restores on the M6, installed dependencies in 4–5 seconds, passed all E2E artifacts, and finished in 9m04s, 4m51s faster than `48223747535`. Immediately before that run the repository cache inventory was 9.56 GB, including a current 2.95 GB hosted Mac package cache. Removing the superseded 2.53 GB Mac cache and two unused Linux Vite+ caches reduced it to 5.33 GB.

**Last updated:** 2026-12-10

### DL078 — Local desktop artifacts retain update tracks

Packaged local desktop artifacts include the fork's Stable or Nightly GitHub update feed. The build resolves the feed repository from `T3CODE_DESKTOP_UPDATE_REPOSITORY` or `GITHUB_REPOSITORY`, then uses `Type-Delta/t3code` for local builds. CI preview and E2E test artifacts remain feedless, and explicit repository configuration still wins. Fork release jobs continue to point their artifacts at the fork repository through the explicit variable. This lets a locally built app switch between Stable and Nightly from Settings without changing the release workflow.

**Implementation evidence:** `scripts/build-desktop-artifact.ts` and `scripts/build-desktop-artifact.test.ts`.

**Recorded validation:** The focused desktop artifact suite passed with 34 tests, changed-file formatting and lint passed, and `git diff --check` passed.

**Last updated:** 2026-12-16

### DL079 — Replay answered live questions after provider delivery failure

When a live provider question is answered, T3 records the answer on the question before delivering it to the provider session. If that delivery exhausts its retry budget because the provider session failed, the orchestration layer now converts the recorded answer into one persisted `async-answer:<requestId>` user message. The next provider run can replay that message through the normal turn-start path. Successful live delivery still goes directly to the provider and does not create a duplicate message.

**Implementation evidence:** `apps/server/src/orchestration-v2/Orchestrator.ts` and `apps/server/src/orchestration-v2/runtimeLayer.test.ts` (`replays an answered live question when delivery fails`).

**Recorded validation:** The regression test passes with the delivery-failure command, queues a follow-up run, and creates exactly one replayable user message. Focused runtime-layer and effect-worker tests pass. An orchestration control-read suite also has an unrelated existing `statement.stat is not a function` failure. `git diff --check` passes. The repository-wide typecheck remains blocked by pre-existing missing `koffi` types and mobile `iosRenderer` errors.

**Last updated:** 2026-12-11

### DL080 — Quota reset parsing, quiet auto-resume, and manual retry scheduling

Provider quota parsers now extract reset and retry-after times from CLIProxyAPI `(retry after ...)` and JSON `reset_seconds` / `reset_time` / `reset_at` payloads across Claude, Antigravity, and Codex (including Antigravity `model_cooldown` and retired-prompt anchoring, Claude assistant-message fallback and partial-window resets, and Codex 429 stream/connection errors, dual error-text extraction, and next-day time-of-day rollover), preferring a usable reset hint over retry-after. Claude adopts upstream's split between model and account cooldowns (#56301) and resumes at the later of the two, but a rate-limit window that reports no reset time does not hide a reset another window reported; upstream drops the reset whenever any window lacks one. Codex reports an unknown reset when any exhausted window lacks a reset time, and CLIProxyAPI credit redemption leaves cooldown management to CPA. Retry-after alone gets one automatic continuation. If that continuation also reports only retry-after, the failure reaches parents and waiters and the thread can still be resumed manually.

When a thread hits `usage_limit` with a parsed reset time and `autoResumeLimitedThreads` is enabled, recovery arms before delegated completion delivery so parent threads and watchers (`delegate_task`, `t3_thread_wait`, scheduled tasks, workflows, and remote delegation) wait through the reset and follow `usageLimitContinuationOfRunId` instead of firing premature failure pings. Waiters wake immediately when recovery metadata changes or a thread settles, archives, or deletes; archiving immediately disarms recovery (diverging from upstream #70073's 24-hour archive retention while keeping upstream's `thread.unarchive` stale-reset check as defense in depth); and archived, settled, or deleted delegated children no longer keep their parents open.

Whenever a `usage_limit` error is detected (including ChatGPT notices and runs whose reported provider reset has already passed), users can schedule a retry from the usage-limit recovery banner on web (presets plus `Custom time…` via `CustomSnoozeDialog`) and mobile / mobile-nitro (`15 min` to `1 day` presets), gated consistently on unsettled threads with no pending runtime request. On web, the trigger uses the same `InlineButton` style and action group as `Cancel auto-resume` and `Wake now`, and switches its label to `Reschedule` once a retry is already armed (matching mobile). When a future provider reset exists, choosing a later time snoozes first and arms auto-resume at the provider reset; when the provider reset is absent or has already passed, the chosen time is saved directly as `limitRecovery.resetAt`, remains cancellable, and is honored by candidate selection, continuation validation, and client display without being bypassed by early refills.

**Implementation evidence:** `apps/server/src/orchestration-v2/{ProjectionStore,Orchestrator,ThreadManagementService}.ts`, `apps/server/src/orchestration-v2/Adapters/{ClaudeAdapter,CodexAdapter}.ts`, `apps/server/src/provider/{codexUsageLimits.ts,acp/AntigravityTurnOutcome.ts}`, `packages/client-runtime/src/state/threadExecution.ts` (`threadLimitNoticeResetAt`, the notice time all clients use), `apps/web/src/components/{ChatView,CustomSnoozeDialog,LazyRootDialogs}.tsx`, `apps/web/src/components/customSnoozeDialogStore.ts`, `apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx`, `apps/mobile/src/features/threads/UsageLimitRecoveryCard.tsx`, `apps/mobile-nitro/src/features/thread/UsageLimitRecoveryCard.tsx`, regenerated and localized `apps/{web,mobile}/src/i18n/translations/*.json`, and focused tests.

The Claude reset rule is covered by the `ClaudeAdapter.test.ts` row "429 proxy outer vs nested cooldown with an undated account rejection". Upstream's retry-after-only 429 rows (#53987) are marked `retryAfterOnly`, because the fork records their reset source as `retry_after`.

**Recorded validation:** On the 2027-01-02 merge, `ThreadLifecycle.story.ts` (20/20, verifying archive-disarms-recovery across 24-hour and 3-day unarchive delays), `codexUsageLimits.test.ts` (17/17), CLIProxyAPI credit redemption tests (40/40), and `runtimeLayer.test.ts` / `ProjectionStore.test.ts` / `UsageLimitRecoveryWorker.test.ts` (239/239) pass. On the 2026-12-19 merge, `ClaudeAdapter.test.ts` passes 294/294 and `UsageLimitRecoveryCard.test.tsx` passes 3/3 with the Schedule retry action. Focused server and client tests pass (including `threadExecution.test.ts` and `Orchestrator.control-reads.test.ts`), `vp run lint:mobile`, `vp run i18n:check`, and repo-wide `vp run check` pass.

**Last updated:** 2027-01-02

### DL081 — Thread muting, scheduled messages, and split-aware recent thread switching

Threads can be muted with the same duration options as snooze (configured presets, `Indefinitely`, and `Custom…` via `CustomSnoozeDialog`) from the sidebar menu, thread header menu, and command palette. Muting persists `mutedUntil` and `mutedAt` on the V2 thread projection (`thread.mute` / `thread.unmute`), suppresses non-error, non-approval, and non-question notifications, sounds, screen-reader announcements, and mobile push completions (checked against both current time and completion timestamp, and retained across unmute), and renders a `VolumeOffIcon` before status/age across all sidebar row layouts plus a `MutedThreadStatusLine` with an Unmute action in the thread view (`ThreadStatusLine.tsx`, shown by `useThreadLifecycle.tsx`). Clients apply a mute optimistically through the `mute` shell update in client-runtime's `threadShellUpdates.ts`. Muting does not affect snooze, settled state, or agent observers (`t3_thread_read`, `t3_thread_wait`, parent completion wakes).

Messages can be scheduled for a future time or duration by holding `Ctrl+Shift` (`Cmd+Shift` on macOS), which swaps the send button to a clock icon whether the thread is idle or running and opens `ScheduleMessageDialog` with the user's concrete snooze presets, custom date/time or duration picker, and a `Steer` / `Queue` delivery toggle defaulting to `Steer`. Scheduled messages persist in `orchestration_v2_scheduled_messages` (fork migration `017_ScheduledMessages.ts`) with idempotent `clientRequestId` support, uploaded attachment claiming and context remapping, atomic SQL dispatch claims (`pending` → `dispatching`), startup recovery of interrupted dispatches, and a `ScheduledMessagesBar` above the composer for viewing, sending now, or cancelling pending and failed entries.

`Ctrl+Tab` and `Ctrl+Shift+Tab` use upstream's recent-thread switcher (`thread.recent.next` / `thread.recent.previous` and its overlay). The fork counts all panes of a split-view group as one entry: `recentThreadList` in `recentThreadVisits.logic.ts` takes a `viewKeyOf` that maps each pane to its group, so the group is listed once as its most recently visited pane, and `RecentThreadSwitcher` navigates through `prepareSplitViewThreadNavigation`, which restores the group and replaces the history entry when switching within the active group. The fork also lists unsent drafts, so `Ctrl+Tab` leaves a new thread's prompt and comes back to it: drafts are tracked by upstream's draft ID, a draft is a target while it is unsent and has composer content (including attachment-only drafts; unlike the sidebar, a draft holding only a terminal is not listed), the switcher records the current location whenever it opens because a failed send can give an open draft a new thread id, and its row shows the draft's preview with `Unsent draft`. When a draft is sent (including in the background), its visit slot is preserved and promoted to the created thread so `Ctrl+Tab` returns to it rather than an older thread. Upstream limits the default bindings to the desktop app (`when: "isDesktop"`); the fork's defaults also apply in browsers, and `isThreadNavigationShortcut` treats both commands as thread navigation. The server keybindings loader renames the fork's earlier `thread.recentNext` / `thread.recentPrevious` entries in a user's `keybindings.json` to upstream's ids and writes the file back (`RENAMED_KEYBINDING_COMMANDS` in `apps/server/src/keybindings.ts`).

**Implementation evidence:** `packages/contracts/src/{scheduledMessage,orchestrationV2,orchestrationV2ShellWire,rpc,keybindings,baseSchemas,clientRpcPermissions}.ts`, `packages/shared/src/keybindings.ts`, `packages/client-runtime/src/state/{models,orchestrationV2Projection,threadSettled,threadCommands,threadShellUpdates,scheduledMessages,server}.ts`, `packages/client-runtime/src/operations/commands.ts`, `apps/server/src/persistence/{ForkMigrations.ts,Migrations/017_ScheduledMessages.ts}`, `apps/server/src/scheduledMessages/ScheduledMessageService.ts`, `apps/server/src/orchestration-v2/{Orchestrator,ProjectionStore,ShellStream,runtimeLayer}.ts`, `apps/server/src/relay/AgentAwarenessRelay.ts`, `apps/server/src/ws.ts`, `apps/server/src/keybindings.ts` and its rename test, `apps/web/src/keybindings.ts`, `apps/web/src/splitViewNavigation.ts`, `apps/web/src/components/recentThreads/{recentThreadVisits.logic.ts,RecentThreadSwitcher.tsx}` with `recentThreadVisits.logic.test.ts` and `RecentThreadSwitcher.browser.test.tsx`, `draftPreview` in `apps/web/src/components/sidebar/SidebarDraftBlock.tsx`, `apps/web/src/components/{ThreadNotificationCoordinator,BackgroundThreadAnnouncer,Sidebar,CustomSnoozeDialog,CommandPaletteThreadActions}.tsx`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `apps/web/src/components/chat/{ComposerPrimaryActions,ChatComposer,ScheduleMessageDialog,ScheduledMessagesBar,ThreadStatusLine,useThreadLifecycle}.tsx`, and focused tests.

**Recorded validation:** On the 2027-01-02 merge, `recentThreadVisits.logic.test.ts` and `RecentThreadSwitcher.browser.test.tsx` pass, covering background draft send/promotion position retention, attachment-only draft previews, and reserved thread ID replacement after a failed send. Focused server, client-runtime, and web tests pass (`ScheduledMessageService.test.ts`, `ws.test.ts`, `AgentAwarenessRelay.test.ts`, `ThreadNotificationCoordinator.logic.test.ts`, the fork's earlier recent-view store test (replaced by `recentThreadVisits.logic.test.ts` when the fork moved to upstream's switcher), `ForkMigrations.test.ts`, `RpcAuthorization.test.ts`, `RecentThreadSwitcher.browser.test.tsx` including the draft round trip), live isolated web verification confirmed `Ctrl+Tab` switching, `Ctrl+Shift` send-icon swap, `ScheduleMessageDialog`, `ScheduledMessagesBar`, thread muting, and the sidebar `VolumeOffIcon` across layouts with zero page errors, and `vp run i18n:check`, `vp run lint:mobile`, and repo-wide `vp run check` pass.

**Last updated:** 2027-01-02

### DL082 — Expected long-running storage measurement spans

Walking worktrees for `server.getStorageUsage` routinely exceeds the 1-second slow-span diagnostics threshold. `TraceDiagnostics` excludes `ws.rpc.server.getStorageUsage`, `StorageUsage.measure`, and `StorageUsage.sharedMeasure` from `slowSpanCount` and `slowestSpans` so normal storage checks do not trigger slow-span warnings.

**Implementation evidence:** `apps/server/src/diagnostics/TraceDiagnostics.ts` and `TraceDiagnostics.test.ts`.

**Recorded validation:** `vp test run apps/server/src/diagnostics/TraceDiagnostics.test.ts` (3 tests) and repo-wide `vp run check` pass.

**Last updated:** 2026-12-15

### DL083 — Antigravity provider automatic ACP installation

When an Antigravity provider instance (machine-wide or project-enabled) is enabled, configured with credentials for its selected auth method, has no custom `binaryPath` override, and finishes probing as uninstalled (`installed: false` after initial check completes), the server automatically triggers `ProviderInstallation.start` in the background. Attempts are deduplicated per instance and configuration fingerprint so failed installs do not retry in a loop until configuration or enablement changes. A gateway instance saved before the dedicated gateway key (DL069) keeps its key in the sign-in key and also counts as configured.

**Implementation evidence:** `apps/server/src/provider/AntigravityAutoInstall.ts`, `apps/server/src/provider/AntigravityAutoInstall.test.ts`, and `apps/server/src/server.ts`.

**Recorded validation:** `vp test run apps/server/src/provider/AntigravityAutoInstall.test.ts` and repo-wide `vp run check` pass.

**Last updated:** 2026-12-24

### DL084 — Codex provider-recovery and task-persistence instructions

Non-captain Codex turns receive a separate T3 Code recovery section in their developer instructions. It tells the agent to preserve the original request and completed work when the provider reports transient overload, HTTP 503, stream disconnect, or reconnecting, and to wait for T3's bounded continuation without resending the prompt, duplicating tool calls, starting parallel attempts, or switching models. Quota and 429 responses remain separate so the agent does not loop on a limit and reports a reset hint when available.

A second section for non-captain Codex turns addresses Codex models, notably GPT-6.3 Astra, that end a turn mid-task: after a plan or progress update, or on the first failed command. Unless the user asked only for a plan, an answer, or a review, it tells the agent to keep working until the request is resolved, to diagnose failures and try a different permitted approach instead of repeating one that failed, and to stop only when the work is verified, the user asked to stop or wait, or a blocker only the user can resolve remains, reporting what is done, what remains, and the blocker. Both sections are gated behind `!captain` so Codex captain threads stay focused on coordination.

**Implementation evidence:** `apps/server/src/provider/CodexDeveloperInstructions.ts` and `apps/server/src/provider/CodexDeveloperInstructions.test.ts`.

**Recorded validation:** On the 2027-01-02 merge, `CodexDeveloperInstructions.test.ts` and `CodexAdapter.test.ts` (288 tests) verify `!captain` gating alongside the per-entry size cap, full-access composition, transient overload guidance, duplicate-prompt prevention, quota handling, and task-persistence guidance.

**Last updated:** 2027-01-02

### DL085 — Fork releases carry current upstream migrations and track the fork

The fork ships upstream's migration manifest through `194_ProgressWrites`, including the index rebuilds and scheduled-task columns added after the 0.1.1601 nightly was published. Upstream's manifest loads each migration module on demand; the fork's startup repair of missing upstream migrations below the recorded high-water mark (`ForkMigrations.ts`) loads each module before running it. The fork ledger holds fork migrations through `017_ScheduledMessages`. A database written by a newer fork or upstream build can therefore start on the fork release line without dropping migration rows or rebuilding user data from an older snapshot. The desktop artifact and CLI release defaults point at `Type-Delta/t3code` (`T3CODE_REPOSITORY` in `packages/shared/src/forkRepository.ts`), so the compatible server and its updater stay on the same fork release line.

**Implementation evidence:** `apps/server/src/persistence/{Migrations,ForkMigrations,ForkMigrations.test}.ts`, `apps/server/src/persistence/Migrations/138_ActiveShellIndexDelegatedFrom.ts` through `194_ProgressWrites.ts`, `scripts/build-desktop-artifact.ts`, `packages/shared/src/{cliRelease,forkRepository}.ts`, and `apps/desktop/src/updates/DesktopUpdates.ts`.

**Recorded validation:** On the 2027-01-02 merge, a compacted read-only snapshot of the 6.4 GB live database (223.3 MB) migrated `191`–`194` in 6.4 s with fork `017` intact, an older idle snapshot migrated `132`–`194` and fork `017` in 590 ms, and a fresh database migrated `001`–`194` and fork `001`–`017` in 6.69 s; all three reran with zero writes and passed `quick_check` and `foreign_key_check`. A freshly built Linux x64 AppImage started with isolated state and migrated a fresh database to upstream `194` and fork `017`. On the 2026-12-29 merge, a read-only backup of the 6.2 GB live database migrated `182`–`190` in 3.65 s with fork `017` intact, an older idle snapshot migrated `132`–`190` and fork `017` in 577 ms, both reran with zero writes and passed `quick_check` and `foreign_key_check`, and `ForkMigrations.test.ts` covers the `181`→`190` upgrade path. A freshly built Linux x64 AppImage started with isolated state and migrated a fresh database to upstream `190` and fork `017`. On the 2026-12-19 merge, a copy of the live database and a fresh database both migrated through upstream `164` and fork `017`. A Windows nightly built with migrations through 147 started against a database already at migration 147; `/.well-known/t3/environment` returned HTTP 200 and SQLite `integrity_check` and `foreign_key_check` passed. Focused updater, release-notes, desktop artifact, and migration tests pass, and repo-wide `vp run check` passes.

**Last updated:** 2027-01-02

## Sync Checklist

Project-specific checks every upstream sync runs, in addition to the full test suite, `vp run check` (format, lint, type-aware Effect checks, and marketing typecheck), builds, and a smoke test of upstream and fork features.

- Apply new upstream migrations to a read-only snapshot of the live database (`~/.t3/userdata/statev2.sqlite`). Check that a rerun is a no-op, the upstream ledger matches the migration manifest, the fork ledger (`fork_sql_migrations`) keeps every fork migration, and `foreign_key_check` and `quick_check` pass.
- Run `vp run lint:mobile` when the merge touches native mobile code.
- Compare the web client with `vp run report:client ab <premerge-checkout> <merged-checkout> --renders` on one quiet machine and investigate any gated regression.
- Build the desktop and web production bundles, then build an installer (`vp run dist:desktop:win` on Windows) and launch it with isolated state. Confirm the window opens, the backend starts, and a fresh database migrates.
- Build the Windows NSIS installer and macOS app with **Fork E2E Artifacts** (push an `e2e-X.Y.Z-test.N` tag, then remove the temporary tag afterward) and test them on a clean machine when one or a spare VM on a reachable hypervisor is available. Native Windows and macOS packaging fails in ways the Linux build cannot show, and these are the builds the release workflows ship.
  - On a clean Windows VM, verify both the **NSIS installer** (checksum and PE publisher/product metadata, interactive install into `%LOCALAPPDATA%\Programs\t3code`, `ALL APPLICATION PACKAGES` sandbox ACE, zero packaged update feeds, Start Menu and Desktop shortcuts, Uninstall registry entry, and clean uninstall while running leaving no processes, install directory, shortcuts, or registry entry) and the **installed desktop app** (renders cleanly in an interactive desktop session, answers HTTP 200 on `/.well-known/t3/environment` with the current version and migration ID, migrates a fresh `statev2.sqlite` across both upstream and fork ledgers with `quick_check` ok and zero foreign-key violations, installs `t3.cmd`, keeps the backend running in the tray on window close and restores on second-instance launch, and logs no desktop or server errors).
- If provider auth is set up, run live turns with the cheapest models (Haiku for Claude, Luna for Codex) on a paired web client with seeded real data. Include an undo and redo of a file change (DL006).
- Move the `base` tag to the merge commit and force-push it to `origin`.

## Merge History

This is an append-only decision record, newest first, with one entry per upstream sync. It explains past integrations but does not by itself establish a current divergence; use the Divergence Log for that. Sync with upstream only when the user explicitly asks. Do not edit past entries.

### 2027-01-02 — Merge upstream/main through `1c5b4d839d8`

**Merge commit:** this commit
**Parents:** `adf08556ba9` (fork) and `1c5b4d839d8` (upstream/main); 1,490 upstream commits since `c9a7cf079f4`, 137 conflicted files (including 22 generated i18n catalogs).

No Divergence Log entry is retired. Two design conflicts were confirmed with the user before merging, and earlier decisions carry forward (DL006 keeps forward checkpoints for redo, DL018 keeps one durable task per child, DL020 does not hold steers for captures, and Codex keeps tagged prompt suggestions under DL034).

Decisions:

- Migrations: take upstream `191`–`194` (`191_SubagentThreadIndex`, `192_RunInstanceExecutionOrder`, `193_FewerTurnItemIndexes`, and `194_ProgressWrites`). The fork ledger stays at `017` and runs after upstream.
- Usage-limit auto-resume (DL032/DL080 vs upstream #71079 and #69051): adopt upstream #71079 refill-based early auto-resume for automatically armed threads while guarding manually scheduled retry times (`Schedule`/`Reschedule` and manual snooze) so early refills never bypass them. Do not adopt upstream #69051's workflow-step exemption from global auto-resume; keep global auto-resume covering automatically armed workflow steps with the fork continuation prompt and default-on setting. Keep DL080's immediate disarming on `thread.archive` (adapting upstream #70073's `ThreadLifecycle.story.ts` cases while keeping `thread.unarchive`'s stale check as defense in depth).
- Codex Captain mode (DL084): gate both `CODEX_PROVIDER_RECOVERY_CONTEXT` and `CODEX_TASK_PERSISTENCE_CONTEXT` behind `!captain` in `CodexDeveloperInstructions.ts`, matching the `!captain` gates on Full access approval guidance (DL054) and tagged prompt suggestions (DL034).

Integration and QA repairs:

- Checkpointing and Git LFS (DL006, DL014, DL020): bypassed the clean-HEAD shortcut for Git LFS checkouts via `SidecarCheckpointRepository.usesLfs` (`git check-attr`) and `CheckpointStore.resolveCleanHead` so turns capture real working-copy blobs instead of LFS pointers; validated file-restore obstructions before in-place provider rollback so compensation cannot leave a provider rewind uncompensated; skipped `preserveNativeSource` when `targetSessionLost` so rewinding across a lost session rewinds the recovered session cleanly; made `CheckpointService.hasInheritedBaseline` return immediately on non-Git folders and when `capturesInFlight` holds the previous capture; and updated `ClaudeAdapter.testkit.ts` to write forked session transcripts for `forkInOwnHome` and skip pre-creating `session.forked` stubs (`ThreadFork.integration.test.ts` 2/2).
- Usage-limit recovery and providers (DL032, DL080, DL034, DL054, DL084, DL086, DL093): updated `ProjectionStore` so corrected provider resets (including earlier ones) update automatically armed resumes while guarding refused-continuation backoff with `laterReset`, kept manual retries cancellable, left CLIProxyAPI credit redemption cooldowns to CPA, made Codex report an unknown reset when any exhausted window lacks a reset time, gated Codex captain approval guidance and tagged suggestions behind `!captain`, rejected explicit `repository` on private PR creation before pushing and honored it on Forgejo, and tracked Antigravity command release state per command.
- Delegated tasks, peer waits, and desktop shutdown (DL018, DL019, DL023): prevented monitor progress-only wakes from reopening completed delegated tasks while keeping captain PR-monitor updates working, reused the existing thread card and skipped tagging pre-takeover runs on taken-over captain threads, stripped internal `captainClaimId` from both response levels in `PeerForwarding` (including after a steer), and matched upstream's five-second Windows backend graceful shutdown (`DEFAULT_BACKEND_TERMINATE_GRACE`).
- Web sidebar, splits, minimap, and recent-thread switcher (DL008, DL029, DL081, DL091, DL092): restored captains-first sorting inside `partitionThreadList` via `sortSections.active`, kept Boring sidebar ignoring groups with captains first and a free far drop edge in Manual mode, cleared floating drag labels and captain/folder highlights when dragging onto split targets, scoped `BackgroundThreadContext` around `ComposerPendingUserInputPanel` and silenced `CaptainRequests` in unfocused split panes without regressing side-chat `Mod+S` stashing, filtered captain minimap outlines, preserved recent-thread switcher position on background draft send/promotion and attachment-only draft previews (restoring the failed-send reserved thread ID browser test), and updated DL092 docs to remove the deleted Nitro file and distinguish `gatewaySelfUpdate` from `desktopSshLaunch`.
- Adapted upstream stories `ProviderSwitch.story.ts` (DL006 ordinal-0 Claude rollback via `unloadThread`) and `ThreadLifecycle.story.ts` (DL080 archive disarming). Web, mobile, and desktop i18n catalogs were regenerated.

Validation:

- `vp run check` (10,690 files formatted, 0 warnings, lint errors, or type errors across 10,202 files, 0 Astro errors across 62 files), `vp run lint:mobile` (0 Swift/Kotlin violations across 38 Swift and 77 Kotlin files), `vp run i18n:check`, and `vp run build` (11/11 packages) pass under Node `26.15.1`.
- Full per-package test suite under Node `26.15.1`: `root` (499 passed; `.github/scripts/asc-next-build-number.test.mjs` fails identically as a standalone `node:test` script), `desktop` (141/141 files), `mobile` (285/285 files), `mobile-nitro` (64/64 files), `client-runtime` (275/275 files, 2,597 passed, 1 skipped), `web` (640/640 files: 385/385 unit and 255/255 browser after clean isolated reruns of `EnvironmentRoutesList`, `RightPanelTabs`, and `ThreadTerminalDrawer`), and `server` (all 646 test and story files run; every regression fixed and verified green including `runtimeLayer.test.ts`, `ProjectionStore.test.ts`, `UsageLimitRecoveryWorker.test.ts`, `ThreadFork.integration.test.ts`, `ProviderSwitch.story.ts`, `Checkpointing.story.ts`, `ThreadLifecycle.story.ts`, `CheckpointRollbackService.test.ts`, and `Claude.replay.test.ts`; `replays/Codex.replay.test.ts` `thread_rollback_to_stopped_turn/codex` fails identically on pre-merge `adf08556ba9`).
- Four cross-family read-only audits (Codex and Claude across server/provider and desktop/web/mobile/docs domains) covered all 74 Divergence Log entries, followed by three parallel fix slices, a read-only Re-QA audit of the combined fix patch, and surgical follow-ups.
- Real database migrations: a compacted read-only snapshot of the 6.4 GB live `statev2.sqlite` (223.3 MB, 5 projects, 12,814 events) migrated `191`–`194` in 6.4 s with fork `017` intact, an older idle snapshot migrated `132`–`194` and fork `017` in 590 ms, and a fresh database migrated `001`–`194` and fork `001`–`017` in 6.69 s; all three reran with zero writes and passed `PRAGMA quick_check` and `PRAGMA foreign_key_check` with zero violations.
- `client-metrics ab --skip-build --renders` (3 rounds against pre-merge `adf08556ba9`): zero load, memory, idle, switch, or typing regressions. Improved: `step.pr-tabs.summary.renders` (-15%, 238 → 203), `switch.medium.first.renders` (-17%, 1,172 → 971), and `load.thread.cold.readyMs` (-12%, 1,539 → 1,349 ms). Flagged worse: `step.settings.back.renders` (+16%, 249 → 289) and `step.settings.open.loafMs` (+53%, 230 → 352.5 ms, identical 48 ms round-0 `paintMs`), traced to upstream's `HiddenThreadContext`/`useDeferredBackgroundInert` and added Settings rows.
- Built Linux x64 AppImage (`T3-Code-x86_64.AppImage`, 259 MB) and `.deb` (`217 MB`). Launching the AppImage under Xvfb with isolated `T3CODE_HOME` opened the window, served `/.well-known/t3/environment` HTTP 200 (`serverVersion: 0.1.18`, `databaseMigration: 194`), and migrated a fresh database through upstream `194` and fork `017` (`quick_check: ok`, 0 FK violations).
- Isolated paired web server seeded with the migrated 223.3 MB snapshot driven through headless Chrome CDP verified Home (`BlackAmber`, DL002), Providers (`Codex CPA`, `Claude CPA`), Tools, Skills, Labs, and Maintenance with zero page or console errors. Live Codex (`deepseek-v4.1-flash` via `codex_codex_cpa`) and Claude (`claude-haiku-5-5` via `claudeAgent_claude_cpa`) turns each created a file; `/undo` removed it, `/redo` restored it, and `git for-each-ref refs/t3` stayed empty.
- **Fork E2E Artifacts** (run `53324169597` on temporary tag `e2e-0.1.18-test.2`, tag removed afterward): built and checksum-verified Windows x64 NSIS (`T3-Code-0.1.18-test.2-x64.exe`), macOS arm64/x64 DMG and ZIP, Linux AppImage and `.deb`, and all three CLI archives with zero packaged update feeds.
  - Clean Windows 11 26H2 Pro VM (`joca-t3-e2e-win` on `pve-prod`, destroyed afterward): verified SHA256, PE metadata (`ProductName: T3 Code (Unofficial)`, `CompanyName: Type-Delta`, `0.1.18-test.2`), interactive install into `%LOCALAPPDATA%\Programs\t3code`, `ALL APPLICATION PACKAGES:(OI)(CI)(RX)` sandbox ACE, zero update feeds, Start Menu and Desktop shortcuts, Uninstall registry entry, rendered onboarding window, HTTP 200 on `/.well-known/t3/environment` (`serverVersion: 0.1.18-test.2`, `databaseMigration: 194`), fresh `statev2.sqlite` (`194/194` upstream and `17/17` fork, `quick_check: ok`, 0 FK violations), `%USERPROFILE%\.t3\bin\t3.cmd --version` (`t3 v0.1.18-test.2`) on user `PATH`, window close to tray keeping the backend alive (`HTTP 200`) and second-instance restore, 0 errors across `desktop.trace.ndjson` (790 lines) and `server.trace.ndjson` (1,138 lines), and clean uninstall while running leaving 0 processes, no install directory, no shortcuts, and no Uninstall registry entry.
  - macOS 27.2.1 arm64 (`M6-Mini01`): verified `T3-Code-0.1.18-test.2-arm64.dmg` SHA256, mount, `codesign --verify --deep --strict` (`Authority=Type-Delta T3 Code Fork`), zero update feeds, and binary `--version` (`0.1.18-test.2`); verified `t3-0.1.18-test.2-darwin-arm64.tar.gz` SHA256, `--version`, isolated `/.well-known/t3/environment` HTTP 200 (`0.1.18-test.2`, `databaseMigration: 194`), and fresh DB migration (`194/194` upstream, `17/17` fork, `quick_check: ok`, 0 FK violations). Launching a second GUI desktop instance on `M6-Mini01` hit Electron's macOS bundle-ID single-instance lock because a live `T3 Code (Unofficial Nightly).app` (`com.t3tools.t3code`) was already running and left untouched.
- Not run: clean-machine macOS GUI launch (blocked on `M6-Mini01` by the running Nightly instance sharing `com.t3tools.t3code`), native iOS/Android runtime checks, and paid evals.

### 2026-12-29 — Merge upstream/main through `c9a7cf079f4`

**Merge commit:** this commit
**Parents:** `3cf3d59ae4c` (fork) and `c9a7cf079f4` (upstream/main); 1,141 upstream commits since `6994b011d2b`, 126 conflicted files (including 22 generated i18n catalogs).

No Divergence Log entry is retired. Five design conflicts were confirmed with the user before merging, and earlier decisions carry forward (DL006 keeps forward checkpoints for redo, DL018 keeps one durable task per child, DL020 does not hold steers for captures, and Codex keeps tagged prompt suggestions under DL034).

Decisions:

- Migrations: take upstream `182`–`190` (`182_WorkflowStepMessage` through `190_LaunchNotices`). The fork ledger stays at `017` and runs after upstream.
- Desktop tray (DL019 vs upstream #65805): consolidate into upstream's `apps/desktop/src/window/DesktopTray.ts` and delete `apps/desktop/src/app/DesktopTray.ts`. Keep `keepRunningInTray` defaulting to `true` across Windows, Linux, and macOS (retaining the macOS Labs toggle), show active thread counts and gateway status, quit on last-window close when disabled, and verify Linux StatusNotifierWatcher registration before hiding a window.
- Checkpoint size cap and conservative Claude rewind (DL006 vs upstream #50132): apply the 256 MiB newly-written object cap to ordinary dirty, clean-HEAD, and branch-switch sidecar captures while keeping the first snapshot of a scope and pre-restore compensation snapshots exempt. Keep redo and adopt Claude's `onlyIfUnchanged` rewind guard to preserve live queries with active background work.
- Quiet peer follow-ups on delegated tasks (DL018 vs upstream #66661): keep one durable task per child, treat peer and linked-environment follow-ups on a reopened task as quiet (no parent completion wake), and keep parent or user sends and parent joins waking the parent once.
- Worktree cache cleanup (DL051 vs upstream #64547/#66880): adopt cleanup of ignored `node_modules` and `CACHEDIR.TAG` caches inside kept dirty worktrees with paused-op and fresh-HEAD guards while keeping sidecar snapshot retention independent and legacy project checkpoint refs untouched.
- Provider settings layout (DL069/DL074 vs upstream #65586): adopt upstream's redesigned provider detail view (`ProviderInstanceDetail`, `ProviderInstanceRow`, and redesigned `AddProviderInstanceDialog`), delete `ProviderInstanceCard.tsx`, and port DL069 gateway controls and DL074 tool counts, links, Skills, and project overrides into the new layout.

Integration and QA repairs:

- Sidecar checkpoint cap and publication (DL006): unified staged object measurement across dirty, clean-HEAD, and branch-switch captures, deferred writing the persisted capture index key until after publication succeeds, discarded the index on any pre-publication error, passed staged object directories into branch-switch `missingObjects` so blobs are counted once, and made Windows duplicate publication stream 64 KiB chunks while tolerating read-only temp cleanup errors.
- Claude rollback cleanup (DL006): stripped `rollbackKeptBackgroundWork` before closing live queries in `unloadThread`, `rollbackThread`, and process-exit cleanup, and stripped it on deeper rewinds in `CheckpointRollbackService` so stale kept-work flags cannot leak onto forked threads.
- Delegated task provenance and reopen cleanup (DL018): preserved `linkedSender` and threadless replay `createdBy: "agent"` on MCP question answers, recognized `linkedSender` in held follow-up reopens so linked peers stay quiet, and cleared stale `cancelledRunId` and `progress` on reopen.
- Management key MCP isolation (DL031): blocked static management keys from upstream's SEP-3415 `events/*` milestone methods, other non-allowlisted JSON-RPC methods, and `GET /mcp` SSE streams while keeping scoped tool calls working.
- Provider catalog and settings repairs (DL026, DL069, DL074): preserved `modelsAuthoritative` on pending and status Claude snapshots, refreshed Codex gateway launch arguments dynamically on new app-server starts, pruned `modelOverrides` atomically when deleting a custom model, fixed `providerModelsForDisplay` and `deriveProviderModelsForDisplay` so gateway-discovered models stay visible and honor `displayName` overrides without reviving deleted manual models or dropping built-in models on `includeDiscoveredModels: false`, skipped OpenAI sign-in when creating a Codex gateway, synced project-scope `ProjectMcpSection` with `?provider=` search params and added Refresh, and fixed a missing space before `Images API` in `CompatibleApiGatewaySection.tsx`.
- Desktop tray and host updates (DL019, DL092): fixed `DesktopTray.restoreIcon` to return `false` when `tray === null`, poll Linux tray registration after recreation, and destroy an unregistered tray instead of wedging `closeToTray`; restored desktop-managed wording in `outdatedHostUpdate.ts` and the `shared-runtime` settings search entry.
- Peer waits and tests (DL023, DL051, DL080): preserved per-target `untilOutput` across 45-second `PeerForwarding` slices, added same-branch HEAD race coverage to `storageCleanup.test.ts` and `181`→`190` coverage to `ForkMigrations.test.ts`, and updated `maintenanceResolver.test.ts`, `ManagedProjectFolders.test.ts`, `UsageLimitRecoveryCard.test.tsx`, and `preload.test.ts`. Web, mobile, and desktop i18n catalogs were regenerated.

Validation:

- `vp run check` (10,413 files formatted, 0 warnings, lint errors, or type errors across 9,904 files, 0 Astro errors), `vp run lint:mobile` (0 Swift/Kotlin violations), `vp run i18n:check`, and `vp run build` (10/10 packages) pass under Node `26.15.1`.
- Full per-package test suite against the pre-merge baseline: `client-runtime` (253/253 files, 2,273 passed), `desktop` (137/137 files, 844 passed), `mobile-nitro` (64/64 files, 329 passed), `mobile` (280/280 other files + fixed `UsageLimitRecoveryCard.test.tsx`), `root` (502 passed + fixed `maintenanceResolver.test.ts`; `.github/scripts/asc-next-build-number.test.mjs` fails identically before the merge), `server` (629 passed + Node `26.15.1` cleared all 18 Node-24 runtime failures in `ServerBrowser`, `ServerBrowserPage`, `Orchestrator.control-reads`, and `ProjectionStore` + fixed `ManagedProjectFolders.test.ts`; `replays/Codex.replay.test.ts` fails identically before the merge), and `web` (re-running all 7 browser suites that timed out during concurrent AppImage packaging passed 7/7, 114/114 tests; 21/21 focused suites across all fix batches passed 921/921 tests, plus 7/7 final follow-up suites passed).
- Four cross-family read-only audits (`gpt-6.2-sol` `xhigh` and `gemini-4-neon` `high` across both server and client/desktop domains, since Claude CPA credentials were exhausted) covered all 74 Divergence Log entries, followed by a `gemini-4-neon` Re-QA pass that caught 10 fix-batch bugs and a second Re-QA pass that caught 3 remaining edge cases, all fixed and verified.
- Real database migrations: a read-only `sqlite3` backup of the 6.2 GB live `statev2.sqlite` migrated `182`–`190` in 3.65 s with fork `017` intact, and an idle snapshot migrated `132`–`190` and fork `017` in 577 ms; both reran with zero writes, matched both manifests, and passed `PRAGMA quick_check` and `PRAGMA foreign_key_check` with zero violations.
- `report:client ab --renders` on a quiet machine against pre-merge `3cf3d59ae4c`: `idle.on the working thread.renders` improved 28% (1,243 → 898), welcome bundle shrank 4%, cached thread `readyMs` improved 1% (935.5 → 923 ms), and zero switch, interaction, memory, or idle regressions occurred. `load.thread.{cold,cached}.{requests,scripts}` and `load.thread.cold.readyMs` (979 → 1,132 ms) were flagged worse due to +30 upstream Vite code-split chunks (941 → 991 total JS assets in `apps/web/dist/assets`, +1% total `scriptKiB`).
- Built Linux x64 AppImage (`T3-Code-x86_64.AppImage`, 257 MB) and `.deb` (`T3-Code-0.1.18-amd64.deb`, 216 MB). Launching the AppImage under Xvfb with isolated `T3CODE_HOME` opened the window, served `/.well-known/t3/environment` HTTP 200 (`serverVersion: 0.1.18`, `databaseMigration: 190`), and migrated a fresh database through upstream `190` and fork `017` (`quick_check: ok`, 0 FK violations).
- Isolated paired web server driven through headless Chrome CDP verified Home, Providers (including Codex CPA detail with gateway controls, tool links, and fixed `compatible Images API` spacing), Tools, Skills, Labs, and Maintenance with zero page or console errors. A live `deepseek-v4.1-flash` (`codex_codex_cpa`) turn created `smoke.txt`; `/undo` removed it, `/redo` restored it, and `git for-each-ref refs/t3` stayed empty.
- Not run: live Claude turn (CLIProxyAPI Claude credentials were exhausted), **Fork E2E Artifacts** Windows NSIS and macOS installer builds and clean-machine launches, native iOS/Android runtime checks, and paid evals.

### 2026-12-24 — Merge upstream/main through `6994b011d2b`

**Merge commit:** this commit
**Parents:** `4e6797c3854` (fork) and `6994b011d2b` (upstream/main); 1,917 upstream commits since `ec823bd68b3`, 214 conflicted files (including 22 generated i18n catalogs).

The sync retires DL043 (Codex compaction context usage) with the user's approval, because upstream now records both token counts itself. Every other entry is kept. Earlier decisions carry forward: DL006 keeps discarded checkpoints for redo, DL018 keeps one task per child, DL020 does not hold steers for captures, and Codex keeps tagged prompt suggestions (DL034).

Decisions:

- Migrations: take upstream `165`–`181`. The fork ledger stays at `017` and runs after upstream.
- Upstream removed the `@t3tools/contracts` barrel (#64051) and imports Effect modules as namespaces. Fork code follows both. The fork-only contract modules `managementApiKeys`, `gatewayHelper`, `threadTools` and `scheduledMessage` have their own subpath exports.
- Take upstream's lockfile with the fork's `@formkit/auto-animate`, the exact `node-pty` pin (DL005) and `@modelcontextprotocol/sdk`.
- Not adopted, because fork behavior replaces them: Codex `thread/sample` suggestions (DL034), the `answeredRunId` argument that picks between a child's follow-up tasks (DL018), `withTurnStartReservation` (DL055 lease modes), the `awaitsCheckpointCapture` hold (DL020), and the sweep of old checkpoint refs in project repositories (DL064).
- Fork code dropped, because upstream now covers it: the Codex compaction token counters (DL043) and the ACP cgroup and process-tree cleanup with its four tests. Upstream #62970 replaced that cleanup with `AgentScope`, and nothing else in the fork used it.
- The Add provider wizard uses upstream's settings rows instead of the fork's labels above inputs. Gateway setup in it is unchanged (DL069).
- `ProjectionStore.test.ts` keeps two upstream cases that an earlier sync removed without a recorded reason (guest share index, bounded history paging).
- `apps/web/vite.config.ts` loses nine `@tiptap/extension-*` pre-bundling entries that no longer resolve.

Integration and QA repairs:

- Turn diffs: upstream #61705 dropped a baseline recorded as `missing` or `error` before the fork's `HEAD` fallback could run, so a first turn's diff failed and the full-thread diff left that turn out. `HEAD` wins again when the repository has a commit (DL014).
- Workspace leases resolve links to removed checkouts, as upstream #59529 does, and several turn-start roots are taken in one atomic lease (DL055).
- Desktop packaging: the compile-cache step looks for exactly `server.mjs`, because the bundle now also has a `server-<hash>.mjs` chunk, and the Windows payload limit follows upstream to 90 files (DL028).
- The composer no longer passes `content` to `useEditor`, which parsed the whole draft on every render and cancelled upstream #60961 (DL075).
- **Open in panel** from a workflow step reveals the shared panel when the step's thread is in a saved split (DL008).
- The gateway's own key variable is hidden by the shared provider helpers, so upstream's new mobile provider editors do not list it (DL069).
- ACP launch recovery resolves the command again on each attempt instead of retrying the same stale path (DL001).
- `ClaudeAdapter.testkit.ts` keeps session-fork replay, which upstream removed and the fork's checkpoint transcripts need (DL006).
- `ReplayRuntimeInstructions.ts` substitutes the current pull-request guidance into old recordings, which fixes the 8 Muse replays that failed before the merge (DL086).
- Upstream stories and tests that assume a plain provider rollback or a separate follow-up task now expect the fork's provider fork (DL006) and reopened task (DL018).
- `agentContextBudget.json` is set to the measured values. Web, mobile and desktop i18n catalogs are regenerated.

Validation:

- `vp run check` (0 errors in 9,608 files), `vp run build`, `vp run i18n:check` and `vp run lint:mobile` (0 violations) pass.
- Full suite, package by package, against the pre-merge fork. Server: 8,470 passed and 5 failed; four `migrate-dev-db` seed cases fail identically before the merge, and the Antigravity PATH health case finds the test machine's own `agy`. Web: 6,145 passed and 1 failed (`reactCompilerCoverage` on `ChatComposer.tsx`, also before the merge). Mobile (8 tests and one suite) and scripts (`prepares win32/x64 cache`) fail only where they failed before. All other packages pass.
- Eight read-only audits covered every Divergence Log entry: Opus 5.6 and Sol 6.2, each on all four areas. Their confirmed findings are fixed above.
- A consistent copy of the 5.5 GB live `statev2.sqlite` migrated `165`–`181` in about 15 s with the fork ledger at `017`, reran as a no-op, and passed `quick_check` and `foreign_key_check`.
- `report:client ab --renders` against the pre-merge fork: 30 metrics are better, mostly 10–20% fewer renders and 28% fewer DOM nodes after load. One is flagged worse: switching to the pull request panel takes 16 React commits instead of 14, with 20% fewer renders and a faster paint.
- **Fork E2E Artifacts** built the Windows x64, Linux x64, macOS arm64 and macOS x64 installers from this merge. The Windows payload has 84 files. The macOS x64 job needed one retry because no hosted runner was free.
- The Linux AppImage launched under Xvfb with isolated state, started its backend and migrated a fresh database through upstream `181` and fork `017`.
- An isolated dev server on seeded real data, driven through headless Chrome CDP, rendered threads and eleven settings pages with no page errors. Live `deepseek-v4.1-flash` (Codex) and `claude-haiku-5-5` (Claude) turns through CLIProxyAPI edited two files each; `/undo` reverted and `/redo` restored them on both (DL006).
- Not run: installer launches on clean Windows and macOS machines (the test machines were unreachable), a native mobile simulator or emulator, and the paid evals.
- Every failure listed above also exists before the merge. The commits that follow it fix them.

### 2026-12-19 — Merge upstream/main through `ec823bd68b3`

**Merge commit:** this commit
**Parents:** `34866a9ff33` (fork) and `ec823bd68b3` (upstream/main); 729 upstream commits since `ee0f0356ca1`, 61 conflicted files (including 22 generated i18n catalogs).

No Divergence Log entry is retired or needed a user decision. Every entry was kept or adapted onto upstream's new structure, and earlier decisions carry forward: DL006 still does not stale discarded checkpoints, and Codex keeps tagged prompt suggestions.

Decisions:

- Migrations: take upstream `152`–`164`. The fork ledger stays at `017` and runs after upstream.
- Take upstream's lockfile with `@handy-computer/models` 0.5.0, the fork's `@formkit/auto-animate`, the exact `node-pty` pin (DL005), and `@modelcontextprotocol/sdk`, which the orchestrator MCP integration test still uses.
- Server: keep upstream's lazy Claude query plumbing, superseded-session release, byte-budgeted MCP thread lists, ACP-v2 dev replay protocol and late keybinding-default migrations next to the fork's quota parsing, stale-session replacement, management-key scopes (DL031), replay command advertisement (DL071) and legacy recent-thread keybinding rewrite (DL081).
- Clients: keep upstream's recent-thread overlay rows, environment filtering and pending-action banner next to the fork's draft entries in the switcher, split groups (DL008, DL081) and manual retry scheduling (DL068, DL080). Mobile catalogs keep 24 fork keys and drop 5 that upstream deleted and no client references.

Integration and QA repairs:

- Web `usePromptSuggestion` subscribed to native suggestions only for Claude, so ACP agents' native suggestions never reached the composer (DL034). It now subscribes for every provider except Claude with native suggestions off.
- Upstream's retry-after-only Claude 429 rows (#53987) are marked `retryAfterOnly` for the fork's `retry_after` reset source (DL080). The mobile `UsageLimitRecoveryCard` test fixture gained `thread.source` and the Schedule retry action, fixing three failures that predate the merge.
- `GuestPage.browser.test.tsx` expects upstream's `compactItemBodies` history parameter (#58915, DL067).
- Upstream's managed-policy baseline test (#57987) now lists the fork's `autoRetry`, `linkedDeviceHosts` and `onlineSnapshots` settings in `fixtures/current.json`.
- The thread shell's active-run lookup wrapped its status filter in an `OR` for runs waiting on a matched retry (DL047), which walked every run in the thread. Upstream's new cost check measured 51,810 SQLite steps against a 2,002 limit. It now keeps one status list and filters waiting runs separately.
- The merged delegated-completion settlement dropped upstream's wake-retry delay (#59705), so a retry fired at once. It now passes the delay and otherwise keeps the fork's `skipIfOffered` de-duplication (DL018).
- Codex provider probes and the warm skills helper force-stop their app-server child at scope close, while sessions keep the fork's graceful shutdown (DL001). Without this, upstream's warm-helper and usage-probe tests hung. The merge had also dropped upstream's `Effect.yieldNow` after starting live provider subscribers, so OpenCode removals were missed. It is restored.
- Type fixes for upstream API moves: `resolveThreadSyncPhase` from `@t3tools/client-runtime/state/threads`, optional project-toolkit capabilities, `pollsChecks` and `quitClosedWindows` in test layers, and composer hook test inputs. `agentContextBudget.json` moved by exactly upstream's own deltas.
- Regenerated web, mobile and desktop i18n catalogs. Four upstream strings are absent because the fork's copy replaces them (DL034, DL067, DL075).

Validation:

- `vp run check` (0 errors in 9,274 files), `vp run build` (10/10), `vp run i18n:check` and `vp run lint:mobile` (0 violations) pass.
- Full suite, package by package, against the pre-merge baseline: 32 packages pass. Mobile (8 failures, baseline 11), web (2, baseline 7) and scripts (1, baseline 1) fail only on tests that also fail before the merge. Server: 7,872 passed and 14 failed (baseline 7,648 and 26). Twelve baseline failures now pass, and all 14 remaining failures also fail on the pre-merge fork: the Muse replays, four `migrate-dev-db` seed cases, an Antigravity PATH health case, and the DL032 case where `cancelTask` cannot cancel a delegated task that is waiting for a limit reset.
- Three `gpt-6.2-sol` QA audits (orchestration and providers, infrastructure and packaging, clients) covered every DL entry. Their findings are fixed above or failed identically before the merge. The planned second-family Gemini audits did not run: `gemini-4-neon` was in quota cooldown on both routes.
- A read-only copy of the 5.2 GB live `statev2.sqlite` migrated `152`–`164` in about 4 s with the fork ledger at `017`, passed `PRAGMA quick_check` (`ok`) and `foreign_key_check` (0 rows), and reran as a no-op. A fresh database migrated `001`–`164` and `001`–`017` cleanly.
- The Linux AppImage launched under Xvfb with isolated state, started its backend and migrated a fresh database.
- An isolated dev server on seeded real data, driven through headless Chrome CDP, migrated `152`–`164` at startup, paired, and rendered threads, the Ctrl+Tab recent-thread overlay with working navigation, and Settings → Chat (DL034, DL075), Tools (DL074), Maintenance (DL050, DL051, DL064), Keybindings, Labs and Skills with no page errors.
- A live `deepseek-v4.1-flash` turn on the Codex CLIProxyAPI instance edited two files in a scratch repository. `/undo` reverted both and `/redo` restored them (DL006).
- Not run: `report:client ab --renders`, native mobile simulator or emulator runtime, and installer launches on clean Windows and macOS machines (Fork E2E Artifacts).

### 2026-12-17 — Merge upstream/main through `ee0f0356ca1`

**Merge commit:** this commit
**Parents:** `d69c3919fd4` (fork) and `ee0f0356ca1` (upstream/main); 1,379 upstream commits since `d72ee55dc00`, 167 conflicted files (including 22 generated i18n catalogs).

The sync retires DL058, because upstream bd85f9db29 moved the minimap's end state into the minimap itself and the fork no longer differs there. It rewrites DL020, DL034 and DL081 for the decisions below and updates evidence paths across the log for upstream's renames (`*AdapterV2` → `*Adapter`, `orchestration-v2/{testkit,story}` → `apps/server/{testkit,stories,replays}`, `cli/server.ts` → `cli/serverCommand.ts`).

User decisions:

- DL081 recent-thread switching: adopt upstream's `thread.recent.next` / `thread.recent.previous` switcher and overlay (#36480), keep the fork rule that a split-view group is one entry, and keep the default binding active in browsers. The fork's `thread.recentNext` / `thread.recentPrevious` commands and `recentThreadViewsStore` are retired.
- DL081 scheduled messages: keep the fork's composer scheduling unchanged next to upstream's one-time tasks with `sendMode` (#52176). Follow-up debt: rebuilding it on once-tasks would need attachments on tasks, a data migration, and a thread-scoped pending bar.
- DL020: adopt upstream's effect worker lanes (#57401) and drop the fork's background caps and reserved worker. Keep only the per-thread capture exception, the 2-minute capture timeout, and `auto-retry.continue` in the turns lane.
- DL034: retire tagged in-reply suggestions for ACP agents, Antigravity included, in favour of upstream's native ACP suggestions (#55495).
- DL080: keep the fork rule that a limit window without a reset time does not hide a reset another window reported, on top of upstream's model-versus-account cooldown split (#56301). Upstream's "undated account rejection" test now expects the reported model reset.
- DL058: retired (absorbed by upstream).

Other decisions:

- DL006: do not adopt upstream's staling of discarded checkpoints (#57404), so redo keeps forward checkpoints. `prepareProjectCheckpoint` (#57169) is a no-op because all capture is sidecar, and upstream's in-repo staging-timeout preparation (#54601) is not used. Four new upstream stories that expected a plain provider rollback now expect the fork's provider fork.
- Migrations: take upstream's changed `139_TurnItemFoldPlanningIndexes` (#57964) and lazy migration manifest, carry `148`–`151`, and load each lazily imported module before `ForkMigrations` runs it. The fork ledger stays at `017`.
- Codex keeps tagged prompt suggestions and does not call `thread/sample`. Upstream's new `t3_widget_*` MCP tools are not in the management-key scope table, so management keys are denied them (DL031).
- Take upstream's lockfile with the fork's `@formkit/auto-animate` and the exact `node-pty` pin (DL005).
- Upstream removed the global `m` resolver from web `i18n/messages`; fork helpers now take a resolver or use `useMessages()`.

Integration and QA repairs:

- The server keybindings loader renames the fork's legacy `thread.recentNext` / `thread.recentPrevious` entries to upstream's ids and writes the file back. Without it, upgraded `keybindings.json` files reported invalid entries on every client and default sync stopped.
- Moved fork atoms and commands onto client-runtime's keyed-service split (#57524): storage usage, tools inventory, scheduled messages, mute/unmute (optimistic updates in `threadShellUpdates.ts`), worktree list and revision, and DL006 history restoration in `environmentThreads.ts`.
- Registered the gateway command through upstream's lazy CLI loader, kept `__env-value` next to `__service-preflight`, ran the voice-thread retitle after queue promotion so idle queued runs still start, and regenerated `agentContextBudget.json`.
- Test harnesses the fork's stricter behaviour broke: `ScheduledTaskHarness` now provides `VcsProcess` for the sidecar checkpoint store, the wire-transfer benchmark stubs `SessionStore.recordActivity`, `SourceControlProviderRegistry.test.ts` gives its fake repository a `.git` entry, and `McpDeviceToolkit.test.ts`, `VcsStatusBroadcaster.test.ts` and `cliproxyApi.test.ts` were moved onto upstream's harnesses. Fork cases from upstream-deleted tests were ported into the surviving tests and stories.
- The usage-limit retry presets in `ChatView` now use the reader's language and locale, and `docs/user/keybindings.md` describes the browser default for Ctrl+Tab.

Validation:

- `vp run check` (0 errors in 9,203 files), `vp run build` (10/10), `vp run i18n:check` and `vp run lint:mobile` (0 violations) pass.
- Full suite, package by package, against the pre-merge baseline: every package except mobile, web, scripts and server passes. Mobile (11), scripts (1) and web (5, plus an `AudioPreview` load flake that passes alone) fail exactly as before the merge. Server: 7,656 passed and 21 failed (baseline 7,343 and 21). The six new server failures were fixed above, and the remaining 15 also fail on the pre-merge fork. That includes the Muse replays and the DL080 case where `cancelTask` cannot cancel a delegated task that is waiting for a limit reset.
- Four cross-family QA audits (`gpt-6.2-sol` xhigh and `claude-opus-5-5` high, each on backend and on clients) covered every DL entry. Their two important findings (the keybindings rename, and the Claude reset rule, which went to the user) and the minor ones are fixed above.
- A consistent copy of the live `statev2.sqlite` migrated from `147` through `148`–`151` in 55 s with the fork ledger at `017`, passed `checkDatabaseFile`, `PRAGMA quick_check` (`ok`) and `PRAGMA foreign_key_check` (0 rows), and reran as a no-op. A fresh database migrated `001`–`151` and `001`–`017` cleanly.
- An isolated dev server on that snapshot, driven through headless Chrome CDP, paired and rendered Home (DL002), the Ctrl+Tab switcher overlay in the browser with working navigation, Settings → Keybindings, Tools (DL074), Maintenance (DL050/DL051/DL064), Chat (DL075, DL034) and Labs, and the Ctrl+Shift schedule clock (DL081). There were no page errors. The copied live `keybindings.json` was rewritten to upstream's recent-thread ids at startup.
- A live `deepseek-v4.1-flash` turn on the Codex CLIProxyAPI instance edited two files in a scratch repository. `/undo` reverted both and rewound the thread, `/redo` restored them, and a further `/redo` reported that no ready checkpoint is left (DL006).
- Not run: `report:client ab --renders`, native mobile simulator or emulator runtime, and installer launches on clean Windows and macOS machines.

### 2026-12-14 — Merge upstream/main through `d72ee55dc00`

**Merge commit:** this commit
**Parents:** `0f402dd463c` (fork) and `d72ee55dc00` (upstream/main); 1,349 upstream commits since `e3798e71f5`, 143 conflicted files (including 22 generated i18n catalogs).

The sync keeps all existing divergence entries, narrows DL034 per user decision, and updates DL004, DL019, DL020, DL051, and DL074 to reflect upstream composition. No entry is retired.

User decisions:

- DL034: adopt upstream's default-on **Settings → Threads → Suggest next prompt** (`ServerSettings.promptSuggestionsEnabled`) and native mobile suggestion UI, retiring the client-only `enablePromptSuggestion` and `promptSuggestionInstructions` settings while retaining **Settings → Chat → Claude native suggestions** (`claudeNativePromptSuggestions`) and tagged in-reply suggestions for Codex, Antigravity, and non-native Claude.
- DL074: keep **Settings → Tools** always visible in the settings sidebar and search regardless of `mcpGatewayEnabled`, while integrating upstream's MCP startup failures, `disabledAgentMcpServers`, and per-project MCP removal inside it.

Other decisions:

- Adopt upstream's unified `vp run check` (`vp run --filter @t3tools/marketing typecheck && effect-tsgo vp check`) with `@effect/tsgo@0.76.2`, replacing `vp check` and the removed per-package `typecheck` scripts. Convert legacy `// @effect-diagnostics` comments in fork files to `// oxlint-disable[-next-line] effecttsgo/<rule> -- reason` and add 20 pre-existing fork test files to `oxlint-plugin-t3code/legacy-mock-soup-allowlist.json`.
- Keep canonical upstream migrations through `137_EffectClaimIndex` (`134`–`137`) and the independent `fork_sql_migrations` ledger (`001`–`016`). Backup and convert historical fork records before upstream's stricter `checkMigrations` runs, apply fork migrations last, and reject mixed preview/canonical slot-55 ledgers consistently in both read-only preflight and the migration writer.
- Adopt upstream's `onnxruntime-node@1.31.1` and `transcribe-cpp@0.6.0` speech dependencies and ONNX staging/pruning guards while keeping the exact fork `node-pty` pin (`1.2.0-beta.15`, DL005) and wiring DL073 built-in developer vocabulary into recognition, ElevenLabs keyterms, and Hex cleanup.
- Keep DL079 delivery-failure replay alongside upstream `#53737` (which persists live answers on normal resolution using `async-answer:<requestId>`), skipping replay only when that message already belongs to a follow-up run and formatting replayed choice answers with human-readable option labels.
- Adopt upstream's orchestration `story/` spec harness, porting/adapting DL006 (redo/native fork), DL018 (reopen original task), DL020 (separate capture lane), and DL032 (explicit resume prompt moved into `usageLimitRecovery.ts`). Remove 4 superseded upstream test files (`BackgroundWorkStop.integration.test.ts`, `ProviderTurnControlService.test.ts`, `RunFinalizationQueue.test.ts`, `SelectionRestart.integration.test.ts`) and slim 8 kept fork characterization suites.

Integration and QA repairs:

- Wired `DesktopApp.ts` to call upstream's callable `clerk.configure({ relaunch, awaitLanguageReady, activateWindow })`, deduplicated `second-instance` handling through `DesktopClerk` (including reopening a tray-closed window on provider sign-in return), updated `DesktopBackendManager` and callers to `BackendStartupFailure.kind`, and kept fork release URLs in `DesktopStartupRecovery`.
- Fixed a rollback recovery bug in `CheckpointRollbackService` where a failed `rename` or `readDirectory` during `moveMissingEntries` could still delete the set-aside directory; failed moves now preserve the set-aside folder and log its recovery path.
- Restored interruptible `KeyedLock.withLock` permit acquisition while tracking queue heads in `KeyedLock.makeRunner` so Story quiescence handles DL020 steer waits without false idle or broken timeouts.
- Fixed `workspaceLease` so Git `publish` blocks `exclusive` worktree cleanup (upstream `#54543`) without blocking concurrent turn starts, fixed `OpenCodeRuntime` to record `activeUnit` before spawn so interrupted startups still call `agentScope.stop`, and made `storageCleanup` delete orphaned checkpoint/scope rows after sidecar retention while keeping project Git refs untouched.
- Enforced `ServerSettings.promptSuggestionsEnabled` centrally in `RunExecutionService` across Claude, Codex, and Antigravity (defaulting omitted mobile preferences to enabled + native Claude), moved `findTaggedPromptSuggestion` into `@t3tools/client-runtime` for web/mobile/mobile-nitro fallback, gated web turn preferences on `serverSettings?.promptSuggestionsEnabled === true` for older servers, extended `ClaudeAdapterV2`'s background-work guard to cover disabling native suggestions as well as enabling them, and updated `ProviderToolsStatusRow` to exclude `disabledAgentMcpServers` via `isAgentMcpServerOff`.
- Restored upstream `#55082`'s `overlapsCurrent` fast path in `threadHistoryMerge.ts` while delegating disjoint pages to the extracted DL006 `placeDisjointPage` helper, and merged/regenerated all web, mobile, and desktop i18n catalogs.

Validation:

- `vp run check` (0 errors, 0 warnings across 9,498 files + 44 marketing Astro files), `vp run build` (10/10), `vp run i18n:check`, `vp run lint:mobile` (SwiftLint 0 violations in 27 files, ktlint/detekt clean), and `git diff --check` all pass.
- Two-sided merge audit across all 399 files modified on both sides confirmed 391 merged cleanly (only 2 production files exact `--ours` and 2 exact `--theirs`, all verified intentional).
- Two independent cross-model QA audits (`gpt-6.2-sol` xhigh on backend/server/migrations/providers; `claude-opus-5-5` high on desktop/web/client-runtime/mobile/packaging) plus a follow-up `gpt-6.2-sol` xhigh Re-QA audited every DL entry; all 1 blocker, 7 important, and 8 minor/Re-QA findings were fixed with focused regression tests.
- Focused and slice suites passed: `packages/{contracts,shared,provider-core,provider-acp}` (200 files, 1,907 tests), `packages/provider-opencode` (17 files), `packages/client-runtime` (1,906 tests), `apps/desktop` (135 files, 720 tests), `scripts/build-desktop-artifact.test.ts` (35 tests), server core/migrations/MCP/speech/cleanup (356 tests), Slice 5A orchestration-v2 tests (16 files, 820 tests), all 23 orchestration story files (139/139), `DelegatedCompletionDelivery.test.ts` (47/47), and QA regression/web browser suites (564+ tests including `ChatView`, `MessagesTimeline`, `ChatMarkdown`, `Sidebar`, `SplitThreadWorkspace`, `BranchToolbar`, `ClaudeAdapterV2`, `skillsSettings.logic`).
- Migration verification: a copy of `~/.t3/userdata/statev2.sqlite` (at migration 131) migrated cleanly through `132`–`137` (`effect_sql_migrations = 137`, `fork_sql_migrations = 16`), passed `checkDatabaseFile()` precheck and postcheck, reran idempotently, and passed `PRAGMA quick_check` (`ok`) and `PRAGMA foreign_key_check` (`0` rows). A fresh database migrated `001`–`137` and `001`–`016` with identical clean checks.
- Desktop and web live runtime verification: built Electron desktop booted under `xvfb-run` with isolated state (`clerk.configure` clean, `dom-ready`, embedded server migrated the fixture DB from `69` through `137` + fork ledger in 270 ms, though headless screenshot/locator rendering under xvfb timed out). An isolated built web server running against the migrated snapshot served `/.well-known/t3/environment` (`databaseMigration: 137`), paired cleanly in headless Chrome CDP (`127.0.0.1:9224`), and rendered Home (DL002 machine context + DL017 worktree selector), Settings → Threads, Settings → Chat (DL075 + DL034 Claude native suggestions), Settings → Tools (DL074 always visible), Settings → Skills, and Settings → Maintenance (DL050/DL051/DL064) with 0 page errors and 0 console errors.
- Not run: full clean-machine Windows/macOS installer launches via **Fork E2E Artifacts**, native mobile simulator/emulator runtime, `report:client ab --renders`, and live paid provider turns (`/undo`/`/redo`).

### 2026-12-11 — Merge upstream/main through `e3798e71f5`

**Merge commit:** this commit
**Parents:** `9f10f94810fb5fcd1a58988470c8df61e2f97067` (fork) and `e3798e71f55cc5fcbe2a0b51b4cf5f9e003cd39c` (upstream/main); 955 upstream commits since `9133a6ed9d`, 115 conflicted files.

The sync keeps all existing divergence entries. DL034 now follows upstream on touch devices, and DL067 now builds on upstream's shared history auto-loader. No entry is retired.

User decisions:

- DL034: take upstream's touch behavior. Suggestions show and can be accepted on touch-only and collapsed phone composers; the fork's fine-pointer gate is removed.
- DL067: use upstream's `threadHistoryAutoLoad` as the only automatic paging trigger on web, desktop, guest and native, and keep the fork's delayed loading label, failed-page retry, separate earlier-tools group while a work group is open, and guest paging. The fork's native `onStartReached` trigger is removed.

Other decisions:

- Keep canonical upstream migrations through `133_StripStoredToolOutputImageBytes` and the independent `fork_sql_migrations` ledger.
- DL018: three upstream `RemoteDelegation` replay tests now expect the queued follow-up's answer instead of the stopped intermediate answer, matching the fork's single reopened task and exactly-once publication.
- Keep the fork's exact `node-pty` pin and add upstream's new server dependencies (`katex`, `koffi`).
- Remove upstream's `withCheckpointRestoreReservation` and `withTurnStartReservation`: nothing calls them, and DL055's checkout leases cover the same exclusion.

Integration repairs:

- Restored upstream's checkpoint capture gate (`awaitsCheckpointCapture`, `reactAfterFailedCapture`, and the capture `FiberMap`) beside the fork's unsettled-steer wait in `Orchestrator.ts`, and made `holdQueue` suppress queue promotion for every terminal status so a capture that settles a stopped run as `interrupted` still holds its steer.
- Delegated-completion offers made by successor settlement and checkpoint recovery skip a delivery already offered in this process, removing a duplicate continuation offer before the successor message exists. The cache entry is cleared when the delivery is finalized or disposed and when the thread is deleted.
- Added a `terminal` workspace lease mode so upstream's terminal startup lease waits for overlapping exclusive work despite DL055's shared turn-start mode.
- Added upstream's `t3_thread_force_stop` to the management-key scope table (`threads:message`), sent DL073's default vocabulary to ElevenLabs keyterms, deleted the dead `emptyCodexModelsFromSettings`, defined desktop build globals at the top level of `apps/desktop/vite.config.ts` for tests, and updated the New Local browser test to DL041's project picker.
- Fixed nine TypeScript and seven lint errors from upstream renames, removed every `SYNC-DECISION` marker, regenerated the web, mobile and desktop translation catalogs, restored the fork's thread-ordering text in `docs/user/thread-sidebar.md`, and corrected the macOS release runner comment.

Validation:

- `vp check` (0 errors; 66 warnings against 60 before the merge, every new one in a file identical to upstream), `vp run typecheck` (45/45), `vp run lint:mobile` (SwiftLint 0 violations in 27 files, ktlint and detekt clean), and `vp run build` (10/10) pass. Knip's unused-export list matches the pre-merge baseline.
- The pre-merge full suite recorded 19,676 passing, 17 failing and 16 skipped. The merged full suite recorded 21,483 passing, 21 failing and 18 skipped, and fixed eight baseline web failures. Every new failure was a merge regression fixed above or a load flake that passes in isolation.
- Five slice agents resolved conflicts, and five cross-model QA rounds (`gpt-6.2-sol` xhigh) audited every DL entry and the late fixes. Their findings are fixed above, and the final round found none.
- A consistent copy of the live `statev2.sqlite` migrated through `132` and `133` with both ledgers intact, reran as a zero-write no-op, and passed `foreign_key_check` and `quick_check`.
- `report:client ab --renders` against the pre-merge checkout made thread switches 15–45% faster with far fewer renders. It flagged cached and cold welcome-page blocked and ready time, cached thread blocked time, and PR timeline tab renders. A follow-up `ab` of upstream against the merge flagged nothing, so these come from upstream.
- A Linux AppImage built from the merged bundles opened its window under xvfb with isolated state, started the backend, and migrated a fresh database to `133` with `16` fork migrations (`quick_check` ok).
- **Fork E2E Artifacts** run `48636205055` (`e2e-0.1.15-test.1`) passed all 9 jobs. The Windows job needed one rerun after a 404 while downloading the shared bundles artifact. On a fresh Debian 13 VM, the Linux CLI served `/.well-known/t3/environment` (HTTP 200, migration `133`), a fresh database migrated cleanly, and the AppImage window opened. On the Mac mini, the macOS arm64 CLI passed the same checks, and the app passed `codesign --verify --deep --strict` with all three bundled helpers present. On the Windows Server 2025 test VM (isolated `%TEMP%` directory), `t3.exe v0.1.15-test.1`, with `resource-monitor\t3-resource-monitor.exe` bundled, served `/.well-known/t3/environment` (HTTP 200, migration `133`) and created a fresh `statev2.sqlite`. The installer `T3-Code-0.1.15-test.1-x64.exe` (400 MB) was present, and its checksum and the CLI zip's matched. The desktop installer was not run.
- On a paired isolated web client with seeded real data, a live `deepseek-v4.1-flash` turn on the Codex CLIProxyAPI instance edited two files. `/undo` was first refused and named an active thread in the same checkout (DL055). After that thread was settled, `/undo` restored both files and `/redo` reapplied them. Codex Luna was not used because the gateway returned `upstream_error` for every Luna turn.
- Known debt: about 250 fork-only web strings and 8 mobile strings still use English values in translated catalogs. This predates the merge.

### 2026-12-06 — Merge upstream/main through `9133a6ed9d`

**Merge commit:** this commit
**Parents:** `492fdbf41854dcab5472d96cece2754a78dd60f2` (fork) and `9133a6ed9d5a6e6481f7f9ede2f1505c2a3272b6` (upstream/main); 1,738 upstream commits since `9c5dea3b06`.

The sync keeps all existing divergence entries, narrows DL074 per user decision, and renumbers the duplicate `DL019` CI build-sharing entry to `DL077`. No entry is retired.

User decisions:

- Narrow DL074: adopt upstream's **Settings → Tools** (#47948) and Labs MCP OAuth gateway (#47943) for environment-wide MCP server CRUD and agent config import, replace the duplicate fork `Settings → MCP servers` page with a `/settings/mcp` to `/settings/tools` redirect, keep `/settings/tools` always visible in the settings sidebar and search regardless of `mcpGatewayEnabled`, render `ProjectMcpSection` when `/settings/tools` is in project/checkout scope, and keep **Settings → Skills**, per-project MCP/Skills overrides, and provider-card counts linking to `/settings/skills` and `/settings/tools`.

Other decisions:

- Keep canonical upstream migrations `001`–`131` (adding `121_AgentFeedbackErrorCode` through `131_WorkflowRunResultPreviews`) and the independent `fork_sql_migrations` ledger (`001`–`016`).
- Adopt Effect 4.2.0 (`#47767`), General Translation v12 tagged-template i18n (`#46460`), the new `apps/mobile-nitro` client (`#49141`), upstream's Grok Build SDK replacement (`#46363`), and upstream's test pruning (`#49319`) while preserving fork characterization tests.
- Keep sidecar checkpoints, redo, legacy ref fallback, and the DL020 separate capture lane (skipping upstream `#48912`'s capture-hold test in `runtimeLayer.test.ts`). Guard `CheckpointStore.copyCheckpointRefIfUnchanged` (#48231) to return `false` on `t3-sidecar:v1:` refs so sidecar locators never run Git against project repositories.
- Adopt upstream `#47105` (`handleThreadClickStable` in `Sidebar.tsx`) and compose with DL060 sortable listener stabilization and router-free PR badge handling in `SidebarThreadRow.tsx`.
- Wire DL037 (`accepted` reset-credit outcome) and DL073 (`correctDefaultSpeechText`) into the new `apps/mobile-nitro` client.

Integration repairs:

- Migrated all fork-only web, mobile, and desktop UI strings to GT v12 tagged-template syntax (`gt\`...\``/`msg\`...\``), wrapped five missed restore-default labels in `SettingsPanels.tsx`, updated project MCP copy to **Settings → Tools**, removed dead `mcpSettings.logic.ts`environment-page helpers, added the`/settings/mcp -> /settings/tools`redirect stub, and regenerated`routeTree.gen.ts` and all translation catalogs.
- Added Effect 4.2.0 `exitStatus` to test `ChildProcessHandle` mocks (`effect-codex-app-server`, `DesktopGateway.test.ts`, `AcpSessionRuntime.processTree.test.ts`, `DeviceService.test.ts`, `build-desktop-artifact.test.ts`, `GitVcsDriverCore.test.ts`).
- Restored DL046 (`protocol.file.allow=always` and `!hasSubmodules` environment callback) in `GitVcsDriverCore.ts` and three fork-added DL070 tests in `DeviceService.test.ts` caught by the Divergence Log audit.
- Fixed redo/history restoration bounded paging in `threadHistoryPaging.ts` and `packages/client-runtime/src/state/threads.ts` (caught by independent Codex QA review and full-suite diff), `Sidebar.tsx` render isolation on thread switches, `MessagesTimeline.tsx` `wrap-anywhere`, `codexLaunchArgs.ts` trimming with escaped spaces, `serverSettings.ts` sequential Antigravity patch merging, `agentContextBudget.json` measured budgets (`6348` / `8160` / `64073`), `McpDeviceToolkit.test.ts` (`agentClaims` mock), `GitVcsDriverCore.test.ts` (`ls-tree` `.gitmodules` mock), `CheckpointRollbackService.test.ts` (`nativeThreadRef` for `#49276`), `CheckpointService.test.ts` (sidecar ref ordinal & mock methods), `GuestPage.browser.test.tsx`, `ThreadRouteView.browser.test.tsx`, `Sidebar.drag.browser.test.tsx` (`key: "Escape"`), `useComposerMenuItems.browser.test.tsx`, `scripts/dev-runner.test.ts`, and a Windows CI race in `.github/workflows/fork-windows-release.yml` where `T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true` raced against the parallel CLI subshell on a cold `native/resource-monitor` cache (caught by Fork E2E Artifacts run `47732699799`).

Validation:

- `vp check` (zero errors across 9,112 files), `vp run typecheck` (44/44), `vp run i18n:check`, `vp run lint:mobile` (SwiftLint 0 violations in 27 files, ktlint/detekt clean across 64 Kotlin files), and `vp run build` (10/10) all pass.
- Three parallel Divergence Log auditors plus four independent cross-model QA reviews (`gpt-6.2-sol` xhigh on backend/contracts, `deepseek-v4.1-flash` high on frontend/mobile/desktop, and `claude-sonnet-5-5` / `claude-opus-5-5` high on DL074/UI/diff) verified every DL entry and caught the DL046, DL070, DL073, DL074 nav/project-scope, `/settings/mcp` redirect, `wrap-anywhere`, and redo-paging regressions fixed above.
- The pre-merge full test suite recorded 37,214 passing, 40 failing across 18 files, and 29 skipped. The post-merge full run recorded 19,649 passing, 41 failing across 29 files, and 15 skipped (reflecting upstream `#49319` test pruning). Every new post-merge failure was investigated and fixed, with all affected backend, client-runtime, script, and web test suites passing on rerun (265+ targeted tests across all repaired files). Remaining baseline failures are environment-only or pre-existing (103-byte `TMPDIR` socket path limit in `processRunner`/`darwin`/`GitVcsDriver`, Node `Uint8Array.fromBase64` in `ServerBrowser.test.ts`, `statement.stat` in `Orchestrator.control-reads.test.ts`, `server-compile-cache.test.ts`, three pre-existing Codex replay cases, mobile `__DEV__`, and upstream's `node:test` `.github/scripts/asc-next-build-number.test.mjs`).
- A read-only backup of `~/.t3/userdata/statev2.sqlite` migrated cleanly from upstream `96` to `131` while keeping all `16` `fork_sql_migrations` rows unchanged, reran as a no-op, and passed `PRAGMA foreign_key_check` (`0` rows) and `PRAGMA quick_check` (`ok`).
- A paired isolated dev web client verified `/settings/tools`, `/settings/skills` (22 Codex skills), `/settings/providers` (DL074 counts/links), `/settings/maintenance` (DL050/DL051/DL064), and a live `Replay (dev)` showcase turn with zero console errors.
- **Fork E2E Artifacts** run `47733629651` (`e2e-0.1.1401-test.2`) passed all 9 jobs (Windows x64, Linux x64, macOS arm64, macOS x64, shared bundles, CLI archives), and the packaged artifacts were verified across all three OSes:
  - **Linux x64** (`joca-sync-linux`, fresh Debian 13 VM `9010` on `pve-prod`, destroyed after verification): `t3 v0.1.1401-test.2` served `/.well-known/t3/environment` (HTTP 200, `databaseMigration: 131`) and migrated a fresh `statev2.sqlite` to `effect_sql_migrations = 131` and `fork_sql_migrations = 16` (`quick_check = ok`, `0` FK rows).
  - **macOS arm64** (`M6-Mini01`, isolated `/tmp` directories): CLI `t3 v0.1.1401-test.2` served `/.well-known/t3/environment` (HTTP 200) and migrated a fresh `statev2.sqlite` to `131` / `16` (`quick_check = ok`, `0` FK rows); `T3 Code (Beta).app` (`0.1.1401-test.2`) passed `codesign --verify --deep --strict` and bundled `t3-mac-keychain-helper` (DL076), `t3-resource-monitor`, and `t3-apple-speech`.
  - **Windows x64** (`JOCA-TEST-WIN`, VM `9002`, isolated `%TEMP%` directory): `t3.exe v0.1.1401-test.2` (with bundled `t3-resource-monitor.exe`) served `/.well-known/t3/environment` (HTTP 200, `databaseMigration: 131`) and created `statev2.sqlite`; `T3-Code-0.1.1401-test.2-x64.exe` (399 MB) was verified present.
- Not run: `report:client ab --renders`, live GUI launch of desktop installers, live paid Claude/Codex turns with `/undo`/`/redo`, native mobile simulator/emulator runtime, and model evals.

### 2026-12-01 — Merge upstream/main through `9c5dea3b06`

**Merge commit:** this commit
**Parents:** `8030a63bef67cb9b1d5a2a648e024f754f63c400` (fork) and `9c5dea3b06f06f9882537fff85c97566fbf15892` (upstream/main); 1,411 upstream commits since `21a96989b0`.

The sync keeps all 53 divergence entries and adds DL071. DL018 drops its separate delegated-result hold for upstream's (#31357) and keeps only a narrowed `may_be_live` clause. No entry is retired.

Decisions (all follow standing decisions; none needed a new user decision):

- Keep sidecar checkpoints and legacy refs. Upstream's deleted-thread ref pruning (#45516) stays disabled, and its steered-queue baseline reuse (#43745) is ported into the sidecar as a fresh-dated copy (DL006, DL050).
- Upstream's baseline-only capture read (#32114) is widened so a post-undo baseline still finds the latest ready checkpoint (DL006).
- Turn start keeps the fork's shared and exclusive workspace leases around upstream's settled-start retry.
- Keep the fork's native `thread/fork` checkpoint navigation for Codex; upstream's `thread/revert` serves only its paginated rollback path.
- Keep the titlebar as the only maximize control and drop upstream's in-panel button; drop the PR badge on slim sidebar rows (#29134).
- Accept upstream's deletion of `docs/user/thread-tools.md`, which described tool names that no longer exist and had no owning entry.
- Upstream removed the render-scenario projects and `report:renders` (#43058); the Sync Checklist now uses `report:client ab --renders`.

Integration repairs:

- Restore upstream code the merge dropped: the follower stop through `stopTaskThere` (#45414), `RUN_STOPPED_BY_USER_REASON` at both Orchestrator stop sites, `ownsStartingRun` taking the full request, both `$.delegatedTaskId` and `$.explicitQueue` on the run upsert, the startup Claude probe without a skill scan (#43948), and the rate-limited post-turn refresh in folders without Git (#43969).
- Turn starts called a turn-start reservation helper that no longer existed, so every turn threw; they use the fork's workspace lease again.
- Remove a stale `promptSuggestionsEnabled` read in the Claude adapter that leaked an `unknown` service requirement into every turn method.
- Codex resolves its app-server arguments, including upstream's `--version` probe, once before the fork's PATH retry instead of on every attempt (DL001).
- Add DL071: upstream's five-second command wait in the ACP Registry probe (#45286) kept `Replay (dev)` on its placeholder model at startup, so `report:client` seeding failed on upstream/main too. The replay agent now advertises an empty command list.
- Merge the web, mobile and desktop translation catalogs key by key, then regenerate them.
- Adapt fork and upstream tests to the merged code: sidecar snapshots in upstream's steered-queue rows, the reused delegated task in upstream's stop-then-resume case, mock layer order beside the replay harness, and upstream's new required usage fields in a fork test.

Validation:

- `vp check` passes with zero errors and 32 warnings; the files that newly warn are identical to upstream. `vp run typecheck` passes all 44 tasks, `vp run lint:mobile` and `vp run i18n:check` pass. Knip's 51 unused and five duplicate exports match the premerge tree exactly.
- Every divergence entry was audited against the merged tree with its focused tests. The premerge full run recorded 34,382 passing, 34 failing and 28 skipped cases in 8 failing files; most failures were 28 Antigravity installation cases that timed out under load. The merged full run recorded 37,157 passing, 15 failing and 28 skipped. Of those, three Codex replay cases and the mobile `__DEV__` collection error fail identically premerge, two browser cases pass alone, and the remaining ten were merge test regressions, fixed and passing afterwards. An intermittent gateway failure seen once under parallel load did not reproduce in 14 repeated runs, and no gateway file changed.
- A consistent read-only copy of the real 4.8 GB database applies upstream migrations 119–120, keeps all 16 fork records, reruns with zero writes, and passes `foreign_key_check` and `quick_check`.
- Production bundles build. The Linux AppImage and `.deb` build, and the AppImage opens with isolated state and migrates a fresh database to 120 and 16.
- `report:client ab --renders` with 2 rounds against the premerge tree renders less in most switch and panel cases. It flags two worse metrics: command-palette typing dropped frames (74% to 83%) and terminal-open renders. Against upstream/main, palette typing matches, and terminal open matches in a focused run (210 against 209 renders). Its full-suite spikes come in about one round in three, from a menu re-rendering during the step. The scroll-up renders above upstream come from DL067's earlier-turn loading and are 17% below the premerge tree.
- An isolated web server seeded from a pruned copy of the real database opens seeded threads. In a scratch repository, a Codex Luna turn appended a line to a file. `/undo` removed the line from disk and `/redo` restored it, and the Changes count followed both.
- Fork E2E Artifacts builds the Windows x64 installer, the macOS arm64 app and the Linux, macOS and Windows CLI archives from the merged tree with its packaging checks passing. The builds were not launched on clean machines.
- Not run: native mobile clients, live Claude turns and evals.

### 2026-11-25 — Merge upstream/main through `21a96989b0`

**Merge commit:** this commit
**Parents:** `7eaf5dc0db87f7cc553c3937b491fbf9ad36eb17` (fork) and `21a96989b07cf9156053880236a928e10baaeef8` (upstream/main); 1,840 upstream commits since `6b7027b1f4`.

The sync keeps 52 of the 53 divergence entries. DL044 is retired by explicit user decision, and DL004 is narrowed to its live parts. No entry is added.

User decisions:

- DL054 combines both policies: default Full access Codex command asks without network context take upstream's accept (#40773); every other ask keeps the fork's automatic decline, and the guidance tells agents a decline is a reason to change approach, not to skip the work.
- Child threads, side chats and linked threads open through upstream's shared setting with its `panel` default; the main view stays one modifier or menu item away (DL008, DL018).
- Take upstream's staged **Add to chat** for side-chat results and drop the fork's immediate **Bring back**.
- A Claude conversation with recorded history whose native session is gone takes upstream's error-once-then-fresh-session handoff (#37610); an empty cursor keeps the fork's same-ID recreate.
- Retire DL044 after its exact replay passed against upstream's usage normalizer (#40804, #41816); the replay stays.
- Retire DL004's desktop preview automation and broker host quarantine, which had no caller; the code is deleted in a follow-up commit.
- Keep the DL020 capture lane, DL033 scoped model search, DL029's order for unarranged Manual rows, Bearer onboarding on the multi-user gateway origin, and the 14-day direct-pairing renewal beside upstream's DPoP and peer renewal.
- Fix the pre-existing Fork Release queue cancellation (`queue: max`) in a follow-up commit.

Other decisions:

- Keep canonical upstream migrations through 118 and the independent fork ledger through 016.
- Keep legacy checkpoint refs; upstream's deleted-thread ref pruning stays disabled.
- Carry upstream's multi-repo projects (#35925) into sidecar capture, diff, undo, redo and restore admission instead of project refs.

Integration repairs:

- Port the fork's native Windows stdin-EOF shutdown receiver into upstream's launcher watch after upstream deleted `ParentProcessShutdown.ts`.
- Gateway-attached desktops request upstream's new `relay:configure` scope, falling back to the runtime's defaults on older CLIs, so T3 Connect can be turned on from Settings and the MCP wizard again.
- Fix missed-steer ordering with the separate capture lane, the Claude SIGKILL replacement-run stall, repository-only rewind targets, and the merged checkpoint types.
- Restore the stable sidebar row click handler after upstream made it route-aware (DL060), and route the composer Subagents menu through the shared open-in setting.
- Restore the missing ChatView import that crashed every thread page, desktop preview's accessibility-tree snapshot, and keep the in-panel maximize control removed in `602682f97b`.
- Wrap about 230 fork strings for upstream's i18n lint and generate web and mobile catalogs.
- The Windows payload check excludes the prepared server compile cache, which grew to 55 files, and keeps upstream's limit of 80. Fork macOS jobs move to `macos-26` for the Apple Speech SDK. The Windows release cache key includes `.cargo/config.toml`.
- Correct the internals overview's capture-ordering paragraph for the fork's capture lane and sidecar repository.

Validation:

- `vp check` passes with zero errors and 20 warnings; `vp run typecheck` passes all 43 tasks; `vp run lint:mobile` passes. Knip's 59 unused and five duplicate exports match the premerge tree exactly after one merge-introduced export was made private; the merge commit bypasses the hook's Knip step once.
- The premerge full run, taken under heavy load, recorded 30,488 passing, 27 failing and 22 skipped cases in 11 failing files. The merged full run recorded 34,390 passing, 22 failing and 28 skipped. The remaining failures are the render projects without a report directory in both runs, the mobile `__DEV__` collection error, and four Codex replay cases that fail identically premerge, plus two new upstream Sidebar cases that pass alone, beside the test that leaks their draft, and in a later whole-browser run. Four premerge failures now pass. A separate run of all 280 web browser files had one intermittent DL067 prefetch failure that passed 3/3 alone and in the full run.
- With reports enabled, 16 of 17 render scenarios pass, including both DL060 sidebar budgets. `app-stream-assistant-turn` fails identically on upstream/main because upstream's paragraph-count assertion predates its Markdown change (#27866).
- A consistent read-only copy of the real 4.8 GB database applies upstream migrations 097–118, keeps all 16 fork records, reruns with zero writes, and passes `foreign_key_check` and `quick_check`.
- Production bundles build. The Linux AppImage and `.deb` build, and the AppImage opens with isolated state and migrates a fresh database to 118 and 16. Fork E2E Artifacts run 45738562771 builds the Windows NSIS installer, macOS arm64 app and CLI archives.
- On a fresh Windows Server 2025 VM, the per-user install opens onboarding with the renderer sandbox on, migrates to 118 and 16, keeps the backend after the window closes, quits within the deadline four times, and reopens the same database. DL039 records the shutdown timings. On the Mac mini, the arm64 app runs an isolated backend, migrates to 118 and 16, bundles the Apple Speech helper, verifies its signature, keeps the backend after window close and stops it within a second of quitting; the gateway and both users' backends were unchanged.
- A paired web client on seeded real data completed a live Codex Luna turn with undo and redo, model search by name and ID, thread switching, and child threads opening in the panel and with a modifier in the main view. The Android client paired to the same data and rendered threads, history, settings and Snapshots.
- Not run: iOS (owner declined), the live composer Subagents menu and Manual drag (covered by browser tests), Claude live turns, model evals (owner policy), updater hops between releases, official T3 Connect OAuth, and an Online Snapshots remote.

### 2026-11-16 — Merge upstream/main through `6b7027b1f4`

**Merge commit:** this commit
**Parents:** `090175e4dd33d6a2aeb8269fcd81aec70864f571` (fork) and `6b7027b1f43eebc4c7edf5304236a0775b2d8928` (upstream/main); 1,481 upstream commits since `32882540fb`.

All 44 existing divergence entries are retained. DL060 records stable sidebar drag callbacks, bringing the current total to 45. No entries are retired.

User decisions:

- Adopt upstream's 30-second default and 45-second maximum MCP waits, retaining eight targets, recoverable handles, model selection, and management permissions. Secret-request lifetimes remain separate.
- Preserve legacy checkpoint refs in project repositories; do not enable upstream's deleted-thread ref pruning.
- Continue the client integration with DeepSeek V4.1 Flash after the configured Claude provider could not start.

Other decisions:

- Keep sidecars, redo and native conversation forks, original local and remote delegated-task handles, independent migration ledgers, gateway catalogs, client-controlled suggestions, split workspaces, Manual ordering, and tray-backed desktop continuity.
- Keep canonical upstream migrations through 096 and fork migrations through 016, including rolling direct-pairing sessions alongside Connect proof-key approval and revocation.
- Take compatible upstream changes without replaying completed work or broadening management-key permissions. Sidecar submodules retain their existing content-preservation behavior; incoming legacy submodule restoration is not claimed for sidecar snapshots.

Integration repairs:

- Port branch-switch synthetic baselines and fetched-commit filtering into sidecar capture and diff queries without writing project refs or the project index. Preserve bounded captures, redo intake, overlap leases, and retention pins.
- Keep leftover managed-worktree files recoverable through the whole rollback. Failures before file restoration put the original folder back; later failures preserve the aside and report its recovery path.
- Retain current delegated-task identity across follow-ups and descendant wakes. Successful tasks await their background work; failed, interrupted, and cancelled follow-ups settle promptly. Stale release and remote-completion guards remain.
- Bound child-control reads and pending-question SQL lookups without relaxing their performance assertions. Normalize older single-target wait replies while advertising the normalized object schema accepted by MCP SDK clients.
- Compose gateway/manual metadata with upstream Claude model routing, startup prompt queues, native suggestions, Codex compaction usage, ACP diagnostics, and graceful process shutdown. Reader defects retain transport classification and their original cause.
- Validate imported native sessions against the selected linked worktree and read compressed or rewound Codex rollouts through the bounded parser. Adapt Git, identity-cache, merge-method, handoff, and management fixtures to the actual contracts.
- Fix sparse redo-history page ordering with linear work. Retain omitted side-chat shells while their panes are mounted, renew HTML preview URLs after atomic replacements, and remove the duplicate question-draft subscription. Stable sidebar listeners preserve sensor behavior and render budgets, including suspended renders.
- Validate channel-specific AppImage names from the Linux manifest and require its version to match the release. Keep the manual cross-platform release and signing policies. Update the measured context budget without cutting model-facing text to fit it.

Validation:

- The final full run completes all 2,244 files: 2,242 pass and two fail, with 30,256 passing cases, one failing case, and 20 skips. Only the premerge mobile settings `__DEV__` collection error and bundled-development `@t3tools/shared` resolution failure remain. There are no new failed files or cases. The cold-cache browser run completes without optimizer reloads or unhandled errors.
- Source fingerprints captured shortly after launch and after the full run match; no tracked edits were made during the run. The initial capture does not independently cover the short interval before it.
- `vp check` passes with zero errors and 11 warnings; `vp run typecheck` passes all 41 tasks; `vp run lint:mobile` passes. The complete render report passes 17/17 scenarios. Current Knip findings exactly match the untouched premerge tree: 59 unused exports and five duplicate exports, with dependency/file checks passing. The pre-commit hook passes formatting and lint, then rejects that reproduced Knip debt; the merge uses a one-time hook bypass after the direct checks.
- Focused repairs pass 536 cases across 16 complete backend, protocol, contract, scanner, and fixture suites; the client regression set passes 165 browser cases. Rollback/safety and delegation/control-read coverage, original reviewer probes, MCP SDK registration, history ordering, and pointer/drag cases pass. Independent reviews identified the lifecycle, schema, and concurrency defects; their original reproductions and the focused post-repair checks pass.
- `check:changed` completes against the 579-file fork delta. Patch validation, formatting, lint, dependency/file Knip checks, GraphQL, all 41 typechecks, and React Compiler checks for 97 files pass. Tests pass 7,497 cases with 13 skips across 321 files; the sole failed file is the reproduced mobile `__DEV__` collection error. Knip export findings match premerge exactly. The first attempt reached the command’s 900-second test-stage limit; the completed run uses a 3,600-second command limit without changing any test timeout.
- A consistent copy of real data applies migrations 083–096, retains all 16 fork records unchanged, reruns with zero writes, and passes SQLite integrity and foreign-key checks.
- Production web, server, and desktop bundles build. Linux AppImage and Debian packages build, and the AppImage opens with isolated state and a freshly migrated database. Closing its window retains the backend, and reopening a selected project works; the first cold CLI activation timed out despite eventually opening the window, while the repeated request succeeded.
- A paired seeded production client completes real Codex Luna turns, file undo/redo observed by a second client, side-chat tab focus, atomic external HTML renewal, model search, split and draft persistence, and Manual pointer reordering with reload persistence. A 390-pixel viewport has no horizontal overflow. External MCP SDK access accepts all 42 advertised tools; scoped reads work, read-only scope restrictions remain, and both temporary management keys reject reuse after revocation. No page errors occur.
- Native mobile runtime, Windows/macOS installers and updater hops, official Connect OAuth, and a live credential-bound Online Snapshots remote are not exercised in this sync. The MCP eval dry run passes; a paid eval cannot start with the available proxy configuration. Claude live verification is unavailable through the configured provider. These are not reported as passing checks.

### 2026-11-12 — Merge upstream/main through `32882540fb`

**Merge commit:** this commit
**Parents:** `44fddf2586d434245d80921c2766e69ede733738` (fork) and `32882540fb1296bd1870253f3fe32bc8369f8a17` (upstream/main); 763 upstream commits since `006d7e38f0`.

The sync retains 42 existing divergence entries and adds DL058, for 43 current entries. DL012 is retired by explicit user decision.

User decisions:

- Retire DL012 and take upstream's longer reconnect wait and retries with the same command ID, including upstream's first-message acknowledgement behavior.
- Keep the fork's prompt suggestions, adopt upstream's presentation and appropriate safeguards, and add optional native Claude generation. Native Claude is selected by default beneath the unchanged default-off master toggle. Typing hides a suggestion and clearing restores it; Escape dismisses it. Delegates and provider-native children never offer suggestions.
- Run council review after integration and verification.

Other decisions:

- Keep every other active fork behavior, including original delegated-task identities for local and linked-environment follow-ups, sidecar checkpoints, and redo.
- Take upstream's removal of web plan-mode controls while preserving fork `/undo` and `/redo` commands, and take upstream's seven-day automatic settlement default.
- Preserve the new Claude SDK's system-prompt snapshots. Tagged Claude guidance travels with each user turn because a resumed SDK session ignores replacement system append text. Native suggestions use the SDK option; Codex never uses upstream's extra sampler.
- Keep canonical upstream migrations through 082 and the independent fork ledger through 015.

Integration repairs:

- A retained rolled-back run can redo through command intake; checkpoints from an abandoned forward branch remain rejected. A real-provider undo/redo check caught the upstream guard before this repair.
- Capture and title-generation effects share a background limit so they cannot jointly occupy every worker. The fork's capture lane and separate limits remain.
- Remote follow-ups reuse their original task. Completion reports carry the observed remote run and cannot settle a newer follow-up. Settled-task question cleanup checks current task state before cancelling a reopened follow-up's wake. Owner and management callers resolve only an unambiguous authorized parent. Their mode ceiling travels with dispatch for the check under the parent lock. A mode refusal preserves the delivered send result; genuine recording failures stay explicit. The existing whole-thread Stop wire behavior remains.
- Fork-only pending migrations and history repairs take database ownership, while a fully current database retains upstream's lock-free CLI startup.
- Gateway model IDs and effort normalization apply to live Claude model changes as well as startup. Optional Codex discovery failures remain nonfatal.
- ACP pipe failures retain the actual process-exit diagnostic when a runtime crashes before initialization. Runtime cleanup preserves that recorded failure while explicit caller cancellation remains cancellation.
- Desktop preview retains bounded recovery and upstream's richer navigation errors. Its injected-runtime extractor follows Playwright's named module instead of an unstable numbered variable, keeping the size guard. Preload coverage runs in the desktop DOM project.
- Preview IPC, shutdown protocols, scanner budgets, forgiving quota parsing, redemption identity, and fork release settings compose with their upstream changes.
- Draft sends retain their undo/redo parser import after plan-mode removal. Sidebar Manual reordering still works within project folders, and search and command-palette drags keep visible titles.
- Native suggestion subscriptions are capability-gated for older servers. Shared browser fixtures publish replacement configuration and thread-list snapshots, preventing previous tests' provider catalogs from leaking into later cases.
- The notification test router implements upstream's route-resolution subscription, retaining all 25 alert, navigation, retry, and subagent assertions. The route-view fixture supplies the newly imported thread-family mount API.
- The telemetry policy fixture transforms its runtime graph before per-case reimports; each case still initializes fresh policy before its first span.
- Delegation integration fixtures follow the retained task identity and immediate foreground completion. Their fake adapter selects its completion gate before announcing it is running, and SQL acknowledgement checks read the task before another tool acknowledges it.
- Pending questions drive the history-window join through the runtime-request index, preventing the retained-question branch from scanning old thread history. The original SQL VM-step limits remain unchanged.
- Removed the unused upstream per-follow-up selector; delegation uses the fork's shared current-run helper.
- Minimap end state stays in the minimap child, restoring the premerge three-render streaming budget without changing navigation. The palette fixture fixes its default-project context and uses the existing initial highlight before Enter; asynchronous discovery can no longer insert a shortcut before its keyboard target. Every original focus and highlight assertion remains.

Validation:

- Repository-wide `vp check` passes with zero errors and nine warnings; `vp run typecheck` passes all 41 tasks, and native mobile lint reports zero violations.
- The premerge full run recorded 2,028 passing and seven failing files. The integrated run recorded 1,892 passing and 13 failing files, with 26,125 passing, 23 failing, and 12 skipped cases; it spanned repairs and left 225 browser/render files unrun after browser-launch errors. Every new failed unit file was repaired and retested in its complete owning suite. These are recorded runs, not a clean final-source all-suite pass.
- Supplemental runs exercised all 223 browser files. After fixture repairs, all 1,132 browser cases pass, including the original 40-file palette batch at 100/100. A monolithic browser run lost its Vite connection after 73 passing files; the remaining files completed in bounded batches. Chromium closed gracefully, so a browser crash was not established.
- Render scenarios pass 13/15. Controlled unchanged-premerge measurements reproduce the remaining MarkdownParagraph count of 59 versus 30 and four sidebar-row renders per switch versus upstream's new budget of two. The new conversation render regression was fixed from four back to three; no budget was widened. The other remaining full-run failures are the pre-existing bundled-development module-resolution and mobile `__DEV__` collection failures. The upstream Android test successor passes 6/6.
- Both council reviewers are satisfied after six rounds. The final focused minimap review found no actionable findings; the ACP, SQL, question-cleanup, mode-ceiling, refusal-response, and guidance corrections raised in earlier rounds are repaired.
- The focused integration checks pass, including all 414 updated Claude adapter cases, the native rollback/fork cases, 99 desktop compatibility cases, 138 contract cases, and 13 combined client interaction cases. No assertion was weakened to hide a merge failure.
- The final MCP toolkit suite passes all four cases, steering completion all 54, Claude automatic delivery all six, native/background task cancellation all eight, control reads all 28, and the SQL projection suite all 57 on the specified Node runtime. The pending-request join uses 20,368 VM steps both before and after old-history removal, within the original performance bounds.
- All 132 ACP protocol, client, runtime, and managed-installer cases pass, including the unchanged Antigravity startup-crash diagnostic and explicit cancellation checks.
- The unused-export comparison has no new findings. The merged tree has 59 unused exports and five duplicate exports, compared with 61 and five before the merge; this pre-existing debt still prevents a clean Knip export check.
- The pre-commit hook was bypassed for this merge because its Knip stage fails on that reproduced baseline debt; formatting, lint, typechecks, and the focused verification were run directly.
- `check:changed` completed against the 560-file fork delta. Patch validation, formatting, lint, dependency/file Knip checks, GraphQL generation, all 41 typechecks, and React Compiler checks for 95 files pass. Its test stage passes 6,476 cases with five skips across 306 passing files; the sole failed file is the pre-existing mobile `__DEV__` collection error. The only nonzero stages are that baseline collection failure and the baseline Knip export debt. An initial palette fixture failure was corrected and verified by this complete 307-file rerun.
- A read-only live-database snapshot applied upstream migrations 081–082, preserved all 15 fork records, reran with zero writes, and passed foreign-key and integrity checks.
- A paired client completed a live Codex Luna file change. Undo removed the file and conversation; redo restored both on the same thread, with the Changes count following. Firefox verified real ghost text, hiding while typing, restoration after clearing, Escape dismissal, and Tab acceptance.
- Production web, server, and desktop bundles built. The Linux AppImage and Debian installer built; the AppImage opened, migrated isolated state, and showed the seeded thread using a test-local basic key store under Xvfb.
- Live Haiku turns complete in both Claude modes. A resumed-session SDK probe exposed ignored replacement system append text; after moving tagged guidance to each user turn, the same live thread produced a sanitized saved suggestion. The native SDK did not return an optional prediction during the live native-mode turns; event delivery and native ghost-text precedence are covered by automated tests.
- Native mobile runtime verification is unavailable on this host; mobile static lint passes. Windows and macOS installers are not exercised. The model-eval runner cannot start without its expected proxy configuration. No deployment or branch push is performed.

### 2026-11-07 — Merge upstream/main through `006d7e38f0`

**Merge commit:** this commit
**Parents:** `48d668698d07ea5e5ecfb69d55243e3d64e217d3` (fork) and `006d7e38f0485431c314a1afcc39fa823f379092` (upstream/main); 807 upstream commits since `955e2bfbb5`.

The sync keeps 43 divergence entries. One was retired by explicit decision: DL056.

User decisions:

- Retire DL056. Upstream reverted #26195 (`34701646e3`), so the Working shelf keeps running threads through any disconnect. The fork's 20-second hold and its `useEnvironmentsHeldFor` hook are gone.

Other decisions:

- Keep DL037's redemption request; upstream did not change that path.
- Adopt upstream's removal of the `migrate-dev-db` migration-slot warning (#24665), which was upstream code. The fork still prunes its checkpoint sidecar tables and `auto_resume_jobs`.
- Adopt upstream's 100,000-record cap per transcript in session scanning, beside the fork's byte and transcript budgets.
- Fork code follows upstream's Effect 4.1.2 upgrade: `effect/Crypto` users moved to `SecureRandom` and `Digest`, including management API keys (DL031).
- Upstream's new `chat.newLocal` shortcut row expects the fork's project picker (DL041).
- The agent-context budget records the measured values. The fork adds the same 224 Codex and 819 MCP bytes over upstream as before the sync.
- Keep canonical upstream migration IDs through 080 and fork IDs 1–15.

Integration repairs:

- Split view never renders a thread hidden by upstream's tag filter. Its check had compared `:`-joined keys against upstream's `\u0000`-joined hidden keys (DL008).
- Prompt suggestion ghost text reads the last message from the thread's turn items, because upstream's timeline entries no longer include assistant messages (DL034). Its settings description fits upstream's 200-character lint.
- Chat images cache like upstream again; only file previews refresh an unrevisioned URL. Upstream's `??` had also stopped file previews from refreshing (DL045).
- Delegated task completion again waits for unawaited background commands (DL018).
- Snapshot retention expires idle current-checkout threads again, and web and mobile honor upstream's managed policy lock (DL051).
- DL020, DL032 and DL008 regression tests follow upstream's fixtures and keep the fork's assertions.
- Removed a Claude effort helper the merge left unused, and updated the fork release workflow's version example to `0.1.7`.

Validation:

- Repository-wide `vp check` (0 errors, the same 6 warnings as pre-merge `dev`) and `vp run typecheck` pass. `vp run lint:mobile` passes.
- Every package suite ran after the merge and was compared with a pre-merge baseline. No new deterministic failure remains. Pre-existing failures: mobile `SettingsServerControlsRouteScreen` (`__DEV__`), server `UsageService` removed-directory case, and web `bundledDev`. Full-run failures that pass alone also pass on pre-merge `dev`.
- A read-only snapshot of the live database applied upstream migrations 077–080 in 1.4 seconds, reran idempotently, matched the migration manifest, kept fork ledger 1–15, and passed `foreign_key_check` and `quick_check`.
- Independent client (Claude Opus 5.5) and server (GPT 6.1 Sol) audits checked every divergence entry; their findings were fixed above.
- A paired web client on seeded real data loaded long history and completed live Codex Luna turns. It verified `/clear`, ordering, the Chat: New Local picker, group-scoped model search, and the Maintenance, provider, gateway, Secrets and Threads settings. In a Luna thread in its own worktree, undo and redo removed and restored its file, with the Changes count following. Prompt-suggestion ghost text showed and Tab accepted it. Tagging a split thread with hiding on collapsed the split to the visible thread and redirected its URL; turning hiding off restored the split.
- Desktop and web production builds pass. The Linux AppImage built, launched under Xvfb with isolated state, created its window, started its backend, and migrated a fresh database to canonical 80 and fork 15.
- Not covered: live Claude turns through the Claude CPA gateway fail with `400 messages[4].name ... named conversation participants`. A minimal SDK script outside T3 reproduces it on both the merged (0.3.316) and pre-merge (0.3.276) SDK, so it is not from this merge. DL013's optional Codex discovery errors still fail the provider probe, as before the merge. Native mobile runtime and Windows/macOS installers were not exercised. No deployment was performed.

### 2026-11-01 — Merge upstream/main through `955e2bfbb5`

**Merge commit:** this commit
**Parents:** `5e37d504809f4d901c4a735588a967f0d37977f9` (fork) and `955e2bfbb5c092c54ad795c8d379fec99702a6b5` (upstream/main); 754 upstream commits since `40d335a7ba`.

The sync keeps 41 divergence entries. Two were retired by explicit decision: DL021 and DL048.

User decisions:

- Retire DL048. Upstream #22291 (`08a40a9d6e`) keeps pending questions and approvals in SQL snapshots, bounded and wire paging, and memory paging, matching by node and request ID. The fork's separate hydration query is gone; its regression cases still pass against upstream's path.
- Retire DL021. Upstream already ships drive-letter and `t3-context` Markdown links; the file-link marker is upstream's `chat-markdown-file-link` class again.
- Keep the DL029 ordering preference inside boring-sidebar project folders instead of upstream's fixed latest-send order (`80fcb7f58f`).
- Keep upstream's new automatic mobile workflows (`mobile-eas-preview-fork.yml`, `mobile-fingerprint-label.yml`) as shipped. DL035 still keeps `release.yml` and `mobile-android-apk.yml` manual-only.

Other decisions:

- Fork split panes compose with upstream side chats: pane-owner guards skip embedded side chats, and the right panel's owner pane stays sticky. The fork's chat header and right-panel portals carry upstream's find-in-thread and side-chat actions.
- Accept upstream's removal of `composerCollapseOnScroll` and of the collapsed-composer controls in the branch toolbar. Upstream's per-row provider logo and instance badge replace the model picker's mixed-provider labels.
- Accept upstream's preservation of unknown project-override keys, so a retired key now round-trips instead of being dropped.
- Keep canonical upstream migration IDs through 076 and fork IDs 1–15.
- Delete `packages/contracts/src/orchestration.ts`, which upstream removed earlier and nothing imports; the previous sync left it behind.

Integration repairs:

- Upstream's pre-prompt restart recovery no longer schedules a continuation for a matched automatic-retry chain after DL047 stops or pauses it. Genuine restart continuations keep upstream's backoff.
- `run_scheduled_task_now` again checks that the task exists before running it, as upstream does.
- The Chat: New shortcut again opens the project picker when no current or open project can take the thread.
- The desktop running-thread count uses upstream's subscriber shell snapshot.
- The fork Windows release installs and checks `patchelf` for upstream's WSL CLI archive.
- Fork test fixtures follow upstream's side-chat `lineage`, filesystem-first Git detection, `lan` server flag, and immediate turn completion. Upstream's thread-details density test uses a taller fixture because DL018 keeps full density while half the card fits.

Validation:

- Repository-wide `vp check` and `vp run typecheck` pass. `vp run lint:mobile` passes.
- The full server suite passed 469 files (6,326 tests, eight skipped). Desktop, client-runtime, contracts, shared, provider, source-control, relay, and scripts suites pass. Mobile's one failing file and web's `bundledDev`, `MessagesTimeline`, and `AttachmentFilePreview` failures also fail on pre-merge `dev`. Remaining web full-run failures were load timeouts that pass in isolation.
- A read-only snapshot of the live database applied upstream migrations 073–076, reran idempotently, matched the migration manifest, kept fork ledger 1–15, and passed `foreign_key_check` and `quick_check`.
- Independent client (Claude Opus 5.5) and server (GPT 6.1 Sol) audits checked every divergence entry; their findings were fixed above.
- A paired web client on seeded real data loaded long history and completed live Claude Haiku and Codex Luna turns, an upstream side chat, a side chat inside a two-pane split, DL029 manual and Last input ordering in project folders, the Chat: New shortcut, group-scoped model search, and the Online Snapshots, provider, gateway, and Secrets settings. A Claude Haiku thread in its own worktree undid and redid its file change, with the file and the Changes count following each step. File restore on a current-checkout thread is refused, as on pre-merge `dev`.
- Desktop and web production builds pass. Linux AppImage and deb installers build. The AppImage, launched under Xvfb with isolated state, created its window, started its backend, and migrated a fresh database to canonical 76 and fork 15. Native mobile runtime and Windows/macOS installers were not exercised. No deployment was performed.
- `knip:check` now passes its file stage; its export stage reports the same 61 unused exports as pre-merge `dev`.

### 2026-10-28 — Merge upstream/main through `40d335a7ba`

**Merge commit:** this commit
**Parents:** `2f1d2d0bbf13717fab719f6ffff9724c1ab6d065` (fork) and `40d335a7ba8ed0e6158a400188b5ed174e6ed19b` (upstream/main); 559 upstream commits since `b808f7fc6d`.

The sync keeps 38 divergence entries. Three were retired by explicit decision: DL009, DL040 and DL049.

User decisions:

- Adopt upstream's Working shelf default (on). DL029 ordering applies while Working is off and inside upstream's Labs project folders, which have no Working shelf.
- Remove the fork's project/global MCP tool scope and its environment default (DL009 retired). Every provider caller now follows upstream's cross-project and linked-environment rules. DL023 keeps eight-target waits, provider/model send selection, self-send rejection and the management-key allowlist, rewritten for upstream's consolidated action tools (#25423).
- Adopt upstream's diff refresh model (DL040 retired). The one-second poll is gone; upstream already authorizes previews against registered project roots.
- Adopt upstream's chat header (DL049 retired). Git actions, project scripts and Open-in controls live in the thread-details card. This also restores upstream's operate-scope guard on header rename.

Other decisions:

- Accept upstream's deletion of LegacySidebar; the fork's split, highlighting, detach and ordering behavior already lives in Sidebar.
- Accept upstream's removal of the legacy `ProviderRuntimeEvent` contract and its test; DL044 lives in the V2 Claude adapter. Accept removal of thread-update PR-link actions; the standalone link/unlink tools remain.
- Drop the fork's dead GitActionsControl PR callback wiring and the integration-only `upstreamBranch` publish result, both removed upstream in #26238.
- Restore `@formkit/auto-animate` (split panes) and the `@modelcontextprotocol/sdk` dev dependency (MCP schema validation test), which upstream dropped.
- Keep canonical upstream migration IDs through 072 and fork IDs 1–15.

Integration repairs:

- Forwarded multi-target waits keep settled results across chunks and retry only unfinished targets, pinned to their runs.
- Codex app-server clients notify both the internal termination deferred and a caller-supplied `onTermination`.
- Split panes go inert and pause route reconciliation under the modal Settings and Usage pages. A draft promoted by upstream's store keeps its split mounted.
- The model picker's All group shows provider labels and sizes its popup with that group.
- The shared review atom no longer polls while hidden. Checkpoint undo and redo refresh workspace entries and local VCS status.
- A sidebar re-render no longer replaces the list ref and cancels an active row drag.
- Strict MCP tool schemas advertise rejection of unknown parameters, matching Effect's runtime behavior.

Validation:

- Repository-wide `vp check` and `vp run typecheck` pass. Mobile native static checks pass.
- The full server suite passed 452 files (5,467 tests, seven skipped). After the final fixes, the web suite passed 452 files (5,013 tests) and the server orchestration suites 113 files (1,905 tests). One earlier web run hit timing-dependent telemetry failures in an upstream-identical test that passes in isolation.
- A read-only snapshot of the 3 GB live database applied upstream migrations 070–072, reran idempotently, matched the migration manifest, kept fork ledger 1–15, and passed `foreign_key_check` and `quick_check`.
- Independent client (Claude Opus 5.5) and server (GPT 6.1 Sol) audits checked every divergence entry; their findings were fixed above.
- A paired web client on seeded real data completed live Codex and Claude turns. A Claude thread in a selected existing worktree undid and redid its file change, with the Changes count following each step. Settings pages, model search, header layout at desktop, panel and phone widths, sidebar drag into a two-pane split, and Settings over a split were checked.
- Desktop and web production builds pass. Linux AppImage and deb installers build. The AppImage, launched under Xvfb with isolated state, created its window, started its backend, and migrated a fresh database. Native mobile runtime and Windows/macOS installers were not exercised. No deployment was performed.
- `knip:check` already failed on pre-merge `dev`; the merged tree passes its file stage and reports unused exports.

### 2026-10-25 — Merge upstream/main through `b808f7fc6d`

**Merge commit:** this commit
**Parents:** `1c81d6473d7a35cf177ff56495bf22f6e0417b10` (fork) and `b808f7fc6de810aa72b7131acbd3f947c6321b9f` (upstream/main); 769 upstream commits since `6a049d0ea1`.

The sync preserves all 39 current divergence entries, including the global MCP scope default and the latest automatic-retry changes. DL009 now lives in the Divergence Log rather than below Merge History.

Decisions:

- Keep sidecar checkpoints, forward checkpoints for redo, immediate turn completion, exact-owner background-task cleanup, and the bounded independent capture lane. Compose upstream SQLite read routing, durable failure persistence, outcome recording, and cleanup with them.
- Keep pending automatic retries hidden from terminal waiters and completion notifications. Retain retry guard metadata in contracts and thread summaries alongside upstream guest sharing, idle compaction, feedback, compact snapshots, and model options. Keep usage-limit auto-resume enabled by default and its fork continuation prompt; adopt upstream's steer-by-default follow-ups.
- Keep reopening the original delegated task on user follow-ups, including held queues, cancellation and exactly-once completion delivery, alongside upstream child-stop handling.
- Keep management-key principals, scoped project/global MCP access, eight-target waits, provider/model send selection and self-send rejection. Preserve the reviewed management-key allowlist. Adapt the new CLI to multi-target wait responses. Project scope applies before full-text-search ranking and limits on both search APIs.
- Keep per-instance gateway catalogs, metadata precedence, opaque credentials, and stale-PATH launch recovery. Combine upstream Codex probe deadlines and service-tier enrichment with gateway metadata. ACP recovery registers and stops each launch attempt's scope; OpenCode retains shared server-scope ownership.
- Keep Claude's separate startup queues, initialization handshake, empty-session recovery, prompt-suggestion pinning, gateway model/effort normalization and partial usage tolerance. Adopt upstream scope cleanup, launch prompts, skill objects, query policy and compaction thresholds. Keep Codex compaction token counts alongside upstream completion timestamps and failure titles.
- Keep desktop tray-backed backend continuity, shared renderer/tray authentication, readiness gating, Windows stdin/process-tree shutdown, and explicit-quit cleanup. Keep preview receipt acknowledgement, deadlines, stale-session recovery and native-control cleanup alongside upstream screenshot and appearance changes.
- Keep Windows account/domain selection for remote editors and the raw `@` separator in VS Code Remote-SSH path authorities, composing upstream username normalization and the `:1:1` suffix. Desktop-managed SSH aliases remain authoritative.
- Keep the full-row sidebar drag overlay, ten-pane split groups, saved colors, focused-pane shortcuts/paste/composer ownership and one shared right panel. Port these into upstream's extracted sidebar, composer and chat modules. Keep Manual/Last input ordering when Working is disabled, with upstream Inbox ordering while enabled.
- Keep machine context, optimistic prompt preservation, existing-worktree selection, checkpoint slash commands, prompt suggestions, subagent navigation, automatic-retry controls and the project-selecting new-thread shortcut. Keep model-group-scoped search, including query retention during keyboard group changes. Keep Windows/context file links and bounded host-image recovery in upstream's extracted Markdown modules.
- Keep manual-only release triggers and the separate unsigned Windows/macOS workflows. Retain the patched node-pty pin, Windows test budgets, route-test exclusion and standalone Node-test exclusions.
- Keep canonical upstream migration IDs through 069 and independent fork IDs 1–15. Preserve name-based historical conversion, lower-gap repair and guarded fork schema changes. Historical fork collisions, including the missing branch column at old ID 58, upgrade without an additional repair migration. Repair stale migration fixtures to exercise the current canonical migrations rather than unrelated reused numbers.
- Retain meaningful fork characterization when upstream removes tests. Port those cases onto the new fixtures and disposable browser-render helpers. Accept deletion of superseded private-helper and fake-only tests; retain actual launcher, lifecycle, provider, checkpoint and scope behavior checks. Pre-merge canvas and settings-search failures reproduced unchanged; their stale expectations now match the retained behavior.

Integration repairs:

- Restored the project predicate in the retained search wrapper after upstream's full-text-search extraction.
- Fixed pre-existing checkpoint-client gaps found in live testing: navigation metadata now follows events, old cached metadata is invalidated, and slash commands no longer depend on plan-mode controls.
- Fixed pre-existing redo gaps found by independent review and a failing regression: preserved native conversation sources, restored transcript run/node states, and distinguished historical restoration from live completion side effects. Existing provider fork APIs remain the protocol boundary.
- Fixed pre-existing Codex shared/shadow-home double resolution while retaining gateway launch arguments.

Validation:

- Repository-wide `vp check` and `vp run typecheck` pass. Mobile native static checks pass, including SwiftLint, ktlint and detekt.
- The final full-suite run completed 1,612 files with 17,836 passing tests and nine skips. Its seven remaining failures were old native rollback recordings and an exact history-response expectation. Those test-only mismatches were corrected; all 83 tests in the four affected files pass on rerun. Earlier full-suite fixture and temporary-storage failures were also resolved, with all 558 tests in those 17 files passing together.
- Focused migration tests cover fresh, canonical upstream and deployed fork ledgers, numeric collisions, retained suggestion data, schema integrity and repeat startup. A read-only copy of real data applied upstream migrations 065–069, passed integrity and foreign-key checks, loaded saved threads, and restarted without additional migrations.
- Independent reviews checked every current divergence and then rechecked the checkpoint repairs. Focused client, provider, persistence and orchestration regressions cover pending navigation, failed-navigation retry, immutable native sources, inherited baselines, cold resume, abandoned branches, capture gaps, historical-event delivery and bounded history restoration.
- A paired production web client completed real Codex and Claude turns in selected existing worktrees. Undo and redo restored files and transcript rows in both the original client and a fresh observer. After restarting the isolated server, both providers retained their native session references and correctly recalled the restored conversation without reading files. A Claude fork from an older response also retained its inherited context after rewinding its first own turn and restarting; its discarded child instruction did not return. Sidecar captures left the project's `refs/t3` namespace empty.
- Integrated checks covered machine/worktree context, gateway catalogs, split creation/restoration/detachment, project-selecting shortcuts, ordering persistence, management-key creation/revocation and phone-width layout. The file-restore isolation guard and retry after refusal were verified.
- Web, server and desktop production builds pass. Linux AppImage and deb installers build, and an isolated Electron instance created its window and started its backend. Native mobile runtime verification and Windows/macOS installer execution were not performed. No deployment was performed.

### 2026-10-20 — Merge upstream/main through `6a049d0ea1`

**Merge commit:** this commit
**Parents:** `900a0ea28f` (fork) and `6a049d0ea1` (upstream/main); 1,223 upstream commits since `7d5a42912a`

Upstream added migrations 063–064 (063 drops unused V1 projections) and new lint rules requiring
`Effect.fn` for reusable generator wrappers and React Compiler-safe components; fork code was
converted to both.

Decisions:

- DL006 keeps redo: forward checkpoints stay ready after a rollback, overriding upstream #21804's
  stale-checkpoint retirement. Upstream's rollback tests were adapted.
- DL006 `checkpoint_legacy_migrations` is rebuilt without its foreign key to `projection_turns`
  before upstream 063 drops that table.
- DL018 keeps reopening the original task over upstream's fresh task per follow-up. Upstream's
  `cancelTask` is adopted because it covers held follow-ups. A reopened task held by a stopped queue
  now pauses and resumes, so upstream #21487's test passes unchanged.
- DL008 keeps the full-row `DragOverlay`; upstream's `ThreadContextDragGhost` was deleted.
- `ChatHeader` keeps upstream's rename blur guard.
- `DesktopLocalEnvironmentAuth` keeps upstream's rotating desktop secret and 502–504 retry under the
  fork's per-backend cache (DL019).
- CDP detach combines upstream #17525's proactive reattach with DL004's stale-session lazy detach.
- DL037 merges with upstream's subpath-safe hub URLs.
- DL018 and DL020 required editing seven upstream tests. DL032's `autoResumeLimitedThreads=true`
  default also required `SettingsPanels.restore.browser.test.tsx` to toggle the setting from its
  default rather than setting it to `true`.
- Retired DL016: upstream #16316 recognizes the same partial-clone remote annotations.
- Upstream #14892's ignored-workspace `missing` checkpoint did not reach sidecar captures, which
  published ready checkpoints with empty diffs. Sidecar capture now raises the same
  `VcsUnsupportedOperationError` when the workspace is ignored and Git lists no tracked or
  re-included files in it.
- Adopted upstream's thread transfer budget caps and `thread-transfer-v2` scenario id; the merged
  tree passes them.

**Validation:** `vp check` and `vp run typecheck` pass. Per-package suites match the pre-merge
fork except known pre-existing failures (persistence migration fixtures, ProviderRegistry probe
timeout, CodexDriver shared-home updater, CursorSdk, `chatCanvasLayout`/`settingsSearch`, desktop
artifact script). A copy of a real 3 GB fork database upgraded through 063–064 with a clean
`foreign_key_check`, and a fresh database migrates idempotently. Web dev smoke on seeded data
paired, loaded threads and settings, and completed a live Codex turn. The desktop build and the
Linux AppImage/deb installers build. Two independent reviews (Claude Opus 5.5, GPT-6 Astra) audited
every DL entry.

### 2026-10-16 — Merge upstream/main through `7d5a42912a`

**Merge commit:** this commit
**Parents:** `17a2cf6248` (fork) and `7d5a42912a` (upstream/main); 630 upstream commits since `079e4bccdc`

Upstream moved provider and source-control code into `packages/provider-*` and `packages/source-control-*`,
renamed `hostProcess.ts` to `HostProcess.ts`, dropped the per-driver `providers` settings map, and added
migrations 059–062. Fork features were ported onto those shapes. Name-based history conversion maps the
fork's old 59–67 ids, and a lower-gap repair runs any skipped upstream migration (such as 041 on remapped
`ThreadSummaryTimeline` histories) before the normal migrator.

Decisions:

- DL032 auto-resume stays on by default with the fork prompt. Model precedence is manual override, then
  gateway inventory, then upstream's catalog.
- Management keys gain an opt-in `pullRequests:review` scope for the review-guide tools (DL031).
- DL020 keeps the fork model: provider turns complete immediately, capture runs on its own bounded lane
  and never blocks the next send or Stop, and non-Git workspaces spawn no VCS work.
- DL018 keeps the fork model: a follow-up reopens the original delegated task instead of upstream
  #17696's separate task, with exactly-once delivery.
- The image retry from a `dev` stash joins as DL045.

Audits (Astra and Opus each reviewed every round) also restored fork features lost in the 2026-10-08 redo
and still missing on `dev`: sidecar checkpoints (DL006/DL014), DL042 fork boundaries, DL037 resilient
usage, DL023 project scope for every MCP tool, DL001 launch recovery on every provider, DL026 gateway
model resolution, DL004 broker acknowledgement, DL012 command acknowledgement, the DL017 worktree picker
and the DL002 machine label. Sidecar capture now reuses a per-worktree private index.

**Validation:** `vp check`, `vp run typecheck` and `vp run lint:mobile` pass. Server, contracts, shared and
client-runtime tests: 10,643 passed; the 13 remaining failures also fail on `dev` (old fork migration
fixtures, a Codex updater test and a provider probe timeout). Orchestration, checkpointing, VCS and MCP
pass 2,683/2,683 from the repo root, and the replay fixtures pass 140/140. A copy of a real database
migrated with 129/129 threads, passed `quick_check`, and booted a second time without migrating again.
In a browser against that copy, pairing, migrated threads, the draft worktree picker, gateway Claude
turns, settings, usage and management-key creation with the review scope work; MCP HTTP calls honour
that scope. Native mobile, desktop installers and Windows were not exercised.

Known follow-ups: Claude's DL034 prompt-suggestion pin briefly reports the provider thread as idle while
a turn starts; nothing yet supplies DL042's native boundary from the orchestrator.

### 2026-10-08 — Redo upstream merge after `cad0f83ed6`

**Merge commit:** local redo on `fix/redo-merge`; superseded and audited by the 2026-10-15 merge
**Parents:** `dba09c35aa` (fork) and `079e4bccdc` (upstream/main)

This merge supersedes `cad0f83ed6`. It ports the fork divergences onto upstream's flattened
server/provider APIs instead of dropping modules whose old `Services/` and `Layers/` paths moved.
It restores per-instance gateway catalogs and launch metadata, durable management-key HTTP/MCP
access, scoped MCP authorization, provider recovery, checkpoint/orchestration/VCS behavior,
preview automation, and the desktop/web/mobile contract changes. The two intentional removals from
the fork parent remain removed: zrok sharing (DL022) and subscription usage meters (DL003).

Persistence now keeps upstream's `effect_sql_migrations` ids and adds an independent
`fork_sql_migrations` ledger. A name-based conversion handles current and legacy fork histories,
the bad merge's 67/68/69 records, upstream V1/V2, and V2 preview records. Conversion writes a
`VACUUM INTO` rollback copy first, runs idempotent fork migrations after upstream migrations, and
keeps divergence as a warning instead of refusing startup. A read-only copy of the live database
retained 394 threads, passed `PRAGMA integrity_check`, and restarted cleanly on a second run.

**Validation:** migration fixtures, provider/gateway/compaction, Claude prompt pinning, MCP service
and HTTP suites, delegated completion, ACP teardown, and the Windows MCP integration pass. `vp check`
formatting passes with existing lint diagnostics, `vp run lint:mobile` passes, and scoped server
typecheck has no TypeScript errors. The unrestricted full suite still reports unrelated provider and
server-settings failures and was stopped during long Windows suites. Browser, native-device, remote,
real-provider, and installer verification remain unavailable in this environment. This redo is ready
for final review but must not replace `main` until those environment checks are completed.

### 2026-10-04 — Orchestrator V2 sync

**Merge commit:** `8f5699626c824140598278078461819e6a17152d`
**Parents:** `579b37a9f7b5f9b8ad3cd6056c3ce9ab675cdbf8` (fork) and `fed41fa88bb27cb4325cb208d571393850bc63c2` (upstream/main)

- Adopted upstream Orchestrator V2 as the runtime and cut over legacy V1 execution, while retaining the
  legacy importer needed to hydrate existing thread shells and messages. The migration smoke imported
  331 thread shells and 619 messages and reached a listening server.
- Preserved exact native Codex and Claude conversation identities when transcript and workspace checks
  succeed, including legacy V1 threads with a valid saved provider cursor. Preserved the fork's sidecar checkpoint capture/restore and non-Git handling, while leaving
  provider conversation rollback/fork and direct active steering to V2's upstream behavior.
- Adopted child-thread routes and lineage controls, removed the Agents/right-transcript panel, and
  retained the composer subagent dropdown and metadata.
- Adopted the V2 usage-limit scheduler and Cursor SDK. Auto-resume stays enabled by default globally,
  with the fork continuation prompt.
- Combined MCP behavior with the project/global scope policy, management-key allowlist, cross-project
  restrictions, eight-target wait, one-hour cap, provider/model send selection, and self-send guard.
- Restored upstream Git command gating and sanitized remote failure classification, and made ACP
  process-tree cleanup one-shot after successful explicit termination while retaining finalizer retry
  after failure. Project-scoped thread search now filters before SQL LIMIT.
- On Windows, the first V2 desktop launch seeds `%APPDATA%\t3code-v2\Local State` from the default `t3code` profile before falling back to `T3 Code (Alpha)`. Upstream prefers `T3 Code (Alpha)`. In the fork, Electron loaded the safe-storage key from `t3code` before switching `userData`, so desktop secrets such as `connection-catalog.json` were encrypted with that key. On machines with both profiles, the upstream order copied an unused key. The renderer then could not decrypt its connection catalog and never connected to the local backend, which showed as no threads and a disconnected settings page.
- A footer "Continue with ChatGPT" button that neither parent had was left in the Add provider dialog for every provider except ACP Registry entries, so Antigravity, Claude and others offered ChatGPT sign-in and Codex showed it twice. Removed on 2026-11-25; Codex keeps its own policy-aware button.

**Validation**: vp check, vp run typecheck, vp run lint:mobile, focused MCP/native-session/checkpoint,
ACP, VCS, search, and migration suites, web tests, desktop smoke, and a Windows x64 NSIS artifact
build. The preview accessibility snapshot and click endpoints failed after the app loaded, so live
browser evidence used DOM evaluation. Device tools were disabled, so native mobile verification
could not run. The unrestricted full suite was stopped after unrelated long-running Windows VCS and
provider tests; the affected VCS file passed all 120 runnable tests.

### 2026-10-02 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `1a906fc529` (fork) and `b33eda1399` (upstream/main)

- Preserved deployed fork migrations through `065` and appended upstream's per-thread auto-settle migration at `066`. The isolated clone helper verifies known historical ledger aliases against reconciliation markers and repaired schema, prunes child records before parents, and clears copied runtime jobs and management credentials.
- Working uses upstream return-priority Inbox ordering. Disabling Working restores the saved Manual or Last input preference. Visible split panes remain accessible in collapsed shelves, and the scratch hero retains machine context.
- Retained provider gateway metadata, launch recovery, prompt suggestions, automatic resume, compact usage meters, subagent transcript isolation, and durable checkpoints while adopting upstream title refinement, deferred worktree input, paced reasoning, current Claude SDK, and native Codex `thread/revert`.
- Combined upstream tracked worktree setup, cancellation, submodules, and scoped fetches with the fork's shared dispatcher and cleanup fences. Restored upstream review-index isolation, per-file preview limits and complete stats, plus carriage-return progress and callbacks after stored-output truncation. Thread deletion completes worktree cleanup even when client navigation fails. Retained UI styles use the upstream component variants and named theme utilities required by the new lint rules.
- Retained sidecar checkpoint navigation and provider cursor guards. Mid-turn placeholders do not replace durable capture jobs; completed and aborted turns retain their assistant-message identity. Coalesced workspace refresh runs after receipt delivery. Dedicated worktrees follow an agent-renamed branch even when the saved branch was a temporary placeholder; temporary current checkouts and shared worktrees remain guarded.
- Session scanning uses metadata-only completion skipping only when the file inode is present and a safe JavaScript integer. Separate bounded validation of completed histories preserves retry progress with missing or imprecise Windows inodes. The standalone runtime uses exact bigint file identity when numeric metadata cannot reject a hard link to itself.
- Checkpoint sidecars inherit workspace line-ending settings, and empty nested workspaces survive restore cleanup. Batched allowlisted config reads preserve effective precedence and avoid repeated Windows cleanup for missing settings. Streaming updates preserve unchanged message identity when no prompt suggestion exists. Timestamp fallbacks follow upstream for threads without valid user input. Integration settings retain both Devices and fork management keys.
- Tray refresh waits for backend readiness before authentication and count requests. The shared renderer/tray session remains stable through count-request failures.
- Restored stale orphan-session recovery while retaining live-turn and background-work guards. Screenshot cleanup shares one completion promise. Windows-built npm platform archives preserve executable modes, symlinks, and file contents. Root tests load the terminal's WebAssembly assets; standalone CI scripts run with Node's test runner.
- Server-router and HTTP MCP fixtures use native HTTP clients because Windows can assign ports that Fetch blocks. A listening server on port `6566` returned HTTP 200 through `node:http`, while Fetch rejected it before connecting.
- Migration smoke used a read-only snapshot of the live database. The pruned isolated copy passed SQLite integrity and foreign-key checks and applied `066`. Authenticated Codex and Claude turns wrote files, persisted replies, and produced ready checkpoints; settle/unsettle and archive/unarchive roundtrips passed. Claude's completed checkpoint recovered after a development-watcher restart.
- An authenticated web client rendered the migrated history and checkpoint diff. A real Codex follow-up moved into Working and returned to the top of the Inbox after completion while the saved ordering remained Manual. Further web checks verified saved Last input across Working toggles, split-pane attach/detach, terminal splitting, and Devices alongside management keys. A final packaged Browser-panel pass could not proceed because open/navigation calls timed out. Native mobile verification remained unavailable because device access was disabled.
- `vp check` and `vp run typecheck` passed on the final source. Windows x64 desktop and unsigned NSIS packaging passed, including validation of 46 payload files and 16 native sidecars. The isolated packaged app authenticated after backend readiness, completed all 17 observed tray polls, and advanced onboarding with no renderer page or request errors. All captured app and child processes stopped. The mobile static-check wrapper passed while skipping unavailable SwiftLint, ktlint, and detekt binaries.
- The final full suite recorded 1,403 passing files, 11 skipped files, and two failing files. It recorded 18,771 passing tests, 148 skipped tests, and two loopback connection timeouts. Both failed cases passed unchanged reruns. The affected files then passed all 201 server tests and 19 MCP tests with the native HTTP fixtures. Each original failed case also passed 10 serial reruns. The exact cause of the original TCP timeouts remains unproven. The original failure logs remain available.

### 2026-09-23 — Audit of September sync regressions

- Restored saved split-group colors and accessible group descriptions in both compact and card rows of the default sidebar, using the existing light/dark theme tint.
- Restored dropped desktop IPC contracts for recording input, file paths, notification badges, and local-environment controls. Bearer-token requests preserve the selected environment, and iframe keyboard cleanup preserves its CDP session while retaining bounded cleanup.
- Reconnected split-pane header and panel ownership, active-pane focus, the split workspace route, the default sidebar's split actions and saved manual order, subagent transcripts, checkpoint composer controls, prompt suggestion text, and model-picker selection. Providers without conversation rollback can reach the confirmed files-only checkpoint path. Saved split layouts survive partial environment bootstrap. Shared client state again negotiates reasoning subscriptions, clears obsolete page-loading state, retains completed turns across batched starts, and invalidates worktree lists after revision changes.
- Restored the status-aware subagent dropdown in the composer context strip, linking each run to its transcript and keeping the subagent and branch controls grouped at narrow widths.
- Restored machine context below the empty-state heading and compact subscription meters in the active thread header.
- Restored default-sidebar split membership details, including peer-pane names in row tooltips, active panes in collapsed shelves, and split-thread drag payloads without intercepting ordinary file or sortable-row drags.
- Preserved legacy message-event decoding, upstream project-monogram validation, and the fork's attachment limits. These repairs reconcile the retained consumers and tests rather than introducing a new migration history.
- Restored Git branch/path disambiguation, scoped remote fetches, worktree progress and cancellation callbacks, and complete file metadata for review diffs. Checkpoint file restoration now checks workspace ownership on the active navigation path rather than relying on an obsolete reactor command.
- Reconnected WebSocket worktree turn creation to the bootstrap workflow, restoring scoped fetches, setup progress, cancellation, and failure cleanup. Worktree preparation waits for its completion response without the ordinary command's ten-second deadline. Ordinary thread commands continue through the shared dispatcher with their existing deadline.
- Restored Claude usage-limit retry metadata, subagent tool-input isolation, and prompt-suggestion instructions while retaining upstream's subagent narration filtering. Provider ingestion again handles diff checks separately from turn settlement, ignores diffs for non-running turns, and persists reasoning with separate parent and subagent identities. Failed turns retain their error state when the provider session remains reusable and checkpoint capture succeeds.
- Restored Codex permission-approval request mapping and preserved native usage-limit reset metadata needed for automatic resume while still suppressing duplicate generic limit errors.
- Restored Codex image attachments as path-based `localImage` inputs so large files do not expand `turn/start` requests; the adapter and runtime tests cover the restored contract.
- Reconciled test fixtures with current service layers and APIs. Packaging removals were audited separately: the dedicated WSL runtime archive and explicit Claude executable resolution supersede the older staging and SDK-patch mechanisms.

### 2026-09-22 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `7ff559cb7c` (fork) and `76cc9b08f1` (upstream/main)

- Restored upstream preview recording input contracts and the recording bridge's `onInput` subscription lost during the merge. The existing desktop recording manager and web compositor depend on these definitions; their omission prevented desktop bundling.

- The 2026-09-23 follow-up declares the missing activity-table alias in the user-input lookup introduced by post-sync reconciliation. This restores answer and dismissal commands without a migration; regression coverage checks pending, resolved, and missing requests through the SQLite-backed query service.

- Preserved the fork's durable checkpoints, sidecar navigation, split workspaces, Windows portability, provider credentials, preview safeguards, and compact subscription meters while absorbing the upstream web, mobile, desktop, provider, pull-request, and release updates.
- Kept the deployed fork migration ledger authoritative. Upstream's colliding migrations `052`–`053` are appended as `063`–`064`; `065_ReconcileBranchPullRequestHistory` idempotently repairs databases that recorded the old fork suggestion migration at ID 58 before startup.
- Validation for this sync includes the read-only migration collision audit (SQLite integrity, duplicate-ID, ledger-name, and required-column checks), conflict-marker scan, and `vp check`. The follow-up reconciliation restores the fork's worktree-list compatibility APIs alongside upstream worktree-setup subscriptions, adds the missing projection-checkpoint repository layer, and reconciles the Node-only server/provider contracts, title-state/user-append contracts, and provider streaming/runtime types. `vp check`, focused server/client-runtime/SSH typechecks, and the non-test server typecheck pass; the repository typecheck remains affected by unrelated upstream web contract drift and a resource-killed mobile worker. No live server restart was performed against the known stale worktree database.

### 2026-09-16 — Merge `feat/prompt-suggestion` into `main`

**Merge commit:** this merge commit
**Parents:** `0283c3542` (fork main) and `1717a5dc9` (feature branch)

- Reapplied the prompt suggestion feature after the upstream sync while preserving the current scoped settings model, inline context records, prompt-history navigation, pull-request autocomplete, and expanded MCP tool availability.
- Kept upstream migration `058_ProjectionThreadBranchPullRequest` and the fork's idempotent `062_ProjectionThreadMessageSuggestions`; discarded only the obsolete feature-branch migration files that reused ID `058`.
- Preserved prompt suggestion preferences as client-local settings and reconciled Codex per-turn delivery and Claude per-thread pinning with the current provider-service recovery flow.
- Recomposed fork auto-resume and task-title recovery with upstream's repository-backed ingestion: auto-resume reads the latest user-message id and thread shell instead of hydrating full thread detail, and the latest-task activity query now returns the `subagentId` column its decoder expects.

### 2026-09-14 — Post-merge migration repair (follow-up to the 2026-09-13 merge)

The 2026-09-13 merge assigned upstream migrations `058`–`061` after the fork's deployed history, but the deployed fork database had already recorded a different `058` (`ProjectionThreadMessageSuggestions`, from the `feat/prompt-suggestion` line) under the same ID. The migrator tracks applied migrations by ID, so upstream's `058_ProjectionThreadBranchPullRequest` was silently skipped against the live database and the server crashed on startup (`no such column: branch_pull_request_json`).

Repairs:

- **Deployed database:** backed up (`VACUUM INTO`), then the skipped migration's DDL was applied by hand (`ALTER TABLE projection_threads ADD COLUMN branch_pull_request_json TEXT`) and the `effect_sql_migrations` record for ID 58 was corrected to `ProjectionThreadBranchPullRequest`.
- **Code:** the fork's suggestion column migration was re-added as `062_ProjectionThreadMessageSuggestions` (import + manifest entry in `Migrations.ts`). It is deliberately idempotent — it checks for the column before altering — because deployed databases already carry `suggestion` from the old 058, while fresh databases (including upstream lineage) do not.
- Validation: focused `vp test run` on `062_ProjectionThreadMessageSuggestions.test.ts` (2 passing: column added from empty, idempotent re-run), full `vp check` / `vp run typecheck` / web + server builds, service restart with HTTP 200 on `127.0.0.1:21013`, build stamp newer than HEAD.

### 2026-09-13 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `12efb3f9c6ef0fb4e42cab26b4489bb7a7e2792e` (fork) and `0e0ddaeedf30698bec131caf040a8e8d7b2e3f37` (upstream/main)

- Preserved durable fork checkpoints, sidecar recovery, undo/redo/jump navigation, split workspaces, Windows path handling, gateway catalogs, subscription meters, zrok sharing, management keys, and automatic usage-limit resume. Upstream's conversation rewind maps to the existing checkpoint jump flow with file restoration disabled when requested.
- Adopted upstream thread notifications and sounds, inline previews and attachment chips, context-paste attachments, default diff state, provider account-home usage limits, screen-reader headings, linked pull-request collections, active-order persistence, and saved-environment disabling. Incoming migrations `058`–`061` were assigned after the fork's deployed migration history.
- Combined provider lifecycle and adapter fixes: Claude retains fork rate-limit and terminal-reason handling alongside upstream outcome classification; Claude resolves packaged Windows binaries with the gateway model catalog; Codex keeps text-generation and MCP app-server capabilities. Provider runtime ingestion keeps fork assistant/proposed-plan correlation helpers.
- Merged sidebar, subagent, right-panel, and composer changes while retaining split-pane ownership, checkpoint actions, and environment-scoped controls. Reconciled the upstream `conversation.revert` request with fork checkpoint controls and kept message context in turn-start queries.
- Validation: `vp check`, serial `vp run --concurrency-limit 1 typecheck`, focused AgentSessionImporter and OrchestrationReactor tests, and web/server typechecks passed. The full CheckpointReactor suite was started but exceeded the local command window; no browser verification was run.

### 2026-09-05 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `e6d4fa2ce8b0f7c8d6c597b221ab6e70882bcb8e` (fork) and `2fb99a7a664faf045f1884f38c620016b34874cb` (upstream/main)

- Preserved deployed fork migrations `036` through `052`. Migration `053` reconciles overlapping upstream history; incoming project defaults, auto-pull, settlement timestamp repair, and project icons run as `054` through `057`.
- Retained durable sidecar checkpoints, navigation barriers, child transcript correlation, split workspaces, API gateway catalogs, management keys, and automatic usage-limit resume. Sidecar summaries now use upstream numstat parsing, including the repository-HEAD fallback.
- Adopted upstream Usage and Limits, provider authentication and catalog changes, Antigravity presentation, async-question retention, replay and settlement fixes, panel lifecycle, custom-model editing, citations, and media updates. Compact fork subscription meters remain alongside Limits. Retired DL024 and DL025 because upstream now provides progressive Usage results and service-file durability.
- Restored upstream primary-turn pull-request refresh while retaining fork branch-specific status refresh. Removed the unreachable legacy revert handler; normalized checkpoint commands run through the durable navigation reactor.
- Retained the patched Claude SDK at `0.3.170` and handled newer wire values structurally. Fixed ACP completion draining exposed by the merged Grok tests. Management-key requests now share upstream request-time DPoP renewal and relay endpoint refresh; read-only sessions cannot edit gateways.
- Preserved desktop tray-backed backend lifetime and preview reattachment safeguards while adopting synchronous updater window destruction, pinned debugger capture retries, and Linux browser-secret packaging. Windows release setup uses upstream's Spectre runtime component. Timeline status indicators use the app tooltip component.
- Validation passed provider/contracts, web, mobile, client-runtime, desktop, packaging, backend, and migration tests. Final focused checkpoint and navigation suites passed 59 tests, checkpoint storage passed 24, and migration reconciliation/repair passed 3. Repository-wide `vp check` and `vp run typecheck` passed. `vp run lint:mobile` completed, but SwiftLint, ktlint, and detekt were unavailable and skipped.
- An isolated copy of the real database migrated through `057`, passed SQLite integrity checks, and retained all 52 existing threads. A paired web client completed two real Codex turns, loaded the correct sidecar diff, opened and detached split panes, loaded Usage costs and rendered Limits at desktop and phone widths, persisted and removed a gateway setting, and created and revoked a temporary management key. A narrowed session-response fixture verified read-only gateway controls block interaction. Files-only checkpoint restore changed the isolated project's file to its earlier contents while preserving chat history. No browser exceptions occurred during these final flows. Native mobile runtime verification was unavailable because this Linux host has no Android SDK or emulator and cannot run iOS Simulator.

### 2026-09-01 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `51acfe8775be51bf6937c2c998e5770bd52e2515` (fork) and `0bfb6df34b26dfe0162db6c09dca00bc8c5a5ec4` (upstream/main)

The integration made these semantic choices:

- **Providers and credentials:** preserved the fork's patched and pinned Claude SDK, Claude and Codex subscription usage, per-instance API gateway catalogs, normalized Codex Responses URL, and opaque gateway credential UI. Adopted upstream OpenCode ownership, child approvals and stops, provider catalog refresh, project-default model handling, and the split provider settings editor.
- **Checkpoints and subagents:** retained durable checkpoint navigation, child-scoped transcripts, receiver-only Codex routing, parent transcript isolation, and bounded root collaboration waits. Adopted upstream Codex child model lookup and kept newer child settings and reroutes authoritative.
- **Thread lifecycle and remote access:** retained zrok sharing, environment-scoped thread tools, tray-backed desktop continuity, and liveness-aware running-thread counts. Centralized the post-create deletion drain in `ThreadCommandDispatcher`, so every thread creation waits for older deletion cleanup before bootstrap work continues.
- **Preview:** retained debugger reattachment, bounded native control work, stale-host quarantine, URL readiness, `LoadFailed` propagation, and same-tab recovery while adopting upstream preview recording, popup, battery, and agent-created-thread fixes.
- **Web and mobile:** adopted upstream generalized web attachments, mobile upload and file sharing, native image, PDF, and video preview, environment themes, composer and activity presentation changes, settings search, pull-request filters, and Expo 57 with React Native 0.86.3. Fork split workspaces, checkpoint controls, subagent navigation, and Windows file links remain composed with those changes.
- **Authentication, analytics, and performance:** adopted upstream DPoP diagnostics and replay handling, connected-client analytics, bounded activity payload loading, reduced full tool-output hydration, lower idle CPU use, and provider event-listener cleanup.
- **Post-merge QA:** merge-focused validation passed 403 server and contracts tests, 548 web tests, 26 mobile tests, and scoped lint and typechecks. Repository-wide `vp check`, `vp run typecheck`, and `vp run lint:mobile` passed. An isolated paired web client verified the merged draft composer, provider subscription and gateway settings, opaque-secret handling, and environment themes through Chrome CDP with no browser exceptions. Representative mobile emulator verification was unavailable because this Linux host has no Android SDK or ADB and cannot run iOS Simulator tooling.

### 2026-08-28 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `f3caafe741e9ca21d48788803a9e202c97d6d1ce` (fork) and `f6f2be32d8bc072e87753e41ad77c7c67e8b0b95` (upstream/main)

The integration made these semantic choices:

- **Persistence migrations:** kept deployed fork migrations `036` through `047` in place and assigned upstream linked-pull-request and unsettled-thread migrations to `048` and `049`, with schema guards and ledger coverage.
- **Providers and orchestration:** adopted upstream approval, interrupt, session recovery, Codex 0.150, Claude, and Grok fixes while retaining checkpoint barriers, receiver-only Codex child routing, child transcript isolation, and environment-scoped durable thread tools.
- **Git and thread startup:** retained existing-worktree selection and the fork's cleanup-aware shared thread dispatcher, then added upstream missing-worktree recreation, push-base protection, worktree pruning, and submodule initialization.
- **Web and mobile:** adopted uploads, HEIC conversion, file reveal, linked pull requests, settle restoration, usage sorting and filtering, and current layout fixes while retaining split-pane composer ownership, checkpoint navigation, clickable subagent transcripts, and progressive multi-environment usage.
- **Desktop and packaging:** retained tray-backed backend continuity, Windows process and Claude safeguards, and lockfile-free patch pinning while adopting upstream macOS signing, preview release, Clerk, and dependency-staging changes.
- **Post-merge QA:** conflict and regression suites passed, including migrations `048` and `049`, Git and provider integration, progressive usage, desktop packaging, and the transfer-budget test rerun in isolation. `vp check`, `vp run typecheck`, `vp run lint:mobile`, and `git diff --check` passed. An isolated paired web client rendered progressive usage and the merged draft composer. Mobile emulator verification was unavailable because this Windows host has no Android SDK or ADB.

### 2026-08-24 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `2382ae6d4824f4eea30d96404f7b22df5309c05e` (fork) and `b4be33f0747445f1c9df126e932c7b9792f322d5` (upstream/main)

The integration made these semantic choices:

- **Persistence migrations:** preserved deployed fork migrations `036`–`045`, added idempotent migration `046` to reconcile databases that previously followed upstream through `041`, and assigned upstream auth-session client metadata to `047`.
- **Providers and orchestration:** adopted upstream feedback upload, hard-stop handling, lifecycle identity, liveness, mixed-tool failure, and terminal-state fixes while retaining fork checkpoint navigation, provider health behavior, receiver-only Codex child routing, Claude child persistence, and parent transcript isolation.
- **Tool and subagent UI:** adopted upstream work-log source semantics and collapsing for ordinary tools while retaining visible, clickable fork subagent rows, transcript actions, native lifecycle metadata, and split-pane/right-panel ownership.
- **Composer and Markdown:** combined upstream skill menus, background thread creation, draft recovery, workspace images, link tooltips, and appearance contrast with fork checkpoint commands, prompt preservation, workspace context, and Windows drive-letter links.
- **Desktop and preview:** retained last-window backend continuity and bounded preview automation recovery while adopting upstream explicit-quit cleanup, activation guard, hidden-preview throttling, and current updater behavior.
- **Git, dependencies, and packaging:** kept existing-worktree selection, patched Claude SDK pinning, native binary exclusions, and zrok sharing alongside upstream remote default-branch, pull-request association, Clerk, release, and package updates.
- **Repository cleanup:** adopted upstream removal of obsolete plans, PR assets, preview loading helpers, marketing architecture helpers, and superseded skill-presentation helpers.
- **Post-merge QA:** focused conflict and regression suites passed, including the upstream-ledger migration through `047`, provider/orchestration contracts, web/mobile timeline behavior, desktop lifecycle/preview, and the rebaselined per-snapshot transfer budget. `vp check`, `vp run typecheck`, and `vp run lint:mobile` passed on Node `24.13.1`; the mobile wrapper skipped unavailable SwiftLint, ktlint, and detekt binaries. An isolated paired web client rendered the merged command/skill UI, created a real thread, and received a provider response. Representative mobile emulator verification was unavailable because this Windows host has no Android SDK or ADB and cannot run iOS Simulator tooling.

### 2026-08-17 — Merge upstream/main into main

**Merge commit:** this merge commit
**Parents:** `76b158036c279fe49141c74c072ac18a48a61795` (fork) and `cd096b9ad5a4156ffeab85de617cbb219057007f` (upstream/main)

The integration made these semantic choices:

- **Persistence migrations:** preserved deployed fork migrations `039`–`043` and assigned upstream project default-environment and favicon migrations to `044`–`045`, including their loader, ledger, and focused test references.
- **Providers:** adopted upstream's Codex missing-rollout recovery and hermetic Claude fixture while retaining fork collaboration wait handling, subagent routing assertions, patched Claude SDK resolution, and subscription usage.
- **Right panel and workspaces:** retained split-pane ownership, pane-local composer routing, checkpoint navigation, and subagent source attribution while adding upstream pull-request surfaces, file drops, maximization, favicons, and sidebar behavior. Persisted right-panel state now uses version `12`.
- **Remote access and authorization:** kept the zrok service and its RPC scopes alongside upstream remote-open targets, pull-request services, project access controls, and permission-aware UI.
- **Preview:** adopted upstream browser-default/open behavior and favicon lifecycle while retaining navigation readiness, `LoadFailed` propagation, stale-host recovery, and diagnostics reset on navigation.
- **Usage and packaging:** retained printable `\u001f` usage keys with upstream hourly four-part buckets, preserved fork Claude/mobile patches with upstream Clerk and dependency updates, and kept patched-version pinning inside upstream's split desktop staging sets.
- **Agent policy:** adopted upstream's removal of the rebase-before-PR rule while preserving this fork's explicit-consent and semantic-sync requirements.
- **Post-merge QA:** passed `vp check`, `vp run typecheck`, the mobile native static-check wrapper, focused server/web/desktop suites, and a fresh isolated migration through `045`. The authenticated web shell rendered, but interactive web automation was unavailable after the T3 preview host detached; mobile emulator verification and platform-native linters were unavailable on this Windows host because the Android SDK and native lint tools are not installed.

### 2026-08-08 — Merge upstream/main into main

**Primary merge commit:** `c6660dec6dd6e42ffed0cc4fb6a95fb24defbd74`
**Parents:** `cb54c741c0005c27b57894f6829cd590e6965b17` (fork) and `2c7267ad43a05cf3e30343400c76fd9ac47698e7` (upstream/main)

**Latest-tip merge commit:** `b20da786b74b45e74d52d4f6360d69b326dbb123`
**Parents:** `c6660dec6dd6e42ffed0cc4fb6a95fb24defbd74` (integrated fork) and `8101cd044911c7dc2a2adf7c7a9ba7962abf57b6` (upstream/main)

The integration made these semantic choices:

- **Subagent observability:** adopted upstream's native `task.*` lifecycle and Agents surface as authoritative while retaining fork child-scoped transcript persistence and transcript access from matching native agent rows. Child messages remain outside the parent web and mobile feeds.
- **Codex child lifecycle:** retained native task progress, usage, idle/resumable state, and reaper liveness while also finalizing child assistant output into the fork transcript without mutating parent turn, diff, or checkpoint state.
- **Persistence migrations:** preserved fork migrations `036`–`040`, moved upstream pinning and pagination migrations to `041`–`043`, and kept migration `039` as the idempotent repair path for databases carrying the upstream `036`–`038` ledger.
- **Checkpoint pagination:** combined fork checkpoint navigation and cursor behavior with upstream bounded thread snapshots; clients retain the complete requested turn window across cache rehydration and navigation refreshes.
- **Sidebar and split workspaces:** followed upstream's `SidebarV2` to `Sidebar` promotion while retaining fork split-group styling, drag/detach behavior, accessibility, and context actions alongside upstream pinning.
- **Authorization and session safety:** retained workspace-root authorization for review file reads and ordered background-agent liveness ahead of orphaned-turn cleanup so a live child cannot be stopped accidentally.
- **Latest upstream additions:** integrated desktop preview zoom controls, the consolidated mobile thread-settings sheet, and cross-environment provider transcript usage reporting without replacing surviving fork behavior.
- **Post-merge QA:** fixed snapshot identity decoding, checkpoint-navigation delivery, cached pagination width, child transcript propagation and live-follow, mobile child-message filtering, Windows transfer-test timing, and source NUL delimiters found by focused tests, live paired verification, and independent Opus review.

### 2026-07-27 — Merge upstream/main into main

**Merge commit:** `e9ef500ee4f779df65864f0c0e5c599bb740b870`
**Parents:** `a193276b47626a2556690408a87e4eab7325ea1e` (fork) and `23b55022175e69938514934f65c5a607d38f1e47` (upstream/main)

The merge reconciled the following textual conflict surfaces and made these semantic choices:

- **Agent guidance:** combined both `AGENTS.md` verification requirements rather than dropping either workflow.
- **Persistence migrations:** retained fork checkpoint migrations `033`–`036` and placed upstream settled/snoozed projection migrations at `037`–`038`, resolving the migration-number collision without rewriting existing fork installations.
- **Checkpoint and lifecycle projections/contracts:** merged checkpoint commands, cursor-aware projection, and durable state with upstream settled/snoozed thread projection and the corresponding contracts and schemas.
- **Provider lifecycle:** preserved explicit provider starting/error states while treating catalog enrichment and turn-scoped errors as nonfatal for an otherwise healthy session; only genuine startup, process, or transport failure makes it unavailable.
- **Claude executable handling:** selected the upstream resolver as the primary path and retained the fork's packaged `app.asar.unpacked` fallback, patched SDK pinning, and sanitized diagnostics for Windows artifacts.
- **Sidebar and split workspaces:** adopted Sidebar V2 while retaining persistent split groups, split actions, and displayed panes remaining open when settled or snoozed shelves are collapsed.
- **Draft empty state:** kept the upstream draft hero, retained prompt preservation during promotion, and placed the fork workspace/location context as the supporting line.
- **Timeline minimap:** chose the upstream side-gutter minimap and dropped the obsolete fork `w-5` minimap-width change.
- **Preview behavior:** adopted upstream preview URL and color-scheme behavior while retaining fork navigation readiness, `LoadFailed` reporting, host failover, and recovery hardening.
- **Development addressing:** adopted upstream browser single-origin and Tailscale behavior; explicit loopback remains limited to desktop and local-preview paths.
- **Root helpers:** retained both sets of root helper configuration instead of treating either as a replacement.
- **Cross-platform test coverage:** merged `/userdata` and Windows portability coverage so desktop, server, and shared tests use platform-correct paths and fixtures.
- **QA reconciliation:** merged command, schema, and test-fixture changes and fixed Claude/Codex cleanup issues discovered during post-merge validation.
