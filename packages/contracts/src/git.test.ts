import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { VcsCreateWorktreeInput, VcsListWorktreesInput, VcsListWorktreesResult } from "./git.ts";

const decodeCreateWorktreeInput = Schema.decodeUnknownSync(VcsCreateWorktreeInput);
const decodeListWorktreesInput = Schema.decodeUnknownSync(VcsListWorktreesInput);
const decodeListWorktreesResult = Schema.decodeUnknownSync(VcsListWorktreesResult);

describe("VcsCreateWorktreeInput", () => {
  it("accepts omitted newRefName for existing-refName worktrees", () => {
    const parsed = decodeCreateWorktreeInput({
      cwd: "/repo",
      refName: "feature/existing",
      path: "/tmp/worktree",
    });

    expect(parsed.newRefName).toBeUndefined();
    expect(parsed.refName).toBe("feature/existing");
  });

  it("accepts baseRefName metadata for a new worktree ref", () => {
    const parsed = decodeCreateWorktreeInput({
      cwd: "/repo",
      refName: "0123456789abcdef",
      newRefName: "feature/new",
      baseRefName: "origin/main",
      path: "/tmp/worktree",
    });

    expect(parsed.baseRefName).toBe("origin/main");
  });
});

describe("VcsListWorktreesResult", () => {
  it("accepts an explicit snapshot refresh", () => {
    expect(decodeListWorktreesInput({ cwd: "/repo", refresh: true }).refresh).toBe(true);
  });

  it("decodes primary, branched, and detached worktrees", () => {
    const parsed = decodeListWorktreesResult({
      isRepo: true,
      worktrees: [
        { path: "/repo", head: "0123456789abcdef", branch: "main", isPrimary: true },
        {
          path: "/repo/worktrees/feature",
          head: "123456789abcdef0",
          branch: "feature/worktree",
          isPrimary: false,
        },
        {
          path: "/repo/worktrees/detached",
          head: "abcdef0123456789",
          branch: null,
          isPrimary: false,
        },
      ],
    });

    expect(parsed.worktrees[2]?.branch).toBeNull();
    expect(parsed.worktrees[2]?.head).toBe("abcdef0123456789");
    expect(parsed.worktrees[0]?.isPrimary).toBe(true);
  });
});
