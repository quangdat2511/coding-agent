import type { ThinkingLevel } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import {
  type PreparedAgentRuns,
  type SessionSelection,
  sessionRunModelOf,
  virtualRunModelOf,
} from "./agent-run-factory.ts";
import { BUILD_INFO } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import type { Redact } from "./diagnostics.ts";
import type { SessionModelConfig } from "./model-port.ts";
import type { ProviderDirectoryOwner } from "./provider-directory.ts";
import { resumeSession } from "./resume-session.ts";
import type { ModelId } from "./run-config.ts";
import type {
  NamePhysicalSession,
  OpenedSession,
  SessionNoticeInput,
  SessionSwitch,
  SessionSwitcher,
} from "./session-controller.ts";
import { createSessionFile } from "./session-file.ts";
import { listSessions } from "./session-list.ts";
import { type HeldLock, type SessionLocks, unsavedSessionsNotice } from "./session-lock.ts";
import { type CheckedModel, checkModel, noModelNotice } from "./session-model.ts";
import type {
  SkillCatalogTruncationDiagnostic,
  SkippedProjectInstructions,
} from "./system-prompt.ts";
import {
  type LastModelTurnThinking,
  openingThinkingLevel,
  requestedOpeningLevel,
} from "./thinking-level.ts";

// The SessionSwitcher of the interactive path (ADR 0009 §5.5, §7.3, §9.5): it lists the Repository
// Root's Sessions, and opens a new Session or resumes a saved one with its lock taken first. The
// Session Controller then switches and commits, which releases the previous Session's lock, or
// abandons, which releases the new one. Each Session's system prompt is built from the files as
// they are when it is opened. Ctrl+N keeps the current model. A resumed Session takes its own, or
// keeps the current one with a Session notice when it has none or its model fails the checks. While
// no model is selected, there is none to keep and the Session opens without one.

export type ReadyAgentRuns = Extract<PreparedAgentRuns, { readonly ok: true }>;

export interface SessionSwitcherOptions {
  readonly telemetry?: TelemetryContext;
  readonly locks: SessionLocks;
  readonly prepared: ReadyAgentRuns;
  readonly check: (model: ModelId) => CheckedModel;
  readonly configuredThinkingLevelFor: (model?: ModelId) => ThinkingLevel | undefined;
  readonly nameSession: NamePhysicalSession;
  readonly providerDirectory: ProviderDirectoryOwner;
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

export const skillCatalogNotice = (
  diagnostic: SkillCatalogTruncationDiagnostic | undefined,
  redact: Redact,
): readonly SessionNoticeInput[] =>
  diagnostic === undefined ? [] : [{ text: redact(diagnostic.message), tone: "warning" }];

// The Session notice when Ctrl+R keeps the current model (ADR 0009 §7.2). `reason` is the
// failed check of §9.5, or undefined when the resumed Session has no model. `kept` is undefined
// while no model is selected.
export function keptModelNotice(kept: ModelId | undefined, reason: string | undefined): string {
  const why = reason ?? "the resumed Session has no model";
  return kept === undefined ? noModelNotice(why) : `Kept ${kept.provider}/${kept.id}: ${why}.`;
}

const failed = (message: string) => ({ ok: false, reason: { code: "failed", message } }) as const;

export function createSessionSwitcher(options: SessionSwitcherOptions): InteractiveSessionSwitcher {
  const { locks, prepared, redact } = options;
  // The lock a switch took that is neither committed nor abandoned.
  let pending: HeldLock | undefined;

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
      notices: [
        ...skippedInstructionsNotices(built.skipped),
        ...skillCatalogNotice(built.skillCatalogDiagnostic, redact),
      ],
    };
  }

  function prepareOpeningModel(
    config: SessionModelConfig | undefined,
    lastTurn?: LastModelTurnThinking,
  ) {
    if (config === undefined) return undefined;
    const { thinkingLevel, notice } = openingThinkingLevel(
      config.model,
      lastTurn,
      options.configuredThinkingLevelFor,
      config.variant,
    );
    const next = sessionRunModelOf(
      prepared.withModel({
        ...config,
        thinkingLevel,
      }),
    );
    return { next, notice };
  }

  // A Virtual Model takes any level: the model it picks adjusts it when an Agent Run opens.
  function prepareVirtualModel(model: ModelId, lastTurn?: LastModelTurnThinking) {
    const level = requestedOpeningLevel(lastTurn, () => options.configuredThinkingLevelFor(model));
    return { next: virtualRunModelOf(model, level), notice: undefined };
  }

  function prepareCurrentModel(
    current: SessionSelection,
    lastTurn?: LastModelTurnThinking,
  ): { readonly next: SessionSelection; readonly notice?: string } | undefined {
    if (current.model === undefined) {
      const thinkingLevel = requestedOpeningLevel(lastTurn, options.configuredThinkingLevelFor);
      return { next: { thinkingLevel } };
    }
    if (current.virtual) return prepareVirtualModel(current.model, lastTurn);
    const checked = options.check(current.model);
    return prepareOpeningModel(checked.ok ? checked.value : current.modelConfig, lastTurn);
  }

  function switchOf(
    lock: HeldLock | undefined,
    next: SessionSelection,
    open: () => OpenedSession,
  ): SessionSwitch {
    pending = lock;
    return {
      ...next,
      open,
      commit() {
        pending = undefined;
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

    async openNew(current) {
      const built = await builtNow("new");
      if (!built.ok) return failed(built.message);
      const chosen = prepareCurrentModel(current);
      const sessionId = options.newSessionId();
      const createdAt = systemClock.now();
      const taken = await locks.acquire(sessionId);
      // A lock that cannot be taken leaves the new Session unsaved, as at startup (§5.9). Its id
      // is fresh, so a held lock is as unexpected as a failed write.
      const notices = [...built.notices];
      if (chosen?.notice !== undefined) notices.push(chosen.notice);
      if (!taken.ok) {
        notices.push(
          unsavedSessionsNotice(
            taken.code === "failed" ? taken.message : `${taken.path} is held by another process`,
          ),
        );
      }
      const lock = taken.ok ? taken.lock : undefined;
      return {
        ok: true,
        opened: switchOf(lock, chosen?.next ?? current, () => ({
          id: sessionId,
          systemPrompt: built.builtNow.systemPrompt,
          toolNames: built.builtNow.toolNames,
          file:
            lock === undefined
              ? undefined
              : createSessionFile({
                  ...(options.telemetry && { telemetry: options.telemetry }),
                  ...built.builtNow,
                  folder: locks.folder,
                  sessionId,
                  createdAt,
                  repoRoot: locks.repoRoot,
                  redact,
                }),
          notices,
          nameSession: options.nameSession,
        })),
      };
    },

    async resume(sessionId, current) {
      const built = await builtNow("resume");
      if (!built.ok) return failed(built.message);
      const read = await resumeSession({
        ...(options.telemetry && { telemetry: options.telemetry }),
        locks,
        sessionId,
        builtNow: built.builtNow,
        builtNowNotices: built.notices,
        redact,
      });
      if (!read.ok) return read;
      const { model, name, lastTurn } = read.read;
      let chosen: ReturnType<typeof prepareCurrentModel>;
      const currentModel = current.model;
      let kept: string | undefined;
      try {
        if (model === undefined) {
          kept = keptModelNotice(currentModel, undefined);
        } else {
          const checked = checkModel(
            { ...model, from: { id: sessionId, name } },
            options.providerDirectory,
            redact,
          );
          if (checked.ok) {
            const { value } = checked;
            chosen =
              value.virtual === undefined
                ? prepareOpeningModel(value, lastTurn)
                : prepareVirtualModel(value.virtual, lastTurn);
          } else {
            kept = keptModelNotice(currentModel, checked.message);
          }
        }
        chosen ??= prepareCurrentModel(current, lastTurn);
      } catch (error) {
        // The lock is not the controller's yet, so nothing else would release it.
        read.lock.release();
        throw error;
      }
      return {
        ok: true,
        opened: switchOf(read.lock, chosen?.next ?? current, () => {
          const opened = read.read.open();
          const notices = [...(opened.notices ?? [])];
          if (kept !== undefined) notices.push(kept);
          if (chosen?.notice !== undefined) notices.push(chosen.notice);
          return { ...opened, notices };
        }),
      };
    },

    releasePending() {
      pending?.release();
    },
  };
}
