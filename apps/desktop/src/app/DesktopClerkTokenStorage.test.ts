// oxlint-disable effecttsgo/node-builtin-import -- Temporary directory cleanup uses NodeFS around real FileSystem tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopClerkTokenStorage from "./DesktopClerkTokenStorage.ts";

const delegateAdapter: DesktopClerkTokenStorage.ClerkTokenStorage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};
const fallbackStorageMock = vi.fn(() => delegateAdapter);

const tempDirs: string[] = [];

const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-clerk-token-storage-"));
  tempDirs.push(dir);
  return dir;
};

const makeSafeStorage = (overrides?: Partial<ElectronSafeStorage.ElectronSafeStorage["Service"]>) =>
  ElectronSafeStorage.ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.succeed(true),
    encryptString: (value) => Effect.succeed(Buffer.from(`v10:${value}`, "utf8")),
    decryptString: (value) => {
      const text = Buffer.from(value).toString("utf8");
      if (!text.startsWith("v10:")) {
        return Effect.fail(
          new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("Bad ciphertext"),
          }),
        );
      }
      return Effect.succeed(text.slice(4));
    },
    selectedStorageBackend: Effect.succeedNone,
    ...overrides,
  });

const makeLayer = (
  platform: NodeJS.Platform,
  safeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = makeSafeStorage(),
) =>
  Layer.effect(
    DesktopClerkTokenStorage.DesktopClerkTokenStorage,
    DesktopClerkTokenStorage.make(fallbackStorageMock),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        NodePathLayer.layerPosix,
        Layer.succeed(HostProcess.Platform, platform),
        Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, safeStorage),
      ),
    ),
  );

describe("DesktopClerkTokenStorage", () => {
  beforeEach(() => {
    fallbackStorageMock.mockReset().mockReturnValue(delegateAdapter);
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.effect(
    "round-trips encrypted tokens on macOS with 0600 permissions without @clerk/electron/storage",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage;
        const store = service.create(dir);

        assert.strictEqual(fallbackStorageMock.mock.calls.length, 0);
        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("client_jwt"))),
          null,
        );

        yield* Effect.promise(() => Promise.resolve(store.setItem("client_jwt", "secret-token")));
        const storePath = NodePath.join(dir, "clerk-tokens.json");
        const raw = JSON.parse(NodeFS.readFileSync(storePath, "utf8")) as Record<string, string>;
        assert.isTrue(raw.client_jwt?.startsWith("enc:"));
        assert.strictEqual(NodeFS.statSync(storePath).mode & 0o777, 0o600);
        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("client_jwt"))),
          "secret-token",
        );

        yield* Effect.promise(() => Promise.resolve(store.removeItem("client_jwt")));
        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("client_jwt"))),
          null,
        );
        assert.deepEqual(JSON.parse(NodeFS.readFileSync(storePath, "utf8")), {});
      }).pipe(Effect.provide(makeLayer("darwin"))),
  );

  it.effect("does not let an earlier slow setItem overwrite a later removeItem or setItem", () =>
    Effect.gen(function* () {
      const dir = makeTempDir();
      const slowEncryptStarted = yield* Deferred.make<void>();
      const releaseSlowEncrypt = yield* Deferred.make<void>();
      const safeStorage = makeSafeStorage({
        encryptString: (value) =>
          value === "stale"
            ? Deferred.succeed(slowEncryptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSlowEncrypt)),
                Effect.as(Buffer.from(`v10:${value}`, "utf8")),
              )
            : Effect.succeed(Buffer.from(`v10:${value}`, "utf8")),
      });
      const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage.pipe(
        Effect.provide(makeLayer("darwin", safeStorage)),
      );
      const store = service.create(dir);

      const staleWrite = Promise.resolve(store.setItem("token", "stale"));
      yield* Deferred.await(slowEncryptStarted);
      yield* Effect.promise(() => Promise.resolve(store.removeItem("token")));
      yield* Deferred.succeed(releaseSlowEncrypt, undefined);
      yield* Effect.promise(() => staleWrite);
      assert.strictEqual(
        yield* Effect.promise(() => Promise.resolve(store.getItem("token"))),
        null,
      );

      const slowAgainStarted = yield* Deferred.make<void>();
      const releaseSlowAgain = yield* Deferred.make<void>();
      const safeStorage2 = makeSafeStorage({
        encryptString: (value) =>
          value === "older"
            ? Deferred.succeed(slowAgainStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSlowAgain)),
                Effect.as(Buffer.from(`v10:${value}`, "utf8")),
              )
            : Effect.succeed(Buffer.from(`v10:${value}`, "utf8")),
      });
      const service2 = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage.pipe(
        Effect.provide(makeLayer("darwin", safeStorage2)),
      );
      const racingStore = service2.create(makeTempDir());
      const olderWrite = Promise.resolve(racingStore.setItem("token", "older"));
      yield* Deferred.await(slowAgainStarted);
      yield* Effect.promise(() => Promise.resolve(racingStore.setItem("token", "newer")));
      yield* Deferred.succeed(releaseSlowAgain, undefined);
      yield* Effect.promise(() => olderWrite);
      assert.strictEqual(
        yield* Effect.promise(() => Promise.resolve(racingStore.getItem("token"))),
        "newer",
      );
    }),
  );

  it.effect(
    "reads raw entries, preserves undecryptable enc entries, and cleans unknown entries",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        const storePath = NodePath.join(dir, "clerk-tokens.json");
        const undecryptable = `enc:${Buffer.from("other-key-ciphertext", "utf8").toString("base64")}`;
        NodeFS.writeFileSync(
          storePath,
          JSON.stringify({
            raw_key: "raw:plain-value",
            bad_enc: undecryptable,
            unknown: "not-prefixed",
          }),
        );
        const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage;
        const store = service.create(dir);

        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("raw_key"))),
          "plain-value",
        );
        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("bad_enc"))),
          null,
        );
        assert.strictEqual(
          yield* Effect.promise(() => Promise.resolve(store.getItem("unknown"))),
          null,
        );
        const after = JSON.parse(NodeFS.readFileSync(storePath, "utf8")) as Record<string, string>;
        assert.strictEqual(after.bad_enc, undecryptable);
        assert.isFalse(Object.hasOwn(after, "unknown"));
      }).pipe(Effect.provide(makeLayer("darwin"))),
  );

  it.effect("falls back to memory without writing plaintext when encryption fails", () =>
    Effect.gen(function* () {
      const dir = makeTempDir();
      const safeStorage = makeSafeStorage({
        encryptString: () =>
          Effect.fail(
            new ElectronSafeStorage.ElectronSafeStorageEncryptError({
              cause: new Error("Keychain locked"),
            }),
          ),
      });
      const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage.pipe(
        Effect.provide(makeLayer("darwin", safeStorage)),
      );
      const store = service.create(dir);

      yield* Effect.promise(() => Promise.resolve(store.setItem("session", "ephemeral-secret")));
      assert.strictEqual(
        yield* Effect.promise(() => Promise.resolve(store.getItem("session"))),
        "ephemeral-secret",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "clerk-tokens.json")));

      yield* Effect.promise(() => Promise.resolve(store.removeItem("session")));
      assert.strictEqual(
        yield* Effect.promise(() => Promise.resolve(store.getItem("session"))),
        null,
      );
    }),
  );

  it.effect("tolerates corrupt JSON on disk", () =>
    Effect.gen(function* () {
      const dir = makeTempDir();
      NodeFS.writeFileSync(NodePath.join(dir, "clerk-tokens.json"), "{not-json");
      const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage;
      const store = service.create(dir);

      assert.strictEqual(yield* Effect.promise(() => Promise.resolve(store.getItem("k"))), null);
      yield* Effect.promise(() => Promise.resolve(store.setItem("k", "recovered")));
      assert.strictEqual(
        yield* Effect.promise(() => Promise.resolve(store.getItem("k"))),
        "recovered",
      );
    }).pipe(Effect.provide(makeLayer("darwin"))),
  );

  it.effect.each(["win32", "linux"] as const)(
    "delegates to @clerk/electron/storage on %s",
    (platform) =>
      Effect.gen(function* () {
        const service = yield* DesktopClerkTokenStorage.DesktopClerkTokenStorage;
        const store = service.create("/tmp/clerk-dir");
        assert.strictEqual(store, delegateAdapter);
        assert.deepEqual(fallbackStorageMock.mock.calls, [[{ path: "/tmp/clerk-dir" }]]);
      }).pipe(
        Effect.provide(
          Layer.effect(
            DesktopClerkTokenStorage.DesktopClerkTokenStorage,
            DesktopClerkTokenStorage.make(fallbackStorageMock),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                FileSystem.layerNoop({}),
                NodePathLayer.layerPosix,
                Layer.succeed(HostProcess.Platform, platform),
                Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, makeSafeStorage()),
              ),
            ),
          ),
        ),
      ),
  );
});
