import { basename } from "node:path";
import { findPowerShell, processShellHost } from "../src/shell.ts";

// Why a test cannot run as written on this host. Each test that checks one says so with skipIf.
const onWindows = process.platform === "win32";

// Windows has no FIFOs; Git Bash's mkfifo makes an MSYS emulation that Bun sees as missing.
export const noFifos = onWindows;
// Windows keeps only a read-only attribute, not POSIX mode bits.
export const noModeBits = onWindows;
// Root ignores file permissions and Windows has no POSIX ones, so some tests simulate a refusal
// and the rest skip.
export const permissionsIgnored = process.getuid?.() === 0 || onWindows;
// Win32 file names cannot hold control characters such as a newline.
export const noNewlineNames = onWindows;
// Windows reports a component longer than the file system allows as missing, not ENAMETOOLONG.
export const noNameTooLong = onWindows;
// Windows refuses to inspect a Unix-domain socket file, so the resolver refuses it before read can
// see its type.
export const socketRefusal = onWindows ? "permission denied" : "not a regular file";
// Windows has no process groups or POSIX signals: bash ends a command's tree with taskkill, and a
// shell cannot kill itself with a signal the way these tests make it.
export const noPosixSignals = onWindows;
// Real-binary grep integration tests skip when ripgrep is not installed on PATH; CI installs
// pinned rg 16.0.0 before running the suite.
export const noRipgrep = Bun.which("rg") === null;
// Only Windows supports the PowerShell tool. CI must run the version assertion even if
// discovery falls back to Windows PowerShell 5.1.
export const notWindows = !onWindows;
function hasPwsh(): boolean {
  const found = findPowerShell(processShellHost());
  return found.ok && basename(found.shell).toLowerCase() === "pwsh.exe";
}
export const noPwsh = notWindows || (process.env.CI !== "true" && !hasPwsh());
