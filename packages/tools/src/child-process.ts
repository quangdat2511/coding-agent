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
        for (const [child, grouped] of live) {
          live.delete(child);
          if (child.exitCode !== null || child.signalCode !== null) continue;
          try {
            if (process.platform === "win32") {
              try {
                Bun.spawn(
                  [taskkillExecutable(process.env), "/T", "/F", "/PID", String(child.pid)],
                  {
                    detached: true,
                    windowsHide: true,
                    stdio: ["ignore", "ignore", "ignore"],
                    env: configured.build(process.env),
                  },
                ).unref();
              } catch {
                child.kill();
              }
            } else {
              if (grouped) {
                try {
                  process.kill(-child.pid, "SIGKILL");
                  continue;
                } catch {
                  // The group may not have been established yet.
                }
              }
              process.kill(child.pid, "SIGKILL");
            }
          } catch {
            // Already gone or inaccessible. Continue reaping the other children.
          }
        }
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
