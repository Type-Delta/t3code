import type {
  ProviderUsageLimitsUpdate,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type * as CodexErrors from "effect-codex-app-server/errors";

import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { planUsageWindows } from "@t3tools/shared/usageLimits";

interface CodexRateLimitWindow {
  readonly usedPercent: number;
  readonly resetsAt?: number | null;
  readonly windowDurationMins?: number | null;
}

export interface CodexRateLimitSnapshot {
  readonly limitId?: string | null;
  readonly planType?: string | null;
  readonly rateLimitReachedType?: string | null;
  readonly primary?: CodexRateLimitWindow | null;
  readonly secondary?: CodexRateLimitWindow | null;
  readonly individualLimit?: {
    readonly remainingPercent: number;
    readonly resetsAt: number;
  } | null;
}

export interface CodexResetCreditsSummary {
  readonly availableCount: number;
  readonly credits?: ReadonlyArray<{
    readonly status: string;
    readonly expiresAt?: number | null;
  }> | null;
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function kindForDuration(mins: number): ServerProviderUsageWindow["kind"] {
  if (mins >= MONTH_MINS) return "monthly";
  if (mins >= WEEK_MINS) return "weekly";
  return "session";
}

function labelForKind(kind: ServerProviderUsageWindow["kind"]): string {
  return kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";
}

/** primary/secondary are positions; without windowDurationMins, paid plans use 5-hour/weekly windows and Free/Go use monthly. */
function codexRateLimitsToWindows(
  snapshot: CodexRateLimitSnapshot,
): ReadonlyArray<ServerProviderUsageWindow> {
  // Keep model-specific limits out of main allowance rows; older CLIs omit limit IDs.
  if (snapshot.limitId && snapshot.limitId !== "codex") return [];
  const isMonthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
  const positions = [
    ["primary", snapshot.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", snapshot.secondary, WEEK_MINS],
  ] as const;
  const windows: ServerProviderUsageWindow[] = [];
  for (const [id, window, fallbackMins] of positions) {
    if (!window || !Number.isFinite(window.usedPercent)) continue;
    const windowDurationMins =
      typeof window.windowDurationMins === "number" ? window.windowDurationMins : fallbackMins;
    const kind = kindForDuration(windowDurationMins);
    const resetsAt = isoFromEpochSeconds(window.resetsAt);
    windows.push({
      id,
      kind,
      label: labelForKind(kind),
      usedPercent: clampPercent(window.usedPercent),
      windowDurationMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const individualLimit = snapshot.individualLimit;
  if (individualLimit && Number.isFinite(individualLimit.remainingPercent)) {
    const resetsAt = isoFromEpochSeconds(individualLimit.resetsAt);
    windows.push({
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: clampPercent(100 - individualLimit.remainingPercent),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows;
}

function codexResetCreditsToContract(
  summary: CodexResetCreditsSummary | null | undefined,
): ServerProviderResetCredits | undefined {
  if (!summary) return undefined;
  const expiries = (summary.credits ?? [])
    .filter((credit) => credit.status === "available")
    .map((credit) => credit.expiresAt)
    .filter((value): value is number => typeof value === "number");
  const nextExpiresAt =
    expiries.length > 0 ? isoFromEpochSeconds(Math.min(...expiries)) : undefined;
  return {
    availableCount: Math.max(0, summary.availableCount),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
  };
}

export function codexRateLimitsToLimits(input: {
  readonly snapshot: CodexRateLimitSnapshot;
  readonly rateLimitsByLimitId?:
    | Readonly<Record<string, CodexRateLimitSnapshot>>
    | null
    | undefined;
  readonly resetCredits?: CodexResetCreditsSummary | null | undefined;
  readonly checkedAt: string;
}): ServerProviderUsageLimits {
  const resetCredits = codexResetCreditsToContract(input.resetCredits);
  const windows = codexRateLimitsToWindows(input.rateLimitsByLimitId?.codex ?? input.snapshot);
  return {
    ...makeUsageLimits({
      checkedAt: input.checkedAt,
      windows,
    }),
    ...(resetCredits ? { resetCredits } : {}),
  };
}

export function codexRateLimitsToUpdate(
  snapshot: CodexRateLimitSnapshot,
  previous?: CodexRateLimitSnapshot,
): ProviderUsageLimitsUpdate | undefined {
  const previousWindows = previous ? codexRateLimitsToWindows(previous) : [];
  // Token ticks repeat session-cached limits that may predate an account probe or reset.
  const windows = codexRateLimitsToWindows(snapshot).filter((window) => {
    const existing = previousWindows.find((candidate) => candidate.id === window.id);
    return (
      !existing ||
      existing.kind !== window.kind ||
      existing.usedPercent !== window.usedPercent ||
      existing.resetsAt !== window.resetsAt ||
      existing.windowDurationMins !== window.windowDurationMins
    );
  });
  return windows.length > 0 ? { windows } : undefined;
}

export function codexRateLimitsFailureMessage(error: CodexErrors.CodexAppServerError): string {
  switch (error._tag) {
    case "CodexAppServerRequestError":
      return `Codex could not read usage (JSON-RPC ${error.code}).`;
    case "CodexAppServerSpawnError":
      return "Codex could not be started to read usage.";
    case "CodexAppServerProcessExitedError":
      return "Codex exited before it could report usage.";
    default:
      return "Codex did not answer the usage request.";
  }
}

/** Rate-limit notifications are partial: omitted fields preserve earlier session values. */
export function mergeCodexRateLimits(
  previous: CodexRateLimitSnapshot | undefined,
  update: CodexRateLimitSnapshot,
): CodexRateLimitSnapshot | undefined {
  // Model-specific snapshots must not overwrite the main allowance.
  if (update.limitId && update.limitId !== "codex") return previous;
  if (!previous) return update;
  return {
    ...previous,
    ...(update.limitId !== undefined ? { limitId: update.limitId } : {}),
    ...(update.planType !== undefined ? { planType: update.planType } : {}),
    ...(update.rateLimitReachedType !== undefined
      ? { rateLimitReachedType: update.rateLimitReachedType }
      : {}),
    ...(update.primary !== undefined ? { primary: update.primary } : {}),
    ...(update.secondary !== undefined ? { secondary: update.secondary } : {}),
    ...(update.individualLimit !== undefined ? { individualLimit: update.individualLimit } : {}),
  };
}

export function activeCodexUsageLimit(
  snapshot: CodexRateLimitSnapshot | undefined,
  now?: DateTime.Utc,
) {
  if (!snapshot) return undefined;
  const nowMs = now === undefined ? undefined : DateTime.toEpochMillis(now);
  let resetAt: string | undefined;
  for (const window of planUsageWindows("codex", codexRateLimitsToWindows(snapshot))) {
    if (window.usedPercent < 100) continue;
    // All exhausted windows must reset before a continuation can run.
    if (!window.resetsAt) return { resetAt: null };
    if (nowMs !== undefined && Date.parse(window.resetsAt) <= nowMs) continue;
    if (resetAt === undefined || Date.parse(window.resetsAt) > Date.parse(resetAt)) {
      resetAt = window.resetsAt;
    }
  }
  return resetAt === undefined ? undefined : { resetAt };
}

export function codexUsageLimitResetAt(
  snapshot: CodexRateLimitSnapshot | undefined,
): string | null {
  return activeCodexUsageLimit(snapshot)?.resetAt ?? null;
}

const CODEX_RESET_TEXT =
  /[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2})(?:\s*([AP]M))?\.?/;
const CODEX_COOLDOWN =
  /\b(reset(?:s\s+in|\s+after)|retry\s+after)\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)(?!\w|\.\d)/gi;
const CODEX_RESET_FIELD =
  /"?\b(reset_seconds|reset_time|retry_after(?:_seconds)?|retryDelay|reset_at|resets_at|resetsAt|quotaResetDelay|quotaResetTimeStamp)"?\s*:\s*(?:"([^"]+)"|((?:\d+(?:\.\d+)?\s*[hms]\s*)+|-?\d+(?:\.\d+)?))/gi;
// The Retry-After deadline Codex adds once it gives up on 429s.
const CODEX_RETRY_AT_TEXT = /[Tt]ry again at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC\./;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The zone Codex prints reset times in: its own `TZ`, else the server's. */
export function codexTimeZone(
  environment: Readonly<Record<string, string | undefined>>,
): DateTime.TimeZone {
  return Option.getOrElse(
    DateTime.zoneMakeNamed(environment.TZ?.replace(/^:/, "") ?? ""),
    DateTime.zoneMakeLocal,
  );
}

/**
 * Codex writes a usage limit's reset into its error text in its own local time:
 * "Try again at 3:37 PM." for today, else "try again at Nov 11th, 2026 3:37 PM.".
 * It is the only reset left when a proxy such as CLIProxyAPI strips the rate-limit snapshot.
 * `failedAt` is when Codex reported the failure, which fixes the date of today's form.
 */
export function codexMessageResetAt(
  message: string,
  failedAt: DateTime.DateTime,
  zone: DateTime.TimeZone,
): { resetAt: string; resetAtSource: "reset" | "retry_after" } | null {
  const fromDelay = (raw: string) => {
    if (raw.startsWith("-")) return undefined;
    const seconds = [...raw.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)].reduce(
      (total, [, amount, unit]) =>
        total +
        Number(amount) *
          (unit?.toLowerCase() === "h" ? 3600 : unit?.toLowerCase() === "m" ? 60 : 1),
      0,
    );
    return seconds > 0 ? DateTime.formatIso(DateTime.add(failedAt, { seconds })) : undefined;
  };
  const normalized = message.replace(/\\+"/g, '"');
  let retryAt: string | undefined;
  for (const [, kind, raw] of normalized.matchAll(CODEX_COOLDOWN)) {
    if (raw === undefined) continue;
    const resetAt = fromDelay(raw);
    if (resetAt === undefined) continue;
    if (kind?.toLowerCase().startsWith("reset")) return { resetAt, resetAtSource: "reset" };
    retryAt ??= resetAt;
  }
  let relativeResetAt: string | undefined;
  for (const match of normalized.matchAll(CODEX_RESET_FIELD)) {
    const key = match[1]?.toLowerCase();
    const raw = match[2] ?? match[3];
    if (key === undefined || raw === undefined) continue;
    const numeric = Number(raw);
    const retry = key.startsWith("retry");
    if (!retry && key !== "reset_seconds" && key !== "quotaresetdelay") {
      const timestamp = Number.isFinite(numeric)
        ? DateTime.make(numeric > 1e11 ? numeric : numeric * 1000)
        : DateTime.make(raw);
      if (Option.isSome(timestamp) && DateTime.isGreaterThan(timestamp.value, failedAt))
        return { resetAt: DateTime.formatIso(timestamp.value), resetAtSource: "reset" };
    }
    if (retry || key === "reset_seconds" || key === "reset_time" || key === "quotaresetdelay") {
      const resetAt =
        Number.isFinite(numeric) && key !== "reset_time"
          ? numeric > 0
            ? DateTime.formatIso(DateTime.add(failedAt, { seconds: numeric }))
            : undefined
          : fromDelay(raw);
      if (retry) retryAt ??= resetAt;
      else relativeResetAt ??= resetAt;
    }
  }
  if (relativeResetAt !== undefined) return { resetAt: relativeResetAt, resetAtSource: "reset" };
  const retry =
    retryAt === undefined ? null : { resetAt: retryAt, resetAtSource: "retry_after" as const };
  const retryAtText = CODEX_RETRY_AT_TEXT.exec(message);
  if (retryAtText) {
    const deadline = DateTime.make(`${retryAtText[1]}T${retryAtText[2]}Z`);
    if (Option.isSome(deadline) && DateTime.isGreaterThan(deadline.value, failedAt)) {
      return { resetAt: DateTime.formatIso(deadline.value), resetAtSource: "retry_after" };
    }
    return retry;
  }
  const match = CODEX_RESET_TEXT.exec(message);
  if (!match) return retry;
  const [, month, day, year, hour, minute, meridiem] = match;
  const monthIndex = month === undefined ? undefined : MONTHS.indexOf(month);
  if (monthIndex === -1) return retry;
  const today = DateTime.toParts(DateTime.setZone(failedAt, zone));
  const reset = DateTime.makeZoned(
    {
      year: monthIndex === undefined ? today.year : Number(year),
      month: monthIndex === undefined ? today.month : monthIndex + 1,
      day: monthIndex === undefined ? today.day : Number(day),
      hour:
        meridiem === undefined
          ? Number(hour)
          : (Number(hour) % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0),
      minute: Number(minute),
    },
    // The repeated hour at a DST fall-back takes its later instant so a resume never fires early.
    { timeZone: zone, adjustForTimeZone: true, disambiguation: "later" },
  );
  if (Option.isNone(reset)) return retry;
  // Codex drops the seconds, so the next minute is the first one past the reset.
  const resetAt = DateTime.add(reset.value, { minutes: 1 });
  if (DateTime.isGreaterThan(resetAt, failedAt))
    return { resetAt: DateTime.formatIso(resetAt), resetAtSource: "reset" };
  // Codex's undated form names the next reset time in its local calendar. A
  // limit reported after that time belongs to the next day, not an unknown reset.
  if (month === undefined) {
    const nextDay = DateTime.add(resetAt, { days: 1 });
    return DateTime.toEpochMillis(nextDay) - DateTime.toEpochMillis(failedAt) <= 86_400_000
      ? { resetAt: DateTime.formatIso(nextDay), resetAtSource: "reset" }
      : retry;
  }
  return retry;
}
