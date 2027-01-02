import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { SidebarSearchResultRow } from "./sidebar/SidebarThreadRow";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("shows the titled preview inside and outside search results from a collapsed folder", async () => {
  await page.viewport(1400, 900);
  const [first, second] = [threadWithHistory("visible", 1), threadWithHistory("search-target", 1)];
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const folder = page.getByRole("button", { name: /^render/ });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  // Folder expansion is persisted UI state, so later tests must not inherit the collapse.
  using _expanded = {
    [Symbol.dispose]: () => useUiStateStore.setState({ projectExpandedById: {} }),
  };
  // A removed row fades out as a clone without its test id, so match the live row only.
  const secondRow = page.getByTestId("sidebar-row-folder").filter({ hasText: second.title });
  await expect.element(secondRow).toBeInTheDocument();
  // The shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  folder.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(secondRow).not.toBeInTheDocument();
  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "search-target");
  const result = page.getByRole("option", { name: /Thread search-target/ });
  await expect.element(result).toBeVisible();
  const bounds = result.element().getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };
  await act(() => {
    result.element().dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
    // The first move past the threshold activates the drag; later moves follow it out of the list.
    document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10));
    document.dispatchEvent(pointer("pointermove", -90, 100));
    document.dispatchEvent(pointer("pointermove", -100, 100));
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", -100, 100)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }),
    ),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('body > div[aria-hidden="true"].pointer-events-none')).toBeNull();
  });
});

it("keeps focus in the search box when a click picks a search result", async () => {
  const onSelect = vi.fn();
  await using screen = await render(
    <>
      <input aria-label="Search threads" />
      <ul role="listbox">
        <SidebarSearchResultRow
          isSettled={false}
          thread={makeThreadFixture({ title: "Invoice export" })}
          project={null}
          projectDisplayName={null}
          environmentLabel={null}
          environmentMachine="server"
          providerEntryByInstanceId={new Map()}
          isHighlighted={false}
          scrollIntoView={false}
          isRouteActive={false}
          resultId="result-0"
          resultIndex={0}
          searchMatch={null}
          searchQuery="invoice"
          onHighlight={() => {}}
          onSelect={onSelect}
          onContextMenu={() => {}}
          onFileDropThreads={() => {}}
        />
      </ul>
    </>,
  );
  const search = screen.getByRole("textbox", { name: "Search threads" });
  await userEvent.click(search);
  await userEvent.click(screen.getByRole("option"));
  expect(onSelect).toHaveBeenCalledOnce();
  // A focused result would take focus from the search box, and its recovery scrolls the list.
  await expect.element(search).toHaveFocus();
});

it("reorders a project folder's threads by dragging in Manual order", async () => {
  await page.viewport(1400, 900);
  const threads = ["folder-a", "folder-b", "folder-c"].map((name) => threadWithHistory(name, 1));
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    sidebarThreadOrderingMode: "manual",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const title = (name: string) => page.getByText(`Thread ${name}`, { exact: true }).first();
  await expect.element(title("folder-c")).toBeVisible();
  // Real mouse steps: the first move past the threshold starts the drag, later ones sort.
  await userEvent.dragAndDrop(title("folder-c"), title("folder-a"), {
    targetPosition: { x: 4, y: 1 },
    steps: 12,
  });

  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.active.reorder"),
    ).toContainEqual(expect.objectContaining({ threadId: "folder-c" })),
  );
});

/** A captain older than two ordinary threads, so no sort lists it first by itself. */
async function openSidebarWithCaptain(settings: Partial<typeof DEFAULT_CLIENT_SETTINGS>) {
  await page.viewport(1400, 900);
  const createdAt = (day: number) => DateTime.makeUnsafe(`2026-03-${day}T00:00:00.000Z`);
  const threads = [
    {
      ...threadWithHistory("captain", 1),
      captain: { promotedAt: "2026-03-10T00:00:00.000Z" },
      createdAt: createdAt(10),
    },
    { ...threadWithHistory("older", 1), createdAt: createdAt(15) },
    { ...threadWithHistory("newer", 1), createdAt: createdAt(16) },
  ];
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment(threads, { acceptCommands: true, settings: { captainsEnabled: true } }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/newer`] }));
  await router.load();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  await expect.element(page.getByText("Thread older", { exact: true }).first()).toBeVisible();
  return stack;
}

const sidebarRow = (name: string) =>
  document.querySelector<HTMLElement>(`[data-sidebar-row="${ENVIRONMENT_ID}:${name}"]`)!;
const pointerEvent = (type: string, x: number, y: number) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
const movePointer = (x: number, y: number) =>
  act(() => document.dispatchEvent(pointerEvent("pointermove", x, y)));
const captainHighlighted = () => sidebarRow("captain").hasAttribute("data-thread-move-over");

it.each([
  ["Working off, Manual order", { sidebarWorkingShelfEnabled: false }],
  [
    "Working off, Last input order",
    { sidebarWorkingShelfEnabled: false, sidebarThreadOrderingMode: "last_input" },
  ],
  ["Boring sidebar", { boringSidebarEnabled: true }],
  [
    "Boring sidebar, Last input order",
    { boringSidebarEnabled: true, sidebarThreadOrderingMode: "last_input" },
  ],
] as const)("lists a captain above newer threads: %s", async (_name, settings) => {
  await using _app = await openSidebarWithCaptain(settings);
  const names = ["captain", "newer", "older"];
  expect(
    [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")]
      .map((row) => row.dataset.sidebarRow!.split(":").at(-1)!)
      .filter((name) => names.includes(name)),
  ).toEqual(names);
});

it("reorders past the far edge of a captain in a Manual project folder", async () => {
  await using _app = await openSidebarWithCaptain({
    boringSidebarEnabled: true,
    sidebarThreadOrderingMode: "manual",
  });
  const from = sidebarRow("older").getBoundingClientRect();
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointerEvent("pointerup", from.x, from.y)),
  };
  await act(() =>
    sidebarRow("older").dispatchEvent(pointerEvent("pointerdown", from.x + 30, from.y + 10)),
  );
  await movePointer(from.x + 30, from.y);
  const captain = sidebarRow("captain").closest("li")!.getBoundingClientRect();
  await movePointer(from.x + 30, captain.y + captain.height * 0.7);
  expect(captainHighlighted()).toBe(true);
  await movePointer(from.x + 30, captain.y + captain.height * 0.1);
  expect(captainHighlighted()).toBe(false);
  await act(() =>
    document.dispatchEvent(
      pointerEvent("pointerup", from.x + 30, captain.y + captain.height * 0.1),
    ),
  );

  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.active.reorder"),
    ).toContainEqual(expect.objectContaining({ threadId: "older" })),
  );
});

it.each([
  ["in one fast move", false],
  ["through the sidebar's edge", true],
])("drops the captain's drag feedback over a split target, %s", async (_name, throughEdge) => {
  await using _app = await openSidebarWithCaptain({});
  const ghost = () =>
    document.querySelector('body > div[aria-hidden="true"].pointer-events-none.fixed');
  const overlay = () => document.querySelector<HTMLElement>("body > ul.pointer-events-none")!;
  const from = sidebarRow("older").getBoundingClientRect();
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointerEvent("pointerup", from.x, from.y)),
  };
  await act(() =>
    sidebarRow("older").dispatchEvent(pointerEvent("pointerdown", from.x + 30, from.y + 10)),
  );
  await movePointer(from.x + 30, from.y + 20);
  const captain = sidebarRow("captain").getBoundingClientRect();
  await movePointer(captain.x + 40, captain.y + captain.height / 2);
  await vi.waitFor(() => {
    expect(ghost()?.textContent).toContain("Move to Thread captain");
    expect(captainHighlighted()).toBe(true);
    expect(getComputedStyle(overlay()).visibility).toBe("hidden");
  });

  const workspace = document
    .querySelector("[data-thread-route-workspace]")!
    .getBoundingClientRect();
  if (throughEdge) await movePointer(workspace.left - 2, workspace.top + 300);
  await movePointer(workspace.right - 60, workspace.top + 300);
  await vi.waitFor(() => {
    expect(ghost()).toBeNull();
    expect(captainHighlighted()).toBe(false);
    expect(getComputedStyle(overlay()).visibility).toBe("visible");
  });
});
