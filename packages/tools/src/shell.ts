import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { environmentKeyOf } from "./child-environment.ts";

// What finding a shell needs from the host. processShellHost reads this process; tests pass their
// own host so the Windows search runs on every platform.
export interface ShellHost {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether path names a file this process can run. */
  isExecutable(path: string): boolean;
}

export type ShellLookup =
  | { readonly ok: true; readonly shell: string }
  | { readonly ok: false; readonly message: string };

// bash runs commands through a POSIX shell on every platform, as Pi does. On Windows that is Git
// Bash, in this order: the standard install locations; the install that holds a git.exe on PATH;
// the first bash.exe on PATH that is not WSL's. WSL's bash.exe runs commands in a Linux
// distribution rather than against this Windows checkout, and it usually comes first on PATH
// because System32 does.
//
// The second step covers Git for Windows installed elsewhere with its recommended PATH option,
// which adds only <install>\cmd to PATH; that holds git.exe but no bash.exe, which the installer
// puts in <install>\bin. This is read from the installer's source (ADR 0001 §7), not run on
// Windows.
export function findShell(host: ShellHost): ShellLookup {
  if (host.platform !== "win32") {
    const shell = onPath(host, "bash")[0] ?? (host.isExecutable("/bin/sh") ? "/bin/sh" : null);
    return shell === null
      ? { ok: false, message: "no shell found: neither bash on PATH nor /bin/sh exists" }
      : { ok: true, shell };
  }

  const roots = [host.env.ProgramFiles, host.env["ProgramFiles(x86)"]];
  const installs = roots
    .filter((root): root is string => root !== undefined && root !== "")
    .map((root) => win32.join(root, "Git", "bin", "bash.exe"));
  if (host.env.LOCALAPPDATA) {
    installs.push(win32.join(host.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  }
  const besideGit = onPath(host, "git.exe").map((git) =>
    win32.join(win32.dirname(git), "..", "bin", "bash.exe"),
  );
  const shell =
    [...installs, ...besideGit].find((path) => host.isExecutable(path)) ??
    onPath(host, "bash.exe").find((path) => !isWslLauncher(path));
  return shell === undefined
    ? {
        ok: false,
        message:
          "no shell found: install Git for Windows so Git Bash is available, " +
          "or put its bash.exe on PATH (WSL's bash.exe is not used)",
      }
    : { ok: true, shell };
}

// Prefer PowerShell 7 before looking anywhere for Windows PowerShell 5.1 (ADR 0018 §2).
export function findPowerShell(host: ShellHost): ShellLookup {
  const path = envValue(host, "PATH") ?? "";
  const programFiles = envValue(host, "ProgramFiles");
  const systemRoot =
    [envValue(host, "SystemRoot"), envValue(host, "windir")].find(isFullyQualifiedWindowsPath) ??
    "C:\\Windows";
  const powerShell7Install = isFullyQualifiedWindowsPath(programFiles)
    ? [win32.join(programFiles, "PowerShell", "7", "pwsh.exe")]
    : [];
  const windowsPowerShellInstall = win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const shell = [
    ...pathCandidates(host, "pwsh.exe", path),
    ...powerShell7Install,
    ...pathCandidates(host, "powershell.exe", path),
    windowsPowerShellInstall,
  ].find((candidate) => isFullyQualifiedWindowsPath(candidate) && host.isExecutable(candidate));
  return shell === undefined
    ? {
        ok: false,
        message: "no PowerShell found: neither pwsh.exe nor powershell.exe is available",
      }
    : { ok: true, shell };
}

// Discovery and launch use different working directories. A drive-relative path or a root
// without a drive/share could name a different executable once the launcher applies cwd.
function isFullyQualifiedWindowsPath(path: string | undefined): path is string {
  return path !== undefined && win32.isAbsolute(path) && win32.parse(path).root.length > 1;
}

function envValue(host: ShellHost, name: string): string | undefined {
  const exact = host.env[name];
  if (exact !== undefined || host.platform !== "win32") return exact;
  const key = environmentKeyOf(name, host.platform);
  return Object.entries(host.env).find(
    ([entry, value]) => value !== undefined && environmentKeyOf(entry, host.platform) === key,
  )?.[1];
}

// Every executable named command on PATH, in PATH order.
function onPath(host: ShellHost, command: string): string[] {
  return pathCandidates(host, command).filter((candidate) => host.isExecutable(candidate));
}

function pathCandidates(
  host: ShellHost,
  command: string,
  path = host.env.PATH ?? host.env.Path ?? "",
): string[] {
  const { delimiter, join } = host.platform === "win32" ? win32 : posix;
  return path
    .split(delimiter)
    .filter((directory) => directory !== "")
    .map((directory) => join(directory, command));
}

// WSL installs bash.exe in System32 and as an app execution alias under WindowsApps.
function isWslLauncher(path: string): boolean {
  const normalized = path.replaceAll(posix.sep, win32.sep).toLowerCase();
  return normalized.endsWith("\\system32\\bash.exe") || normalized.includes("\\windowsapps\\");
}

// This process as a ShellHost. It searches PATH itself rather than through the Bun global, which
// tools may use only inside the child launcher (CDA-68); a lookup starts no child.
export function processShellHost(): ShellHost {
  return {
    platform: process.platform,
    env: process.env,
    isExecutable: (path) =>
      isExecutablePath(
        process.platform,
        () => statSync(path).isFile(),
        (mode) => accessSync(path, mode),
      ),
  };
}

export function isExecutablePath(
  platform: NodeJS.Platform,
  isFile: () => boolean,
  access: (mode: number) => void,
): boolean {
  if (platform === "win32") {
    try {
      return isFile();
    } catch {
      try {
        access(constants.F_OK);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    if (!isFile()) return false;
    access(constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
