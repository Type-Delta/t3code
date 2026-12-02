"use client";

import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ApiGatewayAuthMode,
  ApiGatewayCatalogFormat,
  ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts";

import { m, type MessageResolver } from "../../i18n/messages";
import { DraftInput } from "../ui/draft-input";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

export interface ApiGatewayDraft {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly catalogUrl: string;
  readonly useCodexCatalog: boolean;
  readonly codexImageGeneration: boolean;
  readonly catalogFormat: ApiGatewayCatalogFormat;
  readonly apiKeyEnvironmentVariable: string;
  readonly authMode: ApiGatewayAuthMode;
}

export interface ApiGatewayValidationErrors {
  readonly baseUrl?: string;
  readonly catalogUrl?: string;
}

export const API_GATEWAY_API_KEY_ENVIRONMENT_VARIABLE = "T3_API_GATEWAY_API_KEY";
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const DEFAULT_GATEWAY: ApiGatewayDraft = {
  enabled: false,
  baseUrl: "",
  catalogUrl: "",
  useCodexCatalog: false,
  codexImageGeneration: false,
  catalogFormat: "auto",
  apiKeyEnvironmentVariable: "",
  authMode: "bearer",
};

const CATALOG_FORMAT_LABELS: Record<ApiGatewayCatalogFormat, string> = {
  auto: msg("Auto-detect"),
  codex: msg("{provider}", { provider: "Codex" }),
  anthropic: msg("{provider}", { provider: "Anthropic" }),
  openai: msg("{provider}", { provider: "OpenAI" }),
};

const AUTH_MODE_LABELS: Record<ApiGatewayAuthMode, string> = {
  bearer: msg("{scheme} token", { scheme: "Bearer" }),
  "x-api-key": msg("{header} header", { header: "x-api-key" }),
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function readApiGatewayDraft(config: unknown): ApiGatewayDraft {
  const gateway = asRecord(asRecord(config)?.apiGateway);
  if (!gateway) return DEFAULT_GATEWAY;

  const catalogFormat = gateway.catalogFormat;
  const authMode = gateway.authMode;
  return {
    enabled: gateway.enabled === true,
    baseUrl: typeof gateway.baseUrl === "string" ? gateway.baseUrl : "",
    catalogUrl: typeof gateway.catalogUrl === "string" ? gateway.catalogUrl : "",
    useCodexCatalog: gateway.useCodexCatalog === true,
    codexImageGeneration: gateway.codexImageGeneration === true,
    catalogFormat:
      catalogFormat === "codex" || catalogFormat === "anthropic" || catalogFormat === "openai"
        ? catalogFormat
        : "auto",
    apiKeyEnvironmentVariable:
      typeof gateway.apiKeyEnvironmentVariable === "string"
        ? gateway.apiKeyEnvironmentVariable
        : "",
    authMode: authMode === "x-api-key" ? "x-api-key" : "bearer",
  };
}

export function configWithApiGateway(
  config: unknown,
  gateway: ApiGatewayDraft,
): Record<string, unknown> {
  const current = asRecord(config);
  const base = current ? { ...current } : {};
  base.apiGateway = {
    enabled: gateway.enabled,
    baseUrl: gateway.baseUrl.trim(),
    useCodexCatalog: gateway.useCodexCatalog,
    codexImageGeneration: gateway.codexImageGeneration,
    catalogFormat: gateway.catalogFormat,
    authMode: gateway.authMode,
    ...(gateway.catalogUrl.trim() ? { catalogUrl: gateway.catalogUrl.trim() } : {}),
    ...(gateway.apiKeyEnvironmentVariable.trim()
      ? { apiKeyEnvironmentVariable: gateway.apiKeyEnvironmentVariable.trim() }
      : {}),
  };
  return base;
}

function apiGatewayApiKeyEnvironmentVariable(config: unknown): string {
  const configured = readApiGatewayDraft(config).apiKeyEnvironmentVariable.trim();
  return ENVIRONMENT_VARIABLE_NAME_PATTERN.test(configured)
    ? configured
    : API_GATEWAY_API_KEY_ENVIRONMENT_VARIABLE;
}

export function configAndEnvironmentWithApiGatewayApiKey(
  config: unknown,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  apiKey: string,
): {
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
} {
  const variableName = apiGatewayApiKeyEnvironmentVariable(config);
  const gateway = {
    ...readApiGatewayDraft(config),
    apiKeyEnvironmentVariable: variableName,
  };
  const variable = {
    name: variableName,
    value: apiKey,
    sensitive: true,
    valueRedacted: false,
  } as const;
  const existingIndex = environment.findIndex((entry) => entry.name === variableName);
  const nextEnvironment = [...environment];
  if (existingIndex === -1) {
    nextEnvironment.push(variable);
  } else {
    nextEnvironment[existingIndex] = variable;
  }
  return {
    config: configWithApiGateway(config, gateway),
    environment: nextEnvironment,
  };
}

export function migrateLegacyApiGatewayApiKey(
  config: unknown,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReturnType<typeof configAndEnvironmentWithApiGatewayApiKey> | undefined {
  const configured = readApiGatewayDraft(config).apiKeyEnvironmentVariable;
  if (configured.length === 0 || ENVIRONMENT_VARIABLE_NAME_PATTERN.test(configured)) {
    return undefined;
  }
  return configAndEnvironmentWithApiGatewayApiKey(config, environment, configured);
}

export function configAndEnvironmentWithoutStoredApiGatewayApiKey(
  config: unknown,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): {
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
} {
  const variableName = apiGatewayApiKeyEnvironmentVariable(config);
  return {
    config: configWithApiGateway(config, {
      ...readApiGatewayDraft(config),
      apiKeyEnvironmentVariable: "",
    }),
    environment: environment.filter((entry) => entry.name !== variableName),
  };
}

function validateHttpUrl(
  value: string,
  label: string,
  resolve: MessageResolver = m,
): string | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return resolve(msg("{label} must be a valid URL.", { label }));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return resolve(msg("{label} must use http or https.", { label }));
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return resolve(msg("{label} must not include a username or password.", { label }));
  }
  return undefined;
}

export function validateApiGatewayDraft(
  gateway: ApiGatewayDraft,
  resolve: MessageResolver = m,
): ApiGatewayValidationErrors {
  if (!gateway.enabled) return {};

  const baseUrl = gateway.baseUrl.trim();
  const catalogUrl = gateway.catalogUrl.trim();
  const baseUrlLabel = resolve(msg("Gateway base URL"));
  const catalogUrlLabel = resolve(msg("Model catalog URL"));
  const baseUrlError =
    baseUrl.length === 0
      ? resolve(msg("Gateway base URL is required."))
      : validateHttpUrl(baseUrl, baseUrlLabel, resolve);
  const catalogUrlError =
    catalogUrl.length > 0 ? validateHttpUrl(catalogUrl, catalogUrlLabel, resolve) : undefined;
  return {
    ...(baseUrlError ? { baseUrl: baseUrlError } : {}),
    ...(catalogUrlError ? { catalogUrl: catalogUrlError } : {}),
  };
}

export function hasApiGatewayValidationErrors(errors: ApiGatewayValidationErrors): boolean {
  return errors.baseUrl !== undefined || errors.catalogUrl !== undefined;
}

interface CompatibleApiGatewaySectionProps {
  readonly value: unknown;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly idPrefix: string;
  readonly variant: "card" | "dialog";
  readonly showCodexOptions?: boolean;
  readonly geminiApiKey?: ReactNode;
  readonly protocol?: "openai-anthropic" | "gemini";
  readonly onChange: (
    nextConfig: Record<string, unknown>,
    nextEnvironment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => void;
}

function GatewayTextField(props: {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly placeholder: string;
  readonly value: string;
  readonly error?: string | undefined;
  readonly variant: CompatibleApiGatewaySectionProps["variant"];
  readonly onChange: (value: string) => void;
}) {
  const descriptionId = `${props.id}-description`;
  const errorId = `${props.id}-error`;
  const describedBy =
    [props.description && descriptionId, props.error && errorId].filter(Boolean).join(" ") ||
    undefined;
  return (
    <label htmlFor={props.id} className="grid gap-1.5">
      <span className="text-xs font-medium text-foreground">{props.label}</span>
      {props.variant === "card" ? (
        <DraftInput
          id={props.id}
          value={props.value}
          onCommit={props.onChange}
          placeholder={props.placeholder}
          spellCheck={false}
          aria-invalid={props.error !== undefined}
          aria-describedby={describedBy}
        />
      ) : (
        <Input
          id={props.id}
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={props.placeholder}
          spellCheck={false}
          aria-invalid={props.error !== undefined}
          aria-describedby={describedBy}
        />
      )}
      {props.description ? (
        <span id={descriptionId} className="text-2xs text-muted-foreground">
          {props.description}
        </span>
      ) : null}
      {props.error ? (
        <span id={errorId} role="alert" className="text-2xs text-destructive">
          {props.error}
        </span>
      ) : null}
    </label>
  );
}

export function CompatibleApiGatewaySection({
  value,
  environment,
  idPrefix,
  variant,
  showCodexOptions = false,
  geminiApiKey,
  protocol = "openai-anthropic",
  onChange,
}: CompatibleApiGatewaySectionProps) {
  const showApiKey = protocol !== "gemini";
  const gt = useGT();
  const m = useMessages();
  const [gateway, setGateway] = useState(() => readApiGatewayDraft(value));
  const [apiKey, setApiKey] = useState("");
  const gatewayMigrationFingerprint = useRef<string | undefined>(undefined);
  // A new instance or saved value replaces the draft; a new instance also clears the typed key.
  const [syncedInputs, setSyncedInputs] = useState({ idPrefix, value });
  if (syncedInputs.idPrefix !== idPrefix || syncedInputs.value !== value) {
    setSyncedInputs({ idPrefix, value });
    setGateway(readApiGatewayDraft(value));
    if (syncedInputs.idPrefix !== idPrefix) setApiKey("");
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Migrate legacy keys through the settings change callback.
  useEffect(() => {
    if (!showApiKey) return;
    const configured = readApiGatewayDraft(value).apiKeyEnvironmentVariable;
    const fingerprint = `${idPrefix}\0${configured}`;
    if (gatewayMigrationFingerprint.current === fingerprint) return;
    gatewayMigrationFingerprint.current = fingerprint;
    const migrated = migrateLegacyApiGatewayApiKey(value, environment);
    if (!migrated) return;
    // oxlint-disable-next-line react/set-state-in-effect -- The legacy key migration publishes through onChange, which must not run during render.
    setGateway(readApiGatewayDraft(migrated.config));
    onChange(migrated.config, migrated.environment);
  }, [environment, idPrefix, onChange, showApiKey, value]);

  const validationErrors = validateApiGatewayDraft(gateway, m);
  const publish = (patch: Partial<ApiGatewayDraft>) => {
    const next = { ...gateway, ...patch };
    setGateway(next);
    if (
      variant === "dialog" ||
      (protocol === "gemini" && patch.enabled !== undefined) ||
      !hasApiGatewayValidationErrors(validateApiGatewayDraft(next, m))
    ) {
      const config = configWithApiGateway(value, next);
      if (protocol === "gemini" && patch.enabled === true && config.gatewayApiKey === undefined) {
        // A newly enabled gateway must not inherit a key entered for direct Gemini.
        config.gatewayApiKey = "";
      }
      onChange(config, environment);
    }
  };
  const apiKeyVariable = apiGatewayApiKeyEnvironmentVariable(value);
  const hasStoredApiKey = environment.some(
    (entry) =>
      entry.name === apiKeyVariable &&
      (typeof entry.value !== "string" || entry.value.length > 0 || entry.valueRedacted === true),
  );
  const commitApiKey = (nextApiKey: string) => {
    setApiKey(variant === "dialog" ? nextApiKey : "");
    if (nextApiKey.length === 0) {
      if (variant === "dialog" && hasStoredApiKey) {
        const next = configAndEnvironmentWithoutStoredApiGatewayApiKey(value, environment);
        setGateway(readApiGatewayDraft(next.config));
        onChange(next.config, next.environment);
      }
      return;
    }
    const next = configAndEnvironmentWithApiGatewayApiKey(value, environment, nextApiKey);
    setGateway(readApiGatewayDraft(next.config));
    onChange(next.config, next.environment);
  };
  const removeApiKey = () => {
    setApiKey("");
    const next = configAndEnvironmentWithoutStoredApiGatewayApiKey(value, environment);
    setGateway(readApiGatewayDraft(next.config));
    onChange(next.config, next.environment);
  };

  return (
    <section className="grid gap-3 rounded-lg border border-border/70 bg-muted/15 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          {protocol === "gemini" && variant === "card" ? null : (
            <div className="text-xs font-medium text-foreground">
              <T>Compatible API gateway</T>
            </div>
          )}
          <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
            {protocol === "gemini" ? (
              <T>
                Send <Var>Antigravity</Var>'s <Var>Gemini API</Var> requests through a compatible
                endpoint.
              </T>
            ) : (
              <T>
                Let <Var>T3</Var> discover models and relay their metadata to this provider.
              </T>
            )}
          </p>
        </div>
        <Switch
          checked={gateway.enabled}
          onCheckedChange={(checked) => publish({ enabled: Boolean(checked) })}
          aria-label={gt("Use compatible API gateway")}
        />
      </div>

      {gateway.enabled ? (
        <div className="grid gap-3 border-t border-border/60 pt-3">
          <GatewayTextField
            id={`${idPrefix}-gateway-base-url`}
            label={
              protocol === "gemini"
                ? gt("{model} gateway URL", { model: "Gemini" })
                : gt("Gateway base URL")
            }
            description={
              protocol === "gemini"
                ? undefined
                : gt("The {openai} or {anthropic}-compatible inference endpoint.", {
                    openai: "OpenAI",
                    anthropic: "Anthropic",
                  })
            }
            placeholder="https://gateway.example.com"
            value={gateway.baseUrl}
            error={validationErrors.baseUrl}
            variant={variant}
            onChange={(baseUrl) => publish({ baseUrl })}
          />

          {protocol === "gemini" ? null : (
            <GatewayTextField
              id={`${idPrefix}-gateway-catalog-url`}
              label={gt("Model catalog URL")}
              description={gt("Optional. Leave empty to derive {path} from the base URL.", {
                path: "/v1/models",
              })}
              placeholder="https://gateway.example.com/v1/models"
              value={gateway.catalogUrl}
              error={validationErrors.catalogUrl}
              variant={variant}
              onChange={(catalogUrl) => publish({ catalogUrl })}
            />
          )}

          {showCodexOptions ? (
            <label className="flex items-start justify-between gap-3 rounded-md border border-border/60 p-2.5">
              <span className="grid gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>
                    Let <Var>Codex</Var> request the model catalog
                  </T>
                </span>
                <span className="text-2xs leading-snug text-muted-foreground">
                  <T>
                    <Var>Codex</Var> fetches the gateway catalog directly, including metadata its
                    bundled catalog does not know.
                  </T>
                </span>
              </span>
              <Switch
                checked={gateway.useCodexCatalog}
                onCheckedChange={(checked) => publish({ useCodexCatalog: Boolean(checked) })}
                aria-label={gt("Let {provider} request the model catalog", { provider: "Codex" })}
              />
            </label>
          ) : null}

          {showCodexOptions ? (
            <label className="flex items-start justify-between gap-3 rounded-md border border-border/60 p-2.5">
              <span className="grid gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Image generation</T>
                </span>
                <span
                  id={`${idPrefix}-gateway-image-generation-description`}
                  className="text-2xs leading-snug text-muted-foreground"
                >
                  <T>
                    Let <Var>Codex</Var> generate images through this gateway. Requires a compatible
                    <Var>Images API</Var>.
                  </T>
                </span>
              </span>
              <Switch
                checked={gateway.codexImageGeneration}
                onCheckedChange={(checked) => publish({ codexImageGeneration: Boolean(checked) })}
                aria-label={gt("Image generation")}
                aria-describedby={`${idPrefix}-gateway-image-generation-description`}
              />
            </label>
          ) : null}

          {protocol === "gemini" ? null : (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Catalog format</T>
                </span>
                <Select
                  value={gateway.catalogFormat}
                  onValueChange={(catalogFormat) =>
                    publish({ catalogFormat: catalogFormat as ApiGatewayCatalogFormat })
                  }
                >
                  <SelectTrigger id={`${idPrefix}-gateway-catalog-format`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {Object.entries(CATALOG_FORMAT_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {m(label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>

              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Authentication</T>
                </span>
                <Select
                  value={gateway.authMode}
                  onValueChange={(authMode) =>
                    publish({ authMode: authMode as ApiGatewayAuthMode })
                  }
                >
                  <SelectTrigger id={`${idPrefix}-gateway-auth-mode`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {Object.entries(AUTH_MODE_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {m(label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            </div>
          )}

          {geminiApiKey}

          {showApiKey ? (
            <div className="grid gap-1.5">
              <label
                htmlFor={`${idPrefix}-gateway-api-key`}
                className="text-xs font-medium text-foreground"
              >
                <T>API key</T>
              </label>
              <div className="flex items-center gap-2">
                {variant === "card" ? (
                  <DraftInput
                    id={`${idPrefix}-gateway-api-key`}
                    className="min-w-0 flex-1"
                    value={apiKey}
                    onCommit={commitApiKey}
                    type="password"
                    autoComplete="off"
                    placeholder={
                      hasStoredApiKey
                        ? gt("Stored secret - enter a new key to replace")
                        : gt("API key")
                    }
                    spellCheck={false}
                  />
                ) : (
                  <Input
                    id={`${idPrefix}-gateway-api-key`}
                    className="min-w-0 flex-1"
                    value={apiKey}
                    onChange={(event) => commitApiKey(event.target.value)}
                    type="password"
                    autoComplete="off"
                    placeholder={gt("API key")}
                    spellCheck={false}
                  />
                )}
                {hasStoredApiKey ? (
                  <Button
                    type="button"
                    variant="ghost-destructive"
                    size="compact"
                    className="h-8 shrink-0"
                    onClick={removeApiKey}
                    aria-label={gt("Remove stored API key")}
                  >
                    <T>Remove</T>
                  </Button>
                ) : null}
              </div>
              <span className="text-2xs text-muted-foreground">
                {hasStoredApiKey ? (
                  <T>Stored as a sensitive value. Enter a new key to replace it.</T>
                ) : (
                  <T>
                    Stored as a sensitive value for this provider instance. Leave empty for no
                    authentication.
                  </T>
                )}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
