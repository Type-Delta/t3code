import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiClient,
} from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";
import * as HttpClient from "effect/http/HttpClient";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { linuxTrayIconRegistered } from "./LinuxTrayHost.ts";

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

const REFRESH_INTERVAL = Duration.seconds(5);
const REQUEST_TIMEOUT_MS = 3_000;
const { logWarning } = makeComponentLogger("desktop-tray");

export const formatRunningThreadCount = (count: number): string =>
  count === 1 ? m(msg`${{ count }} thread running`) : m(msg`${{ count }} threads running`);

export const formatRunningThreadCountStatus = (
  count: number,
  freshness: "live" | "stale" | "unavailable",
): string =>
  freshness === "unavailable"
    ? m(msg("Running thread count unavailable"))
    : freshness === "stale"
      ? m(msg`${{ label: formatRunningThreadCount(count) }} (last known)`)
      : formatRunningThreadCount(count);

export const formatTrayBackendStatus = (
  label: string,
  result: RunningThreadCountResult,
): string => {
  if (result.status === "stopped") return m(msg`${{ label }}: stopped`);
  if (result.status === "unavailable") return m(msg`${{ label }}: thread count unavailable`);
  if (result.status !== "fresh" && result.status !== "stale")
    return m(msg`${{ label }}: unavailable`);
  return m(
    msg`${{ label }}: ${{ count: formatRunningThreadCountStatus(result.count, result.status === "fresh" ? "live" : "stale") }}`,
  );
};

export const activateFromTray = <E, R>(
  quitting: Ref.Ref<boolean>,
  activate: Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> =>
  Ref.get(quitting).pipe(Effect.flatMap((isQuitting) => (isQuitting ? Effect.void : activate)));

export type RunningThreadCountResult =
  | { readonly status: "fresh" | "stale"; readonly count: number }
  | { readonly status: "stopped" | "unavailable" };

export const summarizeRunningThreadCounts = (
  results: ReadonlyArray<RunningThreadCountResult>,
): { readonly count: number; readonly freshness: "live" | "stale" | "unavailable" } => ({
  count: results.reduce(
    (sum, result) =>
      result.status === "fresh" || result.status === "stale" ? sum + result.count : sum,
    0,
  ),
  freshness: results.some((result) => result.status === "unavailable")
    ? "unavailable"
    : results.some((result) => result.status === "stale")
      ? "stale"
      : "live",
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const backendPool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;
  const parentScope = yield* Effect.scope;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const configureMutex = yield* Semaphore.make(1);
  let tray: Electron.Tray | null = null;
  let refreshScope: Scope.Closeable | null = null;
  let countLabel = formatRunningThreadCount(0);
  let backendLabels: ReadonlyArray<string> = [];

  const activate = () => {
    void runPromise(
      activateFromTray(state.quitting, desktopWindow.activate).pipe(
        Effect.catchCause((cause) => logWarning("failed to focus the desktop window", { cause })),
      ),
    );
  };

  const applyContextMenu = (target: Electron.Tray) => {
    target.setToolTip(`${environment.displayName}: ${countLabel}`);
    target.setContextMenu(
      Electron.Menu.buildFromTemplate([
        { label: m(msg`Open ${{ appName: environment.displayName }}`), click: activate },
        { label: countLabel, enabled: false },
        ...backendLabels.map((label) => ({ label, enabled: false })),
        { type: "separator" },
        {
          label: m(msg`Quit ${{ appName: environment.displayName }}`),
          click: () => {
            void runPromise(electronApp.quit);
          },
        },
      ]),
    );
  };

  const unsubscribeLocaleChange = onLocaleChange(() => {
    if (tray === null) return;
    try {
      applyContextMenu(tray);
    } catch (error) {
      void runPromise(logWarning("failed to refresh the tray menu for locale change", { error }));
    }
  });

  const destroyTray = Effect.gen(function* () {
    const previous = tray;
    const scope = refreshScope;
    tray = null;
    refreshScope = null;
    if (scope !== null) yield* Scope.close(scope, Exit.void);
    yield* Effect.sync(() => previous?.destroy());
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeLocaleChange();
    }).pipe(Effect.andThen(Ref.set(state.closeToTray, false)), Effect.andThen(destroyTray)),
  );

  const loadCount = Effect.fn("desktop.tray.loadCount")(function* (
    instance: DesktopBackendPool.DesktopBackendInstance,
  ) {
    // Config precedes listener readiness. An early tray exchange would hold
    // the renderer's shared auth lock until the request times out.
    if (!(yield* instance.snapshot).ready) return Option.none<number>();
    const config = yield* instance.currentConfig;
    if (Option.isNone(config)) return Option.none<number>();

    const token = yield* localAuth.getBearerToken({ environmentId: instance.id });
    const client = yield* makeEnvironmentHttpApiClient(config.value.httpBaseUrl.href).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const count = yield* executeEnvironmentHttpRequest(
      new URL("/api/orchestration/running-thread-count", config.value.httpBaseUrl).href,
      REQUEST_TIMEOUT_MS,
      client.orchestration.runningThreadCount({
        headers: { authorization: `Bearer ${token}` },
      }),
    ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    return Option.some(count);
  });

  const applyEnabled = Effect.gen(function* () {
    if (tray !== null) return;
    const iconPaths = yield* assets.iconPaths;
    // Tray icons need a real image; a missing or undecodable asset leaves the
    // feature off so window close keeps its normal quit behavior.
    const macTemplatePath =
      environment.platform === "darwin"
        ? yield* assets.resolveResourcePath("trayTemplate.png")
        : Option.none<string>();
    const created = yield* Effect.sync(() => {
      if (environment.platform === "darwin") {
        if (Option.isNone(macTemplatePath)) return null;
        const image = Electron.nativeImage.createFromPath(macTemplatePath.value);
        if (image.isEmpty()) return null;
        image.setTemplateImage(true);
        return new Electron.Tray(image);
      }
      if (environment.platform === "win32") {
        const icoPath = Option.getOrNull(iconPaths.ico);
        return icoPath === null ? null : new Electron.Tray(icoPath);
      }
      const pngPath = Option.getOrNull(iconPaths.png);
      if (pngPath === null) return null;
      const image = Electron.nativeImage.createFromPath(pngPath).resize({ width: 32, height: 32 });
      return image.isEmpty() ? null : new Electron.Tray(image);
    });
    if (created === null) {
      yield* Ref.set(state.closeToTray, false);
      yield* logWarning("no tray icon image is available; close to tray stays off");
      return;
    }
    tray = created;
    countLabel = formatRunningThreadCount(0);
    backendLabels = [];
    applyContextMenu(created);
    if (environment.platform !== "darwin") created.on("click", activate);
    const lastCounts = new Map<string, number>();
    const failedBackendIds = new Set<string>();
    const refresh = Effect.gen(function* () {
      const instances = yield* backendPool.list;
      const instanceIds = new Set<string>(instances.map((instance) => instance.id));
      for (const id of lastCounts.keys()) {
        if (!instanceIds.has(id)) lastCounts.delete(id);
      }
      for (const id of failedBackendIds) {
        if (!instanceIds.has(id)) failedBackendIds.delete(id);
      }

      const results = yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            const label = yield* instance.label;
            return yield* loadCount(instance).pipe(
              Effect.map((count) => {
                if (Option.isNone(count)) {
                  lastCounts.delete(instance.id);
                  failedBackendIds.delete(instance.id);
                  return { label, status: "stopped" as const };
                }
                lastCounts.set(instance.id, count.value);
                failedBackendIds.delete(instance.id);
                return { label, status: "fresh" as const, count: count.value };
              }),
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  if (!failedBackendIds.has(instance.id)) {
                    yield* logWarning("Failed to refresh tray thread count", {
                      backendId: instance.id,
                      cause: Cause.pretty(cause),
                    });
                  }
                  failedBackendIds.add(instance.id);
                  const count = lastCounts.get(instance.id);
                  return count === undefined
                    ? { label, status: "unavailable" as const }
                    : { label, status: "stale" as const, count };
                }),
              ),
            );
          }),
        { concurrency: "unbounded" },
      );
      const { count, freshness } = summarizeRunningThreadCounts(
        results.map(({ label: _label, ...result }) => result),
      );
      const nextCountLabel = formatRunningThreadCountStatus(count, freshness);
      const nextBackendLabels = results.map((result) =>
        formatTrayBackendStatus(result.label, result),
      );
      if (
        tray !== created ||
        (countLabel === nextCountLabel && backendLabels.join("\n") === nextBackendLabels.join("\n"))
      )
        return;
      countLabel = nextCountLabel;
      backendLabels = nextBackendLabels;
      yield* Effect.sync(() => applyContextMenu(created));
    });
    refreshScope = yield* Scope.fork(parentScope, "sequential");
    yield* Effect.forkIn(
      refresh.pipe(
        Effect.catchCause((cause) => logWarning("failed to refresh the tray menu", { cause })),
        Effect.repeat(Schedule.spaced(REFRESH_INTERVAL)),
      ),
      refreshScope,
    );
    yield* Ref.set(state.closeToTray, true);
  }).pipe(
    Effect.catchCause((cause) =>
      Ref.set(state.closeToTray, false).pipe(
        Effect.andThen(
          destroyTray.pipe(
            Effect.catchCause((cleanupCause) =>
              logWarning("failed to destroy the unfinished tray", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(logWarning("failed to configure the system tray", { cause })),
      ),
    ),
  );

  // Electron looks for a tray host only when it creates the icon, so an icon older than the host
  // never shows up there.
  const waitForLinuxTrayRegistration = Effect.gen(function* () {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (yield* linuxTrayIconRegistered) return true;
      if (attempt < 4) yield* Effect.sleep(Duration.millis(100));
    }
    return false;
  });

  const restoreIcon = Effect.gen(function* () {
    if (tray === null) return false;
    if (yield* linuxTrayIconRegistered) return true;
    yield* destroyTray;
    yield* applyEnabled;
    if (tray === null) return false;
    if (!(yield* waitForLinuxTrayRegistration)) {
      yield* Ref.set(state.closeToTray, false);
      yield* destroyTray;
      return false;
    }
    return yield* Ref.get(state.closeToTray);
  }).pipe(
    configureMutex.withPermits(1),
    Effect.catchCause((cause) =>
      Ref.set(state.closeToTray, false).pipe(
        Effect.andThen(destroyTray.pipe(Effect.ignore)),
        Effect.andThen(logWarning("failed to restore the tray icon", { cause })),
        Effect.as(false),
      ),
    ),
    Effect.withSpan("desktop.tray.restoreIcon"),
  );
  yield* Ref.set(state.restoreTrayIcon, restoreIcon);

  const applyDisabled = Effect.gen(function* () {
    if (tray === null) return;
    yield* Ref.set(state.closeToTray, false);
    yield* destroyTray;
    const mainWindow = yield* electronWindow.currentMainOrFirst;
    if (
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      !mainWindow.value.isVisible()
    ) {
      yield* desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          logWarning("failed to reveal the hidden desktop window", { cause }),
        ),
      );
    }
  });

  return DesktopTray.of({
    initialize: clientSettings.get.pipe(
      Effect.flatMap((stored) =>
        Option.isNone(stored) || stored.value.keepRunningInTray ? applyEnabled : Effect.void,
      ),
      // Covers the read too, so a toggle made meanwhile is applied after it, not overwritten.
      configureMutex.withPermits(1),
      Effect.catch((error) =>
        logWarning("could not read client settings for the tray toggle", {
          message: error.message,
        }),
      ),
      Effect.withSpan("desktop.tray.initialize"),
    ),
    configure: Effect.fn("desktop.tray.configure")(function* (enabled) {
      yield* configureMutex
        .withPermits(1)(enabled ? applyEnabled : applyDisabled)
        .pipe(
          Effect.catchCause((cause) => logWarning("failed to update the system tray", { cause })),
        );
    }),
  });
});

export const layer = Layer.effect(DesktopTray, make);
