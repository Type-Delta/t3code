// @effect-diagnostics nodeBuiltinImport:off - Codex launch args are built synchronously from settings.
import * as NodeSea from "node:sea";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import type { ApiGatewaySettings } from "@t3tools/contracts";

export const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

const trimUnescapedWhitespace = (value: string): string =>
  value.replace(/^\s+/u, "").replace(/(?<!\\)\s+$/u, "");

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const override = environment[T3CODE_CODEX_LAUNCH_ARGS_ENV];
  return override?.trim()
    ? override
    : launchArgs !== undefined && trimUnescapedWhitespace(launchArgs) !== ""
      ? trimUnescapedWhitespace(launchArgs)
      : "";
};

export const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> =>
  tokenizeCliArgs(launchArgs);

const quoteCliArg = (arg: string): string => JSON.stringify(arg);

export const appendCodexLaunchArgs = (
  launchArgs: string | undefined,
  additionalArgs: ReadonlyArray<string>,
): string => [...codexLaunchArgv(launchArgs), ...additionalArgs].map(quoteCliArg).join(" ");

const codexConfigValue = (value: string): string => JSON.stringify(value);
const codexConfigArray = (values: ReadonlyArray<string>): string =>
  `[${values.map(codexConfigValue).join(", ")}]`;

const normalizeCodexResponsesBaseUrl = (url: URL): string => {
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
  return url.toString();
};

const codexGatewayCatalogUrl = (url: URL): string => {
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/v1") ? `${path}/models` : `${path}/v1/models`;
  return url.toString();
};

const CODEX_GATEWAY_AUTH_SCRIPT = 'process.stdout.write(process.env[process.argv[1]] ?? "")';

// A single-executable `t3` has no `-e`; it prints the variable through its `__env-value` fast path.
const codexGatewayAuthArgs = (variable: string, selfExecutable: boolean) =>
  selfExecutable ? ["__env-value", variable] : ["-e", CODEX_GATEWAY_AUTH_SCRIPT, variable];

export function codexGatewayLaunchArgv(input: {
  readonly apiGateway: ApiGatewaySettings | undefined;
  readonly codexCatalogPath?: string | undefined;
  readonly selfExecutable?: boolean;
}): ReadonlyArray<string> {
  const args: string[] = [];
  const gateway = input.apiGateway;
  if (gateway?.enabled) {
    try {
      const baseUrl = new URL(gateway.baseUrl);
      if (
        (baseUrl.protocol === "http:" || baseUrl.protocol === "https:") &&
        baseUrl.username.length === 0 &&
        baseUrl.password.length === 0
      ) {
        args.push(
          "-c",
          'model_provider="t3_api_gateway"',
          "-c",
          'model_providers.t3_api_gateway.name="T3 API Gateway"',
          "-c",
          `model_providers.t3_api_gateway.base_url=${codexConfigValue(normalizeCodexResponsesBaseUrl(baseUrl))}`,
          "-c",
          'model_providers.t3_api_gateway.wire_api="responses"',
        );
        if (gateway.codexImageGeneration) {
          // Codex exposes image_gen for custom providers with a static actor header.
          args.push(
            "-c",
            'model_providers.t3_api_gateway.http_headers={"x-openai-actor-authorization"="t3_api_gateway"}',
          );
        }
        if (gateway.useCodexCatalog) {
          const catalogUrl = gateway.catalogUrl?.trim()
            ? new URL(gateway.catalogUrl.trim())
            : new URL(baseUrl);
          if (
            (catalogUrl.protocol === "http:" || catalogUrl.protocol === "https:") &&
            catalogUrl.username.length === 0 &&
            catalogUrl.password.length === 0
          ) {
            args.push(
              "-c",
              `model_providers.t3_api_gateway.model_catalog_url=${codexConfigValue(
                gateway.catalogUrl?.trim()
                  ? catalogUrl.toString()
                  : codexGatewayCatalogUrl(catalogUrl),
              )}`,
            );
          }
          if (gateway.apiKeyEnvironmentVariable && gateway.authMode === "bearer") {
            args.push(
              "-c",
              `model_providers.t3_api_gateway.auth={command=${codexConfigValue(process.execPath)}, args=${codexConfigArray(codexGatewayAuthArgs(gateway.apiKeyEnvironmentVariable, input.selfExecutable ?? NodeSea.isSea()))}}`,
            );
          } else if (gateway.apiKeyEnvironmentVariable && gateway.authMode === "x-api-key") {
            args.push(
              "-c",
              `model_providers.t3_api_gateway.env_http_headers={"x-api-key"=${codexConfigValue(gateway.apiKeyEnvironmentVariable)}}`,
            );
          }
        } else if (gateway.apiKeyEnvironmentVariable) {
          args.push(
            "-c",
            gateway.authMode === "x-api-key"
              ? `model_providers.t3_api_gateway.env_http_headers={"x-api-key"=${codexConfigValue(gateway.apiKeyEnvironmentVariable)}}`
              : `model_providers.t3_api_gateway.env_key=${codexConfigValue(gateway.apiKeyEnvironmentVariable)}`,
          );
        }
      }
    } catch {
      // Invalid gateway URLs remain visible in settings but are never sent to Codex.
    }
  }
  if (input.codexCatalogPath && !gateway?.useCodexCatalog) {
    args.push("-c", `model_catalog_json=${codexConfigValue(input.codexCatalogPath)}`);
  }
  return args;
}

export const codexUsesStrictConfig = (launchArgs?: string) =>
  codexLaunchArgv(launchArgs).includes("--strict-config");

export const codexAppServerArgs = (launchArgs?: string, strictConfigVersion?: string | null) => {
  const args = codexLaunchArgv(launchArgs);
  // Strict config rejects this key before Codex 0.154. Leave unknown versions untouched.
  const setUnloadDelay =
    !args.includes("--strict-config") ||
    (strictConfigVersion != null &&
      parseSemver(strictConfigVersion) !== null &&
      compareSemverVersions(strictConfigVersion, "0.154.0") >= 0);
  return ["app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), ...args];
};

interface LaunchArgFilter {
  readonly switches: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly inlinePrefixes: ReadonlyArray<string>;
}

const SHARED_VALUE_FLAGS = ["--config", "-c", "--enable", "--disable"];
const SHARED_INLINE_PREFIXES = ["--config=", "-c=", "--enable=", "--disable="];

const MCP_LIST_FILTER: LaunchArgFilter = {
  switches: new Set(),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--profile=", "-p="],
};

const EXEC_FILTER: LaunchArgFilter = {
  switches: new Set(["--strict-config", "--oss"]),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--local-provider", "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--local-provider=", "--profile=", "-p="],
};

const filterLaunchArgs = (launchArgs: string | undefined, allowed: LaunchArgFilter) => {
  const args = codexLaunchArgv(launchArgs);
  const kept: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const rawArg = args[index];
    if (rawArg === undefined) continue;
    const arg = rawArg.replace(/^(-[cp])(?=[^=])/u, "$1=");

    if (allowed.switches.has(arg)) {
      kept.push(arg);
    } else if (allowed.valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        kept.push(arg, value);
        index++;
      }
    } else if (allowed.inlinePrefixes.some((prefix) => arg.startsWith(prefix))) {
      kept.push(arg);
    }
  }

  return kept;
};

const MCP_LIST_DISABLED_FEATURES = new Set(["apps", "connectors", "plugins"]);
const EXEC_DISABLED_FEATURES = new Set([...MCP_LIST_DISABLED_FEATURES, "hooks", "codex_hooks"]);

// Codex can apply explicit --enable flags after trailing -c overrides.
const omitFeatureEnables = (args: ReadonlyArray<string>, features: ReadonlySet<string>) =>
  args.filter((arg, index) => {
    if (arg.startsWith("--enable=")) return !features.has(arg.slice("--enable=".length));
    if (arg === "--enable") return !features.has(args[index + 1] ?? "");
    return !(args[index - 1] === "--enable" && features.has(arg));
  });

export const codexExecLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, EXEC_FILTER), EXEC_DISABLED_FEATURES);

export const codexMcpListLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, MCP_LIST_FILTER), MCP_LIST_DISABLED_FEATURES);
