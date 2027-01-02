import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function makeElectronAppLayer(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function makeElectronWindowLayer(destroyAll: Effect.Effect<void> = Effect.void) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function makeDesktopWindowLayer(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: () => Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    activateForCapture: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    workingThreadPopout: Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

function sendSignal(signal: "SIGINT" | "SIGTERM") {
  const listener = process.listeners(signal).at(-1);
  assert.isDefined(listener);
  listener(signal);
}

/** Runs a main program shaped like DesktopApp's, whose backend stop blocks until `finish`. */
const runDesktopMain = Effect.fn("runDesktopMain")(function* (
  input: { readonly startup?: Effect.Effect<void> } = {},
) {
  const events: string[] = [];
  const testClock = yield* Clock.Clock;
  const started = yield* Deferred.make<void>();
  const backendStopStarted = yield* Deferred.make<void>();
  const releaseBackendStop = yield* Deferred.make<void>();
  const quit = yield* Deferred.make<void>();
  const processExit = yield* Deferred.make<number>();
  const stopped = yield* Deferred.make<void>();
  const testEnded = yield* Deferred.make<void>();
  const main = DesktopLifecycle.makeRunMain({
    exit: (code) => {
      Deferred.doneUnsafe(processExit, Exit.succeed(code));
    },
  });
  const record = (event: string) => Effect.sync(() => void events.push(event));
  const layer = DesktopLifecycle.layer(main.takeOverSignals).pipe(
    Layer.provideMerge(
      makeElectronAppLayer(
        new Map(),
        record("quit").pipe(Effect.andThen(Deferred.succeed(quit, undefined)), Effect.asVoid),
        (code) => record(`exit ${code}`),
      ),
    ),
    Layer.provideMerge(electronThemeLayer),
    Layer.provideMerge(makeElectronWindowLayer(record("destroy"))),
    Layer.provideMerge(makeDesktopWindowLayer()),
    Layer.provideMerge(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.provideMerge(DesktopShutdown.layer),
    Layer.provideMerge(DesktopState.layer),
  );
  const finish = Deferred.succeed(releaseBackendStop, undefined).pipe(
    Effect.andThen(Deferred.await(stopped)),
  );
  // Ends the runner after a failed assertion too, so its process listeners never leak.
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(testEnded, undefined).pipe(Effect.andThen(finish)),
  );

  main.runMain(
    Effect.scoped(
      Effect.gen(function* () {
        const shutdown = yield* DesktopShutdown.DesktopShutdown;
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(backendStopStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseBackendStop)),
            Effect.andThen(shutdown.markComplete),
          ),
        );
        yield* lifecycle.register(Effect.succeed(false));
        if (input.startup) {
          yield* Deferred.succeed(started, undefined);
          yield* Effect.raceFirst(input.startup, Deferred.await(testEnded));
        }
        yield* lifecycle.takeOverSignals;
        yield* Deferred.succeed(started, undefined);
        yield* Effect.raceFirst(shutdown.awaitRequest, Deferred.await(testEnded));
      }),
    ).pipe(
      Effect.provide(layer),
      Effect.provideService(Clock.Clock, testClock),
      Effect.ensuring(Deferred.succeed(stopped, undefined)),
    ),
  );
  yield* Deferred.await(started);
  return { events, backendStopStarted, quit, processExit, finish };
});

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin", "win32", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "keeps UI restarts available and lets updates quit on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let quitCount = 0;
      let activateCount = 0;

      const electronAppLayer = makeElectronAppLayer(
        appListeners,
        Effect.sync(() => {
          quitCount += 1;
        }),
      );
      const desktopWindowLayer = makeDesktopWindowLayer({
        activate: Effect.sync(() => {
          activateCount += 1;
        }),
      });
      let windowsDestroyed = false;
      const environmentLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(electronAppLayer),
        Layer.provideMerge(electronThemeLayer),
        Layer.provideMerge(
          makeElectronWindowLayer(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(desktopWindowLayer),
        Layer.provideMerge(environmentLayer),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.closeToTray, true);
          appListeners.get("window-all-closed")?.();
          yield* Effect.yieldNow;
          assert.equal(quitCount, 0, "closing the UI must not stop the desktop backend");

          appListeners.get("activate")?.();
          yield* Effect.promise(() => Promise.resolve());
          assert.equal(activateCount, 1, "activating the app must reopen the closed window");

          yield* Ref.set(state.closeToTray, false);
          appListeners.get("window-all-closed")?.();
          yield* Effect.yieldNow;
          assert.equal(quitCount, 1, "closing the last window quits when the tray is disabled");

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          assert.isTrue(yield* Ref.get(state.quitting));
          assert.isFalse(yield* Ref.get(state.quitClosedWindows));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const desktopShutdownLayer = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const environmentLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(makeElectronAppLayer(appListeners, quit)),
        Layer.provideMerge(electronThemeLayer),
        Layer.provideMerge(makeElectronWindowLayer(destroyAll)),
        Layer.provideMerge(makeDesktopWindowLayer({ flushMainWindowBounds })),
        Layer.provideMerge(environmentLayer),
        Layer.provideMerge(desktopShutdownLayer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const installing = yield* Ref.make(true);
          yield* lifecycle.register(Ref.get(installing));

          const event = { preventDefault: () => events.push("prevent") };
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(events, ["prevent"]);

          yield* Ref.set(installing, false);
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const beforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(beforeCleanup, ["prevent", "prevent", "flush", "destroy", "request"]);
          assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
          assert.deepEqual(events, [...beforeCleanup, "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(
          makeElectronAppLayer(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(electronThemeLayer),
        Layer.provideMerge(makeElectronWindowLayer()),
        Layer.provideMerge(makeDesktopWindowLayer()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3CODE://pair?token=spent",
          "t3code://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(makeElectronAppLayer(appListeners, Effect.void, exit)),
        Layer.provideMerge(electronThemeLayer),
        Layer.provideMerge(makeElectronWindowLayer()),
        Layer.provideMerge(makeDesktopWindowLayer()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a signal during startup interrupts it", () =>
    Effect.gen(function* () {
      const main = yield* runDesktopMain({ startup: Effect.never });
      sendSignal("SIGTERM");
      yield* Deferred.await(main.backendStopStarted);
      yield* main.finish;
      assert.equal(yield* Deferred.await(main.processExit), 130);
    }),
  );

  it.effect("signals stay handled until the backends have stopped", () =>
    Effect.gen(function* () {
      const main = yield* runDesktopMain();
      sendSignal("SIGTERM");
      yield* Deferred.await(main.backendStopStarted);

      yield* TestClock.adjust("9999 millis");
      sendSignal("SIGTERM");
      assert.deepEqual(main.events, ["destroy"]);

      yield* TestClock.adjust("1 millis");
      sendSignal("SIGINT");
      assert.deepEqual(main.events, ["destroy", "exit 0"]);

      yield* main.finish;
      yield* Deferred.await(main.quit);
      assert.deepEqual(main.events, ["destroy", "exit 0", "quit"]);
    }),
  );
});
