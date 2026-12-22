import type { CreateChildEnvironmentResult } from "./child-environment.ts";
import { createChildEnvironmentBuilder, environmentKeyOf } from "./child-environment.ts";

export interface ChildLaunchOptions {
  readonly cwd?: string;
  /** Credential-safe defaults applied before fixed execution settings and credential stripping. */
  readonly defaultEnv?: Readonly<Record<string, string>>;
  /** Request a separate process group/session on POSIX; does not unref or terminate the child. */
  readonly detached?: boolean;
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

export type ChildProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

export interface ChildProcessLauncher {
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

  return {
    ok: true,
    launcher: {
      launch: (command, options) => {
        const parent = { ...process.env };
        // A Windows object can contain differently cased keys for the same variable. Remove
        // execution-mode aliases before setting the canonical names, so their precedence is clear.
        for (const key of Object.keys(parent)) {
          const name = environmentKeyOf(key, process.platform);
          if (name === "CI" || name === "TERM") delete parent[key];
        }
        const withDefaults = withDefaultEnvironment(parent, options?.defaultEnv, process.platform);
        return Bun.spawn([...command], {
          cwd: options?.cwd,
          detached: options?.detached,
          env: configured.build({ ...withDefaults, CI: "1", TERM: "dumb" }),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
      },
    },
  };
}
