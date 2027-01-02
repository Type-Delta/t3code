// oxlint-disable effecttsgo/node-builtin-import -- process-local leases resolve native paths without a service environment.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * - `exclusive` excludes holders of the same NodePath.
 * - `checkout` excludes holders of any path inside or above it (file restore).
 * - `shared` excludes only `checkout` holders (project-root turn start).
 * - `git` and `terminal` protect the checkout directory against overlapping exclusive work.
 */
export type WorkspaceLeaseMode = "exclusive" | "checkout" | "shared" | "git" | "terminal";

interface Holder {
  readonly cwds: ReadonlyArray<string>;
  readonly mode: WorkspaceLeaseMode;
  readonly released: Deferred.Deferred<void>;
}

const holders = new Set<Holder>();

/** Resolves links on the nearest existing ancestor, so a removed checkout keeps one key. */
const resolveWorkspacePath = (cwd: string): string => {
  let candidate = cwd;
  const missing: Array<string> = [];
  for (let links = 0; links <= 40;) {
    try {
      const ancestor = NodeFS.realpathSync.native(candidate);
      // After missing/.. the next component may be a link. Resolve it before any later "..".
      const up = missing.indexOf("..");
      const rest = up < 0 ? [] : missing.splice(up + 1);
      const resolved = NodePath.resolve(ancestor, ...missing);
      if (rest.length === 0) return resolved;
      candidate = [resolved, ...rest].join(NodePath.sep);
      missing.length = 0;
      continue;
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        (cause.code !== "ENOENT" && cause.code !== "ENOTDIR")
      )
        throw cause;
    }
    const linkPath = candidate.replace(NodePath.sep === "/" ? /\/+$/ : /[/\\]+$/, "");
    const parent = NodePath.dirname(linkPath);
    if (!linkPath || parent === linkPath) break;
    let target: string | undefined;
    try {
      target = NodeFS.readlinkSync(linkPath);
    } catch {
      target = undefined;
    }
    if (target === undefined) {
      missing.unshift(NodePath.basename(linkPath));
      candidate = parent;
    } else {
      links += 1;
      // The filesystem follows links before interpreting any ".." components.
      candidate = NodePath.isAbsolute(target) ? target : `${parent}${NodePath.sep}${target}`;
    }
  }
  return NodePath.resolve(cwd);
};
const canonicalPath = (cwd: string, isWindows: boolean) => {
  const resolved = resolveWorkspacePath(cwd);
  return isWindows ? resolved.toLowerCase() : resolved;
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
    right.cwds.some((rightCwd) => {
      if (left.mode === "checkout" || right.mode === "checkout") return overlaps(leftCwd, rightCwd);
      if (left.mode === "exclusive" && right.mode === "exclusive")
        return NodePath.relative(leftCwd, rightCwd) === "";
      if (
        (left.mode === "exclusive" && right.mode !== "shared") ||
        (right.mode === "exclusive" && left.mode !== "shared")
      )
        return overlaps(leftCwd, rightCwd);
      return false;
    }),
  );

/** Several paths are taken together, so one holder never waits on itself. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string | ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
  mode: WorkspaceLeaseMode = "exclusive",
): Effect.Effect<A, E, R> =>
  Effect.flatMap(HostProcess.isWindows, (isWindows) =>
    Effect.uninterruptibleMask((restore) => {
      const request = {
        cwds: (typeof cwd === "string" ? [cwd] : cwd).map((path) => canonicalPath(path, isWindows)),
        mode,
      };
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
    }),
  );

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;
/** One key for every spelling of a workspace path, whether or not the folder exists. */
export const workspaceKey = (cwd: string) =>
  Effect.map(HostProcess.isWindows, (isWindows) => canonicalPath(cwd, isWindows));

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    cwd: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(HostProcess.isWindows, (isWindows) => {
      const key = canonicalPath(cwd, isWindows);
      const lease = leases.get(key) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(key, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(key);
            }),
          ),
        );
    });
};

const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

// Aliases can name the same non-reentrant lease, and projects can list checkouts in opposite orders.
export const withTurnStartLeases = <A, E, R>(
  roots: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(HostProcess.isWindows, (isWindows) => {
    const keys = [...new Set(roots.map((root) => canonicalPath(root, isWindows)))].sort();
    return withWorkspaceLease(
      keys,
      keys.reduceRight((next, key) => turnStartLease(key, EXCLUSIVE, next), effect),
      "shared",
    );
  });

export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withTurnStartLeases([cwd], effect);

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Publishing can overlap a turn start until it needs to change the checkout.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withWorkspaceLease(
    cwd,
    checkoutLease(
      cwd,
      EXCLUSIVE,
      run((effect) => turnStartLease(cwd, 1, effect)),
    ),
    "git",
  );

export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withWorkspaceLease(cwd, turnStartLease(cwd, 1, checkoutLease(cwd, EXCLUSIVE, effect)), "git");

export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withWorkspaceLease(
    cwd,
    turnStartLease(cwd, 1, terminalLease(cwd, EXCLUSIVE, effect)),
    "terminal",
  );
