import type { createClerkBridge } from "@clerk/electron";
import { storage } from "@clerk/electron/storage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

export type ClerkTokenStorage = NonNullable<Parameters<typeof createClerkBridge>[0]["storage"]>;

const CLERK_TOKENS_FILE = "clerk-tokens.json";
const ENCRYPTED_PREFIX = "enc:";
const RAW_PREFIX = "raw:";
const TOKEN_FILE_MODE = 0o600;

const encodeTokenStore = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export type FallbackStorageFactory = (options: { readonly path: string }) => ClerkTokenStorage;

export class DesktopClerkTokenStorage extends Context.Service<
  DesktopClerkTokenStorage,
  {
    readonly create: (tokenDirectory: string) => ClerkTokenStorage;
  }
>()("@t3tools/desktop/app/DesktopClerkTokenStorage") {}

const parseTokenStore = (raw: string): Record<string, string> => {
  const entries: Record<string, string> = Object.create(null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return entries;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return entries;
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      entries[key] = value;
    }
  }
  return entries;
};

/** @public */
export const make = Effect.fn("DesktopClerkTokenStorage.make")(function* (
  fallbackStorage: FallbackStorageFactory = storage,
) {
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileLock = yield* Semaphore.make(1);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const create = (tokenDirectory: string): ClerkTokenStorage => {
    if (platform !== "darwin") {
      return fallbackStorage({ path: tokenDirectory });
    }

    const storePath = path.join(tokenDirectory, CLERK_TOKENS_FILE);
    const memoryFallback = new Map<string, string>();
    const mutationVersions = new Map<string, number>();
    let tempCounter = 0;
    let warned = false;

    const beginMutation = (key: string): number => {
      const version = (mutationVersions.get(key) ?? 0) + 1;
      mutationVersions.set(key, version);
      return version;
    };

    const isCurrentMutation = (key: string, version: number): boolean =>
      (mutationVersions.get(key) ?? 0) === version;

    const warnOnce = (message: string) => {
      if (warned) return Effect.void;
      warned = true;
      return Effect.logWarning(message);
    };

    const readStore = fileSystem.readFileString(storePath, "utf-8").pipe(
      Effect.map(parseTokenStore),
      Effect.orElseSucceed((): Record<string, string> => Object.create(null)),
    );

    const writeStore = Effect.fn("DesktopClerkTokenStorage.writeStore")(function* (
      entries: Record<string, string>,
    ) {
      yield* fileSystem.makeDirectory(tokenDirectory, { recursive: true });
      tempCounter += 1;
      const tempPath = `${storePath}.${process.pid}.${tempCounter}.tmp`;
      const encoded = yield* encodeTokenStore(entries);
      yield* fileSystem
        .writeFileString(tempPath, `${encoded}\n`, {
          mode: TOKEN_FILE_MODE,
        })
        .pipe(
          Effect.andThen(fileSystem.chmod(tempPath, TOKEN_FILE_MODE)),
          Effect.andThen(fileSystem.rename(tempPath, storePath)),
          Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        );
    });

    return {
      async getItem(key: string): Promise<string | null> {
        const fallback = memoryFallback.get(key);
        if (fallback !== undefined) return fallback;

        const mutationVersion = mutationVersions.get(key) ?? 0;
        const stored = await runPromise(
          fileLock.withPermits(1)(readStore.pipe(Effect.map((entries) => entries[key]))),
        );
        if (!stored) return null;
        if (stored.startsWith(RAW_PREFIX)) return stored.slice(RAW_PREFIX.length);
        if (stored.startsWith(ENCRYPTED_PREFIX)) {
          const payload = stored.slice(ENCRYPTED_PREFIX.length);
          return await runPromise(
            safeStorage
              .decryptString(Buffer.from(payload, "base64"))
              .pipe(Effect.orElseSucceed(() => null)),
          );
        }

        await runPromise(
          fileLock
            .withPermits(1)(
              Effect.gen(function* () {
                if (!isCurrentMutation(key, mutationVersion)) return;
                const entries = yield* readStore;
                if (!Object.hasOwn(entries, key)) return;
                delete entries[key];
                yield* writeStore(entries);
              }),
            )
            .pipe(Effect.ignore),
        );
        return null;
      },

      async setItem(key: string, value: string): Promise<void> {
        const mutationVersion = beginMutation(key);
        const encrypted = await runPromise(
          safeStorage.encryptString(value).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("base64")),
            Effect.orElseSucceed(() => null),
          ),
        );
        if (!isCurrentMutation(key, mutationVersion)) return;
        if (encrypted === null) {
          memoryFallback.set(key, value);
          await runPromise(
            warnOnce(
              "Clerk token encryption is unavailable; keeping tokens in memory until the app exits.",
            ),
          );
          return;
        }

        await runPromise(
          fileLock.withPermits(1)(
            Effect.gen(function* () {
              if (!isCurrentMutation(key, mutationVersion)) return;
              const entries = yield* readStore;
              entries[key] = `${ENCRYPTED_PREFIX}${encrypted}`;
              yield* writeStore(entries).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (isCurrentMutation(key, mutationVersion)) {
                      memoryFallback.delete(key);
                    }
                  }),
                ),
                Effect.catch(() =>
                  Effect.gen(function* () {
                    if (!isCurrentMutation(key, mutationVersion)) return;
                    memoryFallback.set(key, value);
                    yield* warnOnce(
                      "Clerk failed to persist an encrypted token; keeping it in memory until the app exits.",
                    );
                  }),
                ),
              );
            }),
          ),
        );
      },

      async removeItem(key: string): Promise<void> {
        const mutationVersion = beginMutation(key);
        memoryFallback.delete(key);
        await runPromise(
          fileLock
            .withPermits(1)(
              Effect.gen(function* () {
                if (!isCurrentMutation(key, mutationVersion)) return;
                const entries = yield* readStore;
                if (!Object.hasOwn(entries, key)) return;
                delete entries[key];
                yield* writeStore(entries);
              }),
            )
            .pipe(Effect.ignore),
        );
      },
    };
  };

  return DesktopClerkTokenStorage.of({ create });
});

export const layer = Layer.effect(DesktopClerkTokenStorage, make());
