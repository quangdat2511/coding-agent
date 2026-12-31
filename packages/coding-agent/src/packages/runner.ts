import { win32 } from "node:path";
import { type ChildProcess, type ChildProcessLauncher, errnoOf } from "@coding-agent/tools";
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
// extraction, and AbortSignal termination with bounded Windows staging cleanup retries
// (ADR 0030 §§2.2, 2.4, 3.4, 7.2).

export const MAX_STDERR_LINE_LENGTH = 256;
export const STAGING_CLEANUP_ATTEMPTS = 3;
export const STAGING_CLEANUP_RETRY_MS = 50;
export const DEFAULT_GIT_SSH_COMMAND = "ssh -o BatchMode=yes";

const KILL_GRACE_MS = 500;
const PIPE_DRAIN_MS = 200;
const MEANINGFUL_ERROR_PATTERN =
  /\b(?:fatal|error|err!|failed|cannot|unable|denied|not found|enoent)\b/i;

export type PackageRunnerTool = "bun" | "git";
export type BunSubcommand = "add" | "install" | "remove" | "update";

export interface BuildBunArgsOptions {
  readonly execPath?: string;
  readonly bunfigPath: string;
  readonly cacheDir?: string;
  readonly omitDev?: boolean;
  readonly offline?: boolean;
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
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const hasCacheEnv = Boolean(env.BUN_INSTALL_CACHE_DIR?.trim());

  const argv: string[] = [
    execPath,
    subcommand,
    // Fixed non-overridable flags placed before caller args so `--` cannot neutralize them
    // (ADR 0030 §§2.2, 3.4).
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

  const chosen =
    lines.find((line) => MEANINGFUL_ERROR_PATTERN.test(line)) ?? lines[lines.length - 1];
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

function windowsTaskkillPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const getEnvValue = (name: string) =>
    Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const systemRoot =
    [getEnvValue("SYSTEMROOT"), getEnvValue("WINDIR")].find(
      (value) => value !== undefined && value !== "" && win32.isAbsolute(value),
    ) ?? "C:\\Windows";
  return win32.join(systemRoot, "System32", "taskkill.exe");
}

function signalChild(
  launcher: ChildProcessLauncher,
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
  detached: boolean,
  platform: NodeJS.Platform,
): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (platform === "win32") {
      if (signal === "SIGTERM") {
        try {
          launcher.launch([windowsTaskkillPath(), "/T", "/F", "/PID", String(child.pid)], {
            untracked: true,
          });
          return;
        } catch {
          // Fall through to direct kill if taskkill is unavailable.
        }
      }
      child.kill();
      return;
    }
    if (detached) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fall through to direct child kill if process group was not created yet.
      }
    }
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

async function readStreamWithDrainTimeout(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<number>,
): Promise<string> {
  const reading = new Response(stream).text().catch(() => "");
  await exited.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reading,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(""), PIPE_DRAIN_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runPackageCommand(params: {
  readonly tool: PackageRunnerTool;
  readonly launcher: ChildProcessLauncher;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly defaultEnv?: Readonly<Record<string, string>>;
  readonly overrideEnv: Readonly<Record<string, string>>;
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

  const detached = platform !== "win32";
  let child: ChildProcess;
  try {
    child = launcher.launch(argv, {
      cwd,
      defaultEnv,
      overrideEnv,
      detached,
    });
  } catch (error) {
    const code = errnoOf(error);
    if (tool === "git" && code === "ENOENT") {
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

  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    signalChild(launcher, child, "SIGTERM", detached, platform);
    killTimer = setTimeout(() => {
      signalChild(launcher, child, "SIGKILL", detached, platform);
    }, KILL_GRACE_MS);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const stdoutPromise = readStreamWithDrainTimeout(child.stdout, child.exited);
  const stderrPromise = readStreamWithDrainTimeout(child.stderr, child.exited);

  try {
    await child.exited;
  } finally {
    clearTimeout(killTimer);
    signal?.removeEventListener("abort", onAbort);
  }

  const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
  const stderrLine = extractRedactedErrorLine(stderr, stderrOptions);

  if (aborted) {
    let cleanupWarning: string | undefined;
    if (stagingDir !== undefined) {
      const cleaned = await removeStagingDirWithRetries(stagingDir, { platform });
      if (!cleaned.ok) cleanupWarning = cleaned.warning;
    }
    return {
      ok: false,
      tool,
      exitCode: child.exitCode,
      stdout,
      ...(stderrLine === undefined ? {} : { stderrLine }),
      aborted: true,
      errorCode: "aborted",
      message: `${tool} subprocess was cancelled.`,
      ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
    };
  }

  if (child.exitCode === 0) {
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
    exitCode: child.exitCode,
    stdout,
    ...(stderrLine === undefined ? {} : { stderrLine }),
    aborted: false,
    errorCode: "non_zero_exit",
    message: `${tool} exited with code ${child.exitCode ?? "unknown"}${detail}`,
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
    overrideEnv: { GIT_TERMINAL_PROMPT: "0" },
    signal: options.signal,
    stagingDir: options.stagingDir,
    redact: options.redact,
    repoRoot: options.repoRoot,
    codingAgentHome: options.codingAgentHome,
    homeDir: options.homeDir,
    platform,
  });
}
