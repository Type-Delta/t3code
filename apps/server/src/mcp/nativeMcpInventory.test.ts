import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { readNativeMcpInventory } from "./nativeMcpInventory.ts";

const provider = (driver: string, id = driver) => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(id),
});

const withFixture = Effect.fn("NativeMcpInventory.testFixture")(
  function* (
    test: (fixture: {
      home: string;
      project: string;
      write: (
        file: string,
        contents: string,
      ) => ReturnType<FileSystem.FileSystem["writeFileString"]>;
    }) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-mcp-" });
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const write = (file: string, contents: string) =>
      fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, contents)));
    yield* test({ home, project, write }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

describe("native MCP inventory", () => {
  it.effect(
    "reads Claude user, local and project files and respects disabled project servers",
    () =>
      withFixture(({ home, project, write }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const claude = { ...provider("claudeAgent", "claude-work"), scansProjectFolders: true };
          const userFile = path.join(home, "work-claude", ".claude.json");
          const projectFile = path.join(project, ".mcp.json");
          yield* write(
            userFile,
            JSON.stringify({
              mcpServers: {
                script: { command: "node", args: ["server.js"], env: { TOKEN: "secret" } },
              },
              projects: {
                [project]: {
                  mcpServers: {
                    docs: {
                      type: "sse",
                      url: "https://user:private@example.com:8443/sse?token=private#private",
                      headers: { Authorization: "secret" },
                    },
                  },
                  disabledMcpjsonServers: ["tracker"],
                },
              },
            }),
          );
          yield* write(
            projectFile,
            JSON.stringify({
              mcpServers: { tracker: { type: "http", url: "https://example.com/mcp" } },
            }),
          );
          const instances: ServerSettings["providerInstances"] = {
            [claude.instanceId]: { driver: claude.driver, config: { homePath: "~/work-claude" } },
          };
          const inventory = yield* readNativeMcpInventory([claude], instances, project);
          expect(inventory).toEqual({
            projectRoot: project,
            providers: [
              {
                instanceId: claude.instanceId,
                nativeMcpSupported: true,
                receivesT3McpServers: true,
                appliesDisabledSkills: true,
                scansProjectFolders: true,
                nativeMcpServers: [
                  {
                    name: "script",
                    source: userFile,
                    scope: "user",
                    enabled: true,
                    transport: "stdio",
                    summary: "node server.js",
                  },
                  {
                    name: "docs",
                    source: userFile,
                    scope: "local",
                    enabled: true,
                    transport: "sse",
                    summary: "https://example.com:8443/sse",
                  },
                  {
                    name: "tracker",
                    source: projectFile,
                    scope: "project",
                    enabled: false,
                    transport: "http",
                    summary: "https://example.com/mcp",
                  },
                ],
              },
            ],
          });
          const userOnly = yield* readNativeMcpInventory([claude], instances);
          expect(userOnly.projectRoot).toBeUndefined();
          expect(userOnly.providers[0]?.nativeMcpServers.map((row) => row.scope)).toEqual(["user"]);
        }),
      ),
  );

  it.effect("reads Codex MCP TOML tables, including multiline arguments and disabled servers", () =>
    withFixture(({ home, project, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const codex = provider("codex");
        const userFile = path.join(home, "codex-work", "config.toml");
        const projectFile = path.join(project, ".codex", "config.toml");
        yield* write(
          userFile,
          [
            'model = "gpt-5"',
            '[mcp_servers."script.v2"]',
            "command = 'node'",
            "args = [",
            '  "server.js", # comment',
            '  "--tag=#demo",',
            "]",
            "env_vars = [",
            '  "TOKEN",',
            "]",
            "enabled = false",
            '[mcp_servers."script.v2".env]',
            'TOKEN = "private"',
          ].join("\n"),
        );
        yield* write(projectFile, 'mcp_servers = { docs = { url = "https://example.com/mcp" } }');
        const inventory = yield* readNativeMcpInventory(
          [codex],
          {
            [codex.instanceId]: {
              driver: codex.driver,
              config: {},
              environment: [{ name: "CODEX_HOME", value: "~/codex-work", sensitive: false }],
            },
          },
          project,
        );
        expect(inventory.providers[0]?.error).toBeUndefined();
        expect(inventory.providers[0]?.nativeMcpServers).toEqual([
          {
            name: "script.v2",
            source: userFile,
            scope: "user",
            enabled: false,
            transport: "stdio",
            summary: "node server.js --tag=#demo",
          },
          {
            name: "docs",
            source: projectFile,
            scope: "project",
            enabled: true,
            transport: "http",
            summary: "https://example.com/mcp",
          },
        ]);
        yield* write(projectFile, '[mcp_servers]\n"inline.server" = { command = "node" }');
        const tableInventory = yield* readNativeMcpInventory([codex], {}, project);
        expect(tableInventory.providers[0]?.nativeMcpServers).toMatchObject([
          { name: "inline.server", summary: "node" },
        ]);
      }),
    ),
  );

  it.effect("reads v1 and v2 OpenCode configs from the configured directory and the project", () =>
    withFixture(({ home, project, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const opencode = provider("opencode");
        const configDir = path.join(home, "opencode-work");
        const userFile = path.join(configDir, "opencode.jsonc");
        const projectFile = path.join(project, "opencode.json");
        const nestedFile = path.join(project, ".opencode", "opencode.jsonc");
        yield* write(
          userFile,
          `{
          // Ignore this comment.
          "mcp": {
            "docs": {"type": "remote", "url": "https://example.com/mcp", "enabled": false,},
          },
        }`,
        );
        yield* write(
          projectFile,
          JSON.stringify({
            mcp: {
              servers: {
                type: "local",
                command: [
                  "node",
                  "server.js",
                  "--api-key=private",
                  "--auth-token",
                  "private",
                  "-f",
                  "ghp_fake",
                  "--password",
                  "private",
                  "sk-fake",
                  "github_pat_fake",
                  "xoxb-fake",
                  "eyJfake.payload.signature",
                  "Bearer private",
                  "-H",
                  "Authorization: Bearer private",
                  "--api.credential=private",
                  "--public=demo",
                  "https://user:private@example.com/mcp?token=private#private",
                  "--endpoint=https://user:private@example.com/mcp?token=private#private",
                  "--token",
                  "--auth",
                  "private",
                ],
                environment: { TOKEN: "secret" },
              },
            },
          }),
        );
        yield* write(
          nestedFile,
          JSON.stringify({
            mcp: {
              servers: { nested: { type: "local", command: ["node"], disabled: true } },
            },
          }),
        );
        const inventory = yield* readNativeMcpInventory(
          [opencode],
          {
            [opencode.instanceId]: {
              driver: opencode.driver,
              config: {},
              environment: [{ name: "OPENCODE_CONFIG_DIR", value: configDir, sensitive: false }],
            },
          },
          project,
        );
        expect(inventory.providers[0]?.nativeMcpServers).toEqual([
          {
            name: "docs",
            source: userFile,
            scope: "user",
            enabled: false,
            transport: "http",
            summary: "https://example.com/mcp",
          },
          {
            name: "servers",
            source: projectFile,
            scope: "project",
            enabled: true,
            transport: "stdio",
            summary:
              "node server.js --api-key=••• --auth-token ••• -f ••• --password ••• ••• ••• ••• ••• ••• -H ••• --api.credential=••• --public=demo https://example.com/mcp --endpoint=https://example.com/mcp --token ••• •••",
          },
          {
            name: "nested",
            source: nestedFile,
            scope: "project",
            enabled: false,
            transport: "stdio",
            summary: "node",
          },
        ]);
      }),
    ),
  );

  it.effect("keeps OpenCode's last definition of a server name", () =>
    withFixture(({ home, project, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const opencode = provider("opencode");
        const configDir = path.join(home, "opencode-work");
        const projectJsonc = path.join(project, "opencode.jsonc");
        yield* write(
          path.join(configDir, "opencode.json"),
          JSON.stringify({ mcp: { docs: { type: "local", command: ["user-docs"] } } }),
        );
        yield* write(
          path.join(project, "opencode.json"),
          JSON.stringify({ mcp: { docs: { type: "local", command: ["project-json-docs"] } } }),
        );
        yield* write(
          projectJsonc,
          JSON.stringify({ mcp: { docs: { type: "local", command: ["project-jsonc-docs"] } } }),
        );
        const inventory = yield* readNativeMcpInventory(
          [opencode],
          {
            [opencode.instanceId]: {
              driver: opencode.driver,
              config: {},
              environment: [{ name: "OPENCODE_CONFIG_DIR", value: configDir, sensitive: false }],
            },
          },
          project,
        );
        expect(inventory.providers[0]?.nativeMcpServers).toEqual([
          {
            name: "docs",
            source: projectJsonc,
            scope: "project",
            enabled: true,
            transport: "stdio",
            summary: "project-jsonc-docs",
          },
        ]);
      }),
    ),
  );

  it.effect("reads Cursor files and preserves results when another file is malformed", () =>
    withFixture(({ home, project, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const userFile = path.join(home, ".cursor", "mcp.json");
        const projectFile = path.join(project, ".cursor", "mcp.json");
        const malformed = path.join(home, ".claude.json");
        yield* write(malformed, '{"private":"token123"');
        yield* write(projectFile, '{"mcpServers":');
        yield* write(userFile, '{"mcpServers": {"docs": {"url": "https://example.com/mcp"}}}');
        yield* write(
          path.join(project, ".mcp.json"),
          '{"mcpServers": {"project": {"command": "node"}}}',
        );
        const providers = [
          provider("claudeAgent"),
          provider("cursor"),
          provider("pi"),
          provider("fx"),
        ];
        const inventory = yield* readNativeMcpInventory(providers, {}, project);
        expect(inventory.providers.map((entry) => entry.instanceId)).toEqual(
          providers.map((entry) => entry.instanceId),
        );
        expect(inventory.providers[0]?.error).toBe(`${malformed} isn't valid JSON.`);
        expect(inventory.providers[0]?.nativeMcpServers.map((entry) => entry.name)).toEqual([
          "project",
        ]);
        expect(inventory.providers[1]?.error).toBe(`${projectFile} isn't valid JSON.`);
        expect(inventory.providers[1]?.nativeMcpServers.map((entry) => entry.name)).toEqual([
          "docs",
        ]);
        expect(inventory.providers[2]).toMatchObject({
          nativeMcpSupported: false,
          receivesT3McpServers: false,
          appliesDisabledSkills: false,
          nativeMcpServers: [],
        });
        expect(inventory.providers[3]).toMatchObject({
          nativeMcpSupported: false,
          receivesT3McpServers: true,
          appliesDisabledSkills: false,
          nativeMcpServers: [],
        });
      }),
    ),
  );

  it.effect("rejects oversized files and paths pointing to non-regular files", () =>
    withFixture(({ home, project, write }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userFile = path.join(home, ".claude.json");
        const projectFile = path.join(project, ".mcp.json");
        yield* write(userFile, " ".repeat(1024 * 1024) + "{}");
        yield* fs.makeDirectory(projectFile, { recursive: true });
        const inventory = yield* readNativeMcpInventory([provider("claudeAgent")], {}, project);
        expect(inventory.providers[0]?.error).toBe(
          `${userFile} is too large to read. ${projectFile} isn't a regular file.`,
        );
      }),
    ),
  );

  it.effect("reports a generic error for malformed TOML", () =>
    withFixture(({ home, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const file = path.join(home, ".codex", "config.toml");
        yield* write(file, '[mcp_servers.docs]\nurl = "https://user:private@example.com');
        const inventory = yield* readNativeMcpInventory([provider("codex")], {});
        expect(inventory.providers[0]?.error).toBe(`${file} isn't valid TOML.`);
      }),
    ),
  );
});
