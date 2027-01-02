import type { RpcAssistantMessage, RpcLogEntry, RpcState } from "../rpc/protocol.ts";
import type { DeniedCall, PromptFailure } from "./prompt-result.ts";

export type WorkEnd =
  | { readonly outcome: "succeeded" }
  | { readonly outcome: "failed"; readonly error: PromptFailure }
  | { readonly outcome: "cancelled" };

export interface Work {
  readonly id: string;
  readonly kind: "run" | "compaction";
  readonly active: boolean;
  readonly itemIds: ReadonlySet<string>;
  readonly text: string;
  readonly deniedCalls: readonly DeniedCall[];
  readonly requests: readonly RpcLogEntry[];
  readonly end: WorkEnd | undefined;
}

export interface Command {
  readonly isRunning: boolean;
  readonly isCancelled: boolean;
  readonly startedIds: readonly string[];
  readonly failure: string | undefined;
}

/** A start for which a Virtual Model had to pick a model. */
export interface Routing {
  readonly submissionId: string;
  /** The Extension Command or the Follow-ups that it was for, or neither for a `session.submit`. */
  readonly commandId?: string;
  readonly itemIds?: readonly string[];
}

export interface SessionWork {
  all(): readonly Work[];
  startedAs(ids: readonly string[]): readonly Work[];
  /** It counts as active until a state has shown it and a later one does not. */
  expectRun(id: string): void;
  command(id: string): Command;
  routedWithoutRun(): readonly Routing[];
  takeRoutingCalls(submissionId: string): readonly RpcLogEntry[];
  /** Why the run of this Follow-up could not start. */
  startRefusalOf(itemId: string): string | undefined;
  takeState(state: RpcState): void;
  takeEntry(entry: RpcLogEntry): void;
  forgetEnded(): void;
}

interface TrackedWork extends Work {
  active: boolean;
  readonly itemIds: Set<string>;
  text: string;
  readonly deniedCalls: DeniedCall[];
  readonly requests: RpcLogEntry[];
  end: WorkEnd | undefined;
  // Until a state has shown it, its absence from a state does not mean that it ended.
  shown: boolean;
  messageId: string | undefined;
  readonly toolNames: Map<string, string>;
}

const textOf = ({ content }: RpcAssistantMessage): string =>
  content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

type RunSettled = Extract<RpcLogEntry, { readonly type: "run_settled" }>;

function endOf({ data: { result } }: RunSettled): WorkEnd {
  if (result.outcome !== "failed") return { outcome: result.outcome };
  // The run was cancelled, and a tool did not stop in time.
  if (result.failure.code === "CANCELLATION_TIMEOUT") return { outcome: "cancelled" };
  return { outcome: "failed", error: result.failure };
}

export function createSessionWork(): SessionWork {
  const tracked = new Map<string, TrackedWork>();
  const commands = new Map<string, Command>();
  const routingCalls = new Map<string, RpcLogEntry[]>();
  const startRefusals = new Map<string, string>();
  const routings = new Map<string, Routing>();
  let routedNow: string | undefined;

  function takeRoutingCalls(submissionId: string): RpcLogEntry[] {
    const taken = routingCalls.get(submissionId) ?? [];
    routingCalls.delete(submissionId);
    routings.delete(submissionId);
    return taken;
  }

  function track(kind: Work["kind"], id: string): TrackedWork {
    const known = tracked.get(id);
    if (known !== undefined) return known;
    const work: TrackedWork = {
      id,
      kind,
      active: true,
      itemIds: new Set(),
      text: "",
      deniedCalls: [],
      requests: kind === "run" && routedNow !== undefined ? takeRoutingCalls(routedNow) : [],
      end: undefined,
      shown: false,
      messageId: undefined,
      toolNames: new Map(),
    };
    tracked.set(id, work);
    return work;
  }

  const command = (id: string): Command =>
    commands.get(id) ?? {
      isRunning: false,
      isCancelled: false,
      startedIds: [],
      failure: undefined,
    };

  function takeCommands(running: NonNullable<RpcState["extensionCommands"]>): void {
    for (const [id, known] of commands) commands.set(id, { ...known, isRunning: false });
    for (const { id, startedIds = [], cancelled = false } of running) {
      commands.set(id, { ...command(id), isRunning: true, isCancelled: cancelled, startedIds });
    }
  }

  function takeRunEntry(entry: Extract<RpcLogEntry, { readonly sequence: number }>): void {
    const work = track("run", entry.runId);
    switch (entry.type) {
      case "assistant_content_delta": {
        const { messageId, kind, delta } = entry.data;
        if (kind !== "text") return;
        work.text = work.messageId === messageId ? work.text + delta : delta;
        work.messageId = messageId;
        return;
      }
      case "model_turn_started":
        work.text = "";
        return;
      case "assistant_message_completed":
        work.text = textOf(entry.data.message);
        return;
      case "model_turn_completed":
      case "compaction_completed":
        work.requests.push(entry);
        return;
      case "steer_taken":
        work.itemIds.add(entry.data.steerId);
        return;
      case "tool_call_queued":
        work.toolNames.set(entry.data.toolCall.id, entry.data.toolCall.name);
        return;
      case "approval_resolved": {
        const { toolCallId, status, decidedBy, reason } = entry.data;
        if (status !== "denied") return;
        work.deniedCalls.push({
          toolCallId,
          toolName: work.toolNames.get(toolCallId) ?? "",
          decidedBy,
          ...(reason === undefined ? {} : { reason }),
        });
        return;
      }
      case "run_settled":
        work.end = endOf(entry);
        return;
    }
  }

  return {
    all: () => [...tracked.values()],
    startedAs: (ids) =>
      [...tracked.values()].filter(
        ({ id, itemIds }) => ids.includes(id) || ids.some((itemId) => itemIds.has(itemId)),
      ),
    expectRun: (id) => void track("run", id),
    command,
    routedWithoutRun: () => [...routings.values()],
    takeRoutingCalls,
    startRefusalOf: (itemId) => startRefusals.get(itemId),
    takeState({ run, compaction, routing, extensionCommands = [] }) {
      takeCommands(extensionCommands);
      if (run !== undefined) {
        const work = track("run", run.id);
        work.shown = true;
        for (const itemId of run.itemIds ?? []) work.itemIds.add(itemId);
      }
      if (compaction !== undefined) track("compaction", compaction.id).shown = true;
      for (const work of tracked.values()) {
        const current = work.kind === "run" ? run : compaction;
        const hasOpened = work.shown || work.end !== undefined;
        if (hasOpened && current?.id !== work.id) work.active = false;
      }
      routedNow = routing?.submissionId;
      if (routing !== undefined) routings.set(routing.submissionId, routing);
    },
    takeEntry(entry) {
      if ("sequence" in entry) {
        takeRunEntry(entry);
      } else if (entry.type === "routing_call") {
        const { submissionId } = entry;
        routingCalls.set(submissionId, [...(routingCalls.get(submissionId) ?? []), entry]);
      } else if (entry.type === "session_notice") {
        const { commandId, refusedStart, text } = entry;
        if (commandId !== undefined) {
          commands.set(commandId, { ...command(commandId), failure: text });
        }
        for (const itemId of refusedStart?.itemIds ?? []) {
          startRefusals.set(itemId, refusedStart?.message ?? text);
        }
      } else if (entry.type === "compaction") {
        const work = track("compaction", entry.compactionId);
        work.requests.push(entry);
        if (entry.outcome === "failed") {
          const message = `The compaction failed: ${entry.failure.message}`;
          work.end = { outcome: "failed", error: { code: "COMPACTION_FAILED", message } };
        } else {
          work.end = { outcome: entry.outcome === "cancelled" ? "cancelled" : "succeeded" };
        }
      }
    },
    forgetEnded() {
      for (const { id, active } of tracked.values()) if (!active) tracked.delete(id);
      for (const [id, { isRunning }] of commands) if (!isRunning) commands.delete(id);
      routingCalls.clear();
      routings.clear();
      startRefusals.clear();
    },
  };
}
