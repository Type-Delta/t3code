// oxlint-disable effecttsgo/node-builtin-import -- UUIDv5 hashing is synchronous and stable across retries.
import * as NodeCrypto from "node:crypto";

import { ForwardCompatibleArray, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

// Optional upstream fields must not discard otherwise usable account/window data.
const forgivingOptional = <S extends Schema.Constraint>(schema: S) =>
  Schema.NullOr(schema).pipe(
    Schema.catchDecoding<Schema.NullOr<S>>(() => Effect.succeedSome(null)),
    Schema.optional,
  );
const UsageNumber = Schema.Union([
  Schema.Finite,
  TrimmedNonEmptyString.pipe(Schema.decodeTo(Schema.FiniteFromString)),
]);
const NonNegativeUsageNumber = UsageNumber.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveUsageNumber = UsageNumber.check(Schema.isGreaterThan(0));
/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFile = Schema.Struct({
  id: TrimmedNonEmptyString,
  auth_index: TrimmedNonEmptyString,
  provider: TrimmedNonEmptyString,
  email: forgivingOptional(TrimmedNonEmptyString),
  disabled: Schema.optional(Schema.Boolean),
  project_id: forgivingOptional(Schema.String),
  id_token: forgivingOptional(
    Schema.Struct({
      chatgpt_account_id: forgivingOptional(TrimmedNonEmptyString),
      plan_type: forgivingOptional(TrimmedNonEmptyString),
      chatgpt_plan_type: forgivingOptional(TrimmedNonEmptyString),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: ForwardCompatibleArray(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const CodexWindow = Schema.Struct({
  used_percent: UsageNumber,
  reset_at: forgivingOptional(PositiveUsageNumber),
  reset_after_seconds: forgivingOptional(NonNegativeUsageNumber),
  limit_window_seconds: forgivingOptional(PositiveUsageNumber),
});
const CodexUsage = Schema.Struct({
  plan_type: forgivingOptional(TrimmedNonEmptyString),
  rate_limit: forgivingOptional(
    Schema.Struct({
      primary_window: forgivingOptional(CodexWindow),
      secondary_window: forgivingOptional(CodexWindow),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: forgivingOptional(UsageNumber),
  resets_at: forgivingOptional(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: forgivingOptional(ClaudeWindow),
  seven_day: forgivingOptional(ClaudeWindow),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: forgivingOptional(
    Schema.Struct({
      is_enabled: Schema.Boolean,
      monthly_limit: Schema.NullOr(Schema.Number),
      used_credits: Schema.NullOr(Schema.Number),
      utilization: Schema.NullOr(Schema.Number),
    }),
  ),
  limits: forgivingOptional(
    ForwardCompatibleArray(
      Schema.Struct({
        kind: Schema.String,
        percent: forgivingOptional(UsageNumber),
        resets_at: forgivingOptional(Schema.String),
        scope: forgivingOptional(
          Schema.Struct({
            model: forgivingOptional(Schema.Struct({ display_name: TrimmedNonEmptyString })),
          }),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: ForwardCompatibleArray(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = transportErrorCode(error);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const toSourceError = (error: unknown) =>
  isUsageLimitSourceError(error)
    ? error
    : new UsageLimitSourceError({ detail: describeManagementFailure(error) });

// Both APIs take the same requests and give the same answers.
const V0_ROUTES = {
  accounts: "v0/management/auth-files",
  accountModels: "v0/management/auth-files/models",
  apiCall: "v0/management/api-call",
};
const V8_ROUTES: typeof V0_ROUTES = {
  accounts: "v8/management/credentials",
  accountModels: "v8/management/credentials/models",
  apiCall: "v8/management/requests/api-call",
};
/** A hub with the API its account list answered on, which the rest of the operation keeps. */
type ConnectedHub = CliproxyHub & { readonly routes: typeof V0_ROUTES };

const isMissingRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  error.reason.response.status === 404;
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
export function creditRedeemRequestId(accountId: string, creditId: string): string {
  const bytes = NodeCrypto.createHash("sha1")
    .update(Buffer.from("6f1c2a9e2d4b4c1e9a7f3b8d5e0c1a42", "hex"))
    .update(`${accountId}:${creditId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [[usage, receivedAtMs], available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(
          Effect.flatMap(decodeCodexUsage),
          Effect.zip(Clock.currentTimeMillis),
        ),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt:
              window.reset_at ??
              (window.reset_after_seconds == null
                ? null
                : receivedAtMs / 1000 + window.reset_after_seconds),
            ...(window.limit_window_seconds == null
              ? {}
              : { windowDurationMins: Math.ceil(window.limit_window_seconds / 60) }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const rateLimits = {
          five_hour: usage.five_hour
            ? {
                ...usage.five_hour,
                utilization: usage.five_hour.utilization ?? null,
                resets_at: usage.five_hour.resets_at ?? null,
              }
            : null,
          seven_day: usage.seven_day
            ? {
                ...usage.seven_day,
                utilization: usage.seven_day.utilization ?? null,
                resets_at: usage.seven_day.resets_at ?? null,
              }
            : null,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
    },
  ],
  [
    "xai",
    {
      // Grok Build logins report as the cursor driver; the legacy grok driver is retired.
      driver: ProviderDriverKind.make("cursor"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const managementLocks = new Map<string, Semaphore.Semaphore>();
  const routingLocks = new Map<string, Semaphore.Semaphore>();
  const denied = new Map<string, { key: string; error: UsageLimitSourceError }>();
  const digest = yield* Digest.Digest;

  const send = Effect.fn("CliproxyApi.management")(
    function* (hub: CliproxyHub, path: string, body?: unknown) {
      const previous = denied.get(hub.url);
      if (previous?.key === hub.managementKey) return yield* previous.error;
      if (previous !== undefined) denied.delete(hub.url);
      const url = yield* Effect.try({
        try: () => {
          const base = new URL(hub.url);
          // Users often paste the hub's web panel URL, which ends in management.html.
          base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
          return new URL(path, base).toString();
        },
        catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
      });
      const request = (
        body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
      ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
      return yield* client
        .execute(
          body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        )
        .pipe(
          Effect.tap((response) => {
            if (response.status !== 401 && response.status !== 403) return Effect.void;
            const error = new UsageLimitSourceError({
              detail: `The hub denied management access (HTTP ${response.status}). Requests are paused until the hub URL or management key changes.`,
            });
            denied.set(hub.url, { key: hub.managementKey, error });
            return Effect.fail(error);
          }),
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("15 seconds"),
        );
    },
    (effect, hub, path, _body?: unknown) => {
      // Keep routing requests off the quota queue while sharing the denial cache.
      const route = path.split("?", 1)[0];
      const locks =
        route === V0_ROUTES.accountModels || route === V8_ROUTES.accountModels
          ? routingLocks
          : managementLocks;
      let lock = locks.get(hub.url);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(hub.url, lock);
      }
      return lock.withPermits(1)(effect);
    },
  );

  const management = (hub: CliproxyHub, path: string, body?: unknown) =>
    send(hub, path, body).pipe(Effect.mapError(toSourceError));

  // v0 goes first: CLIProxyAPI 8.2.0+ answers its retired v0 routes with 404, while gateways that
  // copy only the v0 API refuse v8 in many ways (Magpie's read-only keys get 403).
  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const list = (routes: typeof V0_ROUTES) =>
      send(hub, routes.accounts).pipe(Effect.map((response) => ({ routes, response })));
    const { routes, response } = yield* list(V0_ROUTES).pipe(
      Effect.catchIf(isMissingRoute, () => list(V8_ROUTES)),
      Effect.mapError(toSourceError),
    );
    const connected: ConnectedHub = { ...hub, routes };
    return { hub: connected, files: (yield* decodeAuthFiles(response)).files };
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: ConnectedHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `${hub.routes.accountModels}?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: ConnectedHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    rateLimitDetail: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, hub.routes.apiCall, {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail:
          response.status_code === 429
            ? rateLimitDetail
            : `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: ConnectedHub,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const call: HubCall = (url, data) =>
      apiCall(
        hub,
        account,
        provider.header(account),
        url,
        "The provider is rate-limiting usage checks for this account. T3 Code retries on the next refresh.",
        data,
      );
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.map((result) =>
        result.usageLimits.windows.length > 0
          ? result
          : {
              ...result,
              usageLimits: {
                ...result.usageLimits,
                unavailable: {
                  reason: "probeFailed" as const,
                  message: "The hub returned no readable usage windows.",
                },
              },
            },
      ),
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    config: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const { hub, files: accounts } = yield* authFiles(config).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const readable = accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider && !account.disabled ? [{ account, provider }] : [];
    });
    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models] = yield* Effect.all(
      [
        Effect.forEach(readable, ({ account, provider }) => readAccount(hub, account, provider), {
          concurrency: 16,
        }),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    const failure = denied.get(hub.url);
    if (failure?.key === hub.managementKey) return yield* failure.error;
    return {
      accounts: readings.map((reading, index) => {
        const listed = models[index];
        return listed && Option.isSome(listed) ? { ...reading, models: listed.value } : reading;
      }),
      unreadProviders,
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    config: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const { hub, files } = yield* authFiles(config);
      const account = files.find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        "The provider is rate-limiting reset-credit redemptions for this account. Try again later.",
        {
          redeem_request_id: creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ),
        },
      );
      const response = yield* decodeConsumeResponse(body).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (!response) return { outcome: "accepted" } as const;
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      return { outcome };
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  return { readAccounts, consume };
});
