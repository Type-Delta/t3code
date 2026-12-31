// oxlint-disable t3code/no-mock-soup-in-tests -- The electron module only loads inside Electron; these tests stub its native surface.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";

const { safeStorage } = vi.hoisted(() => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(`electron:${value}`)),
    decryptString: vi.fn((value: Buffer) => value.toString().replace(/^electron:/, "")),
    getSelectedStorageBackend: vi.fn(() => "basic").mockName("getSelectedStorageBackend"),
  },
}));
vi.mock("electron", () => ({ safeStorage }));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "./ElectronSafeStorage.ts";
import * as MacKeychainStorage from "./MacKeychainStorage.ts";

const macKeychain = Layer.succeed(MacKeychainStorage.MacKeychainStorage, {
  readMasterPassword: Effect.succeed("AAECAwQFBgcICQoLDA0ODw=="),
  createMasterPassword: Effect.succeed("AAECAwQFBgcICQoLDA0ODw=="),
});

const macLayer = ElectronSafeStorage.layer.pipe(
  Layer.provide(macKeychain),
  Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
);

describe("ElectronSafeStorage", () => {
  it.effect("uses Chromium's macOS v10 AES-CBC format", () =>
    Effect.gen(function* () {
      const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
      const encrypted = yield* storage.encryptString("hello");
      assert.strictEqual(
        Buffer.from(encrypted).toString("hex"),
        "7631302d7df62fbc97a7456c3776db1a1b33d2",
      );
      assert.strictEqual(yield* storage.decryptString(encrypted), "hello");
    }).pipe(Effect.provide(macLayer)),
  );

  it.effect("preserves empty values without touching the keychain", () =>
    Effect.gen(function* () {
      const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
      assert.strictEqual((yield* storage.encryptString("")).byteLength, 0);
      assert.strictEqual(yield* storage.decryptString(new Uint8Array()), "");
    }).pipe(Effect.provide(macLayer)),
  );

  it.effect("keeps Electron safe storage on non-macOS", () =>
    Effect.gen(function* () {
      const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
      assert.deepEqual(yield* storage.encryptString("value"), Buffer.from("electron:value"));
      assert.strictEqual(yield* storage.decryptString(Buffer.from("electron:value")), "value");
      assert.isTrue(yield* storage.isEncryptionAvailable);
      assert.isTrue(safeStorage.isEncryptionAvailable.mock.calls.length > 0);
    }).pipe(
      Effect.provide(
        ElectronSafeStorage.layer.pipe(
          Layer.provide(Layer.merge(macKeychain, Layer.succeed(HostProcess.Platform, "linux"))),
        ),
      ),
    ),
  );

  it("includes t3code Safe Storage as a fallback after the current stage item", () => {
    const items = MacKeychainStorage.resolveMacKeychainItems({
      branding: DesktopEnvironment.resolveDesktopAppBranding({
        isDevelopment: false,
        appVersion: "0.1.1801-nightly.20261231.1",
      }),
    });
    assert.deepEqual(items[0], {
      service: "T3 Code Nightly Safe Storage",
      account: "T3 Code Nightly",
    });
    assert.deepEqual(items.at(-1), {
      service: "t3code Safe Storage",
      account: "t3code Key",
    });
  });
});
