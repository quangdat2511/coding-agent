import type { InteractiveArgs } from "./interactive-args.ts";
import type { SettingsManager } from "./settings/manager.ts";
import { parseTelemetryBoolean } from "./telemetry-settings.ts";

export type InstallTelemetryReporter = () => void | Promise<void>;

// The manager has already resolved the environment override and reported invalid values.
export function isInstallTelemetryEnabled(settings: SettingsManager): boolean {
  return settings.getSettings().enableInstallTelemetry;
}

// Only interactive startup calls this seam. Production has no reporter or endpoint.
export function reportInstallTelemetry(
  args: InteractiveArgs,
  settings: SettingsManager,
  env: Readonly<Record<string, string | undefined>>,
  reporter?: InstallTelemetryReporter,
): void {
  if (args.continueLatest || args.pickSession || args.session !== undefined) return;
  const offline = parseTelemetryBoolean(env.CODING_AGENT_OFFLINE ?? "");
  if (offline.ok && offline.value) return;
  if (!isInstallTelemetryEnabled(settings) || !reporter) return;
  void Promise.resolve()
    .then(reporter)
    .catch(() => {});
}
