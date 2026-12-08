import { describe, expect, it } from "bun:test";
import { canonicalPathKey, isPathWithin } from "../src/extensions/path-key.ts";
import { parseInteractiveArgs } from "../src/interactive-args.ts";
import { parseRunArgs } from "../src/run-args.ts";

describe("Cross-platform --extension path normalization and containment", () => {
  it("normalizes Git Bash, MSYS, Cygwin, and WSL --extension paths on win32 and preserves POSIX paths on linux", () => {
    const winRun = parseRunArgs(
      [
        "run",
        "--task-file",
        "/tmp/task.md",
        "--provider",
        "anthropic",
        "--model",
        "claude-haiku-4-5",
        "--approval-policy",
        "auto-approve",
        "--output-dir",
        "/tmp/out",
        "--extension",
        "/c/Users/dev/ext-a.ts",
        "--extension=/cygdrive/d/ext-b.ts",
        "--extension",
        "/mnt/e/ext-c",
      ],
      "C:\\work",
      "win32",
    );
    expect(winRun).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\Users\\dev\\ext-a.ts", "D:\\ext-b.ts", "E:\\ext-c"],
      },
    });

    const winInteractive = parseInteractiveArgs(
      ["--extension", "/c/Users/dev/ext.ts", "--extension=/mnt/d/pkg"],
      "C:\\work",
      "win32",
    );
    expect(winInteractive).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\Users\\dev\\ext.ts", "D:\\pkg"],
      },
    });

    const posixInteractive = parseInteractiveArgs(
      ["--extension", "/c/Users/dev/ext.ts"],
      "/work",
      "linux",
    );
    expect(posixInteractive).toMatchObject({
      ok: true,
      args: {
        extensions: ["/c/Users/dev/ext.ts"],
      },
    });
  });

  it("enforces case-insensitive containment and cross-drive / parent-escape rejection on win32", () => {
    expect(canonicalPathKey("/c/Repo/Ext/Index.TS", "win32")).toBe("c:\\repo\\ext\\index.ts");
    expect(isPathWithin("C:\\Repo", "c:\\repo\\.coding-agent\\extensions\\a.ts", "win32")).toBe(
      true,
    );
    expect(isPathWithin("C:\\Repo", "C:\\Repo\\..\\escape.ts", "win32")).toBe(false);
    expect(isPathWithin("C:\\Repo", "D:\\Repo\\a.ts", "win32")).toBe(false);
    expect(isPathWithin("/repo", "/repo/../escape.ts", "linux")).toBe(false);
  });
});
