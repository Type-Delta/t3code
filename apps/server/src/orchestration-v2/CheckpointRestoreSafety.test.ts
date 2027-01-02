import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  RunId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  makeCheckpoint,
  makeCheckpointScope,
  makeRollbackAdapter,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { assessCheckpointRestore } from "./CheckpointRestoreSafety.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2, type ProjectionCheckpointRollbackContext } from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { TurnItemPositionStoreV2 } from "./TurnItemPositionStore.ts";
import { CheckpointSnapshotUnavailableError } from "../checkpointing/Errors.ts";

const layerVcs = VcsDriverRegistry.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
import * as TaskFolders from "../workspace/TaskFolders.ts";

// No project in these tests tracks a repository, so no thread works in a task folder.
const layerNoTaskFolders = Layer.mock(TaskFolders.TaskFolders)({
  plan: () => Effect.succeed(null),
  find: () => Effect.succeed(null),
});

it.effect.each([
  "nested",
  "ancestor",
  "provider",
  "sibling",
  "shared-provider",
  "conversation",
] as const)("preserves overlapping workspace files, owner=%s", (owner) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-" });
    const cwd = path.join(parent, "worktree");
    const nested = path.join(cwd, "nested");
    const sibling = path.join(parent, "worktree2");
    yield* fs.makeDirectory(nested, { recursive: true });
    yield* fs.makeDirectory(sibling);
    yield* (yield* VcsProcess.VcsProcess).run({
      operation: "test.init",
      command: "git",
      args: ["init", "--quiet"],
      cwd: owner === "ancestor" ? parent : cwd,
    });
    yield* (yield* VcsProcess.VcsProcess).run({
      operation: "test.init",
      command: "git",
      args: ["init", "--quiet"],
      cwd: sibling,
    });
    if (owner === "nested")
      yield* (yield* VcsProcess.VcsProcess).run({
        operation: "test.init",
        command: "git",
        args: ["init", "--quiet"],
        cwd: nested,
      });
    const otherFile = path.join(nested, "other-thread.txt");
    yield* fs.writeFileString(otherFile, "other thread's uncommitted work");
    const threadId = ThreadId.make("restore-current");
    const otherId = ThreadId.make("restore-other");
    const projectId = ProjectId.make("restore-project");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    const calls: string[] = [];
    const providerThread = {
      id: providerThreadId,
      providerSessionId,
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "restore-native-thread" },
    };
    const otherThread = {
      id: otherId,
      projectId,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: otherId },
      worktreePath:
        owner === "ancestor" || owner === "conversation"
          ? parent
          : owner === "nested"
            ? nested
            : sibling,
    };
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath: cwd,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId, model: "test" },
        deletedAt: null,
      },
      providerThread,
      providerSession: undefined,
      providerTurns: [],
      rootNodes: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      checkpoint: {
        id: checkpointId,
        scopeId,
        status: "ready",
        runId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
      },
      scope: { id: scopeId, cwd },
      runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
    } as unknown as ProjectionCheckpointRollbackContext;
    const layerTest = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerVcs,
          Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic-worktrees" } as never),
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          Layer.mock(GitWorkflowService.GitWorkflowService)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
          }),
          Layer.mock(ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection.thread),
            getCheckpointRollbackContext: () => Effect.succeed(projection),
            getThreadRecords: () => Effect.succeed({ contextHandoffs: [] } as never),
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: [otherThread] as never,
                archivedThreads: [],
              }),
            getCheckpointContext: () =>
              Effect.succeed({
                runs: [],
                checkpoints: [],
                checkpointScopes: [],
              }),
            getThreadProviderContext: () =>
              Effect.succeed({
                thread: otherThread as never,
                providerThreads: [],
                providerSessions:
                  owner === "provider" || owner === "shared-provider"
                    ? ([
                        {
                          cwd: owner === "shared-provider" ? cwd : nested,
                          status: "running",
                          capabilities: {
                            sessions: {
                              supportsMultipleProviderThreadsPerSession:
                                owner === "shared-provider",
                            },
                          },
                        },
                      ] as never)
                    : [],
              }),
          }),
          Layer.mock(CheckpointServiceV2)({
            prepareRestore: () => Effect.void,
            validateRestore: () => Effect.void,
            repositoryScopesIfReadable: () => Effect.succeed([]),
            restore: () =>
              Effect.gen(function* () {
                calls.push("files");
                yield* fs.remove(otherFile).pipe(Effect.orDie);
              }),
          }),
          Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
          Layer.mock(TurnItemPositionStoreV2)({ persisted: () => {} }),
          Layer.mock(ProviderSessionManagerV2)({
            open: () =>
              Effect.succeed({
                rollbackThread: () =>
                  Effect.sync(() => {
                    calls.push("provider");
                    return { providerThread };
                  }),
              } as never),
          }),
          Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
      Effect.provide(layerTest),
    );
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);
    if (rejected) {
      const error = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.flip);
      assert.equal(error.reason, "shared-workspace");
      assert.deepEqual(calls, []);
      assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
    } else {
      yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
      assert.deepEqual(calls, restoreFiles ? ["provider", "files"] : ["provider"]);
      assert.equal(yield* fs.exists(otherFile), !restoreFiles);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(layerVcs, Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
);

interface Scene {
  readonly parent: string;
  readonly repo: string;
  readonly nested: string;
  readonly sibling: string;
  readonly removed: string;
}

interface Case {
  readonly name: string;
  readonly restoring?: "worktree" | "project-root" | "removed-worktree";
  readonly other?: {
    readonly worktreePath: (scene: Scene) => string | null;
    readonly projectRoot?: (scene: Scene) => string;
    readonly hidden?: "subagent" | "sideChat";
    readonly state?: "settled" | "archived";
    readonly running?: boolean;
    readonly background?: boolean;
    readonly nativeBackground?: boolean;
    readonly session?: {
      readonly cwd: (scene: Scene) => string;
      readonly status: "ready" | "running";
      readonly multiplexed?: boolean;
    };
    readonly qaOnly?: boolean;
    readonly scopes?: (scene: Scene) => ReadonlyArray<string>;
  };
  readonly nestedRepo?: boolean;
  readonly restoreSibling?: boolean;
  readonly undetected?: (scene: Scene) => string;
  readonly blocked?: RegExp;
  readonly notified?: boolean;
}

const settledHere = { worktreePath: (s: Scene) => s.repo, state: "settled" } as const;

it.effect.each<Case>([
  {
    name: "an active thread in the same checkout",
    other: { worktreePath: (s) => s.repo },
    blocked: /"Other work" is active/,
  },
  {
    name: "an active thread in a subdirectory",
    other: { worktreePath: (s) => s.nested },
    blocked: /is active/,
  },
  {
    name: "an active thread in a nested checkout",
    other: { worktreePath: (s) => s.nested },
    nestedRepo: true,
    blocked: /is active/,
  },
  {
    name: "an active thread in a missing subdirectory",
    other: { worktreePath: (s) => `${s.repo}/missing/deeper` },
    blocked: /is active/,
  },
  {
    name: "an active thread in an undetected folder inside the checkout",
    other: { worktreePath: (s) => s.nested },
    undetected: (s) => s.nested,
    blocked: /is active/,
  },
  {
    name: "an active thread in a plain parent folder",
    other: { worktreePath: () => null, projectRoot: (s) => s.parent },
  },
  { name: "an active thread in another checkout", other: { worktreePath: (s) => s.sibling } },
  {
    name: "an active thread in a task folder's other restored repository",
    restoreSibling: true,
    other: { worktreePath: (s) => s.sibling },
    blocked: /is active/,
  },
  {
    name: "a project-root restore beside an active thread",
    restoring: "project-root",
    other: { worktreePath: (s) => s.nested },
    blocked: /is active/,
  },
  { name: "a project-root restore alone", restoring: "project-root" },
  { name: "a recreated worktree", restoring: "removed-worktree" },
  {
    name: "an active thread sharing a removed worktree",
    restoring: "removed-worktree",
    other: { worktreePath: (s) => s.removed },
    blocked: /is active/,
  },
  {
    name: "a settled thread that changed files here",
    other: { ...settledHere, scopes: (s) => [s.nested] },
    notified: true,
  },
  {
    name: "an archived thread that changed files here",
    other: { ...settledHere, state: "archived", scopes: (s) => [s.repo] },
    notified: true,
  },
  {
    name: "a settled Q&A thread with a checkpoint scope",
    other: { ...settledHere, scopes: (s) => [s.repo], qaOnly: true },
  },
  {
    name: "a settled thread that changed no files here",
    other: { ...settledHere, scopes: (s) => [s.sibling] },
  },
  {
    name: "a settled thread with an idle open session",
    other: { ...settledHere, session: { cwd: (s) => s.repo, status: "ready" } },
  },
  {
    name: "a settled thread running a turn",
    other: { ...settledHere, session: { cwd: (s) => s.repo, status: "running" } },
    blocked: /"Other work" is still running/,
  },
  {
    name: "a settled thread whose multiplexed session runs its turn",
    other: {
      ...settledHere,
      running: true,
      session: { cwd: (s) => s.sibling, status: "running", multiplexed: true },
    },
    blocked: /is still running/,
  },
  {
    name: "a settled thread running elsewhere",
    other: { ...settledHere, worktreePath: (s) => s.sibling, running: true },
  },
  {
    name: "an archived thread with background work",
    other: { ...settledHere, state: "archived", background: true },
    blocked: /is still running/,
  },
  {
    name: "an idle subagent",
    other: { worktreePath: (s) => s.repo, hidden: "subagent", scopes: (s) => [s.repo] },
  },
  {
    name: "a native child with an unprojected command",
    other: { worktreePath: (s) => s.repo, hidden: "subagent", nativeBackground: true },
    blocked: /a subagent of "Parent work" is still running/,
  },
  {
    name: "a running subagent",
    other: { worktreePath: (s) => s.repo, hidden: "subagent", running: true },
    blocked: /a subagent of "Parent work" is still running/,
  },
  {
    name: "an idle side chat on a shared running session",
    other: {
      worktreePath: (s) => s.repo,
      hidden: "sideChat",
      session: { cwd: (s) => s.repo, status: "running", multiplexed: true },
    },
  },
  {
    name: "a running side chat",
    other: {
      worktreePath: (s) => s.repo,
      hidden: "sideChat",
      session: { cwd: (s) => s.repo, status: "running" },
    },
    blocked: /a side chat of "Parent work" is still running/,
  },
])(
  "checks file restore against $name",
  ({
    restoring = "worktree",
    other,
    nestedRepo,
    restoreSibling,
    undetected,
    blocked,
    notified = false,
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const parent = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-git-" }),
      );
      const scene: Scene = {
        parent,
        repo: path.join(parent, "repo"),
        nested: path.join(parent, "repo", "nested"),
        sibling: path.join(parent, "sibling"),
        removed: path.join(parent, "removed"),
      };
      yield* fileSystem.makeDirectory(scene.nested, { recursive: true });
      yield* fileSystem.makeDirectory(scene.sibling);
      for (const cwd of [scene.repo, scene.sibling, ...(nestedRepo ? [scene.nested] : [])]) {
        yield* vcsProcess.run({
          operation: "test.init",
          command: "git",
          args: ["init", "--quiet"],
          cwd,
        });
      }
      const restoringPath = restoring === "removed-worktree" ? scene.removed : scene.repo;
      const parentId = ThreadId.make("restore-parent");
      const otherId = ThreadId.make("restore-other");
      const otherThread =
        other === undefined
          ? undefined
          : {
              id: otherId,
              projectId: ProjectId.make("other-project"),
              title: "Other work",
              worktreePath: other.worktreePath(scene),
              lineage: {
                parentThreadId: other.hidden === undefined ? null : parentId,
                relationshipToParent: other.hidden === "subagent" ? "subagent" : null,
                rootThreadId: parentId,
                ...(other.hidden === "sideChat" ? { sideChat: true } : {}),
              },
              deletedAt: null,
              settledAt: other.state === undefined ? null : "2026-01-01",
              archivedAt: other.state === "archived" ? "2026-01-01" : null,
              activeRunId: other.running ? "run" : null,
              creationSource: other.nativeBackground ? "provider" : "user",
              pendingBackgroundTasks: other.background ? [{}] : [],
            };
      const result = yield* assessCheckpointRestore(
        {
          id: ThreadId.make("restore-current"),
          projectId: ProjectId.make("restore-project"),
          worktreePath: restoring === "project-root" ? null : restoringPath,
        },
        { cwd: restoringPath },
        {
          fileSystem,
          path,
          ...(restoreSibling ? { repositoryPaths: [scene.sibling] } : {}),
          vcs: {
            ...registry,
            detect: (input) =>
              input.cwd === undetected?.(scene) ? Effect.succeed(null) : registry.detect(input),
          },
          projects: {
            get: (projectId: ProjectId) =>
              Effect.succeedSome({
                workspaceRoot:
                  projectId === "restore-project"
                    ? scene.repo
                    : (other?.projectRoot?.(scene) ?? scene.sibling),
              }),
          } as never,
          projections: {
            getThread: () => Effect.succeed({ title: "Parent work" }),
            getThreadRecords: (
              _id: ThreadId,
              _fields: unknown,
              options: { turnItemTypes: string[]; turnItemStatuses?: string[] },
            ) =>
              Effect.succeed({
                providerThreads: [],
                turnItems:
                  options.turnItemStatuses !== undefined
                    ? other?.nativeBackground
                      ? [{ type: "command_execution" }]
                      : []
                    : options.turnItemTypes.includes("file_change") && !other?.qaOnly
                      ? [{ type: "file_change" }]
                      : [],
              }),
            getShellSnapshot: () =>
              Effect.succeed({
                threads:
                  otherThread === undefined || other?.state === "archived" ? [] : [otherThread],
                archivedThreads: other?.state === "archived" ? [otherThread] : [],
              }),
            getCheckpointContext: () =>
              Effect.succeed({
                checkpointScopes: (other?.scopes?.(scene) ?? []).map((cwd) => ({ cwd })),
              }),
            getThreadProviderContext: () =>
              Effect.succeed({
                providerSessions:
                  other?.session === undefined
                    ? []
                    : [
                        {
                          cwd: other.session.cwd(scene),
                          status: other.session.status,
                          capabilities: {
                            sessions: {
                              supportsMultipleProviderThreadsPerSession:
                                other.session.multiplexed === true,
                            },
                          },
                        },
                      ],
              }),
          } as never,
        },
      );
      if (blocked === undefined) assert.isNull(result.blockedMessage);
      else assert.match(result.blockedMessage ?? "", blocked);
      assert.deepEqual(result.noticeThreadIds, notified ? [otherId] : []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(layerVcs, Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "completed native child", isolated: true },
  { name: "interrupted native child", isolated: true },
  { name: "native child with failed task", isolated: false },
  { name: "cancelled child", isolated: true },
  { name: "interrupted child with running file change", isolated: false },
  { name: "native child with running tool", isolated: false },
  { name: "native child with provider background task", isolated: false },
  { name: "native child with parent background task", isolated: false },
  { name: "native child with another provider parent task", isolated: true },
  { name: "native child grandchild with root background task", isolated: false },
  { name: "missing task record", isolated: true },
  { name: "task belongs to another child", isolated: true },
  { name: "completed child with pending task", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "completed grandchild", isolated: true },
  { name: "unrelated child", isolated: true },
  { name: "running child", isolated: false },
  { name: "held queue", isolated: false },
  { name: "failed child", isolated: true },
  { name: "cyclic ancestry", isolated: true },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-child-" });
    const vcs = yield* VcsDriverRegistry.VcsDriverRegistry;
    yield* (yield* VcsProcess.VcsProcess).run({
      operation: "test.init",
      command: "git",
      args: ["init", "--quiet"],
      cwd: worktreePath,
    });
    const parentId = ThreadId.make("restore-parent");
    const childId = ThreadId.make("restore-child");
    const ancestorId = ThreadId.make("restore-ancestor");
    const child = {
      id: childId,
      projectId: ProjectId.make("restore-project"),
      deletedAt: null,
      worktreePath,
      activeRunId: name === "running child" ? "child-run" : null,
      activityRunStatus: name === "held queue" ? "queued" : null,
      archivedAt: null,
      settledAt: null,
      latestRunId: name.includes("native child") ? null : "child-run",
      creationSource: name.includes("native child") ? "provider" : "user",
      forkedFrom: { type: "node", nodeId: "child-task" },
      status: name.includes("native child")
        ? "idle"
        : name === "running child"
          ? "running"
          : name === "failed child"
            ? "failed"
            : name === "interrupted child with running file change"
              ? "interrupted"
              : name === "cancelled child"
                ? "cancelled"
                : "completed",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      lineage: {
        parentThreadId:
          name === "completed grandchild" ||
          name === "native child grandchild with root background task" ||
          name === "grandchild through fork" ||
          name === "cyclic ancestry"
            ? ancestorId
            : name === "unrelated child"
              ? ThreadId.make("another-parent")
              : parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
    };
    const ancestor = {
      ...child,
      id: ancestorId,
      forkedFrom: { type: "node", nodeId: "ancestor-task" },
      lineage: {
        ...child.lineage,
        relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
        parentThreadId: name === "cyclic ancestry" ? childId : parentId,
      },
    };
    const children =
      name === "completed grandchild" ||
      name === "native child grandchild with root background task" ||
      name === "grandchild through fork" ||
      name === "cyclic ancestry"
        ? [child, ancestor]
        : [child];
    const projections = {
      getShellSnapshot: () =>
        Effect.succeed({
          threads: children,
          archivedThreads: [],
        }),
      getCheckpointContext: () =>
        Effect.succeed({
          checkpointScopes: [],
          runs: name === "held queue" ? [{ status: "queued" }] : [],
        }),
      getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
      getThreadRecords: (
        _threadId: unknown,
        _fields: readonly string[],
        filter: { subagentIds?: string[]; turnItemStatuses?: string[] } = {},
      ) =>
        Effect.succeed({
          providerThreads:
            _threadId === parentId &&
            (name.includes("parent") ||
              name === "native child grandchild with root background task") &&
            name.includes("native child")
              ? [
                  {
                    providerInstanceId:
                      name === "native child with another provider parent task"
                        ? "other-provider"
                        : "claude",
                    status: "idle",
                    pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
                  },
                ]
              : name === "native child with provider background task"
                ? [{ status: "idle", pendingBackgroundTasks: [{ taskId: "background" }] }]
                : [],
          turnItems:
            filter.turnItemStatuses === undefined
              ? []
              : name === "native child with running tool"
                ? [{ type: "command_execution", status: "running" }]
                : name === "interrupted child with running file change"
                  ? [{ type: "file_change", status: "running" }]
                  : [],
          subagents:
            name === "missing task record"
              ? []
              : [
                  {
                    id: filter.subagentIds?.[0],
                    providerInstanceId: "claude",
                    nativeTaskRef: { nativeId: "native-task" },
                    childThreadId:
                      name === "task belongs to another child"
                        ? "another-child"
                        : filter.subagentIds?.[0] === "ancestor-task"
                          ? ancestorId
                          : childId,
                    origin: name.includes("native child") ? "provider_native" : "app_owned",
                    status:
                      name === "completed child with pending task"
                        ? "running"
                        : name.startsWith("interrupted")
                          ? "interrupted"
                          : name === "cancelled child"
                            ? "cancelled"
                            : name === "native child with failed task"
                              ? "failed"
                              : "completed",
                  },
                ],
        }),
    };
    const result = yield* assessCheckpointRestore(
      { id: parentId, projectId: child.projectId, worktreePath },
      { cwd: worktreePath },
      {
        fileSystem,
        path,
        vcs,
        projections: {
          ...projections,
          getThread: () => Effect.succeed({ title: "Parent" }),
        } as never,
        projects: {} as never,
      },
    );
    assert.equal(result.blockedMessage === null, isolated);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerVcs, NodeServices.layer))),
);

it.effect(
  "keeps ignored files when a file rewind recreates a worktree that lost its checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
      );
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      // The removal that stopped partway took `.git`; the ignored file is still there.
      yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "SECRET=1\n");
      const threadId = ThreadId.make("restore-leftover");
      const projectId = ProjectId.make("restore-project");
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const providerThread = {
        id: providerThreadId,
        providerSessionId: ProviderSessionId.make("restore-session"),
        providerInstanceId: instanceId,
        nativeThreadRef: { nativeId: "restore-native-thread" },
      };
      const projection = {
        thread: {
          id: threadId,
          projectId,
          worktreePath,
          branch: "feature",
          activeProviderThreadId: providerThreadId,
          modelSelection: { instanceId, model: "test" },
          deletedAt: null,
        },
        providerThread,
        providerSession: undefined,
        providerTurns: [],
        rootNodes: [],
        targetAttempt: undefined,
        rolledBackAttemptIds: [],
        hasActiveRun: false,
        checkpoint: {
          id: checkpointId,
          scopeId,
          status: "ready",
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
        },
        scope: { id: scopeId, cwd: worktreePath },
        runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
      } as unknown as ProjectionCheckpointRollbackContext;
      const layerTest = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            layerVcs,
            Layer.mock(TurnItemPositionStoreV2)({ persisted: () => {} }),
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
            ServerSettings.layerTest(),
            ThreadCommandExecutor.layer,
            IdAllocator.layer,
            layerNoTaskFolders,
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              findSavedWorktreeHead: () => Effect.succeed(null),
              createWorktree: (input: { path: string }) =>
                fs
                  .makeDirectory(input.path, { recursive: true })
                  .pipe(
                    Effect.andThen(
                      fs.writeFileString(path.join(input.path, ".git"), "gitdir: x\n"),
                    ),
                    Effect.orDie,
                    Effect.as({} as never),
                  ),
            } as never),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
            }),
            Layer.mock(ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getCheckpointRollbackContext: () => Effect.succeed(projection),
              getThreadRecords: () => Effect.succeed({ contextHandoffs: [] } as never),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: [],
                  archivedThreads: [],
                }),
              getCheckpointContext: () =>
                Effect.succeed({ runs: [], checkpoints: [], checkpointScopes: [] }),
              getThreadProviderContext: () =>
                Effect.succeed({
                  thread: projection.thread as never,
                  providerThreads: [],
                  providerSessions: [],
                }),
            }),
            Layer.mock(CheckpointServiceV2)({
              repositoryScopesIfReadable: () => Effect.succeed([]),
              prepareRestore: () => Effect.void,
              validateRestore: () => Effect.void,
              // A real restore leaves ignored files alone.
              restore: () => Effect.void,
            }),
            Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
            Layer.mock(ProviderSessionManagerV2)({
              checkCompatible: () => Effect.void,
              open: () =>
                Effect.succeed({
                  rollbackThread: () => Effect.succeed({ providerThread }),
                } as never),
            }),
            Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
          ),
        ),
      );
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
        Effect.provide(layerTest),
      );
      yield* service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
      });
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
);

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const DRIVER = ProviderDriverKind.make("codex");

const initGitRepo = (cwd: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "CheckpointRestoreSafety.test.git", command: "git", cwd, args })
        .pipe(Effect.asVoid, Effect.orDie);
    yield* fs.makeDirectory(cwd, { recursive: true });
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(cwd, relativePath);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
    }
    yield* git("init", "-b", "main");
    yield* git("config", "core.autocrlf", "false");
    yield* git("config", "user.email", "restore-safety@test.local");
    yield* git("config", "user.name", "Restore Safety");
    yield* git("add", ".");
    yield* git("commit", "-m", "initial commit");
    return git;
  });

const makeRealGitRollbackLayer = (options: {
  readonly worktreesDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly onRollbackThread?: () => Effect.Effect<void>;
}) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const serverConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      worktreesDir: options.worktreesDir,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-restore-safety-" })),
    Layer.provide(NodeServices.layer),
  );
  const vcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const vcsLayer = Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(vcsProcessLayer));
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(NodeServices.layer),
  );
  const workflowLayer = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(vcsLayer),
    Layer.provide(gitDriverLayer),
    Layer.provide(NodeServices.layer),
  );
  const checkpointStoreLayer = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(vcsLayer),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
    Layer.provide(serverConfigLayer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(vcsProcessLayer),
  );
  const checkpointsLayer = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        checkpointStoreLayer,
        workspaceFoldersTestLayer(),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-restore-safety" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({
        instanceId: options.instanceId,
        driver: DRIVER,
        ...(options.onRollbackThread === undefined
          ? {}
          : { onRollbackThread: () => options.onRollbackThread!() }),
      }),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [options.instanceId]: { driver: DRIVER, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(NodeServices.layer));

  return Layer.mergeAll(
    NodeServices.layer,
    vcsProcessLayer,
    projectStoreLayer,
    runtimeLayer,
    checkpointsLayer,
    checkpointStoreLayer,
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          workflowLayer,
          TurnItemPositionStore.layer.pipe(Layer.provide(databaseLayer)),
          projectStoreLayer,
          runtimeLayer,
          checkpointsLayer,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

const seedRealGitRollbackThread = (input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly scopeId: CheckpointScopeId;
  readonly checkpointId: CheckpointId;
  readonly worktreePath: string;
  readonly branch: string | null;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const checkpointStore = yield* CheckpointStore.CheckpointStore;
    const modelSelection = { instanceId: input.instanceId, model: "test" };
    const nodeId = NodeId.make(`${input.prefix}-node-0`);
    const scope = makeCheckpointScope(input.threadId, input.scopeId, NOW, {
      nodeId,
      providerThreadId: input.providerThreadId,
      cwd: input.worktreePath,
    });
    const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: input.scopeId,
      ordinalWithinScope: 0,
    });
    yield* checkpointStore.captureCheckpoint({ cwd: scope.cwd, checkpointRef: baselineRef });
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:project:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: DateTime.formatIso(NOW),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Restore Project",
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(NOW),
        updatedAt: DateTime.formatIso(NOW),
      },
    });
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          `seed:${input.prefix}:thread`,
          makeThread(input.threadId, NOW, {
            projectId: input.projectId,
            providerInstanceId: input.instanceId,
            modelSelection,
            worktreePath: input.worktreePath,
            branch: input.branch,
            activeProviderThreadId: input.providerThreadId,
          }),
        ),
        providerThreadUpdatedEvent(
          `seed:${input.prefix}:provider-thread`,
          makeProviderThread(input.threadId, input.providerThreadId, NOW, {
            driver: DRIVER,
            providerInstanceId: input.instanceId,
            providerSessionId: input.providerSessionId,
            nativeThreadRef: {
              driver: DRIVER,
              nativeId: `${input.prefix}-native-thread`,
              strength: "weak",
            },
          }),
        ),
        checkpointScopeCreatedEvent(`seed:${input.prefix}:scope`, scope),
        checkpointCapturedEvent(
          `seed:${input.prefix}:checkpoint`,
          makeCheckpoint(input.threadId, input.scopeId, 0, NOW, {
            id: input.checkpointId,
            nodeId,
            ref: baselineRef,
          }),
        ),
        runEvent(
          `seed:${input.prefix}:run`,
          "run.created",
          makeRun(input.threadId, RunId.make("later-run"), NOW, {
            ordinal: 1,
            providerInstanceId: input.instanceId,
            modelSelection,
            providerThreadId: input.providerThreadId,
          }),
        ),
      ],
    });
  });

it.effect.each([
  { mode: "missing-ref", restoreFiles: true },
  { mode: "index-lock", restoreFiles: true },
  { mode: "conversation-only", restoreFiles: false },
] as const)(
  "validates restore preconditions before provider rollback, mode=$mode",
  ({ mode, restoreFiles }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: `t3-v2-restore-${mode}-` }),
      );
      const repoDir = path.join(parent, "repo");
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "worktree");
      const readme = path.join(worktreePath, "README.md");
      const threadId = ThreadId.make(`restore-${mode}`);
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      let providerRollbackCalls = 0;

      yield* Effect.gen(function* () {
        const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        yield* git("worktree", "add", "-b", "feature", worktreePath);
        yield* seedRealGitRollbackThread({
          prefix: mode,
          threadId,
          projectId: ProjectId.make("restore-project"),
          workspaceRoot: repoDir,
          instanceId,
          providerThreadId,
          providerSessionId: ProviderSessionId.make("restore-session"),
          scopeId,
          checkpointId,
          worktreePath,
          branch: "feature",
        });

        const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId,
          ordinalWithinScope: 0,
        });
        if (mode === "missing-ref" || mode === "conversation-only") {
          yield* git("update-ref", "-d", baselineRef);
        }
        let indexLockPath: string | undefined;
        if (mode === "index-lock" || mode === "conversation-only") {
          indexLockPath = path.join(repoDir, ".git", "worktrees", "worktree", "index.lock");
          yield* fs.writeFileString(indexLockPath, "locked");
        }
        yield* fs.writeFileString(readme, "dirty\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const input = { threadId, providerThreadId, checkpointId, scopeId, restoreFiles };
        if (!restoreFiles) {
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "dirty\n");
          return;
        }

        const error = yield* service.execute(input).pipe(Effect.flip);
        assert.equal(error.reason, "unexpected-failure");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(error),
          mode === "index-lock"
            ? VcsProcess.GIT_INDEX_LOCKED_DETAIL
            : new CheckpointSnapshotUnavailableError().message,
        );
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fs.readFileString(readme), "dirty\n");

        if (indexLockPath !== undefined) {
          yield* fs.remove(indexLockPath, { force: true });
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "start\n");
        }
      }).pipe(
        Effect.provide(
          makeRealGitRollbackLayer({
            worktreesDir,
            instanceId,
            onRollbackThread: () =>
              Effect.sync(() => {
                providerRollbackCalls += 1;
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
