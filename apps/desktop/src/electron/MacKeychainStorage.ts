import * as NodeBuffer from "node:buffer";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const MASTER_KEY_BYTES = 16;
const HELPER_NAME = "t3-mac-keychain-helper";

export const MacKeychainStorageFailure = Schema.Literals(["missing", "unavailable", "malformed"]);
export type MacKeychainStorageFailure = typeof MacKeychainStorageFailure.Type;

export class MacKeychainStorageError extends Schema.TaggedError<MacKeychainStorageError>()(
  "MacKeychainStorageError",
  {
    reason: MacKeychainStorageFailure,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not read the macOS keychain safe-storage key: ${this.reason}.`;
  }
}

export interface MacKeychainHelperPaths {
  readonly source: string;
  readonly stable: string;
}

export interface MacKeychainItem {
  readonly service: string;
  readonly account: string;
}

const resolveMacKeychainHelperPaths = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): MacKeychainHelperPaths => {
  const source = environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "mac-keychain-helper", HELPER_NAME)
    : environment.path.join(
        environment.rootDir,
        "native",
        "macos-keychain",
        "build",
        environment.processArch,
        HELPER_NAME,
      );
  return {
    source,
    stable: environment.path.join(
      environment.appDataDirectory,
      "mac-keychain-helper",
      environment.processArch,
      HELPER_NAME,
    ),
  };
};

export const resolveMacKeychainItems = (
  environment: Pick<DesktopEnvironment.DesktopEnvironment["Service"], "branding">,
): readonly MacKeychainItem[] => {
  const currentName = `${environment.branding.baseName} ${environment.branding.stageLabel}`;
  return [
    { service: `${currentName} Safe Storage`, account: currentName },
    { service: "T3 Code Safe Storage", account: "T3 Code" },
    { service: "T3 Code Safe Storage", account: "T3 Code Key" },
    { service: "T3 Code (Beta) Safe Storage", account: "T3 Code (Beta)" },
    { service: "T3 Code (Nightly) Safe Storage", account: "T3 Code (Nightly)" },
    // Electron packaged with productName "t3code" wrote this item before DL076.
    { service: "t3code Safe Storage", account: "t3code Key" },
  ].filter(
    (item, index, items) =>
      items.findIndex(
        (candidate) => candidate.service === item.service && candidate.account === item.account,
      ) === index,
  );
};

export class MacKeychainStorage extends Context.Service<
  MacKeychainStorage,
  {
    readonly readMasterPassword: Effect.Effect<string, MacKeychainStorageError>;
    readonly createMasterPassword: Effect.Effect<string, MacKeychainStorageError>;
  }
>()("@t3tools/desktop/electron/MacKeychainStorage") {}

const isMacKeychainStorageError = Schema.is(MacKeychainStorageError);

const decodeMasterPassword = (stdout: string): string => {
  const outer = stdout.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(outer) || outer.length % 4 !== 0) {
    throw new MacKeychainStorageError({ reason: "malformed" });
  }
  const inner = NodeBuffer.Buffer.from(outer, "base64").toString("ascii");
  if (!/^[A-Za-z0-9+/]{22}==?$/.test(inner) || inner.length !== 24) {
    throw new MacKeychainStorageError({ reason: "malformed" });
  }
  const value = NodeBuffer.Buffer.from(inner, "base64");
  if (value.byteLength !== MASTER_KEY_BYTES) {
    throw new MacKeychainStorageError({ reason: "malformed" });
  }
  return inner;
};

const makeRun = Effect.fn("MacKeychainStorage.runHelper")(function* (
  helper: string,
  operation: "read" | "create",
  item: MacKeychainItem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  hostEnvironment: NodeJS.ProcessEnv,
): Effect.fn.Return<string, MacKeychainStorageError, Scope.Scope> {
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(helper, [operation, item.service, item.account], {
        stdin: "ignore",
        env: hostEnvironment,
      }),
    )
    .pipe(
      Effect.mapError((cause) => new MacKeychainStorageError({ reason: "unavailable", cause })),
    );
  const [stdout, , exitCode] = yield* Effect.all(
    [
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.runDrain),
      handle.exitCode,
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError((cause) => new MacKeychainStorageError({ reason: "unavailable", cause })));
  const code = Number(exitCode);
  if (code === 2) return yield* new MacKeychainStorageError({ reason: "missing" });
  if (code === 3) return yield* new MacKeychainStorageError({ reason: "unavailable" });
  if (code !== 0 && code !== 4)
    return yield* new MacKeychainStorageError({ reason: "unavailable" });
  if (code === 4) return yield* new MacKeychainStorageError({ reason: "malformed" });
  return yield* Effect.try({
    try: () => decodeMasterPassword(stdout),
    catch: (cause) =>
      isMacKeychainStorageError(cause)
        ? cause
        : new MacKeychainStorageError({ reason: "malformed", cause }),
  });
});

export const layer = Layer.effect(
  MacKeychainStorage,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const paths = resolveMacKeychainHelperPaths(environment);
    const items = resolveMacKeychainItems(environment);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnvironment = yield* HostProcess.Environment;

    const helper = yield* Effect.cached(
      Effect.gen(function* () {
        if (environment.platform !== "darwin")
          return yield* new MacKeychainStorageError({ reason: "unavailable" });
        if (yield* fileSystem.exists(paths.stable)) return paths.stable;
        if (!(yield* fileSystem.exists(paths.source))) {
          return yield* new MacKeychainStorageError({ reason: "unavailable" });
        }
        yield* fileSystem.makeDirectory(environment.path.dirname(paths.stable), {
          recursive: true,
        });
        if (!(yield* fileSystem.exists(paths.stable))) {
          yield* fileSystem.copyFile(paths.source, paths.stable);
          yield* fileSystem.chmod(paths.stable, 0o755);
        }
        return paths.stable;
      }).pipe(
        Effect.mapError((cause) =>
          isMacKeychainStorageError(cause)
            ? cause
            : new MacKeychainStorageError({ reason: "unavailable", cause }),
        ),
      ),
    );

    const run = (operation: "read" | "create", item: MacKeychainItem) =>
      Effect.scoped(
        Effect.gen(function* () {
          const helperPath = yield* helper;
          return yield* makeRun(helperPath, operation, item, spawner, hostEnvironment);
        }),
      );

    const readMasterPassword = Effect.fn("MacKeychainStorage.readMasterPassword")(function* () {
      for (const item of items) {
        const result = yield* run("read", item).pipe(Effect.result);
        if (result._tag === "Success") return result.success;
        if (result.failure.reason !== "missing") return yield* result.failure;
      }
      return yield* new MacKeychainStorageError({ reason: "missing" });
    });

    return MacKeychainStorage.of({
      readMasterPassword: readMasterPassword(),
      createMasterPassword: run("create", items[0]!),
    });
  }),
);
