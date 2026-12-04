// @effect-diagnostics nodeBuiltinImport:off -- Node crypto matches Chromium OSCrypt on macOS.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as MacKeychainStorage from "./MacKeychainStorage.ts";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

const MAC_KEY_SALT = "saltysalt";
const MAC_KEY_ITERATIONS = 1003;
const MAC_KEY_LENGTH = 16;
const MAC_CBC_IV = Buffer.alloc(16, 0x20);
const MAC_CIPHERTEXT_PREFIX = Buffer.from("v10");
const isElectronSafeStorageAvailabilityError = Schema.is(ElectronSafeStorageAvailabilityError);
const isElectronSafeStorageEncryptError = Schema.is(ElectronSafeStorageEncryptError);
const isElectronSafeStorageDecryptError = Schema.is(ElectronSafeStorageDecryptError);

const deriveMacKey = (masterPassword: string) =>
  NodeCrypto.pbkdf2Sync(masterPassword, MAC_KEY_SALT, MAC_KEY_ITERATIONS, MAC_KEY_LENGTH, "sha1");

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const macKeychain =
    platform === "darwin" ? yield* MacKeychainStorage.MacKeychainStorage : undefined;

  const readMacMasterPassword = (createIfMissing: boolean) => {
    if (macKeychain === undefined) return Effect.die("macOS keychain storage is unavailable");
    return macKeychain.readMasterPassword.pipe(
      Effect.catchIf(
        (error) => createIfMissing && error.reason === "missing",
        () => macKeychain.createMasterPassword,
      ),
    );
  };
  const readMacKey = (createIfMissing: boolean) =>
    readMacMasterPassword(createIfMissing).pipe(Effect.map(deriveMacKey));
  const isAvailable = Effect.gen(function* () {
    if (platform !== "darwin") {
      return yield* Effect.try({
        try: () => Electron.safeStorage.isEncryptionAvailable(),
        catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
      });
    }
    return yield* readMacMasterPassword(true).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason === "missing" || error.reason === "unavailable",
        () => Effect.succeed(false),
      ),
    );
  });

  return ElectronSafeStorage.of({
    isEncryptionAvailable: isAvailable.pipe(
      Effect.mapError((cause) =>
        isElectronSafeStorageAvailabilityError(cause)
          ? cause
          : new ElectronSafeStorageAvailabilityError({ cause }),
      ),
    ),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      if (platform !== "darwin") {
        return Effect.try({
          try: () => Electron.safeStorage.encryptString(value),
          catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
        });
      }
      if (value.length === 0)
        return Effect.try({
          try: () => Buffer.alloc(0),
          catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
        });
      return readMacKey(true).pipe(
        Effect.flatMap((key) =>
          Effect.try({
            try: () => {
              const cipher = NodeCrypto.createCipheriv("aes-128-cbc", key, MAC_CBC_IV);
              return Buffer.concat([
                MAC_CIPHERTEXT_PREFIX,
                cipher.update(value, "utf8"),
                cipher.final(),
              ]);
            },
            catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
          }),
        ),
        Effect.mapError((cause) =>
          isElectronSafeStorageEncryptError(cause)
            ? cause
            : new ElectronSafeStorageEncryptError({ cause }),
        ),
      );
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value) {
      if (platform !== "darwin") {
        return Effect.try({
          try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
          catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
        });
      }
      if (value.byteLength === 0)
        return Effect.try({
          try: () => "",
          catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
        });
      return readMacKey(false).pipe(
        Effect.flatMap((key) =>
          Effect.try({
            try: () => {
              const encrypted = Buffer.from(value);
              if (!encrypted.subarray(0, 3).equals(MAC_CIPHERTEXT_PREFIX)) {
                throw new Error("Unsupported safe-storage ciphertext prefix");
              }
              const decipher = NodeCrypto.createDecipheriv("aes-128-cbc", key, MAC_CBC_IV);
              return Buffer.concat([
                decipher.update(encrypted.subarray(3)),
                decipher.final(),
              ]).toString("utf8");
            },
            catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
          }),
        ),
        Effect.mapError((cause) =>
          isElectronSafeStorageDecryptError(cause)
            ? cause
            : new ElectronSafeStorageDecryptError({ cause }),
        ),
      );
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
