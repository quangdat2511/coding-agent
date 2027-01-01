import { existsSync } from "node:fs";
import { type ChildProcessLauncher, errnoOf, runSupervised } from "@coding-agent/tools";
import {
  messageOf,
  type Redact,
  sanitizeStage3,
  scrubLocalPath,
  withoutControls,
} from "../diagnostics.ts";
import {
  type RemoveDirWithRetriesOptions,
  type RemoveDirWithRetriesResult,
  removeDirWithRetries,
} from "./store.ts";

// Embedded `bun` and hardened external `git` subprocess runners, bounded redacted 1-line stderr
// extraction, and AbortSignal process-tree termination with bounded Windows staging cleanup retries
// (ADR 0030 §§2.2, 2.4, 3.4, 7.2).

export const MAX_STDERR_LINE_LENGTH = 256;
export const STAGING_CLEANUP_ATTEMPTS = 3;
export const STAGING_CLEANUP_RETRY_MS = 50;
export const DEFAULT_GIT_SSH_COMMAND = "ssh -o BatchMode=yes";

const HIGH_PRIORITY_ERROR_PATTERN = /(?:^|\s)(?:fatal|error|err!):/i;
const SECONDARY_ERROR_PATTERN = /\b(?:failed|cannot|unable|denied|not found|enoent)\b/i;

// Host `GIT_*` variables that override `cwd`, repository discovery, or protocol hardening must be
// removed from child `git` environments (ADR 0030 §§2.2, 3.4). `GIT_CONFIG_*` variables are kept
// intact so CI/private-repo auth (such as `http.extraHeader` via `GIT_CONFIG_COUNT`) still works;
// explicit `-c` hardening flags on the command line take precedence over them.
export const STRIPPED_GIT_ENV_VARS: Readonly<Record<string, undefined>> = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_ALLOW_PROTOCOL: undefined,
  GIT_EXEC_PATH: undefined,
  GIT_TEMPLATE_DIR: undefined,
  GIT_GRAFT_FILE: undefined,
  GIT_REPLACE_REF_BASE: undefined,
  GIT_NAMESPACE: undefined,
  GIT_SUPER_PREFIX: undefined,
  GIT_CEILING_DIRECTORIES: undefined,
};

export type PackageRunnerTool = "bun" | "git";
export type BunSubcommand = "add" | "install" | "remove" | "update";

export interface BuildBunArgsOptions {
  readonly execPath?: string;
  readonly bunfigPath: string;
  readonly cacheDir?: string;
  readonly omitDev?: boolean;
  readonly offline?: boolean;
  readonly noCache?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface BuildGitArgsOptions {
  readonly gitExecutable?: string;
  readonly platform?: NodeJS.Platform;
  readonly allowFileProtocol?: boolean;
}

export interface ExtractStderrOptions {
  readonly redact?: Redact;
  readonly repoRoot?: string;
  readonly codingAgentHome?: string;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

export type RemoveStagingDirOptions = Omit<
  RemoveDirWithRetriesOptions,
  "attempts" | "retryDelayMs" | "label"
>;

export type RemoveStagingDirResult = RemoveDirWithRetriesResult;

export interface RunBunOptions extends BuildBunArgsOptions {
  readonly launcher: ChildProcessLauncher;
  readonly subcommand: BunSubcommand;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly stagingDir?: string;
  readonly redact?: Redact;
  readonly repoRoot?: string;
  readonly codingAgentHome?: string;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

export interface RunGitOptions extends BuildGitArgsOptions {
  readonly launcher: ChildProcessLauncher;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly stagingDir?: string;
  readonly redact?: Redact;
  readonly repoRoot?: string;
  readonly codingAgentHome?: string;
  readonly homeDir?: string;
}

export type PackageRunnerErrorCode = "aborted" | "git_not_found" | "spawn_failed" | "non_zero_exit";

export interface PackageRunResult {
  readonly ok: boolean;
  readonly tool: PackageRunnerTool;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderrLine?: string;
  readonly aborted: boolean;
  readonly errorCode?: PackageRunnerErrorCode;
  readonly message?: string;
  readonly cleanupWarning?: string;
}

export function buildBunArgs(
  subcommand: BunSubcommand,
  args: readonly string[],
  options: BuildBunArgsOptions,
): string[] {
  for (const arg of args) {
    if (arg.startsWith("-")) {
      throw new Error(
        `Unexpected flag "${arg}" in bun ${subcommand} arguments: pass options through typed runner fields.`,
      );
    }
  }

  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const hasCacheEnv = Boolean(env.BUN_INSTALL_CACHE_DIR?.trim());

  const argv: string[] = [
    execPath,
    subcommand,
    // Fixed non-overridable flags (ADR 0030 §§2.2, 3.4).
    "--ignore-scripts",
    "--linker=hoisted",
    `--config=${options.bunfigPath}`,
    "--no-progress",
    "--silent",
    "--omit=peer",
  ];

  if (options.omitDev) {
    argv.push("--omit=dev");
  }
  if (options.offline) {
    argv.push("--offline");
  }
  if (options.noCache) {
    argv.push("--no-cache");
  }
  if (!hasCacheEnv && options.cacheDir && options.cacheDir.length > 0) {
    argv.push(`--cache-dir=${options.cacheDir}`);
  }
  argv.push(...args);

  return argv;
}

export function buildGitArgs(args: readonly string[], options: BuildGitArgsOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const gitExecutable = options.gitExecutable ?? "git";
  const hooksPath = platform === "win32" ? "NUL" : "/dev/null";

  const argv: string[] = [
    gitExecutable,
    "-c",
    `core.hooksPath=${hooksPath}`,
    "-c",
    "core.symlinks=false",
    "-c",
    "core.longpaths=true",
  ];

  if (options.allowFileProtocol !== true) {
    argv.push("-c", "protocol.file.allow=never");
  }

  argv.push("-c", "submodule.recurse=false", ...args);
  return argv;
}

export function extractRedactedErrorLine(
  stderr: string,
  options: ExtractStderrOptions = {},
): string | undefined {
  const lines = withoutControls(stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return undefined;

  // Prefer explicit `fatal:` / `error:` lines ahead of warnings or generic keywords.
  const chosen =
    lines.find((line) => HIGH_PRIORITY_ERROR_PATTERN.test(line)) ??
    lines.find((line) => SECONDARY_ERROR_PATTERN.test(line)) ??
    lines[lines.length - 1];
  if (chosen === undefined) return undefined;

  const afterCustom = options.redact ? options.redact(chosen) : chosen;
  const afterStage3 = sanitizeStage3(afterCustom);
  const afterStage4 = scrubLocalPath(afterStage3, {
    tier: "local",
    repoRoot: options.repoRoot,
    codingAgentHome: options.codingAgentHome,
    homeDir: options.homeDir,
    platform: options.platform,
  });
  const sanitized = afterStage4.replace(/\s+/g, " ").trim();
  if (sanitized.length === 0) return undefined;

  if (sanitized.length <= MAX_STDERR_LINE_LENGTH) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_STDERR_LINE_LENGTH - 3)}...`;
}

export async function removeStagingDirWithRetries(
  dir: string,
  options: RemoveStagingDirOptions = {},
): Promise<RemoveStagingDirResult> {
  return removeDirWithRetries(dir, {
    ...options,
    attempts: STAGING_CLEANUP_ATTEMPTS,
    retryDelayMs: STAGING_CLEANUP_RETRY_MS,
    label: "staging directory",
  });
}

function missingGitMessage(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "Required tool `git` was not found on PATH. Install Git for Windows (WSL is not required) and ensure `git` is available on PATH.";
  }
  return "Required tool `git` was not found on PATH. Install git and ensure it is available on PATH.";
}

async function runPackageCommand(params: {
  readonly tool: PackageRunnerTool;
  readonly launcher: ChildProcessLauncher;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly defaultEnv?: Readonly<Record<string, string>>;
  readonly overrideEnv: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly stagingDir?: string;
  readonly redact?: Redact;
  readonly repoRoot?: string;
  readonly codingAgentHome?: string;
  readonly homeDir?: string;
  readonly platform: NodeJS.Platform;
}): Promise<PackageRunResult> {
  const {
    tool,
    launcher,
    argv,
    cwd,
    defaultEnv,
    overrideEnv,
    signal,
    stagingDir,
    redact,
    repoRoot,
    codingAgentHome,
    homeDir,
    platform,
  } = params;
  const stderrOptions: ExtractStderrOptions = {
    redact,
    repoRoot,
    codingAgentHome,
    homeDir,
    platform,
  };

  if (signal?.aborted) {
    let cleanupWarning: string | undefined;
    if (stagingDir !== undefined) {
      const cleaned = await removeStagingDirWithRetries(stagingDir, { platform });
      if (!cleaned.ok) cleanupWarning = cleaned.warning;
    }
    return {
      ok: false,
      tool,
      exitCode: null,
      stdout: "",
      aborted: true,
      errorCode: "aborted",
      message: `${tool} subprocess was cancelled before starting.`,
      ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
    };
  }

  let stdout = "";
  let stderr = "";
  let exit: { readonly stopReason?: "timeout" | "cancelled"; readonly exitCode: number | null };

  try {
    exit = await runSupervised(launcher, {
      argv,
      cwd,
      signal: signal ?? new AbortController().signal,
      defaultEnv,
      overrideEnv,
      waitForTreeExit: true,
      onOutput: (_chunk, text) => {
        stdout += text;
      },
      onStderr: (_chunk, text) => {
        stderr += text;
      },
    });
  } catch (error) {
    const code = errnoOf(error);
    if (tool === "git" && code === "ENOENT" && existsSync(cwd)) {
      return {
        ok: false,
        tool,
        exitCode: null,
        stdout: "",
        aborted: false,
        errorCode: "git_not_found",
        message: missingGitMessage(platform),
      };
    }
    return {
      ok: false,
      tool,
      exitCode: null,
      stdout: "",
      aborted: false,
      errorCode: "spawn_failed",
      message:
        extractRedactedErrorLine(messageOf(error), stderrOptions) ?? `Failed to spawn ${tool}.`,
    };
  }

  const stderrLine = extractRedactedErrorLine(stderr, stderrOptions);

  if (exit.stopReason === "cancelled") {
    let cleanupWarning: string | undefined;
    if (stagingDir !== undefined) {
      const cleaned = await removeStagingDirWithRetries(stagingDir, { platform });
      if (!cleaned.ok) cleanupWarning = cleaned.warning;
    }
    return {
      ok: false,
      tool,
      exitCode: exit.exitCode,
      stdout,
      ...(stderrLine === undefined ? {} : { stderrLine }),
      aborted: true,
      errorCode: "aborted",
      message: `${tool} subprocess was cancelled.`,
      ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
    };
  }

  if (exit.exitCode === 0) {
    return {
      ok: true,
      tool,
      exitCode: 0,
      stdout,
      ...(stderrLine === undefined ? {} : { stderrLine }),
      aborted: false,
    };
  }

  const detail = stderrLine ? `: ${stderrLine}` : "";
  return {
    ok: false,
    tool,
    exitCode: exit.exitCode,
    stdout,
    ...(stderrLine === undefined ? {} : { stderrLine }),
    aborted: false,
    errorCode: "non_zero_exit",
    message: `${tool} exited with code ${exit.exitCode ?? "unknown"}${detail}`,
  };
}

export async function runBun(options: RunBunOptions): Promise<PackageRunResult> {
  const argv = buildBunArgs(options.subcommand, options.args, options);
  return runPackageCommand({
    tool: "bun",
    launcher: options.launcher,
    argv,
    cwd: options.cwd,
    overrideEnv: { BUN_BE_BUN: "1" },
    signal: options.signal,
    stagingDir: options.stagingDir,
    redact: options.redact,
    repoRoot: options.repoRoot,
    codingAgentHome: options.codingAgentHome,
    homeDir: options.homeDir,
    platform: options.platform ?? process.platform,
  });
}

export async function runGit(options: RunGitOptions): Promise<PackageRunResult> {
  const platform = options.platform ?? process.platform;
  const argv = buildGitArgs(options.args, options);
  return runPackageCommand({
    tool: "git",
    launcher: options.launcher,
    argv,
    cwd: options.cwd,
    defaultEnv: { GIT_SSH_COMMAND: DEFAULT_GIT_SSH_COMMAND },
    overrideEnv: {
      ...STRIPPED_GIT_ENV_VARS,
      GIT_TERMINAL_PROMPT: "0",
    },
    signal: options.signal,
    stagingDir: options.stagingDir,
    redact: options.redact,
    repoRoot: options.repoRoot,
    codingAgentHome: options.codingAgentHome,
    homeDir: options.homeDir,
    platform,
  });
}
