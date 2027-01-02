import { resolve } from "node:path";
import { NOOP_TELEMETRY_CONTEXT, type TelemetryContext } from "@coding-agent/ai/telemetry";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import type { TelemetryDebugStatus } from "../bug-report.ts";
import { systemClock } from "../clock-and-ids.ts";
import { diagnosticSanitizer } from "../crash-log.ts";
import type { Redact } from "../diagnostics.ts";
import type { DiagnosticStore } from "../resource-diagnostics.ts";
import type { SettingsManager } from "../settings/manager.ts";
import { LOCAL_TELEMETRY_TRACE_SETTING } from "../telemetry-settings.ts";
import { JsonlFileTelemetryContext, type TraceTarget } from "./jsonl-sink.ts";

export const TELEMETRY_FILE_ENV_VAR = "CODING_AGENT_TELEMETRY_FILE";

export interface LocalTelemetryTraceOptions {
  readonly settings: SettingsManager;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly home: string;
  readonly repoRoot: string;
  readonly redact: Redact;
  readonly diagnosticStore: DiagnosticStore;
}

export interface LocalTelemetryTrace {
  readonly telemetry: TelemetryContext;
  status(): TelemetryDebugStatus;
}

function traceTarget(customPath: string, cwd: string, home: string): TraceTarget {
  if (customPath === "") return { kind: "default", home };
  // `resolve` drops the ending of `name/` and `name/.`, which would turn a folder into a file.
  const namesFolder = process.platform === "win32" ? /[\\/]\.{0,2}$/ : /\/\.{0,2}$/;
  if (namesFolder.test(customPath)) return { kind: "unusable" };
  return { kind: "custom", path: resolve(cwd, normalizeWindowsShellPath(customPath)) };
}

// Decides whether a Session writes a Local Telemetry Trace, and where (ADR 0023 §5.2). Only
// `openSession` calls this, never `coding-agent run`.
export function createLocalTelemetryTrace({
  settings,
  env,
  cwd,
  home,
  repoRoot,
  redact,
  diagnosticStore,
}: LocalTelemetryTraceOptions): LocalTelemetryTrace {
  const customPath = env[TELEMETRY_FILE_ENV_VAR]?.trim() ?? "";
  const sink = new JsonlFileTelemetryContext({
    target: traceTarget(customPath, cwd, home),
    clock: systemClock,
    sanitize: diagnosticSanitizer({ home, repoRoot, redact }),
    onUnusablePath: () => {
      diagnosticStore.recordRuntimeDiagnostic({
        severity: "warning",
        phase: "runtime",
        subsystem: "settings",
        code: "telemetry_file_unusable",
        message: `Ignored ${TELEMETRY_FILE_ENV_VAR}: it must name a file that can be read and written and is under 10 MiB.`,
      });
    },
  });
  // A path turns the trace on by itself, and only CODING_AGENT_TELEMETRY_TRACE turns it off again.
  const enabled = (): boolean => {
    const { source, value } = settings.inspect(LOCAL_TELEMETRY_TRACE_SETTING.key);
    return value === true || (customPath !== "" && source !== "env");
  };
  const current = (): TelemetryContext => (enabled() ? sink : NOOP_TELEMETRY_CONTEXT);
  return {
    // Read at each use. An Agent Run reads it once, at its start, so a `/settings` edit reaches the
    // next one. Spans outside the Agent Run's own, such as Session writes, follow it at once.
    telemetry: {
      get disabled() {
        return current().disabled;
      },
      startSpan: (options, callback) => current().startSpan(options, callback),
    },
    status() {
      const localTraceEnabled = enabled();
      const { activePath } = sink;
      return {
        localTraceEnabled,
        ...(localTraceEnabled && activePath !== undefined ? { activeTracePath: activePath } : {}),
      };
    },
  };
}
