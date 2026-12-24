import { win32 } from "node:path";
import type { ExecutableTool } from "@coding-agent/agent-core";
import type { ChildProcessLauncher } from "./child-process.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./process-run.ts";
import { findPowerShell, type ShellHost } from "./shell.ts";
import { createShellParams, createShellTool } from "./shell-tool.ts";

export const PowerShellParams = createShellParams("The command to run with PowerShell -Command");

const UTF8_PREFIX =
  "try { [Console]::InputEncoding=New-Object System.Text.UTF8Encoding $false } catch {}; " +
  "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; " +
  "$OutputEncoding=New-Object System.Text.UTF8Encoding $false";

const WINDOWS_POWERSHELL_EXIT =
  ";\nif ($?) { exit 0 }\n" +
  'if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\n' +
  "exit 1";

function powerShellArgv(shell: string, command: string): readonly string[] {
  const wrapped = `${UTF8_PREFIX}\n${command}`;
  // Windows PowerShell 5.1 can report a successful native command's stderr as an error.
  // A newline protects trailing comments, and a final backtick would escape that newline.
  const needsExitSuffix =
    win32.basename(shell).toLowerCase() === "powershell.exe" &&
    !command.replace(/\r$/, "").endsWith("`");
  return [
    shell,
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    needsExitSuffix ? `${wrapped}\n${WINDOWS_POWERSHELL_EXIT}` : wrapped,
  ];
}

export function powershellTool(
  launcher: ChildProcessLauncher,
  host?: ShellHost,
): ExecutableTool<typeof PowerShellParams> {
  return createShellTool(
    {
      name: "powershell",
      description:
        "Run a command in the repository with PowerShell -NoProfile -NonInteractive " +
        "-ExecutionPolicy Bypass -Command. stdin is closed and CI=1, TERM=dumb are set. " +
        `It times out after timeoutMs (default ${DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS}). ` +
        "stdout and stderr are returned together as UTF-8, bounded to 40 KiB with the start and " +
        "the end kept, followed by a status line with the PowerShell process exit code, such as " +
        "[exit code: 0]. A command that fails can leave partial changes behind. A background " +
        "process keeps running after the command ends, but output it prints after that is not " +
        "returned; redirect it to a file to keep it.",
      params: PowerShellParams,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      defaultEnv: { POWERSHELL_TELEMETRY_OPTOUT: "1" },
      separateOutputPipes: true,
      checkHost: ({ platform }) =>
        platform === "win32" ? undefined : "PowerShell tool is only available on Windows",
      find: findPowerShell,
      argv: powerShellArgv,
    },
    launcher,
    host,
  );
}
