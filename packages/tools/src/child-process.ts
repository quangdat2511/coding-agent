import type { CreateChildEnvironmentResult } from "./child-environment.ts";
import { createChildEnvironmentBuilder, environmentKeyOf } from "./child-environment.ts";
import { taskkillExecutable } from "./process-run.ts";

export interface ChildLaunchOptions {
  readonly cwd?: string;
  /** Credential-safe defaults applied before fixed execution settings and credential stripping. */
  readonly defaultEnv?: Readonly<Record<string, string>>;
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

const TASKKILL_LIMIT_MS = 5_000;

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
                // Windows ends the direct child with this process, and its tree is lost to taskkill then.
                const { success } = Bun.spawnSync(
                  [taskkillExecutable(process.env), "/T", "/F", "/PID", String(child.pid)],
                  {
                    windowsHide: true,
                    stdio: ["ignore", "ignore", "ignore"],
                    env: configured.build(process.env),
                    timeout: TASKKILL_LIMIT_MS,
                  },
                );
                if (!success) child.kill();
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
        const parent = withDefaultEnvironment(process.env, options?.defaultEnv, process.platform);
        // A Windows object can contain differently cased keys for the same variable. Remove
        // execution-mode aliases after applying defaults, so defaults cannot override them.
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
