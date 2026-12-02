import { describe, expect, it } from "bun:test";
import {
  generateWorktreeName,
  MAX_WORKTREE_NAME_LENGTH,
  WORKTREE_ADJECTIVES,
  WORKTREE_NOUNS,
  worktreeNameProblem,
} from "../src/worktree-name.ts";

describe("the Worktree name rule", () => {
  it.each([
    "a",
    "7",
    "fix-login",
    "bold-oak-a3f2",
    "a--b",
    "com10",
    "console",
    "x".repeat(MAX_WORKTREE_NAME_LENGTH),
  ])("accepts %p", (name) => {
    expect(worktreeNameProblem(name)).toBeUndefined();
  });

  it.each([
    { name: "", problem: "must be 1 to 40 characters long" },
    { name: "x".repeat(MAX_WORKTREE_NAME_LENGTH + 1), problem: "must be 1 to 40 characters long" },
    ...["Fix", "fix_login", "fix.login", "fix/login", "-fix", "fix-", "fix login", "fïx"].map(
      (name) => ({
        name,
        problem:
          "must be lowercase letters, digits and -, and start and end with a letter or digit",
      }),
    ),
    ...["con", "prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9"].map((name) => ({
      name,
      problem: "is a Windows device name",
    })),
  ])("refuses $name: $problem", ({ name, problem }) => {
    expect(worktreeNameProblem(name)).toBe(problem);
  });
});

describe("a generated Worktree name", () => {
  it("is <adjective>-<noun>-<4 hex> from the random bytes", () => {
    const bytes = [1, WORKTREE_NOUNS.length + 2, 0xa3, 0xf2];
    const name = generateWorktreeName((target) => {
      target.set(bytes);
      return target;
    });

    expect(name).toBe(`${WORKTREE_ADJECTIVES[1]}-${WORKTREE_NOUNS[2]}-a3f2`);
  });

  it("always passes the name rule", () => {
    for (let index = 0; index < 500; index++) {
      const name = generateWorktreeName();
      expect(name).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
      expect(worktreeNameProblem(name)).toBeUndefined();
    }
  });

  it("draws from word lists whose every combination passes the name rule", () => {
    for (const adjective of WORKTREE_ADJECTIVES) {
      for (const noun of WORKTREE_NOUNS) {
        expect(worktreeNameProblem(`${adjective}-${noun}-ffff`)).toBeUndefined();
      }
    }
  });
});
