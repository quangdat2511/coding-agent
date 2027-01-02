import type { TelemetrySchemaDefinition } from "@coding-agent/ai/telemetry";
import { createTypedSpanStarter, type TelemetryContext } from "@coding-agent/ai/telemetry";
import { ExtensionTimeoutError } from "./timeout.ts";
export const HOOK_SCHEMA = {
  version: 1,
  spans: {
    "coding_agent.extension.hook": {
      description: "One actionable Extension invocation.",
      parents: { kind: "any" },
      startAttributes: {
        "coding_agent.extension.id": {
          type: "string",
          description: "Extension id.",
          cardinality: "low",
          required: true,
        },
        "coding_agent.extension.hook": {
          type: "string",
          description: "Extension hook.",
          values: [
            "session_start",
            "session_shutdown",
            "input",
            "tool_call",
            "cache_warming_decision",
            "resources_discover",
            "system_prompt_section",
            "command",
            "shortcut",
            "command_completion",
          ],
          cardinality: "low",
          required: true,
        },
        "coding_agent.session.id": {
          type: "string",
          description: "Session id.",
          cardinality: "high",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.extension.outcome": {
          type: "string",
          description: "Extension outcome.",
          values: ["completed", "blocked", "timed_out", "failed", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.error.type": {
          type: "string",
          description: "Error type.",
          values: ["timeout", "exception", "invalid_result"],
          cardinality: "low",
        },
      },
      status: { default: "ok", errorWhen: "The invocation fails, times out or throws." },
    },
  },
} as const satisfies TelemetrySchemaDefinition;

type HookName =
  (typeof HOOK_SCHEMA.spans)["coding_agent.extension.hook"]["startAttributes"]["coding_agent.extension.hook"]["values"][number];

// Only the runner reads Extension results. Inspecting a getter again could change
// the decision that authorizes a Tool Call.
export function createHookSpanStarter(
  context: TelemetryContext | undefined,
  sessionId: () => string,
) {
  if (!context) return undefined;
  const start = createTypedSpanStarter(context, [HOOK_SCHEMA]);
  return (extensionId: string, hook: HookName, signal?: AbortSignal) => {
    // Read at each call: `/settings` can turn the Local Telemetry Trace on or off in a Session.
    if (context.disabled) return undefined;
    const done = Promise.withResolvers<void>();
    let outcome: "completed" | "blocked" | "timed_out" | "failed" | "cancelled" = "completed";
    let code: "invalid_result" | "exception" | "timeout" | undefined;
    let finish!: () => void;
    function abort() {
      outcome = "cancelled";
      code = undefined;
      finish();
    }
    void start(
      "coding_agent.extension.hook",
      {
        "coding_agent.extension.id": extensionId,
        "coding_agent.extension.hook": hook,
        "coding_agent.session.id": sessionId(),
      },
      (span) => {
        finish = () => {
          finish = () => {};
          signal?.removeEventListener("abort", abort);
          span.setAttributes({
            "coding_agent.extension.outcome": outcome,
            "coding_agent.error.type": code,
          });
          if (code)
            span.setStatus({ status: "error", error: { name: "ExtensionHookError", code } });
          done.resolve();
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        return done.promise;
      },
    );
    return {
      blocked() {
        outcome = "blocked";
      },
      invalid() {
        outcome = "failed";
        code = "invalid_result";
      },
      error(error: unknown) {
        if (ExtensionTimeoutError.is(error)) {
          code = "timeout";
          outcome = "timed_out";
        } else {
          outcome = "failed";
          code = "exception";
        }
      },
      [Symbol.dispose]() {
        finish();
      },
    };
  };
}
