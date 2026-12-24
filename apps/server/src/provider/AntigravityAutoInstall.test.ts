import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AntigravitySettings,
  DEFAULT_SERVER_SETTINGS,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import {
  isAntigravityConfigured,
  isMissingAntigravity,
  makeAttemptGuard,
  withResolvedKeys,
} from "./AntigravityAutoInstall.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const id = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const decode = Schema.decodeUnknownSync(AntigravitySettings);

function harness() {
  const guard = makeAttemptGuard();
  let starts = 0;
  const probe = (input: {
    enabled?: boolean;
    config?: Record<string, unknown>;
    installed?: boolean;
    canInstall?: boolean;
    running?: boolean;
  }) => {
    const config = decode(input.config ?? {});
    const entry = { driver, enabled: input.enabled ?? true, config: input.config ?? {} };
    if (!resolveProviderInstanceEnabled(entry) || !isAntigravityConfigured(config)) {
      guard.retain(new Set());
      return;
    }
    if (
      guard.tryStart(
        id,
        JSON.stringify(entry),
        !input.installed && input.canInstall !== false && !input.running,
      )
    )
      starts++;
  };
  return { probe, starts: () => starts };
}

describe("Antigravity automatic installation", () => {
  it("waits for a missing installation probe before starting", () => {
    const snapshot = {
      enabled: true,
      installed: false,
      status: "warning",
      setup: { canInstall: true },
    };
    assert.isFalse(isMissingAntigravity(snapshot));
    assert.isTrue(isMissingAntigravity({ ...snapshot, status: "error" }));
  });

  it("detects a project-enabled instance", () => {
    const project = ProjectId.make("project-auto-install");
    const entries = deriveProviderInstanceConfigMap({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [id]: { driver, enabled: false } },
      projectSettingsOverrides: { [project]: { providerInstances: { [id]: { enabled: true } } } },
    });
    assert.isTrue(resolveProviderInstanceEnabled(entries[id]!));
  });
  it("only starts for enabled, configured instances without a custom binary", () => {
    const test = harness();
    test.probe({ enabled: false });
    test.probe({ config: { authMethod: "gemini-api-key" } });
    test.probe({ config: { binaryPath: "/custom/agy" } });
    assert.strictEqual(test.starts(), 0);
    test.probe({});
    assert.strictEqual(test.starts(), 1);
  });

  it("validates the selected authentication method", () => {
    assert.strictEqual(isAntigravityConfigured(decode({ authMethod: "oauth-personal" })), true);
    assert.strictEqual(
      isAntigravityConfigured(decode({ authMethod: "oauth-business", gcpProject: "p" })),
      false,
    );
    assert.strictEqual(
      isAntigravityConfigured(
        decode({ authMethod: "oauth-business", gcpProject: "p", gcpLocation: "r" }),
      ),
      true,
    );
    assert.strictEqual(
      isAntigravityConfigured(decode({ authMethod: "gemini-api-key", apiKey: "key" })),
      true,
    );
    assert.strictEqual(isAntigravityConfigured(decode({ authMethod: "agent-platform" })), false);
    assert.strictEqual(
      isAntigravityConfigured(decode({ authMethod: "agent-platform", apiKey: "key" })),
      true,
    );
  });

  it("accepts an older gateway that keeps its key in the sign-in key", () => {
    const gateway = decode({
      authMethod: "gemini-api-key",
      apiKey: { provider: "vault", reference: "antigravity" },
      apiGateway: { enabled: true, baseUrl: "https://gateway.example" },
    });
    assert.isTrue(isAntigravityConfigured(withResolvedKeys(gateway, ["legacy-key"])));
    assert.isFalse(isAntigravityConfigured(withResolvedKeys(gateway, [undefined])));
  });

  it("does not retry the same configuration after failure or while already installed or installing", () => {
    const test = harness();
    test.probe({ installed: true });
    test.probe({ running: true });
    test.probe({ canInstall: false });
    assert.strictEqual(test.starts(), 0);
    test.probe({});
    test.probe({});
    test.probe({});
    assert.strictEqual(test.starts(), 1);
  });

  it("allows a new attempt after a configuration change or re-enabling", () => {
    const test = harness();
    test.probe({});
    test.probe({ config: { authMethod: "gemini-api-key", apiKey: "key" } });
    test.probe({ enabled: false });
    test.probe({ config: { authMethod: "gemini-api-key", apiKey: "key" } });
    assert.strictEqual(test.starts(), 3);
  });
});
