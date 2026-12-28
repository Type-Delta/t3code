import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import {
  isWorktreeChangeBlocked,
  resolveBranchSelectionTarget,
  resolveDraftEnvModeAfterBranchChange,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveLocalCheckoutBranchMismatch,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  isBranchHoldCurrent,
  resolvePreviousWorktreeSeed,
  resolveDraftWorktreeContext,
  resolveLockedWorktreeDisplay,
  resolveSubagentAggregateStatus,
  resolveWorktreePickerModel,
  shouldShowComposerContextStrip,
} from "./BranchToolbar.logic";

describe("resolveDraftEnvModeAfterBranchChange", () => {
  it("switches to local mode when returning from an existing worktree to the main worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: null,
        currentWorktreePath: "/repo/.t3/worktrees/feature-a",
        effectiveEnvMode: "worktree",
      }),
    ).toBe("local");
  });

  it("uses worktree mode when selecting a ref already attached to a worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: "/repo/.t3/worktrees/feature-a",
        currentWorktreePath: null,
        effectiveEnvMode: "local",
      }),
    ).toBe("worktree");
  });
});

describe("resolveEnvironmentSelectionAfterBranchChange", () => {
  it.each([
    ["a remote base keeps Auto balance", false, true, undefined, "auto"],
    ["a remote base keeps a hand-picked machine", false, true, "manual", "manual"],
    ["the default base fill keeps Auto balance", true, false, "auto", "auto"],
    ["a local branch pins its machine", false, false, "auto", "manual"],
  ] as const)("%s", (_label, automatic, remoteBase, current, expected) => {
    expect(resolveEnvironmentSelectionAfterBranchChange({ automatic, remoteBase, current })).toBe(
      expected,
    );
  });
});

describe("resolveBranchToolbarValue", () => {
  it.each([
    ["the checkout's branch", "local", null, "feature", "feature"],
    ["the new worktree's base, not the checkout's", "worktree", null, null, "main"],
  ] as const)("shows %s", (_label, envMode, activeWorktreePath, currentGitBranch, expected) => {
    expect(
      resolveBranchToolbarValue({
        envMode,
        activeWorktreePath,
        activeThreadBranch: "main",
        currentGitBranch,
      }),
    ).toBe(expected);
  });
});

describe("resolveLocalCheckoutBranchMismatch", () => {
  it("detects when a local thread is associated with a different branch than the checkout", () => {
    expect(
      resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: "local",
        activeWorktreePath: null,
        activeThreadBranch: "feature/thread",
        currentGitBranch: "feature/current",
      }),
    ).toEqual({
      threadBranch: "feature/thread",
      currentBranch: "feature/current",
    });
  });
});

describe("dedupeRemoteBranchesWithLocalMatches", () => {
  it.each([
    ["feature/demo", "origin/feature/demo", true],
    ["feature/demo", "feature/demo", false],
  ])("filters origin ref %s / %s (hidden: %s)", (localName, remoteName, hidden) => {
    const input: VcsRef[] = [
      {
        name: localName,
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: remoteName,
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: "origin/feature/remote-only",
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
    ];

    const result = dedupeRemoteBranchesWithLocalMatches(input);
    const expected = hidden ? [input[0], input[2]] : input;
    expect(result).toEqual(expected);
    for (const [index, ref] of result.entries()) {
      expect(ref).toBe(expected[index]);
    }
  });
});

describe("resolveBranchSelectionTarget", () => {
  it("reuses an existing secondary worktree for the selected ref", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo/nested-checkout/packages/app",
        activeProjectCheckoutRoot: "/repo/nested-checkout",
        activeWorktreePath: null,
        refName: { isDefault: true, worktreePath: "/repo" },
      }),
    ).toEqual({
      checkoutCwd: "/repo",
      nextWorktreePath: "/repo",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: "/repo/.t3/worktrees/feature-b",
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-b",
      nextWorktreePath: "/repo/.t3/worktrees/feature-b",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
  });

  it("switches back to the main repo when the ref already lives there", () => {
    // A subdirectory project's own checkout is reported at the repository root.
    // The checkout root is undefined until the project's status loads.
    for (const [activeProjectCwd, activeWorktreePath, activeProjectCheckoutRoot] of [
      ["/repo", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", null, "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", undefined],
      ["/repo/packages/app", null, undefined],
    ] as const) {
      expect(
        resolveBranchSelectionTarget({
          activeProjectCwd,
          activeProjectCheckoutRoot,
          activeWorktreePath,
          refName: {
            isDefault: true,
            worktreePath: "/repo",
          },
        }),
      ).toEqual({
        checkoutCwd: "/repo",
        nextWorktreePath: null,
        reuseExistingWorktree: true,
        // A ref listed in the thread's own checkout may be stale, so it is checked out, not assumed.
        staysInActiveCheckout: activeWorktreePath === null,
      });
    }
  });

  it("keeps checkout in the current worktree for non-default refs", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: null,
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-a",
      nextWorktreePath: "/repo/.t3/worktrees/feature-a",
      reuseExistingWorktree: false,
      staysInActiveCheckout: true,
    });
  });
});

describe("isWorktreeChangeBlocked", () => {
  const runtime = (status: "preparing" | "running" | "completed") => ({
    status,
    activeRunId: status === "completed" ? null : RunId.make("run"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
  });

  it.each([
    ["preparing", "/repo/wt-a", null, true],
    ["running", "/repo/wt-a", "/repo/wt-b", true],
    ["running", "/repo/wt-a", "/repo/wt-a", false],
    ["completed", "/repo/wt-a", null, false],
  ] as const)(
    "a %s turn moving %s -> %s is blocked: %s",
    (status, currentWorktreePath, nextWorktreePath, blocked) => {
      expect(
        isWorktreeChangeBlocked({
          runtime: runtime(status),
          currentWorktreePath,
          nextWorktreePath,
        }),
      ).toBe(blocked);
    },
  );
});

describe("shouldIncludeBranchPickerItem", () => {
  it("matches a Greek branch when the lowercased query ends in final sigma", () => {
    for (const normalizedQuery of ["feature/ΟΣ".toLowerCase(), "feature/οσ"]) {
      expect(
        shouldIncludeBranchPickerItem({
          itemValue: "feature/ΟΣΑ",
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
      ).toBe(true);
    }
  });

  it("keeps subagent controls visible in a non-Git thread", () => {
    expect(
      shouldShowComposerContextStrip({
        isDraftHeroState: false,
        persistInActiveThreads: true,
        hasActiveProject: true,
        workspaceModesOffered: false,
        showEnvironmentIndicator: false,
        hasSubagentRuns: true,
      }),
    ).toBe(true);
  });
});

describe("isBranchHoldCurrent", () => {
  const environmentId = EnvironmentId.make("env-a");
  const hold = {
    branch: "feature",
    environmentId,
    checkouts: [{ cwd: "/repo", replaces: "main" }],
  };
  const current = { canonicalBranch: "main", environmentId, cwd: "/repo" };

  it("keeps showing the checked-out branch while status still reports the old one", () => {
    expect(isBranchHoldCurrent(hold, current)).toBe(true);
  });

  it("lets go once status moves, even to a different branch than the checkout", () => {
    for (const canonicalBranch of ["feature", "other", null]) {
      expect(isBranchHoldCurrent(hold, { ...current, canonicalBranch })).toBe(false);
    }
  });
});

describe("sanitizeNewRefName", () => {
  it("collapses a run of whitespace into a single dash", () => {
    expect(sanitizeNewRefName("new   branch")).toBe("new-branch");
  });
});

describe("resolveSubagentAggregateStatus", () => {
  it("prioritizes errors and working runs according to the aggregate status matrix", () => {
    expect(resolveSubagentAggregateStatus(["completed", "stopped"])).toBe("complete");
    expect(resolveSubagentAggregateStatus(["completed", "inProgress"])).toBe("working");
    expect(resolveSubagentAggregateStatus(["failed", "inProgress"])).toBe("errorWorking");
    expect(resolveSubagentAggregateStatus(["failed", "completed"])).toBe("error");
  });
});

describe("resolveWorktreePickerModel", () => {
  const worktrees = [
    {
      path: "/repo/worktrees/feature-a",
      head: "123456789abcdef0",
      branch: "feature/a",
      isPrimary: false,
    },
    { path: "/repo", head: "23456789abcdef01", branch: "main", isPrimary: true },
    {
      path: "/repo/worktrees/detached-a",
      head: "abcdef0123456789",
      branch: null,
      isPrimary: false,
    },
  ] as const;

  it("only shows beside the current checkout and defaults to the primary checkout", () => {
    expect(
      resolveWorktreePickerModel(
        {
          effectiveEnvMode: "worktree",
          activeWorktreePath: null,
          worktrees,
        },
        mSource,
      ),
    ).toBeNull();

    expect(
      resolveWorktreePickerModel(
        {
          effectiveEnvMode: "local",
          activeWorktreePath: null,
          worktrees,
        },
        mSource,
      ),
    ).toMatchObject({
      value: "/repo",
      options: [
        { path: "/repo", label: "Main", isPrimary: true },
        { path: "/repo/worktrees/feature-a", label: "feature/a" },
        {
          path: "/repo/worktrees/detached-a",
          label: "abcdef0 [detached]",
        },
      ],
    });
  });

  it("keeps an attached worktree selected", () => {
    expect(
      resolveWorktreePickerModel(
        {
          effectiveEnvMode: "local",
          activeWorktreePath: "/repo/worktrees/feature-a",
          worktrees,
        },
        mSource,
      )?.value,
    ).toBe("/repo/worktrees/feature-a");
  });

  it("matches Windows worktree paths across separator and case differences", () => {
    expect(
      resolveWorktreePickerModel(
        {
          effectiveEnvMode: "local",
          activeWorktreePath: "c:\\repo\\worktrees\\feature-a",
          worktrees: [
            {
              path: "C:/Repo/worktrees/feature-a",
              head: "123456789abcdef0",
              branch: "feature/a",
              isPrimary: false,
            },
          ],
        },
        mSource,
      )?.value,
    ).toBe("C:/Repo/worktrees/feature-a");
  });
});

describe("resolveLockedWorktreeDisplay", () => {
  const worktrees = [
    { path: "/repo", head: "23456789abcdef01", branch: "main", isPrimary: true },
    {
      path: "/repo/worktrees/feature-a",
      head: "123456789abcdef0",
      branch: "feature/a",
      isPrimary: false,
    },
    {
      path: "/repo/worktrees/detached-a",
      head: "abcdef0123456789",
      branch: null,
      isPrimary: false,
    },
  ] as const;

  it("uses the same compact labels as the editable picker", () => {
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: null,
          projectWorkspaceRoot: "/repo",
          branch: "main",
          worktrees,
        },
        mSource,
      ),
    ).toEqual({ isPrimary: true, label: "Main" });
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: "/repo/worktrees/feature-a",
          projectWorkspaceRoot: "/repo",
          branch: "feature/a",
          worktrees,
        },
        mSource,
      ),
    ).toEqual({ isPrimary: false, label: "feature/a" });
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: "/repo/worktrees/detached-a",
          projectWorkspaceRoot: "/repo",
          branch: null,
          worktrees,
        },
        mSource,
      ),
    ).toEqual({ isPrimary: false, label: "abcdef0 [detached]" });
  });

  it("falls back to thread metadata while the one-shot lookup is pending", () => {
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: "/repo/worktrees/feature-a",
          projectWorkspaceRoot: "/repo",
          branch: "feature/a",
          worktrees: [],
        },
        mSource,
      ),
    ).toEqual({ isPrimary: false, label: "feature/a" });
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: "/repo/worktrees/detached-a",
          projectWorkspaceRoot: "/repo",
          branch: null,
          worktrees: [],
        },
        mSource,
      ),
    ).toEqual({ isPrimary: false, label: "[detached]" });
  });

  it("resolves an implicit path against a linked project checkout", () => {
    expect(
      resolveLockedWorktreeDisplay(
        {
          activeWorktreePath: null,
          projectWorkspaceRoot: "/repo/worktrees/feature-a",
          branch: "feature/a",
          worktrees,
        },
        mSource,
      ),
    ).toEqual({ isPrimary: false, label: "feature/a" });
  });
});

describe("resolveDraftWorktreeContext", () => {
  it("pins a branched worktree without creating or switching one", () => {
    expect(
      resolveDraftWorktreeContext(
        {
          path: "/repo/worktrees/feature-a",
          head: "123456789abcdef0",
          branch: "feature/a",
          isPrimary: false,
        },
        "/repo",
      ),
    ).toEqual({
      branch: "feature/a",
      worktreePath: "/repo/worktrees/feature-a",
      envMode: "worktree",
    });
  });

  it("pins a detached worktree with a stable null branch payload", () => {
    expect(
      resolveDraftWorktreeContext(
        {
          path: "/repo/worktrees/detached-a",
          head: "abcdef0123456789",
          branch: null,
          isPrimary: false,
        },
        "/repo",
      ),
    ).toEqual({
      branch: null,
      worktreePath: "/repo/worktrees/detached-a",
      envMode: "worktree",
    });
  });

  it("uses the primary path when the project itself is a linked worktree", () => {
    expect(
      resolveDraftWorktreeContext(
        {
          path: "/repo",
          head: "23456789abcdef01",
          branch: "main",
          isPrimary: true,
        },
        "/repo/worktrees/project",
      ),
    ).toEqual({
      branch: "main",
      worktreePath: "/repo",
      envMode: "worktree",
    });
  });

  it("keeps the primary project checkout implicit", () => {
    expect(
      resolveDraftWorktreeContext(
        {
          path: "/repo",
          head: "23456789abcdef01",
          branch: "main",
          isPrimary: true,
        },
        "/repo",
      ),
    ).toEqual({
      branch: "main",
      worktreePath: null,
      envMode: "local",
    });
  });

  it("matches Windows checkout paths across separator and case differences", () => {
    expect(
      resolveDraftWorktreeContext(
        {
          path: "C:/Code/Repo",
          head: "23456789abcdef01",
          branch: "main",
          isPrimary: true,
        },
        "c:\\code\\repo\\",
      ),
    ).toEqual({
      branch: "main",
      worktreePath: null,
      envMode: "local",
    });
  });
});

describe("resolveConfirmedSelectedRef", () => {
  const listed: VcsRef = {
    name: "previous",
    isRemote: false,
    current: false,
    isDefault: false,
    worktreePath: "/worktree-b",
  };

  it.each([
    [
      "the claimed worktree still has it checked out",
      [{ ...listed, current: true }],
      "/worktree-b",
    ],
    ["the claimed worktree lists it but not as current", [{ ...listed, worktreePath: null }], null],
    ["the claimed worktree is detached while rebasing it", [listed], "/worktree-b"],
  ] as const)("%s", (_label, refs, expected) => {
    expect(resolveConfirmedSelectedRef(listed, refs === null ? null : { refs }).worktreePath).toBe(
      expected,
    );
  });
});

describe("resolvePreviousWorktreeSeed", () => {
  it("chooses the newest existing worktree, normalizing paths", () => {
    const threads = [
      { branch: "gone", worktreePath: "/repo/gone", updatedAt: "2025-01-03" },
      { branch: "existing", worktreePath: "/repo/existing/", updatedAt: "2025-01-02" },
      { branch: "older", worktreePath: "/repo/older", updatedAt: "2025-01-01" },
    ];
    expect(
      resolvePreviousWorktreeSeed({
        threads,
        currentWorktreePath: null,
        existingWorktrees: [{ path: "/repo/existing" }, { path: "/repo/older" }],
      }),
    ).toEqual({ branch: "existing", worktreePath: "/repo/existing/" });
    expect(
      resolvePreviousWorktreeSeed({ threads, currentWorktreePath: null, existingWorktrees: [] }),
    ).toBeNull();
    expect(
      resolvePreviousWorktreeSeed({
        threads,
        currentWorktreePath: "/repo/existing",
        existingWorktrees: [{ path: "/repo/existing" }, { path: "/repo/older" }],
      }),
    ).toEqual({ branch: "older", worktreePath: "/repo/older" });
  });
});
