import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@t3tools/shared/desktopBootstrapToken";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const SECONDARY_LOCAL_ENVIRONMENT_ID = DesktopBackendPool.BackendInstanceId("wsl:ubuntu");

const makeConfig = (port: number, credential: string) =>
  ({
    executablePath: "/electron",
    entryPath: "/server/bin.mjs",
    cwd: "/server",
    args: [],
    env: {},
    extendEnv: false,
    bootstrap: {
      mode: "desktop",
      noBrowser: true,
      port,
      t3Home: "/tmp/t3",
      host: "127.0.0.1",
      desktopBootstrapToken: credential,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    },
    httpBaseUrl: new URL(`http://127.0.0.1:${port}`),
    bootstrapDelivery: "fd3",
    captureOutput: true,
    preflightFailure: Option.none(),
  }) as unknown as DesktopBackendManager.DesktopBackendStartConfig;

const makeInstance = (
  id: DesktopBackendPool.BackendInstanceId,
  configRef: Ref.Ref<Option.Option<DesktopBackendManager.DesktopBackendStartConfig>>,
) =>
  ({
    id,
    label: Effect.succeed(id),
    currentConfig: Ref.get(configRef),
    start: Effect.void,
    stop: () => Effect.void,
    snapshot: Effect.succeed({ activePid: Option.none() }),
    waitForReady: () => Effect.succeed(true),
  }) as unknown as DesktopBackendPool.DesktopBackendInstance;

const makeSessionResponse = (request: HttpClientRequest.HttpClientRequest, token: string) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      JSON.stringify({
        access_token: token,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "orchestration:read",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

describe("DesktopLocalEnvironmentAuth", () => {
  it.effect("coalesces bearer exchanges and replaces only the rejected cached token", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const waiting = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<boolean>();
      const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.map((count) => makeSessionResponse(request, `desktop-bearer-token-${count}`)),
          ),
        ),
      );
      const poolLayer = DesktopBackendPool.layerTest([
        {
          ...makeInstance(
            DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
            configRef,
          ),
          waitForReady: () =>
            Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(ready))),
        },
      ]);
      const testLayer = DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
      );

      yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const tokens = yield* Effect.all([auth.getBearerToken(), auth.getBearerToken()], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* TestClock.adjust(Duration.seconds(16));
        assert.strictEqual(yield* Ref.get(requestCount), 0);
        yield* Deferred.succeed(ready, true);
        assert.deepStrictEqual(yield* Fiber.join(tokens), [
          "desktop-bearer-token-1",
          "desktop-bearer-token-1",
        ]);
        assert.strictEqual(yield* Ref.get(requestCount), 1);
        const rejected = { rejectedToken: "desktop-bearer-token-1" };
        const refreshed = yield* Effect.all(
          [auth.getBearerToken(rejected), auth.getBearerToken(rejected)],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(refreshed, ["desktop-bearer-token-2", "desktop-bearer-token-2"]);
        yield* TestClock.adjust(Duration.minutes(58));
        assert.strictEqual(yield* auth.getBearerToken(rejected), "desktop-bearer-token-2");
        assert.strictEqual(yield* Ref.get(requestCount), 2);
        yield* TestClock.adjust(Duration.minutes(1));
        assert.strictEqual(yield* auth.getBearerToken(), "desktop-bearer-token-3");
        assert.strictEqual(yield* Ref.get(requestCount), 3);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("mints fresh gateway credentials after a lost exchange response and expiry", () =>
    Effect.gen(function* () {
      const mints = yield* Ref.make(0);
      const exchanged = yield* Ref.make<ReadonlyArray<string>>([]);
      const configRef = yield* Ref.make(Option.some(makeConfig(41001, "")));
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(exchanged, (all) => [
            ...all,
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
          ]).pipe(
            Effect.map((bodies) =>
              bodies.length === 1
                ? HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))
                : makeSessionResponse(request, "shared-bearer-token"),
            ),
          ),
        ),
      );
      const poolLayer = DesktopBackendPool.layerTest([
        {
          ...makeInstance(
            DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
            configRef,
          ),
          mintCredential: Ref.updateAndGet(mints, (count) => count + 1).pipe(
            Effect.map((count) => `one-time-${count}`),
          ),
        },
      ]);
      const testLayer = DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
      );

      yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const first = yield* Effect.forkChild(auth.getBearerToken());
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(yield* Fiber.join(first), "shared-bearer-token");
        assert.strictEqual(yield* auth.getBearerToken(), "shared-bearer-token");
        assert.strictEqual(yield* Ref.get(mints), 2);
        // The session expires after an hour; the next request needs a new one-time token.
        yield* TestClock.adjust(Duration.hours(1));
        yield* auth.getBearerToken();
      }).pipe(Effect.provide(testLayer));

      assert.strictEqual(yield* Ref.get(mints), 3);
      const bodies = yield* Ref.get(exchanged);
      assert.strictEqual(bodies.length, 3);
      assert.include(bodies[0], "one-time-1");
      assert.include(bodies[1], "one-time-2");
      assert.include(bodies[2], "one-time-3");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("shares one exchange between concurrent window and tray consumers", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const validTokens = yield* Ref.make<ReadonlySet<string>>(new Set());
      const primaryConfigRef = yield* Ref.make(
        Option.some(makeConfig(3773, "desktop-bootstrap-token")),
      );
      const secondaryConfigRef = yield* Ref.make(
        Option.some(makeConfig(3774, "secondary-bootstrap-token")),
      );
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const exchange = yield* Ref.modify(
              requestCount,
              (count) => [count + 1, count + 1] as const,
            );
            const token = `desktop-bearer-token-${exchange}`;
            // Both consumers should retain an accepted credential while sharing
            // one exchange for a backend, as the real auth server does.
            yield* Ref.update(validTokens, (tokens) => new Set(tokens).add(token));
            return makeSessionResponse(request, token);
          }),
        ),
      );
      const poolLayer = DesktopBackendPool.layerTest([
        makeInstance(
          DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
          primaryConfigRef,
        ),
        makeInstance(SECONDARY_LOCAL_ENVIRONMENT_ID, secondaryConfigRef),
      ]);
      const testLayer = DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
      );

      const [windowToken, trayToken, secondaryToken] = yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const [window, tray] = yield* Effect.all([auth.getBearerToken(), auth.getBearerToken()], {
          concurrency: "unbounded",
        });
        const secondary = yield* auth.getBearerToken({
          environmentId: SECONDARY_LOCAL_ENVIRONMENT_ID,
        });
        return [window, tray, secondary] as const;
      }).pipe(Effect.provide(testLayer));

      assert.strictEqual(windowToken, "desktop-bearer-token-1");
      assert.strictEqual(trayToken, windowToken);
      assert.strictEqual(secondaryToken, "desktop-bearer-token-2");
      assert.strictEqual(yield* Ref.get(requestCount), 2);
      assert.isTrue((yield* Ref.get(validTokens)).has(windowToken));
      assert.isTrue((yield* Ref.get(validTokens)).has(secondaryToken));
    }),
  );

  it.effect(
    "re-exchanges after a backend config change without sharing tokens across backends",
    () =>
      Effect.gen(function* () {
        const requestCount = yield* Ref.make(0);
        const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
        const httpClientLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              const exchange = yield* Ref.modify(
                requestCount,
                (count) => [count + 1, count + 1] as const,
              );
              return makeSessionResponse(request, `desktop-bearer-token-${exchange}`);
            }),
          ),
        );
        const poolLayer = DesktopBackendPool.layerTest([
          makeInstance(
            DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
            configRef,
          ),
        ]);
        const testLayer = DesktopLocalEnvironmentAuth.layer.pipe(
          Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
        );

        const [first, cached, afterConfigChange] = yield* Effect.gen(function* () {
          const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
          const firstToken = yield* auth.getBearerToken();
          const cachedToken = yield* auth.getBearerToken({
            environmentId: PRIMARY_LOCAL_ENVIRONMENT_ID,
          });
          yield* Ref.set(configRef, Option.some(makeConfig(3773, "rotated-bootstrap-token")));
          const rotatedToken = yield* auth.getBearerToken();
          return [firstToken, cachedToken, rotatedToken] as const;
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(first, "desktop-bearer-token-1");
        assert.strictEqual(cached, first);
        assert.strictEqual(afterConfigChange, "desktop-bearer-token-2");
        assert.strictEqual(yield* Ref.get(requestCount), 2);
      }),
  );

  it.effect("does not cache a failed exchange, so a later retry can recover", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const exchange = yield* Ref.modify(
              requestCount,
              (count) => [count + 1, count + 1] as const,
            );
            if (exchange === 1) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("server error", { status: 500 }),
              );
            }
            return makeSessionResponse(request, "recovered-desktop-bearer-token");
          }),
        ),
      );
      const poolLayer = DesktopBackendPool.layerTest([
        makeInstance(DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID), configRef),
      ]);
      const testLayer = DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
      );

      const [failed, recovered] = yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const first = yield* auth.getBearerToken().pipe(Effect.orElseSucceed(() => "failed"));
        const second = yield* auth.getBearerToken();
        return [first, second] as const;
      }).pipe(Effect.provide(testLayer));

      assert.strictEqual(failed, "failed");
      assert.strictEqual(recovered, "recovered-desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 2);
    }),
  );

  it.effect(
    "exchanges the current window's token when the backend was launched with a secret",
    () =>
      Effect.gen(function* () {
        const presented = yield* Ref.make<string | null>(null);
        const base = makeConfig(3773, "desktop-bootstrap-token");
        const configRef = yield* Ref.make(
          Option.some({
            ...base,
            bootstrap: { ...base.bootstrap, desktopBootstrapSecret: "desktop-secret" },
          } as DesktopBackendManager.DesktopBackendStartConfig),
        );
        const httpClientLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            return Ref.set(presented, new URLSearchParams(body).get("subject_token")).pipe(
              Effect.as(makeSessionResponse(request, "desktop-bearer-token")),
            );
          }),
        );
        const poolLayer = DesktopBackendPool.layerTest([
          makeInstance(
            DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
            configRef,
          ),
        ]);

        yield* TestClock.setTime(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2 + 1);
        yield* Effect.gen(function* () {
          const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
          return yield* auth.getBearerToken();
        }).pipe(
          Effect.provide(
            DesktopLocalEnvironmentAuth.layer.pipe(
              Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
            ),
          ),
        );

        assert.strictEqual(
          yield* Ref.get(presented),
          yield* currentDesktopBootstrapToken(
            "desktop-secret",
            DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2 + 1,
          ).pipe(Effect.provide(NodeCrypto.layerMac)),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  const makeExchange = (failures: number, failure: () => Response) =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.map((count) =>
              count <= failures
                ? HttpClientResponse.fromWeb(request, failure())
                : makeSessionResponse(request, "desktop-bearer-token"),
            ),
          ),
        ),
      );
      const poolLayer = DesktopBackendPool.layerTest([
        makeInstance(DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID), configRef),
      ]);
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
          ),
        ),
      );
      return { auth, requestCount };
    });

  it.effect("retries a backend that is still starting", () =>
    Effect.gen(function* () {
      const { auth, requestCount } = yield* makeExchange(
        2,
        () => new Response("", { status: 503 }),
      );

      const fiber = yield* auth.getBearerToken().pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));

      assert.strictEqual(yield* Fiber.join(fiber), "desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits for the restarted backend and exchanges against its new config", () =>
    Effect.gen(function* () {
      const stopped = yield* Ref.make(false);
      const readyAgain = yield* Deferred.make<void>();
      const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
      const requests = yield* Ref.make<ReadonlyArray<string>>([]);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            yield* Ref.update(requests, (all) => [...all, request.url]);
            if (request.url.includes(":3773/")) {
              yield* Ref.set(stopped, true);
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
            }
            return makeSessionResponse(request, "desktop-bearer-token");
          }),
        ),
      );
      const layerRestartingPool = DesktopBackendPool.layerTest([
        {
          ...makeInstance(
            DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
            configRef,
          ),
          waitForReady: () =>
            Ref.get(stopped).pipe(
              Effect.flatMap((isStopped) => (isStopped ? Deferred.await(readyAgain) : Effect.void)),
              Effect.as(true),
            ),
        },
      ]);
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(layerRestartingPool, layerHttpClient, NodeCrypto.layerMac),
            ),
          ),
        ),
      );

      const fiber = yield* Effect.forkChild(auth.getBearerToken());
      yield* TestClock.adjust(Duration.seconds(5));
      assert.deepEqual(yield* Ref.get(requests), ["http://127.0.0.1:3773/oauth/token"]);

      yield* Ref.set(configRef, Option.some(makeConfig(3774, "new-desktop-bootstrap-token")));
      yield* Ref.set(stopped, false);
      yield* Deferred.succeed(readyAgain, undefined);
      assert.strictEqual(yield* Fiber.join(fiber), "desktop-bearer-token");
      assert.deepEqual(yield* Ref.get(requests), [
        "http://127.0.0.1:3773/oauth/token",
        "http://127.0.0.1:3774/oauth/token",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not retry a rejected bootstrap credential", () =>
    Effect.gen(function* () {
      const { auth, requestCount } = yield* makeExchange(1, () =>
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-1",
          },
          { status: 401 },
        ),
      );

      const fiber = yield* auth.getBearerToken().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(fiber);

      assert.strictEqual(error._tag, "DesktopLocalEnvironmentAuthSessionBootstrapError");
      assert.strictEqual(yield* Ref.get(requestCount), 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits through a backend that stalls for 30 seconds after it is ready", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const configRef = yield* Ref.make(Option.some(makeConfig(3773, "desktop-bootstrap-token")));
      const layerPool = DesktopBackendPool.layerTest([
        makeInstance(DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID), configRef),
      ]);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            yield* Ref.update(requestCount, (count) => count + 1);
            const now = yield* Clock.currentTimeMillis;
            return now < 30_000
              ? yield* Effect.never
              : makeSessionResponse(request, "desktop-bearer-token");
          }),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(Layer.mergeAll(layerPool, layerHttpClient, NodeCrypto.layerMac)),
          ),
        ),
      );

      const fiber = yield* auth.getBearerToken().pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(45));
      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isSuccess(result));
      assert.strictEqual(yield* Ref.get(requestCount), 4);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
