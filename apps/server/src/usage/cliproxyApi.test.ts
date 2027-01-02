import * as Layer from "effect/Layer";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
// oxlint-disable t3code/no-test-in-loop -- These cases intentionally exercise independent API responses.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { creditRedeemRequestId, makeCliproxyApi } from "./cliproxyApi.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { make as makeUsageLimitSources } from "./UsageLimitSources.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// CLIProxyAPI 8.2.0 serves the same handlers only under these routes.
const V8_TO_V0_ROUTES: Record<string, string> = {
  "/v8/management/credentials": "/v0/management/auth-files",
  "/v8/management/credentials/models": "/v0/management/auth-files/models",
  "/v8/management/requests/api-call": "/v0/management/api-call",
  "/v8/management/routing/cooldown/reset": "/v0/management/reset-quota",
};

function fixture(
  options: {
    accounts?: Array<unknown>;
    upstream?: (request: RequestBody) => {
      status: number;
      body?: unknown;
      rawBody?: string;
      delayMs?: number;
    };
    managementStatus?: (key: string, path: string) => number;
    models?: (name: string) => Response;
    v8Only?: boolean;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const requested = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path: requested, ...(body ? { body } : {}) });
      const status =
        options.managementStatus?.(request.headers.authorization ?? "", requested) ?? 200;
      if (status !== 200) return HttpClientResponse.fromWeb(request, Response.json({}, { status }));
      const path = options.v8Only ? V8_TO_V0_ROUTES[requested] : requested;
      if (path === undefined)
        return HttpClientResponse.fromWeb(
          request,
          new Response("404 page not found", { status: 404 }),
        );
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(request, Response.json({}));
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    reset_after_seconds: 60,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      if (upstream.delayMs) yield* Effect.sleep(upstream.delayMs);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          status_code: upstream.status,
          body: upstream.rawBody ?? encodeJson(upstream.body),
        }),
      );
    }),
  );
  return {
    requests,
    http,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

describe("CLIProxyAPI hub failures", () => {
  it.effect("does not follow a redirect from the hub", () =>
    Effect.gen(function* () {
      const redirectModes: Array<string | undefined> = [];
      // Stands in for fetch: following the hub's redirect would reach a host that answers.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(NodeCrypto.layer),
      );
      yield* Effect.flip(api.readAccounts(config));
      expect(redirectModes).toEqual(["error"]);
    }),
  );

  it.effect("says when the hub does not answer in time", () =>
    Effect.gen(function* () {
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.never),
        ),
      );
      const pending = yield* Effect.flip(api.readAccounts(config)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(pending);
      expect(error.detail).toContain("did not answer within 15 seconds");
    }),
  );

  it.effect("keeps a malformed account list generic", () =>
    Effect.gen(function* () {
      const test = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ nope: "hub-internal" })),
        ),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HttpClient.HttpClient, test),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toBe("The hub could not list accounts.");
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result.map((account) => account.workspaceId)).toEqual(["account-a", "account-b"]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          {
            id: "secondary",
            usedPercent: 78,
            kind: "weekly",
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html?tab=accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("anchors relative resets to the usage response even when credits fail later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, delayMs: 1500, body: { token: "do-not-publish" } }
            : {
                status: 200,
                delayMs: 375,
                body: {
                  rate_limit: {
                    primary_window: { used_percent: 12, reset_after_seconds: 3600 },
                    secondary_window: {
                      used_percent: 45,
                      reset_at: null,
                      reset_after_seconds: 86400,
                    },
                  },
                },
              },
      });
      const api = yield* test.api;
      const read = yield* Effect.forkChild(api.readAccounts(config));
      // Quota requests to one hub run one at a time.
      yield* TestClock.adjust("10 seconds");
      const { accounts: result } = yield* Fiber.join(read);
      expect(result[0]?.usageLimits.checkedAt).toBe("2026-09-06T16:00:00.000Z");
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "primary", usedPercent: 12, resetsAt: "2026-09-06T17:00:00.375Z" },
        { id: "secondary", usedPercent: 45, resetsAt: "2026-09-07T16:00:00.375Z" },
      ]);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : {
                      rate_limit: {
                        primary_window: { used_percent: 12, reset_after_seconds: "bad" },
                      },
                    },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[1]?.usageLimits.windows[0]?.resetsAt).toBeUndefined();
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "cursor", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect.each([
    { name: "a refused xAI call", provider: "xai", status: 403, body: { error: "denied" } },
    { name: "a malformed xAI answer", provider: "xai", status: 200, body: { config: "x" } },
  ])("reports $name as unreadable", ({ provider, status, body }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: `${provider}.json`, auth_index: "a", provider }],
        upstream: () => ({ status, body }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }),
  );

  it.effect("skips accounts of providers the hub table does not know", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kiro.json", auth_index: "k", provider: "kiro", email: "k@example.com" },
          // Antigravity only allows ACP clients, so its internal quota API is never called.
          { id: "antigravity.json", auth_index: "g", provider: "antigravity", project_id: "p" },
          { ...accounts[0]!, provider: "claude" },
        ],
        upstream: () => ({ status: 200, body: { five_hour: { utilization: 1, resets_at: null } } }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result.map((account) => account.driver)).toEqual(["claudeAgent"]);
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("k");
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("g");
    }),
  );

  it.effect("deduplicates account redemption without sending credit_id or clearing cooldowns", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: creditRedeemRequestId("account-b", "credit-b"),
        }),
      );
      expect(test.requests.some((request) => request.path.endsWith("/reset-quota"))).toBe(false);
    }),
  );

  for (const [code, outcome] of [
    ["nothing_to_reset", "nothingToReset"],
    ["no_credit", "noCredit"],
    ["already_redeemed", "alreadyRedeemed"],
  ] as const) {
    it.effect(`reports ${code} accurately`, () =>
      Effect.gen(function* () {
        const test = fixture({ upstream: () => ({ status: 200, body: { code } }) });
        const api = yield* test.api;
        expect(yield* api.consume(config, "first.json", "credit")).toEqual({ outcome });
        expect(test.requests.some((request) => request.path.endsWith("/reset-quota"))).toBe(false);
      }),
    );
  }

  for (const rawBody of ["", "{}", '{"code":"new_success"}', "not JSON"]) {
    it.effect(
      `accepts a successful redemption with unfamiliar body ${JSON.stringify(rawBody)}`,
      () =>
        Effect.gen(function* () {
          const test = fixture({ upstream: () => ({ status: 200, rawBody }) });
          const api = yield* test.api;
          expect(yield* api.consume(config, "first.json", "credit")).toEqual({
            outcome: "accepted",
          });
          expect(test.requests).toHaveLength(2);
        }),
    );
  }
  it.effect("reads and redeems over the v8 routes of a hub that retired v0", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        v8Only: true,
        models: () => Response.json({ models: [{ id: "gpt-6.3-astra" }] }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "secondary", usedPercent: 78, kind: "weekly" },
      ]);
      expect(result[0]?.models).toEqual(["gpt-6.3-astra"]);
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(test.requests.at(-1)).toMatchObject({
        path: "/v8/management/requests/api-call",
        body: { auth_index: "b", url: expect.stringMatching(/\/consume$/) },
      });
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({ accounts: [], unreadProviders: [] });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "gemini.json", auth_index: "g", provider: "antigravity" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["antigravity", "kimi-ai"],
      });
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("keeps the same redemption id after an uncertain upstream failure", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const test = fixture({
        upstream: () =>
          ++attempts === 1
            ? { status: 503, body: {} }
            : { status: 200, body: { code: "already_redeemed" } },
      });
      const api = yield* test.api;
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(yield* api.consume(config, "first.json", "credit")).toEqual({
        outcome: "alreadyRedeemed",
      });
      const data = test.requests
        .filter((request) => request.body?.url?.endsWith("/consume"))
        .map((request) => request.body?.data);
      expect(data[0]).toBe(data[1]);
      expect(test.requests.some((request) => request.path.endsWith("/reset-quota"))).toBe(false);
    }),
  );

  it.effect("rejects unknown accounts without forwarding a redemption", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      const result = yield* api.consume(config, "missing.json", "credit").pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(test.requests).toHaveLength(1);
    }),
  );

  for (const status of [401, 403]) {
    it.effect(`pauses all management calls after HTTP ${status} until credentials change`, () =>
      Effect.gen(function* () {
        const test = fixture({
          managementStatus: (key) => (key === "Bearer corrected-key" ? 200 : status),
        });
        const api = yield* test.api;
        const failure = yield* api.readAccounts(config).pipe(Effect.result);
        expect(failure._tag).toBe("Failure");
        if (failure._tag === "Failure") expect(failure.failure.detail).toContain(`HTTP ${status}`);
        for (let i = 0; i < 6; i++) yield* api.readAccounts(config).pipe(Effect.result);
        yield* api.consume(config, "first.json", "credit").pipe(Effect.result);
        yield* api.readAccounts({ ...config }).pipe(Effect.result);
        expect(test.requests).toHaveLength(1);
        yield* api
          .readAccounts({ ...config, url: "http://another-hub.test:8317" })
          .pipe(Effect.result);
        expect(test.requests).toHaveLength(2);
        const { accounts: result } = yield* api.readAccounts({
          ...config,
          managementKey: "corrected-key",
        });
        expect(result).toHaveLength(2);
        expect(result[0]?.usageLimits.windows).toHaveLength(1);
      }),
    );
  }

  it.effect(
    "continues refreshing after transient management errors and upstream authentication errors",
    () =>
      Effect.gen(function* () {
        let status = 503;
        const test = fixture({
          managementStatus: () => status,
          upstream: () => ({ status: 401, body: {} }),
        });
        const api = yield* test.api;
        yield* api.readAccounts(config).pipe(Effect.result);
        yield* api.readAccounts(config).pipe(Effect.result);
        expect(test.requests).toHaveLength(2);
        status = 200;
        expect((yield* api.readAccounts(config)).accounts[0]?.usageLimits.unavailable?.reason).toBe(
          "probeFailed",
        );
        expect((yield* api.readAccounts(config)).accounts[0]?.usageLimits.unavailable?.reason).toBe(
          "probeFailed",
        );
        expect(
          test.requests.filter((request) => !request.path.endsWith("/auth-files/models")),
        ).toHaveLength(8);
        expect(
          test.requests.filter((request) => request.path.endsWith("/auth-files/models")),
        ).toHaveLength(4);
      }),
  );

  it.effect("stops queued account probes when management access fails during a refresh", () =>
    Effect.gen(function* () {
      const test = fixture({
        managementStatus: (_, path) => (path.endsWith("auth-files") ? 200 : 401),
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts(config).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.detail).toContain("paused");
      yield* Effect.forEach(
        Array.from({ length: 8 }),
        () => api.readAccounts(config).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(test.requests).toHaveLength(2);
    }),
  );

  it.effect("pauses quota reads after the optional model endpoint denies the key", () =>
    Effect.gen(function* () {
      const test = fixture({
        managementStatus: (_, path) => (path.endsWith("/auth-files/models") ? 403 : 200),
      });
      const api = yield* test.api;
      const error = yield* api.readAccounts(config).pipe(Effect.flip);
      expect(error.detail).toContain("HTTP 403");
      const requestCount = test.requests.length;
      expect(
        test.requests.filter((request) => request.path.endsWith("/auth-files/models")),
      ).toHaveLength(1);
      yield* api.readAccounts(config).pipe(Effect.flip);
      expect(test.requests).toHaveLength(requestCount);
    }),
  );

  it.effect("does not interpret blank percentages as zero usage", () =>
    Effect.gen(function* () {
      const api = yield* fixture({
        upstream: () => ({
          status: 200,
          body: {
            rate_limit: {
              primary_window: { used_percent: "  " },
              secondary_window: { used_percent: "" },
            },
          },
        }),
      }).api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows).toEqual([]);
      expect(result[0]?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }),
  );

  for (const limits of [
    null,
    "malformed",
    [null, { kind: "weekly_scoped", percent: "85", scope: { model: { display_name: "Sonnet" } } }],
  ]) {
    it.effect(`keeps Claude windows with optional limits ${JSON.stringify(limits)}`, () =>
      Effect.gen(function* () {
        const api = yield* fixture({
          accounts: [null, { ...accounts[0]!, provider: "claude", id_token: null }],
          upstream: () => ({
            status: 200,
            body: {
              five_hour: { utilization: "10", resets_at: { unexpected: true } },
              seven_day: { utilization: "invalid" },
              spend: { enabled: true, used: "invalid" },
              extra_usage: { is_enabled: true, used_credits: "invalid" },
              limits,
            },
          }),
        }).api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result).toHaveLength(1);
        expect(result[0]?.usageLimits.windows[0]).toMatchObject({
          id: "five_hour",
          usedPercent: 10,
        });
        expect(result[0]?.usageLimits.windows[0]?.resetsAt).toBeUndefined();
        expect(result[0]?.usageLimits.windows).toHaveLength(Array.isArray(limits) ? 2 : 1);
      }),
    );
  }

  it.effect("keeps usable Codex fields and credits despite malformed optional data", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const api = yield* fixture({
        accounts: [
          { ...accounts[0]!, id_token: { chatgpt_account_id: "account-a", plan_type: "free" } },
        ],
        upstream: (request) => ({
          status: 200,
          body: request.url?.endsWith("rate-limit-reset-credits")
            ? { credits: [null, { id: "invalid" }, credit("usable")] }
            : {
                plan_type: { unknown: true },
                rate_limit: {
                  primary_window: {
                    used_percent: "20",
                    reset_at: "invalid",
                    reset_after_seconds: "60",
                    limit_window_seconds: -1,
                  },
                  secondary_window: { used_percent: "invalid" },
                },
              },
        }),
      }).api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.plan).toBe("ChatGPT Free Subscription");
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "primary", usedPercent: 20, kind: "monthly", resetsAt: "2026-09-06T16:01:00.000Z" },
      ]);
      expect(result[0]?.usageLimits.resetCredits?.availableCount).toBe(1);
    }),
  );

  it.effect(
    "reports unavailable usage rather than inventing windows from missing percentages",
    () =>
      Effect.gen(function* () {
        const api = yield* fixture({
          upstream: () => ({ status: 200, body: { plan_type: "pro", rate_limit: null } }),
        }).api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result[0]?.usageLimits.windows).toEqual([]);
        expect(result[0]?.usageLimits.unavailable?.reason).toBe("probeFailed");
      }),
  );

  it.effect("refreshes usage and credits after an accepted redemption", () =>
    Effect.gen(function* () {
      const sourceId = UsageLimitSourceId.make("hub");
      let consumed = false;
      const test = fixture({
        accounts: [accounts[0]!],
        upstream: (request) => {
          if (request.url?.endsWith("/consume")) {
            consumed = true;
            return { status: 200, rawBody: "" };
          }
          return {
            status: 200,
            body: request.url?.endsWith("rate-limit-reset-credits")
              ? { credits: consumed ? [] : [credit("first")] }
              : { rate_limit: { primary_window: { used_percent: consumed ? 0 : 100 } } },
          };
        },
      });
      const service = yield* makeUsageLimitSources.pipe(
        Effect.provideService(HttpClient.HttpClient, test.http),
        Effect.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Supplies the provider registry at the external usage-service boundary.
          Layer.mergeAll(Layer.mock(SecretResolver.SecretResolver)({}), NodeCrypto.layer),
        ),
      );
      yield* Stream.runHead(
        service.streamChanges.pipe(Stream.filter((sources) => sources[0]?.accounts.length === 1)),
      );
      expect((yield* service.current)[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(
        100,
      );
      expect(
        yield* service.consumeResetCredit({ sourceId, accountId: "first.json", creditId: "first" }),
      ).toEqual({ outcome: "accepted" });
      const limits = (yield* service.current)[0]?.accounts[0]?.usageLimits;
      expect(limits?.windows[0]?.usedPercent).toBe(0);
      expect(limits?.resetCredits?.availableCount).toBe(0);
      expect(
        test.requests.filter((request) => request.body?.url?.endsWith("/consume")),
      ).toHaveLength(1);
      expect(test.requests.some((request) => request.path.endsWith("/reset-quota"))).toBe(false);
    }).pipe(
      Effect.provide(
        BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              usageLimitSources: { [UsageLimitSourceId.make("hub")]: config },
            }),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );
});
