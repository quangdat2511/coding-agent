import { messageOf } from "../diagnostics.ts";
import type { SettingsManager } from "./manager.ts";

export interface ReloadSettingsOptions {
  readonly onErrors?: (errors: ReturnType<SettingsManager["drainErrors"]>) => void;
  // Runs first, so that the Settings Trust Gate and, after the Settings Files, the Extension Trust
  // Gate read the new Project Trust state (ADR 0020 §5). It returns the notices it found. The
  // interactive path passes `refreshProjectTrust` of `src/trust/interactive.ts`.
  readonly refreshProjectTrust?: () => Promise<readonly string[]>;
}

// Reads the Settings Files again for `/reload` (ADR 0016 §2.4) and returns the redacted, value-free
// notices of the problems that the reload found. A file that cannot be read keeps its last loaded
// values, so the caller goes on. A failed write is left out: `settings.update` already reported it
// in its own reply, and showing it again here would report an old failure as a reload problem.
// A Project Trust refresh that fails keeps the last state, and the reload goes on.
export async function reloadSettingsNotices(
  manager: Pick<SettingsManager, "reload" | "drainErrors">,
  redact: (text: string) => string,
  options: ReloadSettingsOptions = {},
): Promise<readonly string[]> {
  const trustNotices: string[] = [];
  if (options.refreshProjectTrust !== undefined) {
    try {
      trustNotices.push(...(await options.refreshProjectTrust()));
    } catch (error) {
      trustNotices.push(`Failed to refresh Project Trust: ${messageOf(error)}`);
    }
  }
  await manager.reload();
  const errors = manager.drainErrors();
  options.onErrors?.(errors);
  return [
    ...trustNotices,
    ...errors.filter(({ kind }) => kind !== "write").map(({ message }) => message),
  ].map(redact);
}
