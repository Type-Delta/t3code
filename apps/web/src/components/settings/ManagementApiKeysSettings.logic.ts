import type { ManagementApiKeyScope as ContractManagementApiKeyScope } from "@t3tools/contracts/managementApiKeys";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export const MANAGEMENT_API_KEY_SCOPES = [
  "models:read",
  "threads:list",
  "threads:read",
  "threads:create",
  "threads:message",
  "threads:wait",
  "pullRequests:review",
] as const satisfies ReadonlyArray<ContractManagementApiKeyScope>;

/** Scopes covering every thread-management tool; pull request access stays opt-in. */
const THREAD_ORCHESTRATION_SCOPES = MANAGEMENT_API_KEY_SCOPES.filter(
  (scope) => scope.startsWith("threads:") || scope === "models:read",
);

export type ManagementApiKeyScope = ContractManagementApiKeyScope;
export type ManagementApiKeyPreset = "read-only" | "thread-orchestration" | "custom";
export type ManagementApiKeyExpiration = "30-days" | "90-days" | "1-year" | "never";

export interface ManagementApiKeyEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Keep the primary machine prominent while making every other machine easy to find. */
export function buildManagementApiKeyEnvironmentOptions<
  T extends ManagementApiKeyEnvironmentOption,
>(environments: ReadonlyArray<T>, primaryEnvironmentId: EnvironmentId | null): ReadonlyArray<T> {
  return environments.toSorted((left, right) => {
    const leftIsPrimary = left.environmentId === primaryEnvironmentId;
    const rightIsPrimary = right.environmentId === primaryEnvironmentId;
    if (leftIsPrimary !== rightIsPrimary) return leftIsPrimary ? -1 : 1;
    return (
      left.label.localeCompare(right.label) ||
      String(left.environmentId).localeCompare(String(right.environmentId))
    );
  });
}

/** Preserve the user's disconnected choice, falling back to primary then the first machine. */
export function resolveSelectedManagementApiKeyEnvironmentId<
  T extends ManagementApiKeyEnvironmentOption,
>(
  environments: ReadonlyArray<T>,
  selectedEnvironmentId: EnvironmentId | null,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  if (
    selectedEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === selectedEnvironmentId)
  ) {
    return selectedEnvironmentId;
  }
  if (
    primaryEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === primaryEnvironmentId)
  ) {
    return primaryEnvironmentId;
  }
  return environments[0]?.environmentId ?? null;
}

export const MANAGEMENT_API_KEY_SCOPE_DETAILS: ReadonlyArray<{
  readonly scope: ManagementApiKeyScope;
  readonly label: string;
  readonly description: string;
}> = [
  {
    scope: "models:read",
    label: msg("List models"),
    description: msg("Discover models available in this environment."),
  },
  {
    scope: "threads:list",
    label: msg("List threads"),
    description: msg("See the environment's active threads."),
  },
  {
    scope: "threads:read",
    label: msg("Read threads"),
    description: msg("Read thread messages and activity."),
  },
  {
    scope: "threads:create",
    label: msg("Create threads"),
    description: msg("Start a thread in an explicitly selected project."),
  },
  {
    scope: "threads:message",
    label: msg("Send messages"),
    description: msg("Send messages to existing environment threads."),
  },
  {
    scope: "threads:wait",
    label: msg("Wait for threads"),
    description: msg("Wait for target threads to finish or need attention."),
  },
  {
    scope: "pullRequests:review",
    label: msg("Review pull requests"),
    description: msg("Write and read pull request review guides."),
  },
];

export const MANAGEMENT_API_KEY_PRESETS: ReadonlyArray<{
  readonly value: ManagementApiKeyPreset;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "read-only",
    label: msg("Read only"),
    description: msg("List models and inspect threads without changing them."),
  },
  {
    value: "thread-orchestration",
    label: msg("Thread orchestration"),
    description: msg("Use all six supported thread-management tools."),
  },
  {
    value: "custom",
    label: msg("Custom"),
    description: msg("Choose exactly which tools this key can use, including pull request review."),
  },
];

export function orderedManagementApiKeyScopes(
  scopes: ReadonlyArray<string>,
): ReadonlyArray<ManagementApiKeyScope> {
  const selected = new Set(scopes);
  return MANAGEMENT_API_KEY_SCOPES.filter((scope) => selected.has(scope));
}

export function scopesForManagementApiKeyPreset(
  preset: ManagementApiKeyPreset,
  customScopes: ReadonlyArray<ManagementApiKeyScope> = [],
): ReadonlyArray<ManagementApiKeyScope> {
  if (preset === "read-only") {
    return ["models:read", "threads:list", "threads:read"];
  }
  if (preset === "thread-orchestration") {
    return THREAD_ORCHESTRATION_SCOPES;
  }
  return orderedManagementApiKeyScopes(customScopes);
}

export function managementApiKeyPresetForScopes(
  scopes: ReadonlyArray<string>,
): ManagementApiKeyPreset {
  const ordered = orderedManagementApiKeyScopes(scopes);
  if (
    ordered.length === 3 &&
    scopesForManagementApiKeyPreset("read-only").every((scope) => ordered.includes(scope))
  ) {
    return "read-only";
  }
  if (
    ordered.length === THREAD_ORCHESTRATION_SCOPES.length &&
    THREAD_ORCHESTRATION_SCOPES.every((scope) => ordered.includes(scope))
  ) {
    return "thread-orchestration";
  }
  return "custom";
}

export function resolveManagementApiKeyExpiration(
  expiration: ManagementApiKeyExpiration,
  now = new Date(),
): string | null {
  if (expiration === "never") return null;
  const expiresAt = new Date(now);
  if (expiration === "30-days") expiresAt.setUTCDate(expiresAt.getUTCDate() + 30);
  if (expiration === "90-days") expiresAt.setUTCDate(expiresAt.getUTCDate() + 90);
  if (expiration === "1-year") expiresAt.setUTCFullYear(expiresAt.getUTCFullYear() + 1);
  return expiresAt.toISOString();
}

export function managementApiKeyScopeSummary(
  scopes: ReadonlyArray<string>,
  resolve: MessageResolver = mSource,
): string {
  const preset = managementApiKeyPresetForScopes(scopes);
  if (preset === "read-only") return resolve(msg("Read only"));
  if (preset === "thread-orchestration") return resolve(msg("Thread orchestration"));
  const count = orderedManagementApiKeyScopes(scopes).length;
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} custom scope`, other: part`${{ count }} custom scopes` })}`,
  );
}

export function canRotateManagementApiKey(expiresAt: string | null, nowMs = Date.now()): boolean {
  if (expiresAt === null) return true;
  const expiryMs = Date.parse(expiresAt);
  return !Number.isNaN(expiryMs) && expiryMs > nowMs;
}

export type ManagementApiKeyRevealState<T> =
  | (T & {
      readonly operation: "created" | "rotated";
    })
  | null;

export function revealManagementApiKey<T extends object>(
  result: T,
  operation: "created" | "rotated",
): NonNullable<ManagementApiKeyRevealState<T>> {
  return { ...result, operation };
}

export function clearManagementApiKeyReveal(): null {
  return null;
}

export function buildManagementApiKeyJsonExample(endpoint: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        t3: {
          type: "http",
          url: endpoint,
          headers: {
            Authorization: "Bearer ${T3_MANAGEMENT_API_KEY}",
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildManagementApiKeyCodexExample(endpoint: string): string {
  return `[mcp_servers.t3]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "T3_MANAGEMENT_API_KEY"`;
}
