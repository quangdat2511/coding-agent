import type { ExecutableTool } from "@coding-agent/agent-core";
import type { Static } from "typebox";
import type { ChildProcessLauncher } from "./child-process.ts";
import { combinedOutputArgv } from "./process-run.ts";
import { findShell, processShellHost, type ShellHost } from "./shell.ts";
import { createShellParams, createShellTool } from "./shell-tool.ts";

export const DEFAULT_BASH_TIMEOUT_MS = 30_000;
export const MAX_BASH_TIMEOUT_MS = 120_000;

export const BashParams = createShellParams("The command to run with bash -c");
export type BashInput = Static<typeof BashParams>;

export function bashTool(
  launcher: ChildProcessLauncher,
  host: ShellHost = processShellHost(),
): ExecutableTool<typeof BashParams> {
  return createShellTool(
    {
      name: "bash",
      description:
        "Run a shell command in the repository with bash -c. The command runs non-interactively: " +
        "stdin is closed and CI=1, TERM=dumb are set, so a command that waits for input ends. " +
        `It times out after timeoutMs (default ${DEFAULT_BASH_TIMEOUT_MS}, at most ${MAX_BASH_TIMEOUT_MS}). ` +
        "stdout and stderr are returned together, bounded to 40 KiB with the start and the end kept, " +
        "followed by a status line such as [exit code: 0]. A command that fails can leave partial " +
        "changes behind. A background process keeps running after the command ends, but output it " +
        "prints after that is not returned; redirect it to a file to keep it.",
      params: BashParams,
      defaultTimeoutMs: DEFAULT_BASH_TIMEOUT_MS,
      find: findShell,
      argv: combinedOutputArgv,
    },
    launcher,
    host,
  );
}
