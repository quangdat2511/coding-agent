import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { ToolCallContent, ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import type { RepoPath } from "@coding-agent/agent-core";
import { applyEdits } from "@coding-agent/tools";

type Input = Readonly<Record<string, unknown>>;

export type DiffStyle = "whole-file" | "snippets";

const KINDS: Readonly<Record<string, ToolKind>> = {
  read: "read",
  read_skill: "read",
  ls: "read",
  grep: "search",
  find: "search",
  edit: "edit",
  write: "edit",
  bash: "execute",
};

export function parseArguments(raw: string): Input {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Input) : {};
  } catch {
    return {};
  }
}

export const kindOf = (name: string): ToolKind => KINDS[name] ?? "other";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

export function absolutePath(root: string, path: unknown): string {
  const given = text(path);
  return isAbsolute(given) ? given : join(root, given);
}

export function titleOf(name: string, input: Input, root: string): string {
  const shown = (path: unknown): string => {
    const from = relative(root, absolutePath(root, path));
    return from === "" ? "." : from.startsWith("..") ? text(path) : from;
  };
  const inFolder = input.path === undefined ? "" : ` in ${shown(input.path)}`;
  switch (name) {
    case "read":
      return `Read ${shown(input.path)}`;
    case "ls":
      return `List ${shown(input.path ?? ".")}`;
    case "grep":
      return `Search for "${text(input.pattern)}"${inFolder}`;
    case "find":
      return `Find ${text(input.pattern)}${inFolder}`;
    case "edit":
      return `Edit ${shown(input.path)}`;
    case "write":
      return `Write ${shown(input.path)}`;
    case "bash":
      return text(input.command);
    default:
      return name;
  }
}

export function locationsOf(name: string, input: Input, root: string): ToolCallLocation[] {
  if (typeof input.path !== "string" || kindOf(name) === "search" || name === "ls") return [];
  const line = typeof input.offset === "number" ? { line: input.offset } : {};
  return [{ path: absolutePath(root, input.path), ...line }];
}

export function diffOf(
  name: string,
  input: Input,
  root: string,
  style: DiffStyle,
): ToolCallContent[] {
  if (name !== "edit" && name !== "write") return [];
  const path = absolutePath(root, input.path);
  let current: string | undefined;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    current = undefined;
  }
  if (name === "write") {
    return [{ type: "diff", path, oldText: current ?? null, newText: text(input.content) }];
  }
  const edits = (Array.isArray(input.edits) ? input.edits : []) as {
    oldText: string;
    newText: string;
  }[];
  if (style === "snippets") {
    return edits.map(({ oldText, newText }) => ({ type: "diff", path, oldText, newText }));
  }
  if (current === undefined) return [];
  const applied = applyEdits(current, path as RepoPath, edits);
  return applied.ok ? [{ type: "diff", path, oldText: current, newText: applied.content }] : [];
}

export function fenced(output: string): string {
  const longest = Math.max(2, ...[...output.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${output.replace(/\n$/, "")}\n${fence}`;
}

export const textContent = (value: string): ToolCallContent => ({
  type: "content",
  content: { type: "text", text: value },
});

export function appendedPart(before: string, after: string): string {
  if (after.startsWith(before)) return after.slice(before.length);
  for (let start = Math.max(1, before.length - after.length); start < before.length; start += 1) {
    if (after.startsWith(before.slice(start))) return after.slice(before.length - start);
  }
  return `\n[...]\n${after}`;
}
