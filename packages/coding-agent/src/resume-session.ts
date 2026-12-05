import type { BuildInfo } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import { messageOf, type Redact } from "./diagnostics.ts";
import { interruptedEntryOf, interruptedRunOf } from "./interrupted-run.ts";
import { isSavedIn, readSavedSession, runEventsOf, transcriptOf } from "./saved-session.ts";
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

export type ResumeSessionResult = Reply<
  { readonly session: OpenedSession; readonly lock: HeldLock },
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

function openSaved(
  options: ResumeSessionOptions,
): Reply<{ readonly session: OpenedSession }, ResumeRefusal> {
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
  const file = reopenSessionFile({ path, cutAt: saved.cutAt, redact, files });
  try {
    for (const { run } of interrupted) file.saveInterrupted(run, systemClock.now());
    if (kept === undefined) file.saveSystemPrompt(builtNow, systemClock.now());
  } catch (error) {
    notices.push(noLongerSavedNotice(messageOf(error)));
    return { ok: true, session: { ...session, systemPrompt, notices } };
  }
  return { ok: true, session: { ...session, systemPrompt, file, notices } };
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
    const opened = openSaved(options);
    if (opened.ok) return { ...opened, lock };
    lock.release();
    return opened;
  } catch (error) {
    lock.release();
    return refused({ code: "failed", message: messageOf(error) });
  }
}
