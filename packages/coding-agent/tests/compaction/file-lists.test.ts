import { describe, expect, it } from "bun:test";
import { join, resolve } from "node:path";
import type { Message } from "@coding-agent/ai";
import { collectFileLists, listedPath } from "../../src/compaction/file-lists.ts";
import { calls, results, user } from "../support/compaction-messages.ts";

const root = resolve("/repo");

describe("listedPath", () => {
  it("writes a path inside the Repository Root relative to it, with / separators", () => {
    expect(listedPath(root, "src/a.ts")).toBe("src/a.ts");
    expect(listedPath(root, "./src/../src/a.ts")).toBe("src/a.ts");
    expect(listedPath(root, join(root, "src", "a.ts"))).toBe("src/a.ts");
  });

  it("keeps a path outside the Repository Root absolute", () => {
    expect(listedPath(root, "../other/a.ts")).toBe(resolve(root, "../other/a.ts"));
  });

  it("keeps a name inside the Repository Root that starts with two dots relative", () => {
    expect(listedPath(root, "..config/settings.json")).toBe("..config/settings.json");
  });

  it("converts a Git Bash drive path on Windows before it compares it with the root", () => {
    expect(listedPath("D:\\repo", "/d/repo/src/a.ts", "win32")).toBe("src/a.ts");
    expect(listedPath("D:\\repo", "src\\a.ts", "win32")).toBe("src/a.ts");
    expect(listedPath("D:\\repo", "/c/other/a.ts", "win32")).toBe("C:\\other\\a.ts");
  });

  it("leaves a path that starts with / alone on POSIX", () => {
    expect(listedPath("/repo", "/d/repo/src/a.ts", "linux")).toBe("/d/repo/src/a.ts");
  });
});

describe("collectFileLists", () => {
  it("adds read paths to the read list and write and edit paths to the modified list", () => {
    const replaced: Message[] = [
      user("task"),
      calls(
        { id: "1", name: "read", args: { path: "a.ts" } },
        { id: "2", name: "write", args: { path: "b.ts", content: "x" } },
        { id: "3", name: "edit", args: { path: "c.ts", edits: [] } },
      ),
      results({ id: "1", content: "a" }, { id: "2", content: "ok" }, { id: "3", content: "ok" }),
    ];
    expect(collectFileLists(replaced, root)).toEqual({
      readFiles: ["a.ts"],
      modifiedFiles: ["b.ts", "c.ts"],
    });
  });

  it("adds no path for a failed read or edit", () => {
    const replaced: Message[] = [
      calls(
        { id: "1", name: "read", args: { path: "missing.ts" } },
        { id: "2", name: "edit", args: { path: "a.ts" } },
      ),
      results(
        { id: "1", content: "not found", isError: true },
        { id: "2", content: "no match", isError: true },
      ),
    ];
    expect(collectFileLists(replaced, root)).toEqual({ readFiles: [], modifiedFiles: [] });
  });

  it("adds no path for a Tool Call without a Tool Result among the replaced messages", () => {
    const replaced: Message[] = [calls({ id: "1", name: "read", args: { path: "a.ts" } })];
    expect(collectFileLists(replaced, root)).toEqual({ readFiles: [], modifiedFiles: [] });
  });

  it("adds nothing for bash, grep, find and ls, or for arguments that are not JSON", () => {
    const replaced: Message[] = [
      calls(
        { id: "1", name: "bash", args: { command: "cat a.ts" } },
        { id: "2", name: "grep", args: { pattern: "x", path: "src" } },
        { id: "3", name: "find", args: { pattern: "*.ts", path: "src" } },
        { id: "4", name: "ls", args: { path: "src" } },
        { id: "5", name: "read", args: "{not json" },
      ),
      results(
        { id: "1", content: "" },
        { id: "2", content: "" },
        { id: "3", content: "" },
        { id: "4", content: "" },
        { id: "5", content: "" },
      ),
    ];
    expect(collectFileLists(replaced, root)).toEqual({ readFiles: [], modifiedFiles: [] });
  });

  it.each([
    ["bash", "cat a.ts > b.ts"],
    ["powershell", "Get-Content a.ts | Set-Content b.ts"],
  ])("adds no read or modified paths from a successful %s call", (name, command) => {
    const replaced = [
      calls({ id: "1", name, args: { command, path: "extra.ts" } }),
      results({ id: "1", content: "" }),
    ];
    const previous = { readFiles: ["read.ts"], modifiedFiles: ["modified.ts"] };
    expect(collectFileLists(replaced, root, previous)).toEqual(previous);
  });

  it("keeps a path in both lists in the modified list only", () => {
    const replaced: Message[] = [
      calls({ id: "1", name: "edit", args: { path: "a.ts" } }),
      results({ id: "1", content: "ok" }),
      calls({ id: "2", name: "read", args: { path: "a.ts" } }),
      results({ id: "2", content: "a" }),
    ];
    expect(collectFileLists(replaced, root)).toEqual({ readFiles: [], modifiedFiles: ["a.ts"] });
  });

  it("merges the previous lists as the older entries and moves a path seen again to the end", () => {
    const replaced: Message[] = [
      calls(
        { id: "1", name: "read", args: { path: "old.ts" } },
        { id: "2", name: "read", args: { path: "new.ts" } },
        { id: "3", name: "write", args: { path: "was-read.ts" } },
      ),
      results({ id: "1", content: "" }, { id: "2", content: "" }, { id: "3", content: "" }),
    ];
    const previous = { readFiles: ["old.ts", "was-read.ts", "x.ts"], modifiedFiles: ["m.ts"] };
    expect(collectFileLists(replaced, root, previous)).toEqual({
      readFiles: ["x.ts", "old.ts", "new.ts"],
      modifiedFiles: ["m.ts", "was-read.ts"],
    });
  });

  it("keeps the 100 newest paths of each list after the merge", () => {
    const previous = {
      readFiles: Array.from({ length: 100 }, (_, index) => `p${index}.ts`),
      modifiedFiles: [],
    };
    const replaced: Message[] = [
      calls(
        { id: "1", name: "read", args: { path: "n1.ts" } },
        { id: "2", name: "read", args: { path: "n2.ts" } },
      ),
      results({ id: "1", content: "" }, { id: "2", content: "" }),
    ];
    const { readFiles } = collectFileLists(replaced, root, previous);
    expect(readFiles).toHaveLength(100);
    expect(readFiles[0]).toBe("p2.ts");
    expect(readFiles.slice(-2)).toEqual(["n1.ts", "n2.ts"]);
  });

  it("keeps a read path in the read list when it drops out of the full modified list", () => {
    const previous = {
      readFiles: [],
      modifiedFiles: Array.from({ length: 100 }, (_, index) => `m${index}.ts`),
    };
    const replaced: Message[] = [
      calls(
        { id: "1", name: "write", args: { path: "new.ts", content: "x" } },
        { id: "2", name: "read", args: { path: "m0.ts" } },
      ),
      results({ id: "1", content: "ok" }, { id: "2", content: "" }),
    ];
    const { readFiles, modifiedFiles } = collectFileLists(replaced, root, previous);
    expect(modifiedFiles).toHaveLength(100);
    expect(modifiedFiles[0]).toBe("m1.ts");
    expect(modifiedFiles.at(-1)).toBe("new.ts");
    expect(readFiles).toEqual(["m0.ts"]);
  });
});
