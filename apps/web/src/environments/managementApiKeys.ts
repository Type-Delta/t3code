import { EnvironmentHttpCommonError } from "@t3tools/contracts/environmentHttp";
import type {
  ManagementApiKey,
  ManagementApiKeyCreateRequest,
  ManagementApiKeyId,
  ManagementApiKeyScope,
} from "@t3tools/contracts/managementApiKeys";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  createEnvironmentManagementApiKey as createAdapterManagementApiKey,
  listEnvironmentManagementApiKeys as listAdapterManagementApiKeys,
  revokeEnvironmentManagementApiKey as revokeAdapterManagementApiKey,
  rotateEnvironmentManagementApiKey as rotateAdapterManagementApiKey,
} from "@t3tools/client-runtime/state/management-api-keys";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

export interface ManagementApiKeyRecord {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly scopes: ReadonlyArray<ManagementApiKeyScope>;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface ManagementApiKeyCreateInput {
  readonly name: string;
  readonly scopes: ReadonlyArray<ManagementApiKeyScope>;
  readonly expiresAt: string | null;
}

export interface ManagementApiKeyCreateResult {
  readonly key: ManagementApiKeyRecord;
  readonly secret: string;
  readonly mcpEndpoint: string;
}

export interface ManagementApiKeyRotateResult extends ManagementApiKeyCreateResult {}

export class ManagementApiKeyRequestError extends Schema.TaggedError<ManagementApiKeyRequestError>()(
  "ManagementApiKeyRequestError",
  {
    operation: Schema.Literals(["list", "create", "revoke", "rotate"]),
    status: Schema.Number,
  },
) {
  override get message(): string {
    return `Management API key request failed (HTTP ${this.status}).`;
  }
}

type ManagementApiKeyRequestOperation = ManagementApiKeyRequestError["operation"];

function readHttpApiStatus(error: unknown): number {
  if (isEnvironmentHttpCommonError(error)) {
    switch (error._tag) {
      case "EnvironmentAuthInvalidError":
        return 401;
      case "EnvironmentScopeRequiredError":
      case "EnvironmentOperationForbiddenError":
        return 403;
      case "EnvironmentRequestInvalidError":
        return 400;
      case "EnvironmentResourceNotFoundError":
        return 404;
      case "EnvironmentInternalError":
        return 500;
    }
  }
  return error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : HttpClientError.isHttpClientError(error) && error.response !== undefined
      ? error.response.status
      : 500;
}

function toIso(value: DateTime.Utc | string): string {
  return typeof value === "string" ? value : DateTime.formatIso(value);
}

function toNullableIso(value: DateTime.Utc | string | null): string | null {
  return value === null ? null : toIso(value);
}

function mapManagementApiKey(value: ManagementApiKey): ManagementApiKeyRecord {
  return {
    id: value.id,
    name: value.name,
    prefix: value.prefix,
    scopes: value.scopes,
    createdAt: toIso(value.createdAt),
    expiresAt: toNullableIso(value.expiresAt),
    lastUsedAt: toNullableIso(value.lastUsedAt),
  };
}

function mapMutationResult(value: {
  readonly key: ManagementApiKey;
  readonly secret: string;
  readonly mcpEndpoint: string;
}): ManagementApiKeyCreateResult {
  return {
    key: mapManagementApiKey(value.key),
    secret: value.secret,
    mcpEndpoint: value.mcpEndpoint,
  };
}

function mapCreatePayload(input: ManagementApiKeyCreateInput): ManagementApiKeyCreateRequest {
  return {
    name: input.name,
    scopes: input.scopes,
    ...(input.expiresAt === null
      ? { expiresAt: null }
      : { expiresAt: DateTime.makeUnsafe(input.expiresAt) }),
  };
}

function runManagementApiKeyRequest<A>(
  operation: ManagementApiKeyRequestOperation,
  effect: Effect.Effect<A, object, HttpClient.HttpClient>,
): Promise<A> {
  // Relay (DPoP) environments authorize through services only the connection runtime provides.
  const inConnection = AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
    Effect.flatMap((context) => Effect.provide(effect, context)),
  );
  return Effect.runPromise(inConnection).catch((cause) => {
    throw new ManagementApiKeyRequestError({ operation, status: readHttpApiStatus(cause) });
  });
}

export function listEnvironmentManagementApiKeys(input: {
  readonly prepared: PreparedConnection;
  readonly timeoutMs?: number;
}): Promise<ReadonlyArray<ManagementApiKeyRecord>> {
  return runManagementApiKeyRequest(
    "list",
    listAdapterManagementApiKeys(input).pipe(Effect.map((keys) => keys.map(mapManagementApiKey))),
  );
}

export function createEnvironmentManagementApiKey(input: {
  readonly prepared: PreparedConnection;
  readonly payload: ManagementApiKeyCreateInput;
  readonly timeoutMs?: number;
}): Promise<ManagementApiKeyCreateResult> {
  return runManagementApiKeyRequest(
    "create",
    createAdapterManagementApiKey({
      ...input,
      payload: mapCreatePayload(input.payload),
    }).pipe(Effect.map(mapMutationResult)),
  );
}

export function revokeEnvironmentManagementApiKey(input: {
  readonly prepared: PreparedConnection;
  readonly id: string;
  readonly timeoutMs?: number;
}): Promise<void> {
  return runManagementApiKeyRequest(
    "revoke",
    revokeAdapterManagementApiKey({
      ...input,
      id: input.id as ManagementApiKeyId,
    }).pipe(Effect.asVoid),
  );
}

export function rotateEnvironmentManagementApiKey(input: {
  readonly prepared: PreparedConnection;
  readonly id: string;
  readonly timeoutMs?: number;
}): Promise<ManagementApiKeyRotateResult> {
  return runManagementApiKeyRequest(
    "rotate",
    rotateAdapterManagementApiKey({
      ...input,
      id: input.id as ManagementApiKeyId,
    }).pipe(Effect.map(mapMutationResult)),
  );
}
