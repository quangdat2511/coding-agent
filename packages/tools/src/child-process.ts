import type { CreateChildEnvironmentResult } from "./child-environment.ts";
import { createChildEnvironmentBuilder, environmentKeyOf } from "./child-environment.ts";
import { taskkillExecutable } from "./process-run.ts";

export interface ChildLaunchOptions {
  readonly cwd?: string;
  /** Credential-safe defaults applied before fixed execution settings and credential stripping. */
  readonly defaultEnv?: Readonly<Record<string, string>>;
  /**
   * Credential-safe overrides applied over inherited host env and defaultEnv, before fixed
   * execution settings (`CI=1`, `TERM=dumb`) and credential stripping (ADR 0004 §10).
   * Setting a key to `undefined` removes it (and any case-insensitive alias on Windows).
   */
  readonly overrideEnv?: Readonly<Record<string, string | undefined>>;
  /** Request a separate process group/session on POSIX; does not unref or terminate the child. */
  readonly detached?: boolean;
  /** Exclude a process intended to outlive Coding Agent from terminateAll(). */
  readonly untracked?: boolean;
}

export function withDefaultEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
  defaults: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  const result = { ...parent };
  for (const [name, value] of Object.entries(defaults ?? {})) {
    const key = environmentKeyOf(name, platform);
    const isSet = Object.entries(result).some(
      ([existing, existingValue]) =>
        existingValue !== undefined && environmentKeyOf(existing, platform) === key,
    );
    if (!isSet) {
      result[name] = value;
    }
  }
  return result;
}

export function withOverrideEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  const result = { ...parent };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    const key = environmentKeyOf(name, platform);
    for (const existing of Object.keys(result)) {
      if (environmentKeyOf(existing, platform) === key) {
        delete result[existing];
      }
    }
    if (value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

export type ChildProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

export interface ChildProcessLauncher {
  terminateAll(): void;
  launch(command: readonly string[], options?: ChildLaunchOptions): ChildProcess;
}

export type CreateChildProcessLauncherResult =
  | { readonly ok: true; readonly launcher: ChildProcessLauncher }
  | Extract<CreateChildEnvironmentResult, { ok: false }>;

const TASKKILL_LIMIT_MS = 5_000;

type RunToEnd = (
  command: string[],
  options: {
    readonly env: Record<string, string | undefined>;
    readonly timeout: number;
    readonly windowsHide: true;
    readonly stdio: ["ignore", "ignore", "ignore"];
  },
) => { readonly success: boolean };

// Windows ends each direct child with this process, and taskkill no longer finds its tree then.
export function endWindowsTrees(
  children: readonly Pick<ChildProcess, "pid" | "kill">[],
  env: Record<string, string | undefined>,
  run: RunToEnd = Bun.spawnSync,
): void {
  const pids = children.flatMap(({ pid }) => ["/PID", String(pid)]);
  try {
    const { success } = run([taskkillExecutable(process.env), "/T", "/F", ...pids], {
      env,
      timeout: TASKKILL_LIMIT_MS,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    if (success) return;
  } catch {
    // taskkill did not start; end the direct children below.
  }
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // Already gone. Continue with the other children.
    }
  }
}

/** The only process launch point in tools; callers cannot replace the child environment. */
export function createChildProcessLauncher(
  credentialEnvVars: readonly string[],
): CreateChildProcessLauncherResult {
  const configured = createChildEnvironmentBuilder(credentialEnvVars);
  if (!configured.ok) return configured;

  const live = new Map<ChildProcess, boolean>();
  return {
    ok: true,
    launcher: {
      terminateAll() {
        const windowsTrees: ChildProcess[] = [];
        for (const [child, grouped] of live) {
          live.delete(child);
          if (child.exitCode !== null || child.signalCode !== null) continue;
          if (process.platform === "win32") {
            windowsTrees.push(child);
            continue;
          }
          try {
            if (grouped) {
              try {
                process.kill(-child.pid, "SIGKILL");
                continue;
              } catch {
                // The group may not have been established yet.
              }
            }
            process.kill(child.pid, "SIGKILL");
          } catch {
            // Already gone or inaccessible. Continue reaping the other children.
          }
        }
        if (windowsTrees.length > 0) endWindowsTrees(windowsTrees, configured.build(process.env));
      },
      launch: (command, options) => {
        const withDefaults = withDefaultEnvironment(
          process.env,
          options?.defaultEnv,
          process.platform,
        );
        const parent = withOverrideEnvironment(
          withDefaults,
          options?.overrideEnv,
          process.platform,
        );
        // A Windows object can contain differently cased keys for the same variable. Remove
        // execution-mode aliases after applying defaults and overrides, so neither can override them.
        for (const key of Object.keys(parent)) {
          const name = environmentKeyOf(key, process.platform);
          if (name === "CI" || name === "TERM") delete parent[key];
        }
        const child = Bun.spawn([...command], {
          cwd: options?.cwd,
          detached: options?.detached,
          env: configured.build({ ...parent, CI: "1", TERM: "dumb" }),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        if (!options?.untracked) {
          live.set(child, options?.detached === true);
          const forget = () => live.delete(child);
          void child.exited.then(forget, forget);
        }
        return child;
      },
    },
  };
}
