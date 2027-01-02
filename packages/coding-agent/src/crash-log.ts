import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { BUILD_INFO } from "./build-info.ts";
import type { ParseCommandLineResult } from "./command-line.ts";
import { type Redact, sanitizeStage3, withoutControls } from "./diagnostics.ts";
import { createOwnerOnlyFile } from "./files.ts";
import { shownPath } from "./session-lock.ts";

type Command =
  | Extract<ParseCommandLineResult, { ok: true }>["command"]
  | "version"
  | "acp"
  | "one-shot";

const ENTRY_MODES: Readonly<Partial<Record<Command, string>>> = {
  interactive: "interactive",
  run: "headless",
  rpc: "rpc",
  acp: "acp",
  "one-shot": "one-shot",
};

export type PackageAction = "install" | "remove" | "update" | "list";

export interface CrashContextFlags {
  readonly profile?: "terminalbench" | "default";
  readonly approvalPolicy?: "ask" | "auto-approve";
  readonly offline?: boolean;
  readonly temporaryPackageCount?: number;
}

export interface CrashContext {
  readonly home: string;
  repoRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  command?: Command;
  packageAction?: PackageAction;
  flags?: CrashContextFlags;
}

export function applyCommandCrashContext(
  context: CrashContext,
  parsed: Extract<ParseCommandLineResult, { ok: true }>,
): void {
  context.command = parsed.command;
  if (parsed.command === "run") {
    context.flags = { profile: parsed.args.profile, approvalPolicy: parsed.args.approvalPolicy };
    return;
  }
  if (parsed.command === "packages") {
    context.packageAction = parsed.args.subcommand;
    if (parsed.args.offline) context.flags = { offline: true };
    return;
  }
  if (
    parsed.command === "interactive" ||
    parsed.command === "one-shot" ||
    parsed.command === "rpc"
  ) {
    const offline = parsed.args.offline === true ? true : undefined;
    const temporaryPackageCount =
      parsed.args.packages !== undefined && parsed.args.packages.length > 0
        ? parsed.args.packages.length
        : undefined;
    if (offline !== undefined || temporaryPackageCount !== undefined) {
      context.flags = {
        ...(offline === undefined ? {} : { offline }),
        ...(temporaryPackageCount === undefined ? {} : { temporaryPackageCount }),
      };
    }
  }
}

export type Trigger = "uncaughtException" | "unhandledRejection" | "mainCatch";

export function diagnosticSanitizer(
  { home, repoRoot, redact }: Pick<CrashContext, "home" | "repoRoot" | "redact">,
  platform: NodeJS.Platform = process.platform,
): Redact {
  const paths = [
    { path: repoRoot, label: "<REPO>" },
    { path: home, label: "<CODING_AGENT_HOME>" },
    { path: homedir(), label: "<HOME>" },
  ]
    .filter(({ path }) => path.length > 1)
    .sort((a, b) => b.path.length - a.path.length)
    .map(({ path, label }) => ({
      pattern: new RegExp(
        path
          .split(/[\\/]/)
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("[\\\\/]"),
        platform === "win32" ? "gi" : "g",
      ),
      label,
    }));
  return (text) => {
    let clean = sanitizeStage3(redact(withoutControls(text)));
    for (const { pattern, label } of paths) clean = clean.replace(pattern, label);
    return clean;
  };
}

export function bounded(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit)}[truncated]` : text;
}

// Never enumerate an exception or invoke a thrown object's toJSON or toString.
function describe(error: unknown, clean: Redact) {
  const seen = new Set<unknown>();
  function visit(value: unknown, depth: number): Record<string, unknown> {
    if (depth > 5 || seen.has(value) || seen.size >= 32) return { message: "[truncated]" };
    if (!value || typeof value !== "object")
      return {
        name: "Error",
        message: bounded(clean(typeof value === "string" ? value : "Unknown error"), 2048),
      };
    seen.add(value);
    const read = (key: string): unknown => {
      try {
        return Reflect.get(value, key);
      } catch {
        return undefined;
      }
    };
    const info: Record<string, unknown> = { name: "Error", message: "Unknown error" };
    for (const key of ["name", "message", "code", "errno", "syscall", "status", "stack"]) {
      const field = read(key);
      if (typeof field === "string") {
        const text = clean(field);
        if (key === "stack") {
          const lines = text.split("\n", 65);
          if (lines.length > 64) lines.splice(63, 2, "[truncated]");
          info.stack = bounded(lines.join("\n"), 12000);
        } else info[key] = bounded(text, key === "message" ? 2048 : 256);
      } else if (typeof field === "number" && ["code", "errno", "status"].includes(key))
        info[key] = field;
    }
    const cause = read("cause");
    if (cause !== undefined) info.cause = visit(cause, depth + 1);
    const errors = read("errors");
    if (Array.isArray(errors)) {
      const aggregate = [];
      for (let i = 0; i < Math.min(5, errors.length); i++)
        aggregate.push(visit(errors[i], depth + 1));
      info.aggregateErrors = aggregate;
    }
    return info;
  }
  return visit(error, 0);
}

function retainNewest(directory: string) {
  try {
    const logs = readdirSync(directory)
      .filter((name) => /^crash-.*\.json$/.test(name))
      .sort();
    for (const name of logs.slice(0, -20)) {
      try {
        unlinkSync(join(directory, name));
      } catch {}
    }
  } catch {}
}

export function terminalEnv(env: CrashContext["env"], clean: Redact) {
  const { TERM, TERM_PROGRAM, COLORTERM, NO_COLOR, CI, SHELL, CODING_AGENT_OFFLINE } = env;
  const allowed = {
    TERM,
    TERM_PROGRAM,
    COLORTERM,
    NO_COLOR,
    CI,
    SHELL: SHELL && basename(SHELL),
    CODING_AGENT_OFFLINE,
  };
  return Object.fromEntries(
    Object.entries(allowed).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, bounded(clean(value), 256)]],
    ),
  );
}

const singleLine = (text: string) => text.replace(/[\r\n\t\u2028\u2029]+/g, " ");

export function writeCrashLog(
  context: CrashContext,
  trigger: Trigger,
  error: unknown,
  origin?: string,
  create = createOwnerOnlyFile,
): string {
  const clean = diagnosticSanitizer(context);
  const info = describe(error, clean);
  const message = singleLine(String(info.message));
  const banner = `coding-agent: internal error: ${message}\ncoding-agent: crash log `;
  try {
    const { home, repoRoot, command, packageAction, flags, env } = context;
    const timestamp = new Date().toISOString();
    // Keep the schema's fixed literals intact even when a short credential overlaps an enum.
    const envelope = {
      schemaVersion: 1,
      timestamp,
      trigger,
      origin: origin === undefined ? undefined : bounded(clean(origin), 256),
      exitCode: 70,
      runtime: {
        ...BUILD_INFO,
        bunVersion: process.versions.bun,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        isCompiledBinary: BUILD_INFO.commit !== null,
        entryMode: (command && ENTRY_MODES[command]) ?? "cli",
        subcommand: command,
        ...(packageAction === undefined ? {} : { packageAction }),
        flags: flags ?? {},
        repoRootBasename: bounded(clean(basename(repoRoot)), 256),
      },
      terminal: {
        stdinIsTTY: !!process.stdin.isTTY,
        stdoutIsTTY: !!process.stdout.isTTY,
        stderrIsTTY: !!process.stderr.isTTY,
        columns: process.stdout.columns,
        rows: process.stdout.rows,
        env: terminalEnv(env, clean),
      },
    };
    let json = JSON.stringify({ ...envelope, error: info }, null, 2);
    if (Buffer.byteLength(json) > 65536) {
      json = JSON.stringify(
        { ...envelope, error: { name: info.name, message: info.message, stack: "[truncated]" } },
        null,
        2,
      );
    }
    if (Buffer.byteLength(json) > 65536) throw new Error("oversize");
    const directory = join(home, "logs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Rotation must never follow a logs symlink into a workspace or output directory.
    if (!lstatSync(directory).isDirectory()) throw new Error("invalid logs directory");
    const file = join(
      directory,
      `crash-${timestamp.replace(/[-:.]/g, "")}-${process.pid}-${randomBytes(2).toString("hex")}.json`,
    );
    create(file, json);
    retainNewest(directory);
    return `${banner}written to ${singleLine(clean(shownPath(file, homedir())))}\n`;
  } catch (reason) {
    return (
      banner +
      "could not be written: " +
      singleLine(clean(errnoOf(reason) ?? "unknown error")) +
      "\n"
    );
  }
}
