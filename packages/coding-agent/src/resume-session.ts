import type { BuildInfo } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import { messageOf, type Redact } from "./diagnostics.ts";
import { interruptedEntryOf, interruptedRunOf } from "./interrupted-run.ts";
import type { ModelId } from "./run-config.ts";
import {
  isSavedIn,
  lastModelOf,
  readSavedSession,
  runEventsOf,
  transcriptOf,
} from "./saved-session.ts";
import type { OpenedSession, Reply, ResumeRefusal } from "./session-controller.ts";
import {
  type BuiltSystemPrompt,
  noLongerSavedNotice,
  reopenSessionFile,
  type SessionFileSystem,
  type SystemPromptRecord,
} from "./session-file.ts";
import { type HeldLock, holderFrom, type SessionLocks } from "./session-lock.ts";
import type { SavedLogEntry } from "./session-log.ts";

export interface ResumeSessionOptions {
  readonly locks: SessionLocks;
  readonly sessionId: string;
  readonly builtNow: BuiltSystemPrompt;
  // Shown only when the Session goes on with `builtNow`.
  readonly builtNowNotices: readonly string[];
  readonly redact: Redact;
  readonly files?: SessionFileSystem;
}

// A Session read under its lock, whose file is not written until it opens.
export interface ReadSession {
  readonly id: string;
  readonly name: string;
  readonly model?: ModelId;
  open(): OpenedSession;
}

export type ResumeSessionResult = Reply<
  { readonly read: ReadSession; readonly lock: HeldLock },
  ResumeRefusal
>;

const LAST_RUN_CUT_OFF_NOTICE =
  "The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished Tool " +
  "Calls are closed as not completed.";

const COMMIT_LENGTH = 7;

const shownBuild = ({ version, commit }: BuildInfo): string =>
  `${version} (${commit?.slice(0, COMMIT_LENGTH) ?? "no commit"})`;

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

  // Newest first: only the newest can have unanswered Tool Calls, and their results come next.
  const interrupted = saved.openRunIds.toReversed().map((runId) => {
    const runEvents = runEventsOf(saved.events, runId);
    const run = interruptedRunOf(runId, runEvents);
    return { run, entry: interruptedEntryOf(run, runEvents) };
  });
  const log = [...saved.log, ...interrupted.map(({ entry }) => entry)];
  const session = { id: sessionId, name: saved.name, transcript: transcriptOf(log), log };
  const reason = rebuildReason(saved.systemPrompt, builtNow);
  const kept = reason === undefined ? saved.systemPrompt : undefined;
  const systemPrompt = kept?.text ?? builtNow.systemPrompt;
  const notices = [
    ...(lastRunWasCutOff(log) ? [LAST_RUN_CUT_OFF_NOTICE] : []),
    ...(kept === undefined ? [`System prompt rebuilt: ${reason}.`, ...builtNowNotices] : []),
  ];
  const open = (): OpenedSession => {
    const file = reopenSessionFile({ path, cutAt: saved.cutAt, redact, files });
    try {
      for (const { run } of interrupted) file.saveInterrupted(run, systemClock.now());
      if (kept === undefined) file.saveSystemPrompt(builtNow, systemClock.now());
    } catch (error) {
      return {
        ...session,
        systemPrompt,
        notices: [...notices, noLongerSavedNotice(messageOf(error))],
      };
    }
    return { ...session, systemPrompt, file, notices };
  };
  const model = lastModelOf(saved);
  return {
    ok: true,
    read: { id: sessionId, name: saved.name, ...(model === undefined ? {} : { model }), open },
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
