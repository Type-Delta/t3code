import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageDay, USAGE_CONTRACT_VERSION } from "@t3tools/contracts/usage";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { act, render as renderClient } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const testState = vi.hoisted(() => ({
  useUsage: vi.fn(),
  navigate: vi.fn(),
  canGoBack: true,
  metric: "cost" as "cost" | "tokens" | "limits",
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => testState.navigate) as never,
  useCanGoBack: () => testState.canGoBack,
}));
vi.mock(import("../../state/usage"), async (original) => ({
  ...(await original()),
  useUsage: testState.useUsage,
}));
vi.mock(import("./usagePagePreferences"), async (original) => ({
  ...(await original()),
  readUsagePagePreferences: () => ({ metric: testState.metric, windowDays: 1 }),
  saveUsagePagePreferences: vi.fn(),
}));

import { UsagePage } from "./UsagePage";
import { startMainAppLocationTracking } from "../sidebar/mainAppLocation";
const providerTotals = (codex: number, claude: number) =>
  new Map([
    ["codex", { costUsd: codex, totalTokens: codex * 1_000 }],
    ["claude", { costUsd: claude, totalTokens: claude * 1_000 }],
  ] as const);

const modelTotals = Object.freeze([
  {
    model: "expensive-model",
    provider: "claude" as const,
    costUsd: 10,
    totalTokens: 100,
    records: 1,
    unpricedRecords: 0,
    costShare: 10 / 16,
  },
  {
    model: "token-heavy-model",
    provider: "codex" as const,
    costUsd: 5,
    totalTokens: 1_000,
    records: 1,
    unpricedRecords: 0,
    costShare: 5 / 16,
  },
  {
    model: "token-heavy-cheaper-model",
    provider: "codex" as const,
    costUsd: 1,
    totalTokens: 1_000,
    records: 1,
    unpricedRecords: 0,
    costShare: 1 / 16,
  },
  {
    model: "unpriced-model",
    provider: "codex" as const,
    costUsd: 0,
    totalTokens: 500,
    records: 2,
    unpricedRecords: 2,
    costShare: 0,
  },
]);

const environments = [
  {
    environmentId: EnvironmentId.make("test-environment"),
    label: "Test environment",
    isConnected: true,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    error: null,
    summary: {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: "2026-08-11T12:37:00.000Z",
      sinceDay: UsageDay.make("2026-08-10"),
      untilDay: UsageDay.make("2026-08-11"),
      timeZone: "UTC",
      buckets: [],
      sources: [],
      pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
      scanDurationMs: 1,
    },
  },
];

function prepareUsage() {
  testState.metric = "cost";
  testState.useUsage.mockImplementation((window: unknown) => ({
    get shown() {
      return { window, merged: this.merged };
    },
    merged: {
      ...mergeUsage([], USAGE_CONTRACT_VERSION),
      models: modelTotals,
      hourly: [
        {
          day: "2026-08-10",
          hourStart: "2026-08-10T13:37:00.000Z",
          costUsd: 13,
          totalTokens: 13000,
          byProvider: providerTotals(7, 6),
        },
        {
          day: "2026-08-11",
          hourStart: "2026-08-11T11:37:00.000Z",
          costUsd: 11,
          totalTokens: 11000,
          byProvider: providerTotals(6, 5),
        },
      ],
    },
    environments,
    selectedEnvironments: environments,
    isPending: false,
    isPartial: false,
    refresh: vi.fn(),
  }));
}

describe("UsagePage Escape navigation", () => {
  async function setup() {
    prepareUsage();
    testState.navigate.mockClear();
    testState.canGoBack = true;
    const screen = await renderClient(<UsagePage />);
    return {
      container: document.body,
      rerender: screen.rerender,
      async [Symbol.asyncDispose]() {
        await screen[Symbol.asyncDispose]();
      },
    };
  }

  it("shows answered usage while another environment is still reporting", async () => {
    await using screen = await setup();
    const { container } = screen;
    testState.useUsage.mockImplementation((window: unknown) => ({
      get shown() {
        return { window, merged: this.merged };
      },
      merged: { ...mergeUsage([], USAGE_CONTRACT_VERSION), costUsd: 42, sessions: 2 },
      environments: [
        {
          ...environments[0],
          environmentId: EnvironmentId.make("answered"),
          label: "Answered host",
        },
        {
          ...environments[0],
          environmentId: EnvironmentId.make("pending"),
          label: "Pending host",
          isPending: true,
          summary: null,
        },
      ],
      get selectedEnvironments() {
        return this.environments;
      },
      isPending: false,
      isPartial: true,
      refresh: vi.fn(),
    }));
    await act(() => screen.rerender(<UsagePage />));
    expect(container.textContent).toContain("$42.00");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("keeps recent activity first in both cost and token breakdowns", async () => {
    await using screen = await setup();
    const { container } = screen;
    const hour = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Hour",
    )!;
    await act(() => hour.click());
    const rows = () =>
      [...container.querySelectorAll('[aria-label="Usage breakdown by time"] tbody tr')].map(
        (row) => row.textContent,
      );
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("$11.00");
    expect(rows()[1]).toContain("$13.00");
    await act(() =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "t" })),
    );
    expect(rows()[0]).toContain("$11.00");
    expect(rows()[1]).toContain("$13.00");
  });

  it("orders model costs, marks unknown rates, and sorts token totals without mutating data", async () => {
    await using screen = await setup();
    const { container } = screen;
    const rows = () =>
      [...container.querySelectorAll('[aria-label="Usage breakdown by model"] tbody tr')].map(
        (row) => row.textContent,
      );
    expect(rows()[0]).toContain("expensive-model");
    expect(rows()[1]).toContain("token-heavy-model");
    const unpriced = rows().find((row) => row?.includes("unpriced-model"));
    expect(unpriced).toContain("Unpriced");
    expect(unpriced).not.toContain("$0.00");
    await act(() =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "t" })),
    );
    expect(rows()[0]).toContain("token-heavy-model");
    expect(rows()[1]).toContain("token-heavy-cheaper-model");
    expect(modelTotals[0]?.model).toBe("expensive-model");
  });

  // Playwright cannot press a repeating or composing key, so those cases dispatch the event.
  function escape(properties: { repeat?: boolean; isComposing?: boolean } = {}) {
    return new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
      ...properties,
    });
  }

  it("returns to the page that opened Usage on Escape", async () => {
    const stopTracking = startMainAppLocationTracking({
      state: {
        location: {
          pathname: "/threads/example",
          href: "/threads/example",
          state: { __TSR_index: 0 },
        },
        matches: [],
      },
      subscribe: () => () => {},
    } as never);
    stopTracking();
    await using _screen = await setup();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(testState.navigate).toHaveBeenCalledWith({
        href: "/threads/example",
        replace: true,
      }),
    );
  });

  it("closes the environment menu before Escape closes Usage", async () => {
    await using screen = await setup();
    const trigger = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="menu-trigger"]',
    )!;
    await userEvent.click(trigger);
    await expect.element(page.getByRole("menu")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(testState.navigate).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(testState.navigate).toHaveBeenCalledOnce());
  });

  it.each([{ repeat: true }, { isComposing: true }])(
    "ignores Escape with %j",
    async (properties) => {
      await using _screen = await setup();
      document.body.dispatchEvent(escape(properties));
      expect(testState.navigate).not.toHaveBeenCalled();
    },
  );
});
