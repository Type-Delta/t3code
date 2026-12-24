import {
  ToolsInventoryError,
  type NativeMcpServer,
  type NativeMcpServerScope,
  type ToolsInventory,
  type ToolsInventoryInput,
} from "@t3tools/contracts/agentTools";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { parse as parseJsoncConfig, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import * as ProjectService from "../project/ProjectService.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";

type NativeReader = "claude" | "codex" | "cursor" | "opencode";
interface DriverSupport {
  readonly reader?: NativeReader;
  readonly receivesT3McpServers: boolean;
  readonly appliesDisabledSkills: boolean;
}

const unsupported: DriverSupport = { receivesT3McpServers: false, appliesDisabledSkills: false };
const acp: DriverSupport = { receivesT3McpServers: true, appliesDisabledSkills: false };
const driverSupport = new Map<string, DriverSupport>([
  ["claudeAgent", { ...acp, reader: "claude", appliesDisabledSkills: true }],
  ["codex", { ...acp, reader: "codex", appliesDisabledSkills: true }],
  ["cursor", { ...acp, reader: "cursor" }],
  ["opencode", { ...acp, reader: "opencode", appliesDisabledSkills: true }],
  ["antigravity", acp],
  ["grok", acp],
  ["kiro", acp],
  ["acpRegistry", acp],
  ["fx", acp],
]);

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

const maxConfigBytes = 1024 * 1024;
const redacted = "•••";
const secretFlag = /key|token|secret|password|passwd|auth|credential|bearer/i;
const tokenShape =
  /^(?:(?:sk-|ghp_|github_pat_|xox[abp]-)\S+|eyJ[\w-]*\.[\w-]+\.[\w-]+|(?:Authorization:\s*)?Bearer\s+\S[\s\S]*)$/i;
const flagPattern = /^(-{1,2}[a-z][^\s=]*)(?:=([\s\S]*))?$/i;
const urlPattern = /^[a-z][a-z\d+.-]*:\/\//i;

function parseJsonc(contents: string): unknown {
  const errors: ParseError[] = [];
  const value: unknown = parseJsoncConfig(contents, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw new Error("Invalid JSON.");
  return value;
}

function summarizeUrl(value: string): string {
  const url = URL.parse(value);
  return url?.host ? `${url.protocol}//${url.host}${url.pathname}` : redacted;
}

function summarizeArgument(value: string): string {
  if (tokenShape.test(value.trim())) return redacted;
  return urlPattern.test(value.trim()) ? summarizeUrl(value) : value;
}

function summarizeCommand(command: readonly string[]): string {
  let redactNext = false;
  return command
    .map((arg, index) => {
      if (index === 0) return summarizeArgument(arg);
      const [, name, value] = flagPattern.exec(arg) ?? [];
      const sensitiveFlag = name !== undefined && secretFlag.test(name);
      const redactArg = redactNext;
      redactNext = sensitiveFlag && value === undefined;
      if (redactArg) return redacted;
      return name !== undefined && value !== undefined
        ? `${name}=${sensitiveFlag ? redacted : summarizeArgument(value)}`
        : summarizeArgument(arg);
    })
    .join(" ");
}

function rows(
  value: unknown,
  scope: NativeMcpServerScope,
  source: string,
  disabled: readonly string[] = [],
): NativeMcpServer[] {
  const servers: NativeMcpServer[] = [];
  for (const [name, entry] of Object.entries(record(value))) {
    const config = record(entry);
    const enabled =
      config.enabled !== false && config.disabled !== true && !disabled.includes(name);
    const command = Array.isArray(config.command)
      ? stringList(config.command)
      : typeof config.command === "string"
        ? [config.command, ...stringList(config.args)]
        : [];
    if (command.length > 0) {
      servers.push({
        name,
        scope,
        source,
        enabled,
        transport: "stdio",
        summary: summarizeCommand(command),
      });
    } else if (typeof config.url === "string") {
      servers.push({
        name,
        scope,
        source,
        enabled,
        transport: config.type === "sse" ? "sse" : "http",
        summary: summarizeUrl(config.url),
      });
    }
  }
  return servers;
}

type InventoryProviderInput = Pick<ServerProvider, "instanceId" | "driver" | "runtimePaths"> & {
  readonly scansProjectFolders?: boolean;
};

export const readNativeMcpInventory = Effect.fn("NativeMcpInventory.read")(function* (
  providers: ReadonlyArray<InventoryProviderInput>,
  instances: ServerSettings["providerInstances"],
  projectRoot?: string,
): Effect.fn.Return<ToolsInventory, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const root = projectRoot === undefined ? undefined : path.resolve(projectRoot);
  const readProvider = Effect.fn("NativeMcpInventory.readProvider")(function* (
    provider: InventoryProviderInput,
  ) {
    const { instanceId, driver, runtimePaths } = provider;
    const { reader, ...flags } = driverSupport.get(driver) ?? unsupported;
    const nativeMcpServers: NativeMcpServer[] = [];
    const errors: string[] = [];
    const result = {
      instanceId,
      ...flags,
      scansProjectFolders: provider.scansProjectFolders === true,
      nativeMcpSupported: reader !== undefined,
      nativeMcpServers,
    };
    if (reader === undefined) return result;

    const instance = instances[instanceId];
    const config = record(instance?.config);
    const homePath = typeof config.homePath === "string" ? config.homePath.trim() : "";
    const env = yield* mergeProviderInstanceEnvironment(instance?.environment, hostEnvironment);
    const read = Effect.fn("NativeMcpInventory.readConfig")(
      function* (
        file: string,
        parse: (contents: string) => unknown,
        format: "JSON" | "TOML" = "JSON",
      ) {
        const stat = yield* fs.stat(file);
        if (stat.type !== "File") return yield* Effect.fail(`${file} isn't a regular file.`);
        if (stat.size > maxConfigBytes) return yield* Effect.fail(`${file} is too large to read.`);
        const chunks = yield* fs
          .stream(file, { bytesToRead: maxConfigBytes + 1 })
          .pipe(Stream.runCollect);
        const contents = Buffer.concat(chunks);
        if (contents.length > maxConfigBytes)
          return yield* Effect.fail(`${file} is too large to read.`);
        return yield* Effect.try({
          try: () => {
            const value = parse(new TextDecoder().decode(contents));
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
              throw new Error("Expected a config object.");
            }
            return record(value);
          },
          catch: () => `${file} isn't valid ${format}.`,
        });
      },
      (effect, file) =>
        effect.pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.undefined
                : Effect.fail(`Could not read ${file}.`),
          }),
          Effect.catch((error) => {
            errors.push(error);
            return Effect.undefined;
          }),
        ),
    );

    switch (reader) {
      case "claude": {
        const configDir =
          homePath || env.CLAUDE_CONFIG_DIR?.trim()
            ? yield* resolveClaudeHomePath({ homePath }, env)
            : home;
        const file = path.resolve(configDir, ".claude.json");
        const user = yield* read(file, JSON.parse);
        nativeMcpServers.push(...rows(user?.mcpServers, "user", file));
        if (root !== undefined) {
          const local = record(record(user?.projects)[root]);
          nativeMcpServers.push(...rows(local.mcpServers, "local", file));
          const projectFile = path.join(root, ".mcp.json");
          const project = yield* read(projectFile, JSON.parse);
          nativeMcpServers.push(
            ...rows(
              project?.mcpServers,
              "project",
              projectFile,
              stringList(local.disabledMcpjsonServers),
            ),
          );
        }
        break;
      }
      case "codex": {
        const configDir =
          runtimePaths?.homePath ??
          expandHomePath(homePath || env.CODEX_HOME?.trim() || path.join(home, ".codex"), home);
        const file = path.resolve(configDir, "config.toml");
        nativeMcpServers.push(
          ...rows((yield* read(file, parseToml, "TOML"))?.mcp_servers, "user", file),
        );
        if (root !== undefined) {
          const projectFile = path.join(root, ".codex", "config.toml");
          nativeMcpServers.push(
            ...rows(
              (yield* read(projectFile, parseToml, "TOML"))?.mcp_servers,
              "project",
              projectFile,
            ),
          );
        }
        break;
      }
      case "cursor": {
        const file = path.resolve(home, ".cursor", "mcp.json");
        nativeMcpServers.push(...rows((yield* read(file, parseJsonc))?.mcpServers, "user", file));
        if (root !== undefined) {
          const projectFile = path.join(root, ".cursor", "mcp.json");
          nativeMcpServers.push(
            ...rows((yield* read(projectFile, parseJsonc))?.mcpServers, "project", projectFile),
          );
        }
        break;
      }
      case "opencode": {
        const configDir = path.resolve(
          env.OPENCODE_CONFIG_DIR ||
            path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode"),
        );
        const files = new Map<string, NativeMcpServerScope>([
          [path.join(configDir, "opencode.json"), "user"],
          [path.join(configDir, "opencode.jsonc"), "user"],
          ...(env.OPENCODE_CONFIG ? [[path.resolve(env.OPENCODE_CONFIG), "user"] as const] : []),
          ...(root === undefined
            ? []
            : ([
                [path.join(root, "opencode.json"), "project"],
                [path.join(root, "opencode.jsonc"), "project"],
                [path.join(root, ".opencode", "opencode.json"), "project"],
                [path.join(root, ".opencode", "opencode.jsonc"), "project"],
              ] as const)),
        ]);
        // OpenCode merges these files in order, so a later definition of a name replaces an earlier one.
        const byName = new Map<string, NativeMcpServer>();
        for (const [file, scope] of files) {
          const mcp = record((yield* read(file, parseJsonc))?.mcp);
          const nested = record(mcp.servers);
          // A v1 server can itself be named "servers".
          const v2 = nested.type !== "local" && nested.type !== "remote";
          for (const server of [
            ...rows(mcp, scope, file),
            ...(v2 ? rows(nested, scope, file) : []),
          ]) {
            byName.delete(server.name);
            byName.set(server.name, server);
          }
        }
        nativeMcpServers.push(...byName.values());
        break;
      }
    }
    return errors.length > 0 ? { ...result, error: errors.join(" ") } : result;
  });
  return {
    ...(root === undefined ? {} : { projectRoot: root }),
    providers: yield* Effect.forEach(providers, readProvider, { concurrency: 4 }),
  } satisfies ToolsInventory;
});

export const toolsInventory = Effect.fn("NativeMcpInventory.list")(function* ({
  projectId,
}: ToolsInventoryInput) {
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  let projectRoot: string | undefined;
  if (projectId !== undefined) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ToolsInventoryError({
            message: `Could not read project ${projectId}.`,
            cause,
          }),
      ),
    );
    if (Option.isNone(project)) {
      return yield* new ToolsInventoryError({ message: `Unknown project ${projectId}.` });
    }
    projectRoot = project.value.workspaceRoot;
  }
  const current = yield* settings.getSettings.pipe(
    Effect.mapError(
      (cause) => new ToolsInventoryError({ message: "Could not read provider settings.", cause }),
    ),
  );
  const scanning = new Set(
    (yield* instances.listInstances)
      .filter((instance) => instance.snapshotForCwd !== undefined)
      .map((instance) => instance.instanceId),
  );
  return yield* readNativeMcpInventory(
    (yield* providers.getProviders).map((provider) => ({
      ...provider,
      scansProjectFolders: scanning.has(provider.instanceId),
    })),
    current.providerInstances,
    projectRoot,
  );
});
