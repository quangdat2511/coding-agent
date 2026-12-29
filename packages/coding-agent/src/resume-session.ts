import { withoutBoundReasoning } from "@coding-agent/agent-core";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { shownBuild } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import { messageOf, type Redact } from "./diagnostics.ts";
import { interruptedEntryOf, interruptedRunOf } from "./interrupted-run.ts";
import {
  isSavedIn,
  readSavedSession,
  runEventsOf,
  type SavedModelIdentity,
  savedModelOf,
} from "./saved-session.ts";
import type {
  OpenedSession,
  Reply,
  ResumeRefusal,
  SessionNoticeInput,
} from "./session-controller.ts";
import {
  type BuiltSystemPrompt,
  noLongerSavedNotice,
  reopenSessionFile,
  type SessionFileSystem,
  type SystemPromptRecord,
} from "./session-file.ts";
import { type HeldLock, holderFrom, type SessionLocks, shownPid } from "./session-lock.ts";
import type { SavedLogEntry } from "./session-log.ts";
import { carriedTranscriptOf, transcriptOf } from "./session-transcript.ts";
import type { LastModelTurnThinking } from "./thinking-level.ts";

export interface ResumeSessionOptions {
  readonly telemetry?: TelemetryContext;
  readonly locks: SessionLocks;
  readonly sessionId: string;
  readonly builtNow: BuiltSystemPrompt;
  // Shown only when the Session goes on with `builtNow`.
  readonly builtNowNotices: readonly SessionNoticeInput[];
  readonly redact: Redact;
  readonly files?: SessionFileSystem;
}

// A Session read under its lock, whose file is not written until it opens.
export interface ReadSession {
  readonly id: string;
  readonly name: string;
  readonly model?: SavedModelIdentity;
  // Present when a Model Turn exists; an absent thinkingLevel means the provider default.
  readonly lastTurn?: LastModelTurnThinking;
  open(): OpenedSession;
}

export type ResumeSessionResult = Reply<
  { readonly read: ReadSession; readonly lock: HeldLock },
  ResumeRefusal
>;

// The saved Session that a Session flag picked from the command line, before its lock is taken.
export interface PickedSession {
  readonly id: string;
  readonly locks: SessionLocks;
  // Another terminal can take it, or its file can change, after the pick.
  refusalMessage(reason: ResumeRefusal): string;
}

export function resumeRefusalReason(reason: Exclude<ResumeRefusal, { code: "held" }>): string {
  switch (reason.code) {
    case "damaged":
      return "is damaged";
    case "newer":
      return "was saved by a newer Coding Agent";
    case "not_found":
      return "cannot be opened: its Session file is gone";
    case "failed":
      return `cannot be opened: ${reason.message}`;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

// The refusal of a resume, about `subject`, such as `The latest Session, "fix login redirect",` or
// `Session "fix login redirect"`.
export function resumeRefusedMessage(
  subject: string,
  reason: ResumeRefusal,
  lockPath: string,
): string {
  switch (reason.code) {
    case "held": {
      const known = reason.pid !== undefined;
      return (
        `${subject} is open in another terminal${known ? ` (${shownPid(reason)})` : ""}. ` +
        "Quit it there, or use --resume to pick another Session. " +
        `If no Coding Agent is running${known ? ` as ${shownPid(reason)}` : " there"}, delete ${lockPath}.`
      );
    }
    case "damaged":
    case "newer":
      return `${subject} ${resumeRefusalReason(reason)}. Use --resume to pick another.`;
    case "not_found":
    case "failed":
      return `${subject} ${resumeRefusalReason(reason)}`;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

const LAST_RUN_CUT_OFF_NOTICE =
  "The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished Tool " +
  "Calls are closed as not completed.";

function rebuildReason(
  saved: SystemPromptRecord | undefined,
  { codingAgent, toolNames }: BuiltSystemPrompt,
): string | undefined {
  if (saved === undefined) return "the Session file had none";
  const before = saved.codingAgent;
  if (before.version !== codingAgent.version || before.commit !== codingAgent.commit) {
    return `Coding Agent changed from ${shownBuild(before)} to ${shownBuild(codingAgent)}`;
  }
  const sameTools = JSON.stringify(saved.tools) === JSON.stringify(toolNames.toSorted());
  return sameTools ? undefined : "the tools changed";
}

const withoutBoundReasoningIn = (entry: SavedLogEntry): SavedLogEntry =>
  entry.type === "assistant_message_completed"
    ? { ...entry, data: { ...entry.data, message: withoutBoundReasoning(entry.data.message) } }
    : entry;

function lastRunWasCutOff(log: readonly SavedLogEntry[]): boolean {
  const last = log.findLast((entry) => entry.type === "run_started")?.runId;
  return log.some((entry) => entry.type === "interrupted" && entry.runId === last);
}

const refused = (reason: ResumeRefusal) => ({ ok: false, reason }) as const;

function readSaved(
  options: ResumeSessionOptions,
): Reply<{ readonly read: ReadSession }, ResumeRefusal> {
  const { locks, sessionId, builtNow, builtNowNotices, redact, files } = options;
  const found = readSavedSession(locks.folder, sessionId);
  if (found === undefined || !isSavedIn(found.saved, locks.repoRoot)) {
    return refused({ code: "not_found" });
  }
  const { path, saved } = found;
  if (saved.condition !== "readable") return refused({ code: saved.condition });
  // A compaction that cannot be applied is never skipped, because that sends the replaced messages.
  if (!transcriptOf(saved.log).ok) return refused({ code: "damaged" });

  // Newest first: only the newest can have unanswered Tool Calls, and their results come next.
  const interrupted = saved.openRunIds.toReversed().map((runId) => {
    const runEvents = runEventsOf(saved.events, runId);
    const run = interruptedRunOf(runId, carriedTranscriptOf(saved.log, runId), runEvents);
    return { run, entry: interruptedEntryOf(run, runEvents) };
  });
  const reason = rebuildReason(saved.systemPrompt, builtNow);
  const kept = reason === undefined ? saved.systemPrompt : undefined;
  const boundEntries = kept === undefined ? saved.log.length : saved.entriesBeforePrompt;
  const log = [
    ...saved.log.slice(0, boundEntries).map(withoutBoundReasoningIn),
    ...saved.log.slice(boundEntries),
    ...interrupted.map(({ entry }) => entry),
  ];
  const folded = transcriptOf(log);
  if (!folded.ok) return refused({ code: "damaged" });
  const session = {
    id: sessionId,
    saved: true as const,
    name: saved.name,
    transcript: folded.transcript,
    log,
    extensionEntries: saved.extensionEntries,
    ...(saved.selection === undefined ? {} : { savedSelection: saved.selection }),
  };
  const systemPrompt = kept?.text ?? builtNow.systemPrompt;
  const toolNames = kept?.tools ?? builtNow.toolNames;
  const notices = [
    ...(lastRunWasCutOff(log) ? [LAST_RUN_CUT_OFF_NOTICE] : []),
    ...(kept === undefined ? [`System prompt rebuilt: ${reason}.`, ...builtNowNotices] : []),
  ];
  const open = (): OpenedSession => {
    const file = reopenSessionFile({
      telemetry: options.telemetry,
      sessionId,
      path,
      cutAt: saved.cutAt,
      redact,
      files,
    });
    try {
      for (const { run } of interrupted) file.saveInterrupted(run, systemClock.now());
      if (kept === undefined) file.saveSystemPrompt(builtNow, systemClock.now());
    } catch (error) {
      return {
        ...session,
        systemPrompt,
        toolNames,
        notices: [...notices, noLongerSavedNotice(messageOf(error))],
      };
    }
    return { ...session, systemPrompt, toolNames, file, notices };
  };
  const model = savedModelOf(saved);
  const lastTurn = saved.events.findLast((event) => event.type === "model_turn_started");
  return {
    ok: true,
    read: {
      id: sessionId,
      name: saved.name,
      ...(model === undefined ? {} : { model }),
      ...(lastTurn === undefined
        ? {}
        : {
            lastTurn:
              lastTurn.data.thinkingLevel === undefined
                ? {}
                : { thinkingLevel: lastTurn.data.thinkingLevel },
          }),
      open,
    },
  };
}

// The lock comes first, because its previous holder may have appended until it released.
export async function resumeSession(options: ResumeSessionOptions): Promise<ResumeSessionResult> {
  const { locks, sessionId } = options;
  const taken = await locks.acquire(sessionId);
  if (!taken.ok) {
    return refused(
      taken.code === "held"
        ? { code: "held", ...holderFrom(taken.owner, locks.hostname) }
        : { code: "failed", message: taken.message },
    );
  }
  const { lock } = taken;
  try {
    const read = readSaved(options);
    if (read.ok) return { ...read, lock };
    lock.release();
    return read;
  } catch (error) {
    lock.release();
    return refused({ code: "failed", message: messageOf(error) });
  }
}
