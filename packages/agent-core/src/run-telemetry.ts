import type {
  SchemaTelemetrySpan,
  TelemetryAttributes,
  TelemetryContext,
  TelemetrySpan,
} from "@coding-agent/ai/telemetry";
import type { RunEvent } from "./events.ts";
import type { OpenRunConfig } from "./run.ts";
import type { AgentState, NormalizedToolCall } from "./state.ts";
import type { AGENT_CORE_TELEMETRY_SCHEMA } from "./telemetry-schema.ts";
import type { ToolMutation } from "./tool.ts";

type Catalog = typeof AGENT_CORE_TELEMETRY_SCHEMA.spans;

const errorNames = {
  "coding_agent.run": "AgentRunError",
  "coding_agent.turn": "ModelTurnError",
  "coding_agent.tool": "ToolCallError",
  "coding_agent.approval": "ApprovalError",
  "coding_agent.verification": "VerificationError",
  "coding_agent.compaction": "CompactionError",
} satisfies Record<keyof Catalog, string>;

// Commit is the common boundary for normal completion and forced shutdown. Keep the
// callback pending until that boundary, even if an underlying port never returns.
function open<K extends keyof Catalog>(
  parent: TelemetryContext,
  name: K,
  attributes: TelemetryAttributes<Catalog[K]["startAttributes"]>,
) {
  const done = Promise.withResolvers<void>();
  let active!: TelemetrySpan;
  void parent.startSpan({ name, attributes }, (span) => {
    active = span;
    return done.promise;
  });
  return {
    span: active as unknown as SchemaTelemetrySpan<Catalog[K]>,
    finish(
      fields: TelemetryAttributes<Catalog[K]["endAttributes"]>,
      failed = false,
      code?: string,
    ) {
      active.setAttributes(fields);
      if (failed) active.setStatus({ status: "error", error: { name: errorNames[name], code } });
      done.resolve();
    },
  };
}
type Scope<K extends keyof Catalog> = ReturnType<typeof open<K>>;
export function createRunTelemetry(
  context: TelemetryContext,
  config: OpenRunConfig,
  initial: AgentState,
) {
  const runId = { "coding_agent.run.id": initial.runId };
  const model = {
    "coding_agent.ai.provider": config.model.identity.provider,
    "coding_agent.ai.model": config.model.identity.id,
  };
  let run: Scope<"coding_agent.run">;
  let turn: Scope<"coding_agent.turn">;
  let tool: Scope<"coding_agent.tool"> | undefined;
  let approval: Scope<"coding_agent.approval">;
  let verification: Scope<"coding_agent.verification">;
  let compaction: Scope<"coding_agent.compaction">;
  let turnId = "",
    toolName = "",
    calls = 0,
    skipped = 0;
  let recovering = false;
  let preparedMutation: ToolMutation | undefined;
  function startTool(callId: string) {
    tool = open(turn.span, "coding_agent.tool", {
      ...runId,
      "coding_agent.turn.id": turnId,
      "coding_agent.tool.call_id": callId,
      "coding_agent.tool.name": toolName,
    });
    tool.span.setAttributes({ "coding_agent.tool.mutation": preparedMutation });
    return tool.span;
  }
  function observe(event: RunEvent, state: AgentState) {
    if (event.type === "run_started" || (!run && event.type === "cancellation_requested")) {
      run = open(context, "coding_agent.run", {
        ...runId,
        ...model,
        "coding_agent.run.approval_policy": config.approvalPolicy,
        "coding_agent.run.carried_messages": initial.carriedMessages,
      });
    }
    switch (event.type) {
      case "cancellation_requested":
        run.span.addEvent("cancellation.requested", {
          "coding_agent.run.phase": event.data.requestedFrom,
        });
        break;
      case "runtime_limit_reached": {
        const fields = { "coding_agent.limit.kind": event.data.kind };
        run.span.addEvent("limit.reached", fields);
        run.span.setAttributes(fields);
        break;
      }
      case "run_settled": {
        const { result } = event.data;
        const code = result.outcome === "failed" ? result.failure.code : undefined;
        run.finish(
          {
            "coding_agent.run.outcome": result.outcome,
            "coding_agent.run.model_turns": state.counters.modelTurns,
            "coding_agent.run.tool_calls": state.counters.toolCalls,
            "coding_agent.run.workspace_changed": result.workspaceChanged,
            "coding_agent.error.code": code,
          },
          !!code,
          code,
        );
        break;
      }
      case "model_turn_started":
        turnId = event.data.modelTurnId;
        turn = open(run.span, "coding_agent.turn", {
          ...runId,
          ...model,
          "coding_agent.turn.id": turnId,
          "coding_agent.turn.index": event.data.index,
          "coding_agent.turn.after_overflow_recovery": recovering,
        });
        recovering = false;
        calls = 0;
        skipped = 0;
        break;
      case "model_turn_completed":
        turn.finish(
          {
            "coding_agent.turn.outcome": event.data.outcome,
            "coding_agent.turn.tool_call_count": calls,
            "coding_agent.turn.skipped_tool_call_count": skipped,
            "coding_agent.turn.overflow_recovery_triggered": recovering,
            "coding_agent.error.code": event.data.failure?.code,
          },
          event.data.outcome === "failed",
          event.data.failure?.code,
        );
        break;
      case "tool_execution_started":
        if (!tool) startTool(event.data.toolCallId);
        break;
      case "approval_requested":
        approval = open(startTool(event.data.toolCallId), "coding_agent.approval", {
          "coding_agent.approval.id": event.data.approvalId,
          "coding_agent.tool.call_id": event.data.toolCallId,
          "coding_agent.tool.name": toolName,
          "coding_agent.approval.policy": event.data.policy,
        });
        break;
      case "approval_resolved":
        approval.finish({
          "coding_agent.approval.status": event.data.status,
          "coding_agent.approval.decided_by": event.data.decidedBy,
        });
        break;
      case "tool_call_completed": {
        const { outcome, result } = event.data;
        // A cancelled Approval already owns a live Tool span. Only untouched
        // queued calls are skipped for telemetry, even when no execution began.
        if (outcome === "skipped" && !tool) {
          skipped++;
          break;
        }
        if (!tool) startTool(event.data.toolCallId);
        calls++;
        tool?.finish(
          {
            "coding_agent.tool.outcome": outcome === "skipped" ? "cancelled" : outcome,
            "coding_agent.tool.is_error": result.isError,
            "coding_agent.tool.truncated": result.metadata?.truncated ?? false,
            "coding_agent.tool.error_code": result.error?.code,
          },
          outcome === "failed",
          result.error?.code,
        );
        tool = undefined;
        break;
      }
      case "verification_started":
        verification = open(run.span, "coding_agent.verification", {
          ...runId,
          "coding_agent.verification.id": event.data.verificationId,
          "coding_agent.verification.workspace_changed": state.workspaceChanged,
        });
        break;
      case "verification_completed":
        verification.finish(
          {
            "coding_agent.verification.outcome": event.data.outcome,
            "coding_agent.verification.evidence_count": event.data.evidence.length,
            "coding_agent.verification.has_system_failure": event.data.evidence.some(
              (e) => e.type === "command_system_failure",
            ),
          },
          event.data.outcome === "failed",
        );
        break;
      case "compaction_started":
        compaction = open(run.span, "coding_agent.compaction", {
          ...runId,
          "coding_agent.compaction.id": event.data.compactionId,
          "coding_agent.compaction.reason": event.data.reason,
        });
        compaction.span.setAttributes({
          "coding_agent.compaction.messages_before": state.transcript.length,
        });
        break;
      case "compaction_completed":
        compaction.finish(
          {
            "coding_agent.compaction.outcome": event.data.outcome,
            "coding_agent.compaction.cut_point":
              event.data.outcome === "completed" ? event.data.cutPoint : undefined,
            "coding_agent.compaction.messages_after": state.transcript.length,
          },
          event.data.outcome === "failed",
        );
        break;
    }
  }
  return {
    observe,
    turn: () => turn.span,
    compaction: () => compaction.span,
    recovering() {
      recovering = true;
    },
    prepareTool(call: NormalizedToolCall, names: readonly string[], mutation?: ToolMutation) {
      toolName = names.includes(call.name) ? call.name : "unknown";
      preparedMutation = mutation;
    },
  };
}
