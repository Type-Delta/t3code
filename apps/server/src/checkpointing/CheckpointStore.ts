import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import {
  VcsProcessExitError,
  VcsUnsupportedOperationError,
  type VcsError,
} from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import { CheckpointSnapshotUnavailableError, type CheckpointStoreError } from "./Errors.ts";
import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type {
  VcsCaptureCheckpointInput,
  VcsCheckpointOps,
  VcsCheckpointRange,
  VcsPreparedRestore,
  VcsPrepareRestoreInput,
} from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as SidecarCheckpointRepository from "./SidecarCheckpointRepository.ts";

export type CaptureCheckpointInput = VcsCaptureCheckpointInput;

export interface CaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
  readonly excludePaths?: ReadonlyArray<string>;
  readonly previousCheckpointRef?: CheckpointRef;
}

export interface AllocateCheckpointRefInput {
  readonly cwd: string;
  readonly snapshotId: string;
}

export interface CaptureCheckpointMetadata {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly repositoryKey: string;
  readonly worktreeKey: string;
}

export interface RestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Checkpoint ref just captured from the workspace under the same lock, for diff-based restore. */
  readonly currentCheckpointRef?: CheckpointRef;
  /** Read-only workspace probe collected under the same lock by `prepareRestore`. */
  readonly prepared?: VcsPreparedRestore;
}

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** Limits the diff to these exact paths. An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** False never downloads evicted file versions; see `SidecarDiffInput.allowNetwork`. */
  readonly allowNetwork?: boolean;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface ListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

    /** Allocate an opaque repository/worktree-bound sidecar locator. */
    readonly allocateCheckpointRef: (
      input: AllocateCheckpointRefInput,
    ) => Effect.Effect<CheckpointRef, CheckpointStoreError>;

    readonly prepareProjectCheckpoint: (
      cwd: string,
    ) => Effect.Effect<void, never, ProjectStore.ProjectStoreV2>;

    /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
    readonly captureCheckpoint: (
      input: CaptureCheckpointInput,
    ) => Effect.Effect<VcsCheckpointRange | null, CheckpointStoreError>;

    /**
     * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
     * Null otherwise, and for a Git LFS checkout, whose HEAD can hold pointers. A few index reads,
     * where a capture stages the whole worktree.
     */
    readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, CheckpointStoreError>;

    /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
    readonly captureHeadCheckpoint: (
      input: CaptureHeadCheckpointInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    /** Capture a sidecar and return verified object/ownership metadata. */
    readonly captureCheckpointWithMetadata: (
      input: CaptureCheckpointInput,
    ) => Effect.Effect<CaptureCheckpointMetadata, CheckpointStoreError>;

    readonly hasCheckpointRef: (
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly listCheckpointRefs: VcsCheckpointOps["listCheckpointRefs"];

    readonly markCheckpointScope: VcsCheckpointOps["markCheckpointScope"];

    readonly copyCheckpointRef: VcsCheckpointOps["copyCheckpointRef"];

    readonly copyCheckpointRefIfUnchanged: VcsCheckpointOps["copyCheckpointRefIfUnchanged"];

    readonly prepareRestore: (
      input: VcsPrepareRestoreInput,
    ) => Effect.Effect<VcsPreparedRestore | undefined>;

    readonly isIndexLocked: (cwd: string) => Effect.Effect<boolean>;

    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    /**
     * Downloads what a restore would read, so it can fail before anything else
     * changes, and keeps it local until the scope closes.
     */
    readonly prepareRestoreCheckpoint: (
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<void, CheckpointStoreError, Scope.Scope>;

    readonly saveIndex: VcsCheckpointOps["saveIndex"];
    readonly diffCheckpoints: (
      input: DiffCheckpointsInput,
    ) => Effect.Effect<string, CheckpointStoreError>;

    /** Null means HEAD is unchanged or unrecorded; all changed paths then belong to the turn. */
    readonly listAuthoredPaths: (
      input: ListAuthoredPathsInput,
    ) => Effect.Effect<ReadonlySet<string> | null, CheckpointStoreError>;

    readonly deleteCheckpointRefs: (
      input: DeleteCheckpointRefsInput,
    ) => Effect.Effect<void, CheckpointStoreError>;
  }
>()("t3/checkpointing/CheckpointStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const sidecars = yield* SidecarCheckpointRepository.SidecarCheckpointRepository;

  const normalizeSidecarError = <A, E extends CheckpointStoreError, R>(
    cwd: string,
    effect: Effect.Effect<A, E | PlatformError.PlatformError, R>,
  ): Effect.Effect<A, E | VcsError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        error._tag === "PlatformError"
          ? new VcsProcessExitError({
              operation: "CheckpointStore.sidecar",
              command: "git",
              cwd,
              exitCode: 1,
              detail: "Sidecar checkpoint filesystem operation failed.",
            })
          : error,
      ),
    );

  // Upstream warms the project's in-repo capture index here; new boundaries always use the
  // sidecar's private index, so preparing would only write into the project's `.git`.
  const prepareProjectCheckpoint: CheckpointStore["Service"]["prepareProjectCheckpoint"] = () =>
    Effect.void;

  const resolveCheckpoints = Effect.fn("CheckpointStore.resolveCheckpoints")(function* (
    cwd: string,
  ) {
    const handle = yield* vcsRegistry.resolve({ cwd });
    return handle.driver.checkpoints satisfies VcsCheckpointOps;
  });

  const isGitRepository: CheckpointStore["Service"]["isGitRepository"] = Effect.fn(
    "CheckpointStore.isGitRepository",
  )(function* (cwd) {
    return (
      (yield* vcsRegistry.detect({ cwd, requestedKind: "git", failUnreadable: true })) !== null
    );
  });

  const allocateCheckpointRef: CheckpointStore["Service"]["allocateCheckpointRef"] = Effect.fn(
    "CheckpointStore.allocateCheckpointRef",
  )(function* (input) {
    return yield* normalizeSidecarError(input.cwd, sidecars.allocate(input));
  });

  const captureCheckpoint: CheckpointStore["Service"]["captureCheckpoint"] = Effect.fn(
    "captureCheckpoint",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
      yield* normalizeSidecarError(input.cwd, sidecars.capture(input));
      return null;
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureCheckpoint(input);
  });

  const captureCheckpointWithMetadata: CheckpointStore["Service"]["captureCheckpointWithMetadata"] =
    Effect.fn("captureCheckpointWithMetadata")(function* (input) {
      if (!SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
        return yield* new VcsUnsupportedOperationError({
          operation: "CheckpointStore.captureCheckpointWithMetadata",
          kind: "git",
          detail: "Capture metadata is available only for sidecar checkpoints.",
        });
      }
      return yield* normalizeSidecarError(input.cwd, sidecars.captureWithMetadata(input));
    });
  const resolveCleanHead: CheckpointStore["Service"]["resolveCleanHead"] = Effect.fn(
    "CheckpointStore.resolveCleanHead",
  )(function* (cwd) {
    const checkpoints = yield* resolveCheckpoints(cwd);
    const head = yield* checkpoints.resolveCleanHead(cwd);
    return head !== null && (yield* sidecars.usesLfs(cwd)) ? null : head;
  });

  const captureHeadCheckpoint: CheckpointStore["Service"]["captureHeadCheckpoint"] = Effect.fn(
    "CheckpointStore.captureHeadCheckpoint",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
      return yield* normalizeSidecarError(input.cwd, sidecars.capture(input));
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureHeadCheckpoint(input);
  });

  const hasCheckpointRef: CheckpointStore["Service"]["hasCheckpointRef"] = Effect.fn(
    "hasCheckpointRef",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
      return yield* normalizeSidecarError(input.cwd, sidecars.has(input));
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.hasCheckpointRef(input);
  });

  const markCheckpointScope: CheckpointStore["Service"]["markCheckpointScope"] = Effect.fn(
    "CheckpointStore.markCheckpointScope",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(input.markRef)) {
      return yield* normalizeSidecarError(
        input.cwd,
        sidecars.mark({ cwd: input.cwd, checkpointRef: input.markRef }),
      );
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.markCheckpointScope(input);
  });

  const copyCheckpointRef: CheckpointStore["Service"]["copyCheckpointRef"] = Effect.fn(
    "CheckpointStore.copyCheckpointRef",
  )(function* (input) {
    const fromSidecar = SidecarCheckpointRepository.isSidecarCheckpointRef(input.fromCheckpointRef);
    const toSidecar = SidecarCheckpointRepository.isSidecarCheckpointRef(input.toCheckpointRef);
    if (fromSidecar && toSidecar) {
      return yield* normalizeSidecarError(input.cwd, sidecars.copy(input));
    }
    // A snapshot never moves between the sidecar and the project repository.
    if (fromSidecar || toSidecar) return false;
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.copyCheckpointRef(input);
  });

  const copyCheckpointRefIfUnchanged: CheckpointStore["Service"]["copyCheckpointRefIfUnchanged"] =
    Effect.fn("CheckpointStore.copyCheckpointRefIfUnchanged")(function* (input) {
      if (
        SidecarCheckpointRepository.isSidecarCheckpointRef(input.fromCheckpointRef) ||
        SidecarCheckpointRepository.isSidecarCheckpointRef(input.toCheckpointRef)
      ) {
        return false;
      }
      const checkpoints = yield* resolveCheckpoints(input.cwd);
      return yield* checkpoints.copyCheckpointRefIfUnchanged(input);
    });

  const prepareRestore: CheckpointStore["Service"]["prepareRestore"] = Effect.fn(
    "CheckpointStore.prepareRestore",
  )(
    function* (input) {
      const checkpoints = yield* resolveCheckpoints(input.cwd);
      return checkpoints.prepareRestore === undefined
        ? undefined
        : yield* checkpoints.prepareRestore(input);
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  const isIndexLocked: CheckpointStore["Service"]["isIndexLocked"] = Effect.fn(
    "CheckpointStore.isIndexLocked",
  )(
    function* (cwd) {
      const checkpoints = yield* resolveCheckpoints(cwd);
      return checkpoints.isIndexLocked === undefined
        ? false
        : yield* checkpoints.isIndexLocked(cwd);
    },
    Effect.orElseSucceed(() => false),
  );

  const restoreCheckpoint: CheckpointStore["Service"]["restoreCheckpoint"] = Effect.fn(
    "restoreCheckpoint",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
      if (yield* isIndexLocked(input.cwd)) {
        return yield* new VcsProcessExitError({
          operation: "CheckpointStore.restoreCheckpoint",
          command: "git",
          cwd: input.cwd,
          exitCode: 128,
          detail: GIT_INDEX_LOCKED_DETAIL,
        });
      }
      return yield* normalizeSidecarError(input.cwd, sidecars.restore(input));
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const prepareRestoreCheckpoint: CheckpointStore["Service"]["prepareRestoreCheckpoint"] =
    Effect.fn("prepareRestoreCheckpoint")(function* (input) {
      if (!SidecarCheckpointRepository.isSidecarCheckpointRef(input.checkpointRef)) {
        const checkpoints = yield* resolveCheckpoints(input.cwd);
        if (!(yield* checkpoints.hasCheckpointRef(input))) {
          return yield* new CheckpointSnapshotUnavailableError();
        }
        return;
      }
      return yield* normalizeSidecarError(input.cwd, sidecars.prepareRestore(input));
    });

  const saveIndex: CheckpointStore["Service"]["saveIndex"] = Effect.fn("CheckpointStore.saveIndex")(
    function* (cwd) {
      const checkpoints = yield* resolveCheckpoints(cwd);
      return yield* checkpoints.saveIndex(cwd);
    },
    Effect.orElseSucceed(() => Effect.void),
  );
  const diffCheckpoints: CheckpointStore["Service"]["diffCheckpoints"] = Effect.fn(
    "diffCheckpoints",
  )(function* (input) {
    const fromSidecar = SidecarCheckpointRepository.isSidecarCheckpointRef(input.fromCheckpointRef);
    const toSidecar = SidecarCheckpointRepository.isSidecarCheckpointRef(input.toCheckpointRef);
    if (fromSidecar || toSidecar) {
      return yield* normalizeSidecarError(input.cwd, sidecars.diff(input));
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.diffCheckpoints(input);
  });

  const listAuthoredPaths: CheckpointStore["Service"]["listAuthoredPaths"] = Effect.fn(
    "listAuthoredPaths",
  )(function* (input) {
    if (
      SidecarCheckpointRepository.isSidecarCheckpointRef(input.fromCheckpointRef) ||
      SidecarCheckpointRepository.isSidecarCheckpointRef(input.toCheckpointRef)
    ) {
      return yield* normalizeSidecarError(input.cwd, sidecars.authoredPaths(input));
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.listAuthoredPaths(input);
  });

  const listCheckpointRefs: CheckpointStore["Service"]["listCheckpointRefs"] = Effect.fn(
    "listCheckpointRefs",
  )(function* (input) {
    if (SidecarCheckpointRepository.isSidecarCheckpointRef(CheckpointRef.make(input.prefix))) {
      return yield* normalizeSidecarError(
        input.cwd,
        sidecars.list({ ...input, prefix: CheckpointRef.make(input.prefix) }),
      );
    }
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.listCheckpointRefs(input);
  });

  const deleteCheckpointRefs: CheckpointStore["Service"]["deleteCheckpointRefs"] = Effect.fn(
    "deleteCheckpointRefs",
  )(function* (input) {
    const sidecarRefs = input.checkpointRefs.filter((checkpointRef) =>
      SidecarCheckpointRepository.isSidecarCheckpointRef(checkpointRef),
    );
    const legacyRefs = input.checkpointRefs.filter(
      (checkpointRef) => !SidecarCheckpointRepository.isSidecarCheckpointRef(checkpointRef),
    );
    if (sidecarRefs.length > 0) {
      yield* normalizeSidecarError(
        input.cwd,
        sidecars.delete({ cwd: input.cwd, checkpointRefs: sidecarRefs }),
      );
    }
    if (legacyRefs.length === 0) return;
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.deleteCheckpointRefs({ ...input, checkpointRefs: legacyRefs });
  });

  return CheckpointStore.of({
    isGitRepository,
    allocateCheckpointRef,
    prepareProjectCheckpoint,
    captureCheckpoint,
    captureCheckpointWithMetadata,
    resolveCleanHead,
    captureHeadCheckpoint,
    hasCheckpointRef,
    listCheckpointRefs,
    markCheckpointScope,
    copyCheckpointRef,
    copyCheckpointRefIfUnchanged,
    prepareRestore,
    isIndexLocked,
    restoreCheckpoint,
    prepareRestoreCheckpoint,
    saveIndex,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
  });
});

// Exposes its sidecar so storage cleanup shares the same repository locks.
export const layer = Layer.effect(CheckpointStore, make).pipe(
  Layer.provideMerge(SidecarCheckpointRepository.layer),
);
