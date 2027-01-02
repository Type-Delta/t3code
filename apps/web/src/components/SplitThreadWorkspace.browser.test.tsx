import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the test.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { isSnapShotComposerMounted } from "~/lib/desktopSnapShot";
import { getRouter } from "~/router";
import { useSplitViewStore } from "~/splitViewStore";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("leaves a thread the tag filter hides out of the split", async () => {
  const hidden = { ...threadWithHistory("thread-hidden", 1), tags: ["private"] };
  const shown = threadWithHistory("thread-shown", 1);
  using _environment = installFakeEnvironment([hidden, shown], {
    settings: { hideTaggedThreads: true, hiddenThreadTags: ["private"] },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const shownRef = scopeThreadRef(ENVIRONMENT_ID, shown.id);
  // The split focuses the opened pane, so the route stays on the shown thread.
  useSplitViewStore.getState().openInSplit(scopeThreadRef(ENVIRONMENT_ID, hidden.id), shownRef);
  using _split = { [Symbol.dispose]: () => useSplitViewStore.getState().clearSplit() };

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${shown.id}`] }),
  );
  await router.load();
  const container = document.createElement("div");
  container.style.cssText = "height: 900px; width: 1400px;";
  await using _app = await render(<AppRoot router={router} />, {
    container,
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-shown.")).toBeVisible();
  await expect.element(page.getByText("Answer 0 for thread-hidden.")).not.toBeInTheDocument();
});

/** Opens both threads side by side with `focused` as the active pane. */
async function openSplit(focused: FakeThread, other: FakeThread) {
  await page.viewport(1600, 900);
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([focused, other], {
      acceptCommands: true,
      settings: { captainsEnabled: true },
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useSplitViewStore
    .getState()
    .openInSplit(
      scopeThreadRef(ENVIRONMENT_ID, other.id),
      scopeThreadRef(ENVIRONMENT_ID, focused.id),
    );
  stack.defer(() => useSplitViewStore.getState().clearSplit());
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${focused.id}`] }),
  );
  await router.load();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${focused.id}.`)).toBeVisible();
  return { router, app: stack };
}

it.each([
  ["a thread's question", "thread-asking", {}],
  // A captain's question shows on its request card instead of in the composer.
  [
    "a captain's request",
    "captain-asking",
    { captain: { promotedAt: "2026-03-10T00:00:00.000Z" } },
  ],
] as const)(
  "answers %s with a number key only in the focused pane",
  async (_name, asking, fields) => {
    const { app } = await openSplit(threadWithHistory("pane-focused", 1), {
      ...threadWithQuestion(asking, "Delete the branch?"),
      ...fields,
    });
    await using _app = app;
    const question = page.getByText("Delete the branch?");
    await expect.element(question).toBeVisible();
    const option = page.getByRole("button", { name: /Continue/ });
    const pressOne = async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      await userEvent.keyboard("1");
    };

    await pressOne();
    await expect.element(option).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(question);
    await vi.waitFor(() =>
      expect(
        document.querySelector<HTMLElement>('[data-split-thread-pane-active="true"]')?.dataset
          .splitThreadPaneKey,
      ).toBe(`${ENVIRONMENT_ID}:${asking}`),
    );
    await pressOne();
    await expect.element(option).toHaveAttribute("aria-pressed", "true");
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
      ).toEqual([expect.objectContaining({ threadId: asking })]),
    );
  },
);

it("stands a split composer down while Settings covers it", async () => {
  const focused = threadWithHistory("pane-focused", 1);
  const { router, app } = await openSplit(focused, threadWithHistory("pane-other", 1));
  await using _app = app;
  const mounted = () => isSnapShotComposerMounted(scopeThreadRef(ENVIRONMENT_ID, focused.id));
  const inert = () =>
    document.querySelector("[data-split-thread-grid]")!.closest("[inert]") !== null;
  await vi.waitFor(() => expect(mounted()).toBe(true));
  expect(inert()).toBe(false);

  await act(() => router.navigate({ to: "/settings/general" }));
  await vi.waitFor(() => {
    expect(mounted()).toBe(false);
    expect(inert()).toBe(true);
  });
});
