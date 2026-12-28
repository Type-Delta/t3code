// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityPlannerStepReply } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_USER_INPUT in the native trajectory.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// Match AntigravityChildWork's per-step cap when inspecting a planner response for tool calls.
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 writes "STATUS (code NNN): message". A gateway can use the HTTP code as STATUS.
// The protobuf length byte before a numeric STATUS can itself be an ASCII letter.
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\b(?:reason"?\s*:\s*"?)?QUOTA_EXHAUSTED\b/i;
const MODEL_COOLDOWN = /\bmodel_cooldown\b/i;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
// The harness refuses a history whose inline media outgrew its request budget, before any model
// call. The media sits in the native history, so every later prompt fails the same way.
const INLINE_MEDIA_BUDGET_EXCEEDED = /\bmediaresolve: request inline media budget exceeded\b/;
// Gemini rejects a saved empty, corrupted, or malformed media item with 400 INVALID_ARGUMENT and
// `reason: INVALID_MEDIA`. It sits in the native history, so every later prompt fails the same way.
const INVALID_MEDIA_MESSAGE =
  /^Unable to process input: the file or media data is empty, corrupted, or malformed\./;
const INVALID_MEDIA_GO_DETAILS =
  /Status: INVALID_ARGUMENT, Details: \[map\[[^\n]*\breason:INVALID_MEDIA\b/;
const decodeInvalidMediaError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(400),
        status: Schema.Literal("INVALID_ARGUMENT"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const isInvalidMediaErrorInfo = Schema.is(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    reason: Schema.Literal("INVALID_MEDIA"),
  }),
);
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|h|m|s)\s*)+)(?=[\s\]",}])/i;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|h|m|s)\s*)+)(?=[\s\]",}])/i;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|h|m|s)\s*)+)(?!\w|\.\d)/i;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const RESET_FIELD =
  /\b(reset_seconds|retry_after_seconds|retry_after|reset_time|reset_at|resets_at|resetsAt)"?\s*:\s*(?:"([^"]+)"|(-?\d+(?:\.\d+)?))/gi;
const COOLDOWN =
  /\b(reset|retry)\s+after\s+((?:\d+(?:\.\d+)?\s*(?:ns|us|µs|μs|ms|h|m|s)\s*)+)(?!\w|\.\d)/gi;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly plannerFinal: boolean;
  readonly blankReply: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (index: number, turnStartIndex: number, steered: boolean) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasFormat = columns.has("step_format");
    const row = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           ${hasFormat ? "step_format" : "NULL"} AS format,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const status = typeof row.status === "number" ? row.status : null;
    // A DONE planner step with tool calls still expects tool execution, not turn completion.
    let plannerFinal = row.type === PLANNER_RESPONSE_STEP_TYPE && status === DONE_STEP_STATUS;
    // A steer's reply only counts once agy has read the steer.
    if (plannerFinal && steered) {
      plannerFinal =
        typeof row.idx === "number" &&
        database
          .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
          .get(index, row.idx, USER_INPUT_STEP_TYPE) !== undefined;
    }
    let blankReply = false;
    if (plannerFinal && hasFormat) {
      if (row.format !== 0 || typeof row.idx !== "number") {
        plannerFinal = false;
      } else {
        const full = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
          )
          .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
        const reply =
          full?.payload instanceof Uint8Array
            ? antigravityPlannerStepReply(full.payload)
            : undefined;
        plannerFinal = reply?.hasToolCalls === false;
        blankReply = plannerFinal && reply?.blank === true;
      }
    }
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      status,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
      plannerFinal,
      blankReply,
    };
  };

function resetHintFrom(text: string, now: DateTime.Utc | undefined) {
  if (now === undefined) return undefined;
  const normalized = text.replace(/\\+"/g, '"');
  const parseTimestamp = (value: string): string | undefined => {
    const numeric = Number(value);
    const parsed = Number.isFinite(numeric)
      ? DateTime.make(numeric > 1e11 ? numeric : numeric * 1000)
      : DateTime.make(value);
    return Option.isSome(parsed) && DateTime.isGreaterThan(parsed.value, now)
      ? DateTime.formatIso(parsed.value)
      : undefined;
  };
  const fromDelay = (value: string | undefined) => {
    if (value === undefined) return undefined;
    let delayMs = 0;
    for (const [, amount, unit] of value
      .replace(/\s/g, "")
      .toLowerCase()
      .matchAll(GO_DURATION_PART)) {
      delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
    }
    return delayMs > 0
      ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs }))
      : undefined;
  };
  const timestamp = RESET_TIMESTAMP.exec(normalized)?.[1];
  const absoluteResetAt = timestamp === undefined ? undefined : parseTimestamp(timestamp);
  if (absoluteResetAt !== undefined) return { resetAt: absoluteResetAt };
  let relativeResetAt: string | undefined;
  let retryAt: string | undefined;
  for (const [, field, quoted, unquoted] of normalized.matchAll(RESET_FIELD)) {
    const key = field?.toLowerCase();
    const value = quoted ?? unquoted;
    if (key === undefined || value === undefined) continue;
    if (key.startsWith("retry_after")) {
      if (!value.startsWith("-")) {
        retryAt ??= fromDelay(Number.isFinite(Number(value)) ? `${value}s` : value);
      }
    } else if (key === "reset_seconds") {
      if (Number(value) > 0) relativeResetAt ??= fromDelay(`${value}s`);
    } else {
      const resetAt = parseTimestamp(value);
      if (resetAt !== undefined) return { resetAt };
      if (key === "reset_time") relativeResetAt ??= fromDelay(value);
    }
  }
  for (const [, kind, value] of normalized.matchAll(COOLDOWN)) {
    if (kind?.toLowerCase() === "reset") relativeResetAt ??= fromDelay(value);
    else retryAt ??= fromDelay(value);
  }
  const resetAt =
    relativeResetAt ??
    fromDelay(RESET_DELAY.exec(normalized)?.[1]) ??
    fromDelay(RESETS_IN.exec(normalized)?.[1]);
  if (resetAt !== undefined) return { resetAt };
  retryAt ??= fromDelay(RETRY_DELAY.exec(normalized)?.[1]);
  return retryAt === undefined
    ? undefined
    : { resetAt: retryAt, resetAtSource: "retry_after" as const };
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function* errorJsonBodies(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json !== undefined) yield json;
  }
}

function verificationErrorInfo(text: string) {
  for (const json of errorJsonBodies(text)) {
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function isInvalidMedia(text: string, httpStatus: string, message: string, status: string) {
  if (httpStatus !== "400" || status !== "INVALID_ARGUMENT") return false;
  if (INVALID_MEDIA_MESSAGE.test(message.trim()) || INVALID_MEDIA_GO_DETAILS.test(text))
    return true;
  for (const json of errorJsonBodies(text)) {
    const response = Option.getOrUndefined(decodeInvalidMediaError(json));
    if (response?.error.details.some(isInvalidMediaErrorInfo)) return true;
  }
  return false;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text) || MODEL_COOLDOWN.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? (MODEL_COOLDOWN.test(text) ? "MODEL_COOLDOWN" : "QUOTA_EXHAUSTED"),
        retryable: true,
        ...resetHintFrom(text, now),
      }),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  if (INLINE_MEDIA_BUDGET_EXCEEDED.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation holds more images, audio or video than it can send to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INLINE_MEDIA_BUDGET_EXCEEDED",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  if (apiError === null) {
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      const failure = makeProviderFailure({
        class: "transport_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        code: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        retryable: true,
      });
      return step?.reachedModel === true
        ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
        : reusable(failure);
    }
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, status] = apiError;
  if (isInvalidMedia(text, httpStatus!, message!, status!)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation contains empty or corrupted media and can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_MEDIA",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const rateLimited =
    httpStatus === "429" ||
    status?.toUpperCase() === "RESOURCE_EXHAUSTED" ||
    MODEL_COOLDOWN.test(text) ||
    QUOTA_EXHAUSTED.test(text);
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    ...resetHintFrom(text, now),
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

// agy retries an empty answer itself, but takes one of only whitespace as final.
const BLANK_REPLY = {
  failure: makeProviderFailure({
    class: "provider_error",
    message: "Antigravity ended this turn without an answer. Retry this turn.",
    code: "EMPTY_RESPONSE",
    retryable: true,
  }),
  threadDisposition: "reusable",
  blankReply: true,
  // A bare "continue" can start new work instead of giving the missing answer.
  resumeWith:
    "Your last reply was blank. Reply with your answer now, or carry on if the work is not finished.",
} as const;

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean },
) => Effect.Effect<ReturnType<typeof turnFailure> | typeof BLANK_REPLY | "completed">;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
}

// Where each check's prompt started, so a prompt-steer can read the whole turn.
const promptBaselines = new WeakMap<PromptOutcomeCheck, PromptBaseline>();

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  turnStart?: PromptOutcomeCheck,
) {
  const typedOnly: PromptOutcomeCheck = (result) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const turnBaseline = turnStart === undefined ? undefined : promptBaselines.get(turnStart);
  const turnStartIndex =
    turnBaseline !== undefined &&
    turnBaseline.root === before.root &&
    turnBaseline.sessionId === sessionId &&
    turnBaseline.startIndex <= startIndex &&
    (turnBaseline.identity === undefined ||
      (before.identity !== undefined &&
        turnBaseline.identity.dev === before.identity.dev &&
        turnBaseline.identity.ino === before.identity.ino))
      ? turnBaseline.startIndex
      : startIndex;
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean },
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const step = sameFile
      ? yield* readSteps(
          after.path,
          lastStepAfter(startIndex, turnStartIndex, turnStart !== undefined),
        ).pipe(
          Effect.tapError(() =>
            Effect.logWarning("Could not read the Antigravity session log after the prompt."),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    // Retired prompts still need a valid anchor for relative reset hints.
    const retired = options?.retired === true;
    // Retired checks may happen after the provider error, but a current anchor still
    // preserves relative reset hints (the server only needs a usable resume time).
    const now = yield* DateTime.now;
    const failure = turnFailure(result.stopReason, step, now);
    if (failure !== undefined) return failure;
    // The reply finished but session/prompt never answered.
    if (retired) return step?.plannerFinal === true ? ("completed" as const) : undefined;
    return step?.blankReply === true && result.stopReason === "end_turn" ? BLANK_REPLY : undefined;
  });
  promptBaselines.set(check, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});
