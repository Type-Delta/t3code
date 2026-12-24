import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";

import {
  withGitActionLease,
  withTurnStartLease,
  withWorkspaceLease,
  type WorkspaceLeaseMode,
} from "./workspaceLease.ts";

it.effect("publishing keeps the checkout alive while allowing turns to start", () =>
  Effect.gen(function* () {
    const cwd = "/publishing-worktree";
    const release = yield* Deferred.make<void>();
    const cleaned = yield* Deferred.make<void>();
    const publish = yield* withGitActionLease(cwd, (local) =>
      local(Effect.void).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    const cleanup = yield* withWorkspaceLease(cwd, Deferred.succeed(cleaned, undefined)).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* withTurnStartLease(cwd, Effect.void);
    assert.isFalse(yield* Deferred.isDone(cleaned));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(publish);
    yield* Fiber.join(cleanup);
    assert.isTrue(yield* Deferred.isDone(cleaned));
  }),
);

it.effect.each<{
  readonly held: readonly [string | ReadonlyArray<string>, WorkspaceLeaseMode];
  readonly requested: readonly [string, WorkspaceLeaseMode];
  readonly waits: boolean;
}>([
  { held: ["/repo", "exclusive"], requested: ["/repo", "exclusive"], waits: true },
  { held: ["/repo", "exclusive"], requested: ["/repo/nested", "exclusive"], waits: false },
  { held: ["/repo", "shared"], requested: ["/repo", "shared"], waits: false },
  { held: ["/repo", "shared"], requested: ["/repo", "exclusive"], waits: false },
  { held: ["/repo", "checkout"], requested: ["/repo/nested", "shared"], waits: true },
  { held: ["/repo/nested", "exclusive"], requested: ["/repo", "checkout"], waits: true },
  { held: ["/home", "shared"], requested: ["/home/repo", "checkout"], waits: true },
  { held: ["/repo", "checkout"], requested: ["/repo-sibling", "exclusive"], waits: false },
  {
    held: [["/real/repo", "/alias/repo"], "checkout"],
    requested: ["/alias/repo", "exclusive"],
    waits: true,
  },
])("lease $requested waits for $held: $waits", ({ held, requested, waits }) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const entered = yield* Deferred.make<void>();
    const holder = yield* withWorkspaceLease(held[0], Deferred.await(release), held[1]).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const request = yield* withWorkspaceLease(
      requested[0],
      Deferred.succeed(entered, undefined),
      requested[1],
    ).pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal(yield* Deferred.isDone(entered), !waits);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(request);
    assert.isTrue(yield* Deferred.isDone(entered));
  }),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a link to a removed checkout shares the checkout's lease",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lease-link-" });
      yield* fs.symlink(`${root}/removed`, `${root}/alias`);
      const release = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const holder = yield* withWorkspaceLease(`${root}/removed`, Deferred.await(release)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const request = yield* withWorkspaceLease(
        `${root}/alias`,
        Deferred.succeed(entered, undefined),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.isFalse(yield* Deferred.isDone(entered));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(request);
    }).pipe(Effect.provide(NodeServices.layer)),
);
