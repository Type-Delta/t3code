// @effect-diagnostics nodeBuiltinImport:off - process-local leases resolve native paths without a service environment.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * - `exclusive` excludes holders of the same NodePath.
 * - `checkout` excludes holders of any path inside or above it (file restore).
 * - `shared` excludes only `checkout` holders (project-root turn start).
 * - `terminal` blocks overlapping `exclusive` work until startup finishes (terminal open).
 */
export type WorkspaceLeaseMode = "exclusive" | "checkout" | "shared" | "terminal";

interface Holder {
  readonly cwds: ReadonlyArray<string>;
  readonly mode: WorkspaceLeaseMode;
  readonly released: Deferred.Deferred<void>;
}

const holders = new Set<Holder>();

const canonicalPath = (cwd: string): string => {
  const resolved = NodePath.resolve(cwd);
  let ancestor = resolved;
  for (;;) {
    try {
      return NodePath.join(
        NodeFS.realpathSync.native(ancestor),
        NodePath.relative(ancestor, resolved),
      );
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        (cause.code !== "ENOENT" && cause.code !== "ENOTDIR")
      )
        throw cause;
      const parent = NodePath.dirname(ancestor);
      if (parent === ancestor) throw cause;
      ancestor = parent;
    }
  }
};
const inside = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return (
    relative === "" ||
    (!NodePath.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`))
  );
};
const overlaps = (left: string, right: string) => inside(left, right) || inside(right, left);

const leaseConflicts = (left: Omit<Holder, "released">, right: Omit<Holder, "released">) =>
  left.cwds.some((leftCwd) =>
    right.cwds.some((rightCwd) =>
      left.mode === "checkout" ||
      right.mode === "checkout" ||
      (left.mode === "exclusive" && right.mode === "terminal") ||
      (left.mode === "terminal" && right.mode === "exclusive")
        ? overlaps(leftCwd, rightCwd)
        : left.mode === "exclusive" && right.mode === "exclusive" && leftCwd === rightCwd,
    ),
  );

/** Several paths are taken together, so one holder never waits on itself. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string | ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
  mode: WorkspaceLeaseMode = "exclusive",
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) => {
    const request = { cwds: (typeof cwd === "string" ? [cwd] : cwd).map(canonicalPath), mode };
    const acquire: Effect.Effect<Holder> = Effect.suspend(() => {
      for (const holder of holders) {
        if (leaseConflicts(holder, request))
          return restore(Deferred.await(holder.released)).pipe(Effect.andThen(acquire));
      }
      const holder: Holder = { ...request, released: Deferred.makeUnsafe<void>() };
      holders.add(holder);
      return Effect.succeed(holder);
    });
    return Effect.flatMap(acquire, (holder) =>
      restore(effect).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            holders.delete(holder);
            return Deferred.succeed(holder.released, undefined);
          }),
        ),
      ),
    );
  });

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    cwd: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(cwd, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(cwd);
            }),
          ),
        );
    });
};

const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();

// Git mutations exclude each other, but hold the folder shared so a long commit
// or push does not keep terminals from opening there. The workspace lease also
// blocks a checkpoint restore that overlaps this checkout.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  checkoutLease(cwd, EXCLUSIVE, withWorkspaceLease(cwd, effect, "shared"));

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  terminalLease(cwd, EXCLUSIVE, withWorkspaceLease(cwd, effect, "terminal"));
