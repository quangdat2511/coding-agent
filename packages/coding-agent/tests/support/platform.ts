import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Why a test cannot run as written on this host. Each test that checks one says so with skipIf.
export const onWindows = process.platform === "win32";
// Only Linux has /proc/<pid>/environ and PR_SET_DUMPABLE.
export const onLinux = process.platform === "linux";
// Only Linux has /dev/full, which accepts an open for writing and then fails every write.
export const noFullDevice = !onLinux;

// Windows has no FIFOs; Git Bash's mkfifo makes an MSYS emulation that Bun sees as missing.
export const noFifos = onWindows;
// Windows keeps only a read-only attribute, not POSIX mode bits.
export const noModeBits = onWindows;
// Root ignores file permissions and Windows has no POSIX mode bits or umask, so those tests skip.
export const permissionsIgnored = process.getuid?.() === 0 || onWindows;
// Bun opens a pseudo-terminal for a child only on POSIX.
export const noPseudoTerminal = onWindows;
// Windows ends a process that is sent a signal at once, so no handler of it runs.
export const noSignalHandlers = onWindows;

// Creating a symbolic link needs a privilege that a Windows account may not hold.
async function symlinksAllowed(): Promise<boolean> {
  const probe = await mkdtemp(join(tmpdir(), "coding-agent-symlink-"));
  try {
    await symlink(join(probe, "target"), join(probe, "link"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

export const noSymlinks = !(await symlinksAllowed());
