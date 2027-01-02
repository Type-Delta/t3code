import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { ProviderModelsSection } from "./ProviderModelsSection";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ dialogs: { confirm: async () => true } })) as never,
}));

function section(props: Partial<ComponentProps<typeof ProviderModelsSection>>) {
  return (
    <ProviderModelsSection
      instanceId={ProviderInstanceId.make("claude")}
      driverKind={ProviderDriverKind.make("claude")}
      models={[]}
      customModels={[]}
      canManageCustomModels
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      modelOverrides={{}}
      onChange={async () => true}
      onHiddenModelsChange={() => {}}
      onFavoriteModelsChange={() => {}}
      onToggleFavorite={() => {}}
      onModelOrderChange={() => {}}
      onModelOverridesChange={async () => true}
      {...props}
    />
  );
}

it("lists a favorite the provider no longer reports so it can be unstarred", async () => {
  const onToggleFavorite = vi.fn();
  await using screen = await render(
    section({ favoriteModels: ["retired-model"], onToggleFavorite }),
  );
  await screen.getByRole("button", { name: "Remove retired-model from favorites" }).click();
  expect(onToggleFavorite).toHaveBeenCalledWith("retired-model");
});

it("allows metadata edits for every visible model but removes only user-added models", async () => {
  const custom = { slug: "custom", name: "Custom", capabilities: null };
  await using screen = await render(
    section({
      models: [
        { slug: "built-in", name: "Built In", isCustom: false, capabilities: null },
        { ...custom, isCustom: true },
      ],
      customModels: [custom],
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "More actions for Built In" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Edit limits and metadata" }))
    .toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Remove" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByRole("button", { name: "More actions for Custom" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Edit limits and metadata" }))
    .toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Remove" })).toBeVisible();
});

it("saves custom model removal without issuing a stale metadata update", async () => {
  const custom = { slug: "custom", name: "Custom", capabilities: null };
  const onChange = vi.fn(async () => true);
  const onModelOverridesChange = vi.fn(async () => true);
  await using screen = await render(
    section({
      models: [{ ...custom, isCustom: true }],
      customModels: [custom],
      canWritePreferences: false,
      modelOverrides: {
        custom: { displayName: "Custom" },
        retained: { contextWindowTokens: 200_000 },
      },
      onChange,
      onModelOverridesChange,
    }),
  );
  await screen.getByRole("button", { name: "More actions for Custom" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith([]));
  expect(onModelOverridesChange).not.toHaveBeenCalled();
});

it("keeps custom model drafts until they save, so a failed save can be retried", async () => {
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  const addCustomModel = screen.getByRole("button", { name: "Add custom model" });
  const input = screen.getByRole("textbox");
  const add = screen.getByRole("button", { name: "Add", exact: true });

  await userEvent.click(addCustomModel);
  await userEvent.type(input, "my-model{Enter}");
  await expect.element(add).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(saves).toHaveLength(1);
  await act(() => saves[0]!(false));
  await expect.element(add).toBeEnabled();
  await expect.element(input).toHaveValue("my-model");

  await userEvent.click(add);
  await act(() => saves[1]!(true));
  await expect.element(input).not.toBeInTheDocument();

  // A save the user cancelled must not close the draft opened after it.
  await userEvent.click(addCustomModel);
  await userEvent.type(input, "other-model{Enter}");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(addCustomModel);
  await act(() => saves[2]!(true));
  await expect.element(add).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "More actions for kept-model" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Edit name and options" }));
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await expect.element(displayName).toHaveFocus();
  await userEvent.fill(displayName, "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[3]!(false));
  await expect.element(displayName).toHaveValue("Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[4]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

it("names the custom model field and links its error for screen readers", async () => {
  await using screen = await render(section({}));
  await userEvent.click(screen.getByRole("button", { name: "Add custom model" }));
  const input = screen.getByRole("textbox", { name: "Model ID" });
  await expect.element(input).not.toHaveAttribute("aria-invalid", "true");

  await userEvent.type(input, "{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Enter a model ID.");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription("Enter a model ID.");
});

it("only cancels a custom model draft on a fresh, unmodified Escape", async () => {
  const model = { slug: "my-model", name: "my-model", capabilities: null };
  await using screen = await render(
    section({ models: [{ ...model, isCustom: true }], customModels: [model] }),
  );
  await userEvent.click(screen.getByRole("button", { name: "More actions for my-model" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Edit name and options" }));
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await userEvent.fill(displayName, "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Custom option" }));
  const type = screen.getByRole("combobox", { name: "Option type" });
  await userEvent.click(type);
  await expect.element(type).toHaveAttribute("aria-expanded", "true");

  await userEvent.keyboard("{Escape>2/}");
  await expect.element(type).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(displayName);
  await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
  await expect.element(displayName).toHaveValue("Renamed");
  await userEvent.keyboard("{Escape}");
  await expect.element(displayName).not.toBeInTheDocument();
});
