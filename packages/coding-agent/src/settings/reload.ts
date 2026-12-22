import type { SettingsManager } from "./manager.ts";

// Reads the Settings Files again for `/reload` (ADR 0016 §2.4) and returns the redacted, value-free
// notices of the problems that the reload found. A file that cannot be read keeps its last loaded
// values, so the caller goes on. A failed write is left out: `settings.update` already reported it
// in its own reply, and showing it again here would report an old failure as a reload problem.
export async function reloadSettingsNotices(
  manager: Pick<SettingsManager, "reload" | "drainErrors">,
  redact: (text: string) => string,
  onErrors?: (errors: ReturnType<SettingsManager["drainErrors"]>) => void,
): Promise<readonly string[]> {
  await manager.reload();
  const errors = manager.drainErrors();
  onErrors?.(errors);
  return errors.filter(({ kind }) => kind !== "write").map(({ message }) => redact(message));
}
