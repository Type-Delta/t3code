import type { McpServerConfig, McpServerName } from "@t3tools/contracts";
import { LockIcon, LockOpenIcon, PlusIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { T, useGT } from "gt-react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  EMPTY_MCP_SERVER_DRAFT,
  mcpServerDraftFromConfig,
  mcpServerFromDraft,
  newMcpVariableDraft,
  type McpServerDraft,
  type McpServerDraftIssue,
  type McpVariableDraft,
} from "./mcpSettings.logic";
import { SecretInput } from "./SecretInput";

export interface McpServerEditorSave {
  readonly name: McpServerName;
  readonly config: McpServerConfig;
  /** The name it was saved under, when editing; differs from `name` after a rename. */
  readonly previousName: string | null;
}

/** Mounted per open, so each open starts from a fresh draft. The parent closes it once saved. */
export function McpServerEditorDialog({
  existing,
  takenNames,
  description,
  saving,
  onSave,
  onClose,
}: {
  readonly existing?: { readonly name: string; readonly config: McpServerConfig };
  /** Names other servers already use where this one is saved. */
  readonly takenNames: ReadonlySet<string>;
  /** Who gets the server, shown under the title. */
  readonly description: ReactNode;
  /** A save is in flight; the dialog stays open, and the form editable, if it fails. */
  readonly saving: boolean;
  readonly onSave: (save: McpServerEditorSave) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<McpServerDraft>(() =>
    existing ? mcpServerDraftFromConfig(existing.name, existing.config) : EMPTY_MCP_SERVER_DRAFT,
  );
  const [submitted, setSubmitted] = useState(false);
  const result = mcpServerFromDraft(draft, {
    savedServerName: existing?.name ?? null,
    takenNames,
  });
  const serverIssues = submitted && !result.ok ? result.issues.server : [];
  const variableIssues = submitted && !result.ok ? result.issues.variables : {};
  const issueMessage = (issue: McpServerDraftIssue) => {
    switch (issue) {
      case "name-empty":
        return gt("Enter a name.");
      case "name-invalid":
        return gt(
          "Use up to 48 lowercase letters, digits, - or _, starting with a letter. t3-code and t3-code-direct are reserved.",
        );
      case "name-taken":
        return gt("Another server already uses this name.");
      case "command-empty":
        return gt("Enter the command that starts the server.");
      case "url-empty":
        return gt("Enter the server's URL.");
      case "url-invalid":
        return gt("Enter a full URL, such as https://example.com/mcp.");
    }
  };
  const nameError = serverIssues.find((issue) => issue.startsWith("name-"));
  const commandError = serverIssues.find((issue) => issue === "command-empty");
  const urlError = serverIssues.find((issue) => issue.startsWith("url-"));

  const update = (patch: Partial<McpServerDraft>) => setDraft({ ...draft, ...patch });
  const isStdio = draft.type === "stdio";
  const variables = isStdio ? draft.env : draft.headers;
  const updateVariables = (next: ReadonlyArray<McpVariableDraft>) =>
    update(isStdio ? { env: next } : { headers: next });
  const updateVariable = (id: string, patch: Partial<McpVariableDraft>) =>
    updateVariables(
      variables.map((variable) => (variable.id === id ? { ...variable, ...patch } : variable)),
    );
  const save = () => {
    setSubmitted(true);
    if (!result.ok || saving) return;
    onSave({ name: result.name, config: result.config, previousName: existing?.name ?? null });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt("Edit {name}", { name: existing.name }) : gt("Add MCP server")}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="mcp-server-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="mcp-server-name">
                <T>Name</T>
              </Label>
              <Input
                id="mcp-server-name"
                font="mono"
                placeholder="docs"
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={48}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-invalid={nameError !== undefined}
                aria-describedby="mcp-server-name-hint"
                autoFocus
              />
              <p
                id="mcp-server-name-hint"
                role={nameError !== undefined ? "alert" : undefined}
                className={
                  nameError !== undefined
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {nameError !== undefined
                  ? issueMessage(nameError)
                  : gt("Agents see its tools under this name.")}
              </p>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="mcp-server-type">
                <T>Type</T>
              </Label>
              <Select
                value={draft.type}
                onValueChange={(value) => {
                  if (value === "stdio" || value === "http") update({ type: value });
                }}
              >
                <SelectTrigger id="mcp-server-type">
                  <SelectValue>
                    {isStdio ? gt("Local command (stdio)") : gt("Remote URL (HTTP)")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="stdio">
                    <T>Local command (stdio)</T>
                  </SelectItem>
                  <SelectItem value="http">
                    <T>Remote URL (HTTP)</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
            {isStdio ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-server-command">
                    <T>Command</T>
                  </Label>
                  <Input
                    id="mcp-server-command"
                    font="mono"
                    placeholder="npx"
                    value={draft.command}
                    onChange={(event) => update({ command: event.target.value })}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    aria-invalid={commandError !== undefined}
                    aria-describedby={
                      commandError !== undefined ? "mcp-server-command-error" : undefined
                    }
                  />
                  {commandError !== undefined ? (
                    <p
                      id="mcp-server-command-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {issueMessage(commandError)}
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-server-args">
                    <T>Arguments</T>
                  </Label>
                  <Textarea
                    id="mcp-server-args"
                    variant="code"
                    size="sm"
                    rows={3}
                    placeholder={"-y\n@modelcontextprotocol/server-everything"}
                    value={draft.args}
                    onChange={(event) => update({ args: event.target.value, savedArgs: null })}
                    spellCheck={false}
                    autoCapitalize="off"
                    aria-describedby="mcp-server-args-hint"
                  />
                  <p id="mcp-server-args-hint" className="text-xs text-muted-foreground">
                    <T>One argument per line.</T>
                  </p>
                </div>
              </>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-server-url">
                  <T>URL</T>
                </Label>
                <Input
                  id="mcp-server-url"
                  type="url"
                  font="mono"
                  placeholder="https://example.com/mcp"
                  value={draft.url}
                  onChange={(event) => update({ url: event.target.value })}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  aria-invalid={urlError !== undefined}
                  aria-describedby={urlError !== undefined ? "mcp-server-url-error" : undefined}
                />
                {urlError !== undefined ? (
                  <p id="mcp-server-url-error" role="alert" className="text-xs text-destructive">
                    {issueMessage(urlError)}
                  </p>
                ) : null}
              </div>
            )}
            <fieldset className="grid min-w-0 gap-2">
              <div className="flex items-center justify-between gap-2">
                <legend className="text-sm font-medium">
                  {isStdio ? gt("Environment variables") : gt("Headers")}
                </legend>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => updateVariables([...variables, newMcpVariableDraft()])}
                >
                  <PlusIcon aria-hidden />
                  {isStdio ? gt("Add variable") : gt("Add header")}
                </Button>
              </div>
              {variables.map((variable, index) => {
                const issue = variableIssues[variable.id];
                const label = variable.name.trim() || String(index + 1);
                return (
                  <div key={variable.id} className="grid min-w-0 gap-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:flex-nowrap">
                      <Input
                        size="sm"
                        font="mono"
                        className="min-w-0 basis-full sm:basis-40 sm:shrink-0"
                        // oxlint-disable-next-line t3code/no-untranslated-copy -- example variable and header names are code
                        placeholder={isStdio ? "API_KEY" : "Authorization"}
                        value={variable.name}
                        onChange={(event) =>
                          updateVariable(variable.id, { name: event.target.value })
                        }
                        spellCheck={false}
                        autoCapitalize="off"
                        autoComplete="off"
                        aria-label={
                          isStdio
                            ? gt("Variable name {number}", { number: index + 1 })
                            : gt("Header name {number}", { number: index + 1 })
                        }
                        aria-invalid={issue !== undefined}
                      />
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        {variable.sensitive ? (
                          <SecretInput
                            size="sm"
                            font="mono"
                            className="min-w-0 flex-1"
                            // The stock "stored" placeholder truncates here; the hint below explains replacing.
                            {...(variable.stored ? { placeholder: gt("Stored secret") } : {})}
                            value={variable.value}
                            onChange={(event) =>
                              updateVariable(variable.id, {
                                value: event.target.value,
                                stored: variable.stored && event.target.value.length === 0,
                              })
                            }
                            aria-label={gt("Value of {name}", { name: label })}
                          />
                        ) : (
                          <Input
                            size="sm"
                            font="mono"
                            className="min-w-0 flex-1"
                            placeholder={gt("value", {
                              $context: "placeholder for an environment variable value",
                            })}
                            value={variable.value}
                            onChange={(event) =>
                              updateVariable(variable.id, { value: event.target.value })
                            }
                            spellCheck={false}
                            autoComplete="off"
                            aria-label={gt("Value of {name}", { name: label })}
                          />
                        )}
                        <SharedTooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost-muted"
                              disabled={variable.stored}
                              onClick={() =>
                                updateVariable(variable.id, { sensitive: !variable.sensitive })
                              }
                              aria-pressed={variable.sensitive}
                              aria-label={gt("Mark {name} as sensitive", { name: label })}
                            >
                              {variable.sensitive ? <LockIcon /> : <LockOpenIcon />}
                            </Button>
                          }
                          label={
                            variable.sensitive
                              ? gt("Sensitive, stored separately")
                              : gt("Plain text")
                          }
                        />
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost-destructive"
                          onClick={() =>
                            updateVariables(
                              variables.filter((candidate) => candidate.id !== variable.id),
                            )
                          }
                          aria-label={gt("Remove {name}", { name: label })}
                        >
                          <XIcon />
                        </Button>
                      </div>
                    </div>
                    {issue !== undefined ? (
                      <p role="alert" className="text-xs text-destructive">
                        {issue === "name-empty"
                          ? gt("Enter a name.")
                          : gt("This name is already used above.")}
                      </p>
                    ) : null}
                  </div>
                );
              })}
              {variables.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {variables.some((variable) => variable.stored)
                    ? gt(
                        "Sensitive values are stored separately and never returned to the app. Enter a new value to replace a saved one.",
                      )
                    : gt("Sensitive values are stored separately and never returned to the app.")}
                </p>
              ) : null}
            </fieldset>
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="mcp-server-enabled">
                <T>Enabled</T>
              </Label>
              <Switch
                id="mcp-server-enabled"
                checked={draft.enabled}
                onCheckedChange={(checked) => update({ enabled: Boolean(checked) })}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="mcp-server-form"
            disabled={saving || (submitted && !result.ok)}
          >
            {existing ? gt("Save changes") : gt("Add server")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
