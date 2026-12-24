import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

import { listEnvironmentManagementApiKeys } from "./managementApiKeys";

// The real connection runtime authorizes relay requests with a signed-in cloud session.
vi.mock("../connection/runtime", async () => {
  const [{ ManagedRelay }, rpc, { Atom }, Context, Effect, Layer] = await Promise.all([
    import("@t3tools/client-runtime/relay"),
    import("@t3tools/client-runtime/rpc"),
    import("effect/reactivity"),
    import("effect/Context"),
    import("effect/Effect"),
    import("effect/Layer"),
  ]);
  type AuthorizedHttp =
    import("@t3tools/client-runtime/authorization").AuthorizedRemoteHttpEnvironment;
  // Services resolve by key, and client-runtime does not export this one.
  class RemoteEnvironmentAuthorization extends Context.Service<
    RemoteEnvironmentAuthorization,
    {
      readonly authorizeDpopHttp: (input: {
        readonly expectedEnvironmentId: AuthorizedHttp["environmentId"];
      }) => Effect.Effect<AuthorizedHttp>;
    }
    // oxlint-disable-next-line effecttsgo/deterministic-keys -- The key must match client-runtime's service so this layer replaces it.
  >()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(
        rpc.layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
          thumbprint: Effect.succeed("thumbprint"),
          createProof: () => Effect.succeed("proof"),
        }),
        Layer.succeed(RemoteEnvironmentAuthorization, {
          authorizeDpopHttp: ({ expectedEnvironmentId }) =>
            Effect.succeed({
              environmentId: expectedEnvironmentId,
              label: "Mac mini",
              httpBaseUrl: window.location.origin,
              httpAuthorization: {
                _tag: "Dpop",
                accessToken: "relay-access-token",
                expiresAtEpochMs: 4_102_444_800_000,
              },
            }),
        }),
      ),
    ),
  };
});

it("lists the keys of a relay-connected environment", async () => {
  const target = new RelayConnectionTarget({
    environmentId: EnvironmentId.make("keys-relay"),
    label: "Mac mini",
  });
  const authorizations: Array<string | null> = [];
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname !== "/api/management/keys") return fetch(input, init);
    authorizations.push(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(Response.json([]));
  });

  const keys = await listEnvironmentManagementApiKeys({
    prepared: {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: window.location.origin,
      socketUrl: "ws://localhost",
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "stale-access-token",
        expiresAtEpochMs: 4_102_444_800_000,
      },
      target,
    },
  });

  expect(keys).toEqual([]);
  expect(authorizations).toEqual(["DPoP relay-access-token"]);
});
