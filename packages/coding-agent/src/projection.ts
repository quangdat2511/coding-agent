import type {
  AgentResult,
  CompactionCompletedEvent,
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
  SessionCompaction,
  SessionExtensionMessage,
  SessionInterruptedRun,
  SessionLogEntry,
  SessionNotice,
  SessionReasoning,
  SessionSubmissionNotStarted,
} from "./session-log.ts";
import { appendReasoning } from "./streamed-reasoning.ts";
import { accumulateTurnCost, calculateTurnCost } from "./turn-cost.ts";

// Project a Session log entry onto the Session view and pending Approval (ADR 0004 §6 and §10).
// Projection never mutates the previous model. It returns that model unchanged when the view and
// Approval stay the same. Only changed entries are replaced so the TUI keeps the rest of its
// layout. The TUI adapter maps the Session Controller's state onto `session` and `run`.

type SessionViewEntry = TuiModel["sessionView"][number];
type EntryKind = SessionViewEntry["kind"];
type Entry<Kind extends EntryKind> = Extract<SessionViewEntry, { kind: Kind }>;
type ToolResultView = NonNullable<Entry<"tool_call">["result"]>;
type ToolResultDetails = NonNullable<ToolResultView["details"]>;
type EditDiffDetails = Extract<ToolResultDetails, { kind: "edit_diff" }>;
type EditDiffRow = EditDiffDetails["rows"][number];
type ExtensionLinesDetails = Extract<ToolResultDetails, { kind: "extension_lines" }>;
type ToolCallOutcome = Extract<RunEvent, { type: "tool_call_completed" }>["data"]["outcome"];
type CompactionView = Entry<"compaction">;
type CompactionOutcomeView = Omit<CompactionView, "kind" | "id" | "reason">;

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
}

export interface TuiProjectionOptions extends ProjectionOptions {
  // Read at projection time so live changes apply to the current TUI.
  readonly cacheWarmingNotices?: () => boolean;
}

// The TUI adapter holds the unrounded cost and rounds once per streak (ADR 0012 §8).
// A Session Notice ends the streak live. Resume coalesces across it because the log omits it.
interface CacheWarmNoticeStreak {
  readonly note: CacheWarmUsageEntry["note"];
  readonly cost: number | undefined;
  readonly notice: Entry<"notice">;
}

export interface TuiProjectionState {
  readonly streak?: CacheWarmNoticeStreak;
  readonly nextSeq: number;
  // Set when an `extension_message` with `triggerTurn: true` precedes its paired `run_started`
  // or `steer_taken` so `Session view` neither duplicates it nor leaks `display: false`.
  readonly suppressNextTurnContent?: string;
}

// The argument that names what a known tool acts on. Other tools show all their arguments.
const SUMMARY_ARGUMENT: Readonly<Record<string, string>> = {
  read: "path",
  write: "path",
  edit: "path",
  bash: "command",
  powershell: "command",
  grep: "pattern",
  find: "pattern",
  ls: "path",
};

interface ProjectionResult {
  readonly model: TuiModel;
  readonly cacheWarmNotice?: TuiProjectionState;
}

// 3–6 decimal places (ADR 0012 §8): round to 6 decimals, then trim trailing zeros but keep >=3.
function formatCacheWarmCost(cost: number): string {
  return cost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1");
}

export function projectSessionLogEntry(
  entry: SessionLogEntry,
  prev: TuiModel,
  options?: ProjectionOptions,
): TuiModel {
  switch (entry.type) {
    case "session_notice":
      return projectNotice(entry, prev);
    case "reasoning":
      return projectReasoning(entry, prev);
    case "interrupted":
      return projectInterruptedRun(entry, prev);
    case "extension_message":
      return projectExtensionMessage(entry, prev);
    case "compaction":
      return projectManualCompaction(entry, prev);
    case "submission_not_started":
      return projectNotStartedTask(entry, prev);
    case "usage":
    case "routing_call":
      return prev;
    default:
      return projectRunEvent(entry, prev, options);
  }
}

export function projectTuiSessionLogEntry(
  entry: SessionLogEntry,
  model: TuiModel,
  options?: TuiProjectionOptions,
  cacheWarmNotice?: TuiProjectionState,
): ProjectionResult {
  if (entry.type === "usage" && options?.cacheWarmingNotices?.() === true) {
    return projectCacheWarmNotice(entry, model, cacheWarmNotice);
  }

  // End the streak and preserve the next ID when a notice was skipped or an entry intervened.
  const endedStreak = cacheWarmNotice && { nextSeq: cacheWarmNotice.nextSeq };
  if (entry.type === "extension_message" && entry.triggerTurn === true) {
    return {
      model: projectSessionLogEntry(entry, model, options),
      cacheWarmNotice: {
        nextSeq: cacheWarmNotice?.nextSeq ?? 0,
        suppressNextTurnContent: entry.content,
      },
    };
  }
  if (
    cacheWarmNotice?.suppressNextTurnContent !== undefined &&
    ((entry.type === "run_started" &&
      entry.data.task.objective === cacheWarmNotice.suppressNextTurnContent) ||
      (entry.type === "steer_taken" &&
        textOf(entry.data.message) === cacheWarmNotice.suppressNextTurnContent))
  ) {
    return {
      model: entry.type === "run_started" ? withoutPendingApproval(model) : model,
      cacheWarmNotice: endedStreak,
    };
  }
  return { model: projectSessionLogEntry(entry, model, options), cacheWarmNotice: endedStreak };
}

const SHOWN_ENTRY = {
  session_notice: "A Session notice",
  reasoning: "Stored reasoning",
  interrupted: "An interrupted Agent Run",
  extension_message: "An Extension Message",
  routing_call: "A routing call",
  usage: "Usage entry",
  compaction: "A compaction",
  submission_not_started: "A Coding Task that did not start",
} as const;

export interface SessionViewProjector {
  project(entry: SessionLogEntry, prev: TuiModel): TuiModel;
  // Draws a whole log again, onto a model with nothing in its Session view.
  redraw(log: readonly SessionLogEntry[], empty: TuiModel): TuiModel;
}

export function createSessionViewProjector(
  options: TuiProjectionOptions = {},
): SessionViewProjector {
  let cacheWarmNotice: TuiProjectionState | undefined;
  let failures = 0;

  function project(entry: SessionLogEntry, prev: TuiModel): TuiModel {
    try {
      const projected = projectTuiSessionLogEntry(entry, prev, options, cacheWarmNotice);
      cacheWarmNotice = projected.cacheWarmNotice;
      return projected.model;
    } catch (error) {
      const shown =
        "sequence" in entry ? `Event ${entry.sequence} (${entry.type})` : SHOWN_ENTRY[entry.type];
      return append(prev, {
        kind: "notice",
        id: `coding-agent/display-${++failures}`,
        text: `${shown} could not be shown: ${messageOf(error)}`,
      });
    }
  }

  return {
    project,
    redraw(log, empty) {
      cacheWarmNotice = undefined;
      return log.reduce((drawn, entry) => project(entry, drawn), empty);
    },
  };
}

function projectCacheWarmNotice(
  entry: CacheWarmUsageEntry,
  prev: TuiModel,
  state: TuiProjectionState | undefined,
): ProjectionResult {
  const streak = state?.streak;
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
  const nextSeq = state?.nextSeq ?? 0;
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
      streak: { note: entry.note, cost, notice },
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

// A Coding Task that opened no Agent Run is shown once, with why, and never sent again (ADR 0009
// §4.2). A `run_started` that carries its submission shows the task as it always did.
function projectNotStartedTask(task: SessionSubmissionNotStarted, prev: TuiModel): TuiModel {
  const why = task.reason ?? "Coding Agent stopped first";
  return append(
    append(prev, { kind: "user", id: `submission/${task.submissionId}`, text: task.text }),
    {
      kind: "notice",
      id: `submission/${task.submissionId}/notice`,
      text: `This Coding Task did not start: ${why}. Resume does not send it again.`,
    },
  );
}

function projectManualCompaction(compaction: SessionCompaction, prev: TuiModel): TuiModel {
  return append(prev, {
    kind: "compaction",
    id: compaction.compactionId,
    reason: "manual",
    ...compactionOutcomeOf(compaction),
  });
}

function compactionOutcomeOf(data: CompactionCompletedEvent["data"]): CompactionOutcomeView {
  if (data.outcome === "pruned") {
    // A prune has no usage, so no cost, and no notes (ADR 0013 §18.11).
    return { status: "pruned", ...prunedDetailsOf(data.details) };
  }
  const turn = data.usage === undefined ? undefined : calculateTurnCost(data.usage);
  const cost = turn?.known === true ? { costUsd: turn.costUsd } : {};
  switch (data.outcome) {
    case "completed":
      return { status: "completed", ...compactionDetailsOf(data.details), ...cost };
    case "failed":
      return { status: "failed", failure: { message: data.failure.message }, ...cost };
    case "cancelled":
      return { status: "cancelled", ...cost };
    default: {
      const unhandled: never = data;
      throw new Error(`Unhandled compaction outcome: ${JSON.stringify(unhandled)}`);
    }
  }
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

// The fields of ADR 0013 §18.8's `details` of a prune that have the right type.
function prunedDetailsOf(
  details: Readonly<Record<string, unknown>> | undefined,
): Pick<
  CompactionView,
  "contextTokensBefore" | "contextTokensAfter" | "prunedFailed" | "prunedLong"
> {
  if (details === undefined) return {};
  const { prunedFailed, prunedLong, contextTokensBefore, contextTokensAfter } = details;
  return {
    ...(isCount(contextTokensBefore) ? { contextTokensBefore } : {}),
    ...(isCount(contextTokensAfter) ? { contextTokensAfter } : {}),
    ...(isCount(prunedFailed) ? { prunedFailed } : {}),
    ...(isCount(prunedLong) ? { prunedLong } : {}),
  };
}

// The fields of ADR 0013 §10's `details` that have the right type. An Extension can return
// `details` of another shape, so each field is read on its own.
function compactionDetailsOf(
  details: Readonly<Record<string, unknown>> | undefined,
): Pick<
  CompactionView,
  "contextTokensBefore" | "contextTokensAfter" | "notes" | "readFiles" | "modifiedFiles"
> {
  if (details === undefined) return {};
  const { notes, readFiles, modifiedFiles, contextTokensBefore, contextTokensAfter } = details;
  const isPaths = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((path) => typeof path === "string");
  return {
    ...(isCount(contextTokensBefore) ? { contextTokensBefore } : {}),
    ...(isCount(contextTokensAfter) ? { contextTokensAfter } : {}),
    ...(typeof notes === "string" ? { notes } : {}),
    ...(isPaths(readFiles) ? { readFiles: Object.freeze([...readFiles]) } : {}),
    ...(isPaths(modifiedFiles) ? { modifiedFiles: Object.freeze([...modifiedFiles]) } : {}),
  };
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
    case "compaction":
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
      // A failed Model Turn shows on its Assistant Message and in the settled outcome. The MVP
      // emits no verification_progress.
      return prev;

    case "compaction_started":
      return append(prev, {
        kind: "compaction",
        id: entryId(event, "compaction", event.data.compactionId),
        reason: event.data.reason,
        status: "running",
      });

    case "compaction_completed":
      return replace(
        prev,
        "compaction",
        entryId(event, "compaction", event.data.compactionId),
        (entry) => ({
          kind: entry.kind,
          id: entry.id,
          reason: entry.reason,
          ...compactionOutcomeOf(event.data),
        }),
      );

    case "assistant_message_started":
      return append(prev, {
        kind: "assistant",
        id: entryId(event, "message", event.data.messageId),
        text: "",
        status: "streaming",
      });

    case "assistant_content_delta": {
      const { blockIndex, kind, delta } = event.data;
      const redact = options?.redact;
      return replace(
        prev,
        "assistant",
        entryId(event, "message", event.data.messageId),
        (entry) => {
          if (entry.status !== "streaming" || delta === "") return entry;
          if (kind === "reasoning") {
            const reasoning = appendReasoning(
              entry.reasoning,
              delta,
              entry.reasoningBlockIndex === blockIndex,
            );
            return {
              ...entry,
              reasoning: redact ? redact(reasoning) : reasoning,
              reasoningBlockIndex: blockIndex,
            };
          }
          const text = entry.text + delta;
          return { ...entry, text: redact ? redact(text) : text };
        },
      );
    }

    case "assistant_message_completed": {
      const { outcome, message } = event.data;
      const redact = options?.redact;
      return replace(
        prev,
        "assistant",
        entryId(event, "message", event.data.messageId),
        ({ reasoningBlockIndex: _, ...entry }) => {
          // The completed message is authoritative. A message cut off before any text keeps what
          // streamed. Only text from the completed message is displayed.
          const text = textOf(message);
          const nextText = text === "" ? entry.text : text;
          return { ...entry, text: redact ? redact(nextText) : nextText, status: outcome };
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
  const redact = options?.redact ?? ((text: string) => text);
  const callRenderer = options?.renderersOf?.(toolName)?.renderCall;
  if (callRenderer === undefined) {
    return summarizeArguments(toolName, args, redact);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return summarizeArguments(toolName, args, redact);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return summarizeArguments(toolName, args, redact);
  }
  let rendered: unknown;
  try {
    rendered = callRenderer.render(parsed);
  } catch (error) {
    options?.onDiagnostic?.({
      extensionId: callRenderer.extensionId,
      toolName,
      message: redact(`renderCall failed: ${messageOf(error)}`),
    });
    return summarizeArguments(toolName, args, redact);
  }
  if (typeof rendered !== "string" || rendered.trim() === "") {
    options?.onDiagnostic?.({
      extensionId: callRenderer.extensionId,
      toolName,
      message: "renderCall returned a malformed value (expected non-empty string)",
    });
    return summarizeArguments(toolName, args, redact);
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

// The line of the Session view for a Tool Call whose arguments are already redacted, as in a Session
// log entry, without the call renderer of an Extension tool.
export const toolCallSummary = (toolName: string, args: string): string =>
  summarizeArguments(toolName, args, (text) => text);

// One line naming what a Tool Call acts on: the path or command of a known tool, otherwise every
// argument. Arguments that are not a JSON object, as a model may send, show as they came.
function summarizeArguments(
  toolName: string,
  args: string,
  redact: (text: string) => string,
): string {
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
  if (typeof named === "string") return oneLine(redact(named));
  return oneLine(
    redact(
      entries
        .map(
          ([name, value]) => `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`,
        )
        .join(" "),
    ),
  );
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);
  return characters.length <= SUMMARY_LENGTH
    ? line
    : `${characters.slice(0, SUMMARY_LENGTH - 1).join("")}…`;
}
