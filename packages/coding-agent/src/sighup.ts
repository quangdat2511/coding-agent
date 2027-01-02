import { dlopen, ptr } from "bun:ffi";
import { constants } from "node:os";
import { LIBC } from "./libc.ts";

// SIG_IGN is `(void (*)(int))1` on Linux and macOS.
const SIG_IGN = 1n;
// Larger than `struct sigaction` on both Linux (152 bytes on glibc) and macOS (16 bytes).
const SIGACTION_QWORDS = 32;

/**
 * Checks whether SIGHUP was already ignored before startup, as under `nohup` (ADR 0026 §6).
 * Uses `sigaction(SIGHUP, NULL, &oldact)` so checking never replaces the current disposition.
 * Returns false on Windows or if the C library call fails.
 */
export function isSighupIgnored(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  const sighup = constants.signals.SIGHUP;
  if (sighup === undefined) return false;
  try {
    const library = dlopen(platform === "darwin" ? "libSystem.B.dylib" : LIBC, {
      sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" },
    });
    try {
      const oldAction = new BigUint64Array(SIGACTION_QWORDS);
      if (library.symbols.sigaction(sighup, null, ptr(oldAction)) !== 0) return false;
      return oldAction[0] === SIG_IGN;
    } finally {
      library.close();
    }
  } catch {
    return false;
  }
}
