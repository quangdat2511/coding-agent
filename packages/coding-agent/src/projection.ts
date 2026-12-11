import type {
  AgentResult,
  RunEvent,
  ToolResult,
  VerificationEvidence,
} from "@coding-agent/agent-core";
import type { AssistantMessage, UserMessage } from "@coding-agent/ai";
import type { TuiModel } from "@coding-agent/tui";
import { messageOf } from "./diagnostics.ts";
import { styledLineOf } from "./extension-ui.ts";
import type { ExtensionStyledLine } from "./extensions/public.ts";
import type { ExtensionToolRenderers } from "./extensions/tools.ts";
import type {
  CacheWarmUsageEntry,
  SessionExtensionMessage,
  SessionInterruptedRun,
  SessionLogEntry,
  SessionNotice,
  SessionReasoning,
} from "./session-log.ts";
import { accumulateTurnCost } from "./turn-cost.ts";

// The projection of a Session log entry onto TuiModel's Session view (ADR 0004 §6 and §10). It is
// pure: it performs no I/O and never mutates the previous model. It returns the previous model when
// an entry changes neither the view nor the projection state. Coalescing state for cache-warm
// notices lives in the explicit `state` holder owned by the caller (the TUI adapter), not on the
// model, so `TuiModel` stays the shape the TUI package owns. Only changed entries are replaced, so
// the TUI keeps the layout of every other entry. It draws only the Session view and the pending
// Approval: the TUI adapter maps the Session Controller's state onto `session` and `run`.

type SessionViewEntry = TuiModel["sessionView"][number];
type EntryKind = SessionViewEntry["kind"];
type Entry<Kind extends EntryKind> = Extract<SessionViewEntry, { kind: Kind }>;
type ToolResultView = NonNullable<Entry<"tool_call">["result"]>;
type ToolResultDetails = NonNullable<ToolResultView["details"]>;
type EditDiffDetails = Extract<ToolResultDetails, { kind: "edit_diff" }>;
type EditDiffRow = EditDiffDetails["rows"][number];
type ExtensionLinesDetails = Extract<ToolResultDetails, { kind: "extension_lines" }>;
type ToolCallOutcome = Extract<RunEvent, { type: "tool_call_completed" }>["data"]["outcome"];

// The longest Tool Call summary, in characters. A summary is one line under the TUI's width.
const SUMMARY_LENGTH = 120;

// Own-tool `renderResult` output cap (ADR 0011 §5.3): at most 200 lines followed by one `meta`
// truncation line when overflowed.
export const MAX_RENDER_RESULT_LINES = 200;

export interface ProjectionDiagnostic {
  readonly extensionId: string;
  readonly toolName: string;
  readonly message: string;
}

export interface ProjectionOptions {
  readonly renderersOf?: (toolName: string) => ExtensionToolRenderers | undefined;
  readonly onDiagnostic?: (diagnostic: ProjectionDiagnostic) => void;
  readonly redact?: (text: string) => string;
  // Read at projection time (not captured once) so live setting changes apply to the current TUI.
  readonly cacheWarmingNotices?: () => boolean;
}

// Coalescing state for cache-warm transcript notices (ADR 0012 §8). Kept by the caller, not on
// TuiModel, so the TUI package stays unaware of Cache Warming. The unrounded total is preserved so
// the displayed amount is rounded once over the whole streak. The streak ends when a non-usage entry
// is projected. A session_notice is not saved, so a notice between two warm records makes live show
// two rows while Resume (which never saw the notice) coalesces them; this is intentional and locked
// by tests.
export interface CacheWarmNoticeState {
  readonly note: CacheWarmUsageEntry["note"];
  readonly cost: number | undefined;
  readonly notice: Entry<"notice">;
  // Monotonic counter used only to mint a stable unique id for the next new streak.
  readonly nextSeq: number;
}

// The argument that names what a known tool acts on. Other tools show all their arguments.
const SUMMARY_ARGUMENT: Readonly<Record<string, string>> = {
  read: "path",
  write: "path",
  edit: "path",
  bash: "command",
  grep: "pattern",
  find: "pattern",
  ls: "path",
};

export interface ProjectionResult {
  readonly model: TuiModel;
  readonly cacheWarmNotice?: CacheWarmNoticeState;
}

function result(model: TuiModel, cacheWarmNotice?: CacheWarmNoticeState): ProjectionResult {
  return cacheWarmNotice === undefined ? { model } : { model, cacheWarmNotice };
}

// 3–6 decimal places (ADR 0012 §8): round to 6 decimals, then trim trailing zeros but keep >=3.
function formatCacheWarmCost(cost: number): string {
  return cost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1");
}

export function projectSessionLogEntry(
  entry: SessionLogEntry,
  model: TuiModel,
  options?: ProjectionOptions,
  state?: { readonly cacheWarmNotice?: CacheWarmNoticeState },
): ProjectionResult {
  if (entry.type === "usage") {
    if (options?.cacheWarmingNotices?.() === true) {
      return projectCacheWarmNotice(entry, model, state?.cacheWarmNotice);
    }
    // Keep id counter stable across an off period so ids never collide in the same view.
    return state?.cacheWarmNotice === undefined
      ? result(model)
      : { model, cacheWarmNotice: state.cacheWarmNotice };
  }

  // Any non-usage entry ends the coalescing streak (including session_notice: not saved, so ending
  // it here keeps live and resumed projections aligned for the same saved log).
  switch (entry.type) {
    case "session_notice":
      return result(projectNotice(entry, model));
    case "reasoning":
      return result(projectReasoning(entry, model));
    case "interrupted":
      return result(projectInterruptedRun(entry, model));
    case "extension_message":
      return result(projectExtensionMessage(entry, model));
    default:
      return result(projectRunEvent(entry, model, options));
  }
}

function projectCacheWarmNotice(
  entry: CacheWarmUsageEntry,
  prev: TuiModel,
  streak: CacheWarmNoticeState | undefined,
): ProjectionResult {
  const matchingStreak =
    streak !== undefined && streak.note === entry.note && streak.notice === prev.sessionView.at(-1)
      ? streak
      : undefined;
  const cost = accumulateTurnCost(
    matchingStreak === undefined ? 0 : matchingStreak.cost,
    entry.usage,
  );
  const label = entry.note === undefined ? "Cache warmed" : `Cache warmed (${entry.note})`;
  const amount = cost === undefined ? "cost unknown" : `$${formatCacheWarmCost(cost)}`;
  const nextSeq = streak?.nextSeq ?? 0;
  const notice: Entry<"notice"> = {
    kind: "notice",
    // Stable across coalescing: reuse the streak's id, otherwise mint a fresh one.
    id: matchingStreak?.notice.id ?? `coding-agent/cache-warm-${nextSeq}`,
    text: `${label}: ${amount}`,
    tone: "meta",
  };

  const model: TuiModel = {
    ...prev,
    sessionView:
      matchingStreak === undefined
        ? [...prev.sessionView, notice]
        : [...prev.sessionView.slice(0, -1), notice],
  };
  return {
    model,
    cacheWarmNotice: {
      note: entry.note,
      cost,
      notice,
      nextSeq: matchingStreak === undefined ? nextSeq + 1 : nextSeq,
    },
  };
}

function projectNotice(notice: SessionNotice, prev: TuiModel): TuiModel {
  return append(prev, {
    kind: "notice",
    id: notice.id,
    text: notice.text,
    ...(notice.tone === undefined ? {} : { tone: notice.tone }),
  });
}

function projectExtensionMessage(message: SessionExtensionMessage, prev: TuiModel): TuiModel {
  if (!message.display) return prev;
  return append(prev, {
    kind: "extension_message",
    id: message.id,
    extensionId: message.extension,
    text: message.content,
  });
}

function projectReasoning(stored: SessionReasoning, prev: TuiModel): TuiModel {
  const id = entryId(stored, "message", stored.assistantMessageId);
  return replace(prev, "assistant", id, (entry) => ({ ...entry, reasoning: stored.text }));
}

function projectInterruptedRun(interrupted: SessionInterruptedRun, prev: TuiModel): TuiModel {
  const results = new Map(
    interrupted.toolResults.map(({ toolCallId, message }) => [
      entryId(interrupted, "tool_call", toolCallId),
      closingResultOf(message),
    ]),
  );
  const sessionView = prev.sessionView.map((entry) =>
    entry.id.startsWith(`${interrupted.runId}/`)
      ? cutOffEntry(entry, results.get(entry.id))
      : entry,
  );
  return append(
    { ...withoutPendingApproval(prev), sessionView },
    {
      kind: "outcome",
      id: entryId(interrupted, "outcome"),
      status: "interrupted",
      workspaceChanged: interrupted.workspaceChanged,
      partialChangesPossible: true,
    },
  );
}

function cutOffEntry(
  entry: SessionViewEntry,
  result: ToolResultView | undefined,
): SessionViewEntry {
  switch (entry.kind) {
    case "assistant":
      return entry.status === "streaming" ? { ...entry, status: "cancelled" } : entry;
    case "tool_call": {
      const open = !hasStarted(entry) || entry.status === "executing";
      if (!open) return entry;
      return { ...entry, status: "cancelled", ...(result === undefined ? {} : { result }) };
    }
    case "verification":
      return entry.status === "running" ? { ...entry, status: "cancelled" } : entry;
    default:
      return entry;
  }
}

function closingResultOf({ content }: UserMessage): ToolResultView | undefined {
  if (typeof content === "string") return undefined;
  const block = content.find(({ type }) => type === "tool_result");
  return block?.type === "tool_result"
    ? { content: block.content, isError: block.isError }
    : undefined;
}

function projectRunEvent(event: RunEvent, prev: TuiModel, options?: ProjectionOptions): TuiModel {
  switch (event.type) {
    case "run_started":
      // A TUI runs one Agent Run after another, so the Session view keeps earlier Agent Runs.
      return append(withoutPendingApproval(prev), {
        kind: "user",
        id: entryId(event, "task"),
        text: event.data.task.objective,
      });

    case "steer_taken":
      return append(prev, {
        kind: "user",
        id: entryId(event, "steer", event.data.steerId),
        text: textOf(event.data.message),
      });

    case "model_turn_started":
    case "model_turn_completed":
    case "candidate_completion_detected":
    case "verification_progress":
    case "compaction_started":
    case "compaction_completed":
      // A failed Model Turn shows on its Assistant Message and in the settled outcome. The MVP
      // emits no verification_progress, and the Session view has no compaction row yet.
      return prev;

    case "assistant_message_started":
      return append(prev, {
        kind: "assistant",
        id: entryId(event, "message", event.data.messageId),
        text: "",
        status: "streaming",
      });

    case "assistant_content_delta": {
      const { kind, delta } = event.data;
      return replace(
        prev,
        "assistant",
        entryId(event, "message", event.data.messageId),
        (entry) => {
          if (entry.status !== "streaming" || delta === "") return entry;
          return kind === "reasoning"
            ? { ...entry, reasoning: (entry.reasoning ?? "") + delta }
            : { ...entry, text: entry.text + delta };
        },
      );
    }

    case "assistant_message_completed": {
      const { outcome, message } = event.data;
      return replace(
        prev,
        "assistant",
        entryId(event, "message", event.data.messageId),
        (entry) => {
          // The completed message is authoritative. A message cut off before any text keeps what
          // streamed. Reasoning is not part of the message, so it keeps what streamed too.
          const text = textOf(message);
          return { ...entry, text: text === "" ? entry.text : text, status: outcome };
        },
      );
    }

    case "tool_call_queued": {
      const { toolCall } = event.data;
      return append(prev, {
        kind: "tool_call",
        id: entryId(event, "tool_call", toolCall.id),
        toolName: toolCall.name,
        summary: renderToolCallSummary(toolCall.name, toolCall.arguments, options),
        status: "queued",
      });
    }

    case "approval_requested": {
      // Under auto-approve the Approval resolves in the next event and nobody is asked, so no
      // overlay opens.
      if (event.data.policy === "auto-approve") return prev;
      const id = entryId(event, "tool_call", event.data.toolCallId);
      const call = findEntry(prev, "tool_call", id);
      const next = replace(prev, "tool_call", id, (entry) =>
        hasStarted(entry) ? entry : { ...entry, status: "awaiting_approval" },
      );
      return {
        ...next,
        // approvalId stays the Agent Run's own, because the TUI sends it back in run.resolveApproval.
        pendingApproval: {
          approvalId: event.data.approvalId,
          toolName: call?.toolName ?? "tool",
          summary: event.data.summary,
        },
      };
    }

    case "approval_resolved": {
      const { approvalId, status } = event.data;
      const closed =
        prev.pendingApproval?.approvalId === approvalId ? withoutPendingApproval(prev) : prev;
      if (status !== "allowed" && status !== "auto_approved") {
        // A denied or cancelled call completes in the next event, which carries its Tool Result.
        return closed;
      }
      return replace(
        closed,
        "tool_call",
        entryId(event, "tool_call", event.data.toolCallId),
        (entry) => (entry.status === "awaiting_approval" ? { ...entry, status: "queued" } : entry),
      );
    }

    case "tool_execution_started":
      return replace(
        prev,
        "tool_call",
        entryId(event, "tool_call", event.data.toolCallId),
        (entry) => (hasStarted(entry) ? entry : { ...entry, status: "executing" }),
      );

    case "tool_execution_progress": {
      const { output } = event.data.update;
      return replace(
        prev,
        "tool_call",
        entryId(event, "tool_call", event.data.toolCallId),
        (entry) =>
          entry.status !== "executing" || entry.progress === output
            ? entry
            : { ...entry, progress: output },
      );
    }

    case "tool_call_completed": {
      const { data } = event;
      return replace(prev, "tool_call", entryId(event, "tool_call", data.toolCallId), (entry) => {
        const { progress: _cleared, ...call } = entry;
        const result = toolResultOf(data.result, data.outcome, options);
        return data.outcome === "skipped"
          ? { ...call, status: "skipped", skipReason: data.reason, result }
          : { ...call, status: data.outcome, result };
      });
    }

    case "verification_started":
      return append(prev, {
        kind: "verification",
        id: entryId(event, "verification", event.data.verificationId),
        status: "running",
      });

    case "verification_completed": {
      const { outcome, evidence } = event.data;
      const id = entryId(event, "verification", event.data.verificationId);
      return replace(prev, "verification", id, (entry) => {
        const lines = evidence.map(describeEvidence);
        return lines.length === 0
          ? { ...entry, status: outcome }
          : { ...entry, status: outcome, evidence: lines };
      });
    }

    case "cancellation_requested": {
      const { reason } = event.data;
      return append(prev, {
        kind: "notice",
        id: entryId(event, "notice", String(event.sequence)),
        text: reason === undefined ? "cancellation requested" : `cancellation requested: ${reason}`,
      });
    }

    case "runtime_limit_reached": {
      const { kind, limit, observed } = event.data;
      return append(prev, {
        kind: "notice",
        id: entryId(event, "notice", String(event.sequence)),
        text: `limit reached: ${kind} (observed ${observed}, limit ${limit})`,
      });
    }

    case "run_settled":
      return append(
        withoutPendingApproval(prev),
        outcomeOf(entryId(event, "outcome"), event.data.result),
      );

    default: {
      const unhandled: never = event;
      throw new Error(`Unhandled Run Event: ${JSON.stringify(unhandled)}`);
    }
  }
}

// Entry ids carry the run id, because the Session view spans every Agent Run the TUI has shown and
// Agent Core IDs are unique only within one Agent Run.
function entryId({ runId }: { readonly runId: string }, kind: string, id?: string): string {
  return id === undefined ? `${runId}/${kind}` : `${runId}/${kind}/${id}`;
}

function append(model: TuiModel, entry: SessionViewEntry): TuiModel {
  return { ...model, sessionView: [...model.sessionView, entry] };
}

function findEntry<Kind extends EntryKind>(
  model: TuiModel,
  kind: Kind,
  id: string,
): Entry<Kind> | undefined {
  const entry = model.sessionView.findLast((candidate) => candidate.id === id);
  return entry?.kind === kind ? (entry as Entry<Kind>) : undefined;
}

// Replaces the entry with this id and kind by what change returns. The model stays prev when the
// entry is missing or change returns it unchanged.
function replace<Kind extends EntryKind>(
  model: TuiModel,
  kind: Kind,
  id: string,
  change: (entry: Entry<Kind>) => Entry<Kind>,
): TuiModel {
  const index = model.sessionView.findLastIndex((candidate) => candidate.id === id);
  const entry = model.sessionView[index];
  if (entry?.kind !== kind) return model;
  const next = change(entry as Entry<Kind>);
  return next === entry ? model : { ...model, sessionView: model.sessionView.with(index, next) };
}

function withoutPendingApproval(model: TuiModel): TuiModel {
  if (model.pendingApproval === undefined) return model;
  const { pendingApproval: _closed, ...rest } = model;
  return rest;
}

// A call that has started executing or has completed. No later event moves it back.
function hasStarted(entry: Entry<"tool_call">): boolean {
  return entry.status !== "queued" && entry.status !== "awaiting_approval";
}

function textOf({ content }: AssistantMessage | UserMessage): string {
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function toolResultOf(
  result: ToolResult,
  outcome: ToolCallOutcome,
  options?: ProjectionOptions,
): ToolResultView {
  // Built-in `edit` diff rendering stays unchanged (ADR 0011 §5.3).
  let details: ToolResultDetails | null =
    outcome === "succeeded" && result.toolName === "edit" ? editDiffOf(result) : null;
  if (details === null) {
    details = extensionResultOf(result, options);
  }
  return {
    content: result.content,
    isError: result.isError,
    ...(result.error === undefined ? {} : { errorCode: result.error.code }),
    ...(result.metadata?.truncated ? { truncated: true } : {}),
    ...(details === null ? {} : { details }),
  };
}

function renderToolCallSummary(
  toolName: string,
  args: string,
  options?: ProjectionOptions,
): string {
  const callRenderer = options?.renderersOf?.(toolName)?.renderCall;
  if (callRenderer === undefined) {
    return summarizeArguments(toolName, args);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return summarizeArguments(toolName, args);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return summarizeArguments(toolName, args);
  }
  const redact = options?.redact ?? ((text: string) => text);
  let rendered: unknown;
  try {
    rendered = callRenderer.render(parsed);
  } catch (error) {
    options?.onDiagnostic?.({
      extensionId: callRenderer.extensionId,
      toolName,
      message: redact(`renderCall failed: ${messageOf(error)}`),
    });
    return summarizeArguments(toolName, args);
  }
  if (typeof rendered !== "string" || rendered.trim() === "") {
    options?.onDiagnostic?.({
      extensionId: callRenderer.extensionId,
      toolName,
      message: "renderCall returned a malformed value (expected non-empty string)",
    });
    return summarizeArguments(toolName, args);
  }
  return oneLine(redact(rendered));
}

function extensionResultOf(
  result: ToolResult,
  options?: ProjectionOptions,
): ExtensionLinesDetails | null {
  const resultRenderer = options?.renderersOf?.(result.toolName)?.renderResult;
  if (resultRenderer === undefined) return null;
  const redact = options?.redact ?? ((text: string) => text);
  let raw: unknown;
  try {
    raw = resultRenderer.render(result.details, { isError: result.isError });
  } catch (error) {
    options?.onDiagnostic?.({
      extensionId: resultRenderer.extensionId,
      toolName: result.toolName,
      message: redact(`renderResult failed: ${messageOf(error)}`),
    });
    return null;
  }
  if (!Array.isArray(raw)) {
    options?.onDiagnostic?.({
      extensionId: resultRenderer.extensionId,
      toolName: result.toolName,
      message: "renderResult returned a malformed value (expected array of styled lines)",
    });
    return null;
  }
  const validated: ExtensionStyledLine[] = [];
  for (const candidate of raw as unknown[]) {
    const line = styledLineOf(candidate);
    if (line === undefined) {
      options?.onDiagnostic?.({
        extensionId: resultRenderer.extensionId,
        toolName: result.toolName,
        message: "renderResult returned a malformed styled line",
      });
      return null;
    }
    validated.push(
      Object.freeze(
        line.map((span) =>
          Object.freeze(
            span.tone === undefined
              ? { text: redact(span.text) }
              : { text: redact(span.text), tone: span.tone },
          ),
        ),
      ),
    );
  }
  const truncated = validated.length > MAX_RENDER_RESULT_LINES;
  const lines: ExtensionStyledLine[] = truncated
    ? [
        ...validated.slice(0, MAX_RENDER_RESULT_LINES),
        Object.freeze([
          Object.freeze({
            text: `… ${validated.length - MAX_RENDER_RESULT_LINES} more lines`,
            tone: "meta" as const,
          }),
        ]),
      ]
    : validated;
  return Object.freeze({ kind: "extension_lines", lines: Object.freeze(lines) });
}

// The edit_diff display variant of a successful edit's details.diff, or null when the diff is
// absent, empty, malformed or unrecognized, so the TUI shows result.content alone. One bad row
// rejects the whole diff, because a diff with a missing row would show wrong line numbers. The rows
// are copied and frozen, so the entry shares nothing mutable with the Run Event.
function editDiffOf(result: ToolResult): ToolResultDetails | null {
  const diff: unknown = result.details?.diff;
  if (!Array.isArray(diff) || diff.length === 0) return null;
  const rows: EditDiffRow[] = [];
  for (const candidate of diff) {
    const row = editDiffRowOf(candidate);
    if (row === null) return null;
    rows.push(row);
  }
  return Object.freeze({ kind: "edit_diff", rows: Object.freeze(rows) });
}

function editDiffRowOf(candidate: unknown): EditDiffRow | null {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
  const row = candidate as Record<string, unknown>;
  switch (row.kind) {
    case "gap":
    case "truncated":
      // These rows carry only their kind.
      return Object.keys(row).length === 1 ? Object.freeze({ kind: row.kind }) : null;
    case "addition":
    case "removal":
    case "context": {
      const { lineNumber, text, clipped } = row;
      if (typeof lineNumber !== "number" || !Number.isSafeInteger(lineNumber) || lineNumber < 1) {
        return null;
      }
      if (typeof text !== "string") return null;
      if (clipped !== undefined && clipped !== true) return null;
      return Object.freeze({
        kind: row.kind,
        lineNumber,
        text,
        ...(clipped === true ? { clipped } : {}),
      });
    }
    default:
      return null;
  }
}

function describeEvidence(evidence: VerificationEvidence): string {
  switch (evidence.type) {
    case "command_execution":
      return `${evidence.command} exited ${evidence.exitCode}`;
    case "command_system_failure":
      return evidence.failureKind === "timed_out"
        ? `${evidence.command} timed out`
        : `${evidence.command} failed to launch: ${evidence.message}`;
    case "no_command_configured":
      return "no verification command configured";
    default: {
      const unhandled: never = evidence;
      throw new Error(`Unhandled Verification Evidence: ${JSON.stringify(unhandled)}`);
    }
  }
}

function outcomeOf(id: string, result: AgentResult): Entry<"outcome"> {
  const { workspaceChanged, partialChangesPossible } = result;
  return result.outcome === "failed"
    ? {
        kind: "outcome",
        id,
        status: "failed",
        failure: { code: result.failure.code, message: result.failure.message },
        workspaceChanged,
        partialChangesPossible,
      }
    : { kind: "outcome", id, status: result.outcome, workspaceChanged, partialChangesPossible };
}

// One line naming what a Tool Call acts on: the path or command of a known tool, otherwise every
// argument. Arguments that are not a JSON object, as a model may send, show as they came.
function summarizeArguments(toolName: string, args: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return oneLine(args);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return oneLine(args);
  }
  const entries = Object.entries(parsed);
  const key = SUMMARY_ARGUMENT[toolName];
  const named = entries.find(([name]) => name === key)?.[1];
  if (typeof named === "string") return oneLine(named);
  return oneLine(
    entries
      .map(
        ([name, value]) => `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`,
      )
      .join(" "),
  );
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);
  return characters.length <= SUMMARY_LENGTH
    ? line
    : `${characters.slice(0, SUMMARY_LENGTH - 1).join("")}…`;
}
