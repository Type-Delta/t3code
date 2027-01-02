import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AntigravitySettings,
  resolveProviderInstanceEnabled,
  type AntigravitySettings as AntigravityConfig,
} from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fingerprint is a synchronous, non-secret digest.
import * as NodeCrypto from "node:crypto";

import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import {
  antigravityAuthConfigIssue,
  resolveAntigravityAuthConfig,
} from "./antigravityAuthSupport.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const driver = ProviderDriverKind.make("antigravity");
const decode = Schema.decodeUnknownOption(AntigravitySettings);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fingerprintOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(encodeJson(value)).digest("hex");
const running = (phase: string) => ["downloading", "extracting", "verifying"].includes(phase);

export const isAntigravityConfigured = (
  config: AntigravityConfig,
  googleApplicationCredentials?: string,
) =>
  !config.binaryPath.trim() &&
  antigravityAuthConfigIssue(
    resolveAntigravityAuthConfig(config, googleApplicationCredentials),
    config.apiGateway,
  ) === null;

/** `values` answers the config's secret references in order: sign-in key, then gateway key. */
export const withResolvedKeys = (
  config: AntigravityConfig,
  values: ReadonlyArray<string | undefined>,
): AntigravityConfig => {
  let index = 0;
  return {
    ...config,
    apiKey: isSecretReference(config.apiKey) ? (values[index++] ?? "") : config.apiKey,
    // A missing gateway key stays missing: older gateways keep theirs in the sign-in key.
    ...(isSecretReference(config.gatewayApiKey) ? { gatewayApiKey: values[index++] ?? "" } : {}),
  };
};

export const isMissingAntigravity = (
  snapshot:
    | {
        readonly enabled: boolean;
        readonly installed: boolean;
        readonly status: string;
        readonly setup?: { readonly canInstall?: boolean } | undefined;
      }
    | undefined,
) =>
  snapshot?.enabled === true &&
  snapshot.status === "error" &&
  snapshot.installed === false &&
  snapshot.setup?.canInstall === true;

export const makeAttemptGuard = () => {
  const attempted = new Map<ProviderInstanceId, string>();
  return {
    reset: (id: ProviderInstanceId) => attempted.delete(id),
    retain: (ids: ReadonlySet<ProviderInstanceId>) => {
      for (const id of attempted.keys()) if (!ids.has(id)) attempted.delete(id);
    },
    ids: () => attempted.keys(),
    tryStart: (id: ProviderInstanceId, fingerprint: string, available: boolean) => {
      if (attempted.get(id) !== fingerprint) attempted.delete(id);
      if (!available || attempted.has(id)) return false;
      attempted.set(id, fingerprint);
      return true;
    },
  };
};

const watch = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const installer = yield* ProviderInstallation.ProviderInstallation;
  const managed = yield* AntigravityInstallation.AntigravityInstallation;
  const vendor = yield* VendorCliInstallation.VendorCliInstallation;
  const secrets = yield* SecretResolver.SecretResolver;
  const scope = yield* Effect.scope;
  const changes = yield* settings.subscribeChanges;
  const attempts = makeAttemptGuard();
  let starting = false;

  const inspect = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const snapshots = yield* providers.getProviders;
    const [managedState, vendorState] = yield* Effect.all([
      managed.state,
      vendor.state("antigravity"),
    ]);
    const active = new Set<ProviderInstanceId>();
    for (const [rawId, entry] of Object.entries(deriveProviderInstanceConfigMap(current))) {
      if (!entry || entry.driver !== driver) continue;
      const id = rawId as ProviderInstanceId;
      if (!resolveProviderInstanceEnabled(entry)) continue;
      const parsed = decode(entry.config ?? {});
      if (Option.isNone(parsed) || parsed.value.binaryPath.trim()) continue;
      const config = parsed.value;
      const references = [config.apiKey, config.gatewayApiKey].filter(isSecretReference);
      const resolved = withResolvedKeys(config, yield* secrets.read(references));
      const credentials = entry.environment?.findLast(
        (variable) => variable.name.toUpperCase() === "GOOGLE_APPLICATION_CREDENTIALS",
      )?.value;
      const credentialsPath = isSecretReference(credentials)
        ? (yield* secrets.read([credentials]))[0]
        : credentials;
      if (!isAntigravityConfigured(resolved, credentialsPath)) continue;
      active.add(id);
      const fingerprint = fingerprintOf(entry);
      const latest = deriveProviderInstanceConfigMap(yield* settings.getSettings)[id];
      if (
        !latest ||
        !resolveProviderInstanceEnabled(latest) ||
        fingerprintOf(latest) !== fingerprint
      )
        continue;
      const snapshot = snapshots.find((item) => item.instanceId === id && item.driver === driver);
      if (
        !attempts.tryStart(
          id,
          fingerprint,
          Boolean(
            isMissingAntigravity(snapshot) &&
            !starting &&
            !running(managedState.phase) &&
            !running(vendorState.phase),
          ),
        )
      )
        continue;
      starting = true;
      yield* installer.start({ instanceId: id }).pipe(
        Effect.ignore({ log: true }),
        Effect.ensuring(
          Effect.sync(() => {
            starting = false;
          }),
        ),
        Effect.forkIn(scope),
      );
    }
    attempts.retain(active);
  }).pipe(Effect.ignore({ log: true }));

  const settingsEvents = changes.pipe(
    Stream.tap((current) =>
      Effect.sync(() => {
        for (const id of attempts.ids()) {
          const entry = deriveProviderInstanceConfigMap(current)[id];
          if (!entry || entry.driver !== driver || !resolveProviderInstanceEnabled(entry))
            attempts.reset(id);
        }
      }),
    ),
    Stream.map(() => undefined),
  );
  const events = Stream.merge(
    Stream.merge(settingsEvents, providers.streamChanges.pipe(Stream.map(() => undefined))),
    Stream.merge(
      managed.changes.pipe(Stream.map(() => undefined)),
      vendor.changes("antigravity").pipe(Stream.map(() => undefined)),
    ),
  );
  yield* Stream.concat(Stream.make(undefined), events).pipe(
    Stream.runForEach(() => inspect),
    Effect.forkIn(scope),
  );
});

export const layer = Layer.effectDiscard(watch).pipe(Layer.provide(ProviderInstallation.layer));
