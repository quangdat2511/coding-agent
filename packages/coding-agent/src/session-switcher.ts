import { resolveCacheRetention } from "@coding-agent/ai";
import type { ModelAgentRuns, PreparedAgentRuns } from "./agent-run-factory.ts";
import { BUILD_INFO } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import type { Redact } from "./diagnostics.ts";
import { resumeSession } from "./resume-session.ts";
import type { CredentialSnapshot, ModelId } from "./run-config.ts";
import type { OpenedSession, SessionSwitch, SessionSwitcher } from "./session-controller.ts";
import { createSessionFile } from "./session-file.ts";
import { listSessions } from "./session-list.ts";
import { type HeldLock, type SessionLocks, unsavedSessionsNotice } from "./session-lock.ts";
import { checkModel } from "./session-model.ts";
import { sessionNamer } from "./session-name.ts";
import type { SkippedProjectInstructions } from "./system-prompt.ts";

// The SessionSwitcher of the interactive path (ADR 0009 §5.5, §7.3, §9.5): it lists the Repository
// Root's Sessions, and opens a new Session or resumes a saved one with its lock taken first. The
// Session Controller then switches and commits, which releases the previous Session's lock, or
// abandons, which releases the new one. Each Session's system prompt is built from the files as
// they are when it is opened. Ctrl+N keeps the current model. A resumed Session takes its own, or
// keeps the current one with a Session notice when it has none or its model fails the checks. A
// model given with --provider and --model always wins (§9.5), so every Session keeps it.

export type ReadyAgentRuns = Extract<PreparedAgentRuns, { readonly ok: true }>;

export interface SessionSwitcherOptions {
  readonly locks: SessionLocks;
  readonly prepared: ReadyAgentRuns;
  // The current Session's model and the Agent Runs opened with it.
  readonly model: ModelId;
  readonly runs: ModelAgentRuns;
  readonly modelConfig: Parameters<ReadyAgentRuns["withModel"]>[0];
  // Whether `model` came from --provider and --model, which every Session then keeps.
  readonly given: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials?: CredentialSnapshot;
  readonly redact: Redact;
  // Issues a new Session's id, which also names its lock.
  readonly newSessionId: () => string;
  // Called when a switch commits, with the new Session's lock, or undefined for a new Session that
  // goes on unsaved (§5.9). The caller releases the previous Session's lock.
  readonly onCommit: (lock: HeldLock | undefined) => void;
}

export interface InteractiveSessionSwitcher extends SessionSwitcher {
  // Releases the lock of a switch that is neither committed nor abandoned, at exit.
  releasePending(): void;
}

// The notices a Session built from the files now carries, as the startup Session does.
export const skippedInstructionsNotices = (
  skipped: readonly SkippedProjectInstructions[],
): string[] =>
  skipped.map(({ path, reason }) => `Project Instructions candidate ${path} skipped: ${reason}`);

// The Session notice when Ctrl+R keeps the current model (ADR 0009 §7.2). `reason` is the
// refusal §9.5 exits with, or undefined when the resumed Session has no model.
export function keptModelNotice(kept: ModelId, reason: string | undefined): string {
  const model = `${kept.provider}/${kept.id}`;
  return `Kept ${model}: ${reason ?? "the resumed Session has no model"}.`;
}

const failed = (message: string) => ({ ok: false, reason: { code: "failed", message } }) as const;

export function createSessionSwitcher(options: SessionSwitcherOptions): InteractiveSessionSwitcher {
  const { locks, prepared, env, redact } = options;
  let current = { model: options.model, runs: options.runs, modelConfig: options.modelConfig };
  // The lock a switch took that is neither committed nor abandoned.
  let pending: HeldLock | undefined;
  const cacheRetention = resolveCacheRetention(undefined, env);
  const runsFor = (
    modelConfig: Parameters<ReadyAgentRuns["withModel"]>[0],
    sessionId: string,
  ): ModelAgentRuns => prepared.withModel({ ...modelConfig, sessionId, cacheRetention });

  async function builtNow(reason: "new" | "resume") {
    const built = await prepared.rebuildSystemPrompt(reason);
    if (!built.ok) return built;
    return {
      ok: true as const,
      builtNow: {
        systemPrompt: built.systemPrompt,
        toolNames: built.toolNames ?? prepared.toolNames,
        codingAgent: BUILD_INFO,
      },
      notices: skippedInstructionsNotices(built.skipped),
    };
  }

  function switchOf(
    lock: HeldLock | undefined,
    next: {
      readonly model: ModelId;
      readonly runs: ModelAgentRuns;
      readonly modelConfig: Parameters<ReadyAgentRuns["withModel"]>[0];
    },
    open: () => OpenedSession,
  ): SessionSwitch {
    pending = lock;
    return {
      model: next.model,
      openRun: next.runs.open,
      open,
      commit() {
        pending = undefined;
        current = next;
        options.onCommit(lock);
      },
      abandon() {
        pending = undefined;
        lock?.release();
      },
    };
  }

  return {
    list: () => listSessions(locks),

    async openNew() {
      const built = await builtNow("new");
      if (!built.ok) return failed(built.message);
      const sessionId = options.newSessionId();
      const createdAt = systemClock.now();
      const taken = await locks.acquire(sessionId);
      // A lock that cannot be taken leaves the new Session unsaved, as at startup (§5.9). Its id
      // is fresh, so a held lock is as unexpected as a failed write.
      const notices = [...built.notices];
      if (!taken.ok) {
        notices.push(
          unsavedSessionsNotice(
            taken.code === "failed" ? taken.message : `${taken.path} is held by another process`,
          ),
        );
      }
      const lock = taken.ok ? taken.lock : undefined;
      const next = { ...current, runs: runsFor(current.modelConfig, sessionId) };
      return {
        ok: true,
        opened: switchOf(lock, next, () => ({
          id: sessionId,
          systemPrompt: built.builtNow.systemPrompt,
          file:
            lock === undefined
              ? undefined
              : createSessionFile({
                  ...built.builtNow,
                  folder: locks.folder,
                  sessionId,
                  createdAt,
                  repoRoot: locks.repoRoot,
                  redact,
                }),
          notices,
          nameSession: sessionNamer({ model: next.runs.model, redact }),
        })),
      };
    },

    async resume(sessionId) {
      const built = await builtNow("resume");
      if (!built.ok) return failed(built.message);
      const read = await resumeSession({
        locks,
        sessionId,
        builtNow: built.builtNow,
        builtNowNotices: built.notices,
        redact,
      });
      if (!read.ok) return read;
      const { model, name } = read.read;
      let next: typeof current | undefined;
      let kept: string | undefined;
      try {
        // A given model wins with no notice, as it does for --continue, so it skips these steps.
        if (options.given) {
          next = { ...current, runs: runsFor(current.modelConfig, sessionId) };
        } else if (model === undefined) {
          kept = keptModelNotice(current.model, undefined);
        } else if (model.provider !== current.model.provider || model.id !== current.model.id) {
          const checked = checkModel(
            { ...model, from: { kind: "session", id: sessionId, name } },
            options.credentials ?? env,
            redact,
          );
          if (checked.ok) {
            next = { model, runs: runsFor(checked.value, sessionId), modelConfig: checked.value };
          } else {
            kept = keptModelNotice(current.model, checked.message);
          }
        }
        next ??= { ...current, runs: runsFor(current.modelConfig, sessionId) };
      } catch (error) {
        // The lock is not the controller's yet, so nothing else would release it.
        read.lock.release();
        throw error;
      }
      return {
        ok: true,
        opened: switchOf(read.lock, next, () => {
          const opened = read.read.open();
          return kept === undefined
            ? opened
            : { ...opened, notices: [...(opened.notices ?? []), kept] };
        }),
      };
    },

    releasePending() {
      pending?.release();
    },
  };
}
