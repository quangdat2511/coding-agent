import { describe, expect, it } from "bun:test";
import { mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRun,
  AgentState,
  RunCommand,
  RunEvent,
  RunLimits,
} from "@coding-agent/agent-core";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import { createExtensionUiStore } from "../src/extension-ui.ts";
import type { InputEvent } from "../src/extensions/public.ts";
import type { InputDispatchOutcome } from "../src/extensions/runner.ts";
import type { PromptTemplate } from "../src/prompt-templates.ts";
import type { ProviderLogins } from "../src/provider-logins.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  COMMAND_ENDS_KEPT,
  type ControllerUpdate,
  createSessionController,
  NO_COMPACTION,
  type OpenedSession,
  type SessionControllerOptions,
  type SessionSwitch,
  type SessionSwitcher,
} from "../src/session-controller.ts";
import { createSessionFile, type SessionFile } from "../src/session-file.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import type { Skill } from "../src/skills.ts";
import { attachTui } from "../src/tui-adapter.ts";
import { heldCompactions } from "./support/held-compactions.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { SAVED_SESSION_ID, savedLines, sessionFileOptions } from "./support/session-file.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "You are Coding Agent, built once for this Session.";
const RESULT_BASE = {
  runId: "run-1",
  modelTurns: 1,
  toolCalls: 0,
  workspaceChanged: false,
  partialChangesPossible: false,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  },
  durationMs: 1,
} as const;
const SUCCEEDED: AgentResult = {
  ...RESULT_BASE,
  outcome: "succeeded",
  finalMessage: {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: RESULT_BASE.usage,
  },
  verification: { status: "succeeded", evidence: [] },
} as unknown as AgentResult;
const FAILED_RESULT: AgentResult = {
  ...RESULT_BASE,
  outcome: "failed",
  failure: { code: "MODEL_FAILURE", message: "boom" },
} as unknown as AgentResult;
const CANCELLED_RESULT: AgentResult = {
  ...RESULT_BASE,
  outcome: "cancelled",
  cancellation: {},
} as unknown as AgentResult;

interface FakeRun {
  readonly id: string;
  readonly objective: string | undefined;
  readonly settle: (result: AgentResult) => void;
}

function fakeRuns() {
  const runs: FakeRun[] = [];
  let nextId = 0;

  const openRun: OpenAgentRun = () => {
    const id = `run-${++nextId}`;
    let sequence = 0;
    let objective: string | undefined;
    const listeners = new Set<(event: RunEvent) => void>();
    const resultDeferred = Promise.withResolvers<AgentResult>();
    const buffered: RunEvent[] = [];
    let settled = false;

    const emit = (event: RunEvent) => {
      buffered.push(event);
      for (const listener of listeners) listener(event);
    };

    const settle = (result: AgentResult) => {
      if (settled) return;
      settled = true;
      emit({
        type: "run_settled",
        runId: id,
        sequence: ++sequence,
        occurredAt: "2026-12-11T00:00:01.000Z",
        data: { result },
      });
      resultDeferred.resolve(result);
    };

    const run: AgentRun = {
      snapshot: () =>
        ({
          runId: id,
          phase: settled ? "succeeded" : objective === undefined ? "ready" : "streaming_model",
          lastSequence: sequence,
          transcript: objective === undefined ? [] : [{ role: "user", content: objective }],
        }) as unknown as AgentState,
      events: async function* () {
        const queue: RunEvent[] = [...buffered];
        let wake: PromiseWithResolvers<void> | undefined;
        const onEvent = (event: RunEvent) => {
          queue.push(event);
          wake?.resolve();
          wake = undefined;
        };
        listeners.add(onEvent);
        try {
          while (true) {
            while (queue.length > 0) {
              const event = queue.shift();
              if (event === undefined) break;
              yield event;
              if (event.type === "run_settled") return;
            }
            if (settled) return;
            wake = Promise.withResolvers<void>();
            await wake.promise;
          }
        } finally {
          listeners.delete(onEvent);
        }
      },
      dispatch: async (command: RunCommand) => {
        if (command.type === "start") {
          objective = command.task.objective;
          emit({
            type: "run_started",
            runId: id,
            sequence: ++sequence,
            occurredAt: "2026-12-11T00:00:00.000Z",
            data: { task: command.task, carriedMessages: 0 },
          });
          return { accepted: true, sequence };
        }
        if (command.type === "cancel") {
          settle(CANCELLED_RESULT);
          return { accepted: true, sequence };
        }
        return { accepted: true, sequence };
      },
      result: () => resultDeferred.promise,
    };

    const fake: FakeRun = {
      id,
      get objective() {
        return objective;
      },
      settle,
    };
    runs.push(fake);
    return { ok: true, run };
  };

  return { openRun, runs };
}

function fakeSwitcher(openRun: OpenAgentRun) {
  let nextId = 0;
  const switched: string[] = [];
  const sessions: SessionSwitcher = {
    list: async () => [],
    openNew: async () => {
      const id = `new-${++nextId}`;
      const sw: SessionSwitch = {
        model: { provider: "google", id: "gemini-test" },
        openRun,
        open: () => ({ id, systemPrompt: SYSTEM_PROMPT }),
        commit: () => {
          switched.push(id);
        },
        abandon: () => {},
      };
      return { ok: true, opened: sw };
    },
    resume: async () => ({ ok: false, reason: { code: "not_found" } }),
  };
  return { sessions, switched };
}

type SetupOptions = Partial<Omit<SessionControllerOptions, "session">> & {
  readonly savedSession?: Partial<OpenedSession>;
  readonly sessionFile?: SessionFile;
};

function setup({ savedSession, sessionFile, ...options }: SetupOptions = {}) {
  const fakes = fakeRuns();
  const switcher = fakeSwitcher(fakes.openRun);
  const controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: SYSTEM_PROMPT,
      file: sessionFile,
      ...savedSession,
    },
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
    limits: LIMITS,
    openRun: fakes.openRun,
    sessions: switcher.sessions,
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const appended = () =>
    updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));
  const notices = () =>
    appended().flatMap((entry) => (entry.type === "session_notice" ? [entry] : []));
  const initialLog = (): readonly SessionLogEntry[] =>
    updates[0]?.type === "opened" ? updates[0].log : [];
  return { controller, fakes, switcher, updates, appended, notices, initialLog };
}

const passthroughInput = async (event: InputEvent): Promise<InputDispatchOutcome> => ({
  action: "continue",
  text: event.text,
  transformed: false,
});

function makeTemplate(
  overrides: Partial<PromptTemplate> & { readonly name: string },
): PromptTemplate {
  return {
    description: `Template ${overrides.name}`,
    body: `Expanded ${overrides.name}: $@`,
    source: "repo",
    filePath: `/repo/.coding-agent/prompts/${overrides.name}.md`,
    ...overrides,
  };
}

describe("SessionController slash commands — startup projection and fallthrough", () => {
  it("projects built-ins, extension commands, and prompt templates on startup and emits collision notices", () => {
    const { controller, initialLog } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [
          { extensionId: "ext-a", name: "deploy", description: "Deploy A", argumentHint: "<env>" },
          { extensionId: "ext-b", name: "deploy", description: "Deploy B" },
          { extensionId: "ext-a", name: "help", description: "Shadowed built-in" },
        ],
      },
      promptTemplates: [
        makeTemplate({ name: "review", description: "Review code", source: "repo" }),
        makeTemplate({ name: "new", description: "Shadowed by built-in", source: "user" }),
      ],
    });

    const entries = controller.state().slashCommands;
    expect(entries.map((entry) => entry.name)).toEqual([
      "new",
      "resume",
      "compact",
      "export",
      "debug",
      "bug-report",
      "reload",
      "packages",
      "model",
      "thinking",
      "scoped-models",
      "settings",
      "login",
      "logout",
      "trust",
      "hotkeys",
      "help",
      "quit",
      "deploy:1",
      "deploy:2",
      "review",
    ]);
    expect(entries.find((e) => e.name === "deploy:1")).toEqual({
      name: "deploy:1",
      source: { kind: "extension", extensionId: "ext-a" },
      description: "Deploy A",
      argumentHint: "<env>",
    });
    expect(entries.find((e) => e.name === "review")?.source).toEqual({
      kind: "prompt",
      origin: "repo",
    });

    const startupNotices = initialLog()
      .filter((entry) => entry.type === "session_notice")
      .map((entry) => entry.text);
    expect(startupNotices.some((text) => text.includes("/help") && text.includes("ext-a"))).toBe(
      true,
    );
    expect(startupNotices.some((text) => text.includes("/deploy:1"))).toBe(true);
    expect(startupNotices.some((text) => text.includes("/deploy:2"))).toBe(true);
    expect(startupNotices.some((text) => text.includes("Prompt Template /new"))).toBe(true);
  });

  it("passes unknown /... inputs through untouched as normal prompt text", async () => {
    const { controller, fakes } = setup();
    const reply = await controller.act("session.submit", {
      text: "/etc/hosts needs updating",
      kind: "steer",
    });
    expect(reply).toEqual({ ok: true, runId: "run-1" });
    expect(fakes.runs[0]?.objective).toBe("/etc/hosts needs updating");
  });
});

describe("SessionController slash commands — guards and input hook ordering", () => {
  it("refuses every submission (including /help) with compacting before input hooks run", async () => {
    let hookCalls = 0;
    const held = heldCompactions();
    const { controller, notices } = setup({
      compact: held.compact,
      extensions: {
        dispatchInput: async (event) => {
          hookCalls += 1;
          return { action: "continue", text: event.text, transformed: false };
        },
      },
      promptTemplates: [makeTemplate({ name: "review" })],
    });
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });

    for (const text of [
      "/help",
      "/settings",
      "/scoped-models",
      "/hotkeys",
      "/review",
      "/login google",
      "/logout google",
      "normal task",
    ]) {
      expect(await controller.act("session.submit", { text, kind: "steer" })).toEqual({
        ok: false,
        reason: { code: "compacting" },
        message: expect.any(String),
      });
    }
    expect(hookCalls).toBe(0);
    expect(notices()).toHaveLength(0);
    held.end();
    await controller.idle();
  });

  it("refuses with reloading while extensions.reload is in flight", async () => {
    const reloadGate = Promise.withResolvers<void>();
    let hookCalls = 0;
    const { controller } = setup({
      extensions: {
        dispatchInput: async (event) => {
          hookCalls += 1;
          return { action: "continue", text: event.text, transformed: false };
        },
        reload: async () => {
          await reloadGate.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });

    const reloadPromise = controller.act("extensions.reload", {});
    await Bun.sleep(0);
    expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "reloading" },
      message: expect.any(String),
    });
    expect(hookCalls).toBe(0);

    reloadGate.resolve();
    expect(await reloadPromise).toMatchObject({ ok: true });
  });

  it("re-checks compacting and reloading after an async input hook resolves", async () => {
    // Case 1: a Manual Compaction starts while input hook awaits.
    const held = heldCompactions();
    const compactGate = Promise.withResolvers<void>();
    const compactCase = setup({
      compact: held.compact,
      extensions: {
        dispatchInput: async (event) => {
          await compactGate.promise;
          return { action: "continue", text: event.text, transformed: false };
        },
      },
    });

    const pendingCompact = compactCase.controller.act("session.submit", {
      text: "/help",
      kind: "steer",
    });
    await Bun.sleep(0);
    expect(await compactCase.controller.act("session.compact", {})).toMatchObject({ ok: true });
    compactGate.resolve();

    expect(await pendingCompact).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });
    expect(compactCase.notices()).toHaveLength(0);
    held.end();
    await compactCase.controller.idle();

    // Case 2: extensions.reload starts while input hook awaits and is still in flight when it resolves.
    const inputGate = Promise.withResolvers<void>();
    const reloadGate = Promise.withResolvers<void>();
    const reloadCase = setup({
      extensions: {
        dispatchInput: async (event) => {
          await inputGate.promise;
          return { action: "continue", text: event.text, transformed: false };
        },
        reload: async () => {
          await reloadGate.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });

    const pendingReloadSubmit = reloadCase.controller.act("session.submit", {
      text: "/help",
      kind: "steer",
    });
    await Bun.sleep(0);
    const inFlightReload = reloadCase.controller.act("extensions.reload", {});
    await Bun.sleep(0);
    inputGate.resolve();

    expect(await pendingReloadSubmit).toEqual({
      ok: false,
      reason: { code: "reloading" },
      message: expect.any(String),
    });
    expect(reloadCase.notices()).toHaveLength(0);

    reloadGate.resolve();
    expect(await inFlightReload).toMatchObject({ ok: true });
  });

  it("runs input hook before slash-command dispatch: handled short-circuits, transform feeds parser", async () => {
    let mode: "handled" | "to_resume" | "to_plain" | "to_empty" = "handled";
    const { controller, fakes } = setup({
      extensions: {
        dispatchInput: async () => {
          if (mode === "handled") return { action: "handled" };
          if (mode === "to_resume")
            return { action: "continue", text: "/resume", transformed: true };
          if (mode === "to_plain")
            return { action: "continue", text: "plain task instead", transformed: true };
          return { action: "continue", text: "   ", transformed: true };
        },
      },
    });

    // `handled` short-circuits before `/quit` executes.
    mode = "handled";
    expect(await controller.act("session.submit", { text: "/quit", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    // Still running (did not quit): next submit works.
    mode = "to_resume";
    expect(
      await controller.act("session.submit", { text: "open sessions", kind: "steer" }),
    ).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "open_picker" },
    });

    mode = "to_plain";
    expect(await controller.act("session.submit", { text: "/quit", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    expect(fakes.runs[0]?.objective).toBe("plain task instead");
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();

    mode = "to_empty";
    expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "empty_text" },
      message: expect.any(String),
    });
  });
});

describe("SessionController slash commands — built-in commands and ClientAction", () => {
  it("handles /new immediately when no follow-ups wait, and returns confirm_new when follow-ups wait", async () => {
    const { controller, fakes, switcher } = setup();

    // Idle with 0 follow-ups: starts a new Session immediately.
    expect(await controller.act("session.submit", { text: "/new", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    expect(switcher.switched).toEqual(["new-1"]);
    expect(controller.state().session.id).toBe("new-1");

    // Queue 2 follow-ups by failing a run while follow-ups wait.
    expect(await controller.act("session.submit", { text: "first", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    await controller.act("session.submit", { text: "follow-1", kind: "followUp" });
    await controller.act("session.submit", { text: "follow-2", kind: "followUp" });
    fakes.runs[0]?.settle(FAILED_RESULT);
    await controller.idle();
    expect(controller.state().queue.items).toHaveLength(2);

    expect(await controller.act("session.submit", { text: "  /new  ", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_new", count: 2 },
    });
    // Did not switch yet.
    expect(controller.state().session.id).toBe("new-1");
  });

  it("handles /quit immediately when no follow-ups wait, and returns confirm_quit when follow-ups wait", async () => {
    // Case 1: follow-ups waiting -> confirm_quit without quitting.
    const withFollowUps = setup();
    await withFollowUps.controller.act("session.submit", { text: "first", kind: "steer" });
    await withFollowUps.controller.act("session.submit", { text: "follow-1", kind: "followUp" });
    withFollowUps.fakes.runs[0]?.settle(FAILED_RESULT);
    await withFollowUps.controller.idle();

    expect(
      await withFollowUps.controller.act("session.submit", { text: "/quit", kind: "steer" }),
    ).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_quit", count: 1 },
    });
    // Controller is NOT stopping yet.
    expect(await withFollowUps.controller.act("session.list", {})).toMatchObject({ ok: true });

    // Case 2: 0 follow-ups -> quits immediately.
    const idle = setup();
    let quitResolved = false;
    void idle.controller.quitRequested.then(() => {
      quitResolved = true;
    });
    expect(await idle.controller.act("session.submit", { text: "/quit", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    await Promise.resolve();
    expect(quitResolved).toBe(true);
    expect(await idle.controller.act("session.submit", { text: "after", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
  });

  it("refuses state-mutating built-ins with run_active during an active run before Prompt Queue", async () => {
    // A TUI Session, so that /login and /logout reach the run guard, which refuses them before a
    // sign-in starts.
    const idleLogins: ProviderLogins = {
      start: () => ({ ok: false, message: "no sign-in in this test" }),
      active: () => false,
      dialog: () => undefined,
      resolve: () => false,
      cancel: () => undefined,
      idle: async () => undefined,
    };
    const { controller, fakes } = setup({ logins: idleLogins });
    expect(await controller.act("session.submit", { text: "running", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });

    for (const cmd of [
      "/new",
      "/new extra",
      "/resume",
      "/compact",
      "/compact keep tests",
      "/reload",
      "/login",
      "/login openrouter",
      "/login google",
      "/logout",
      "/quit",
    ]) {
      expect(await controller.act("session.submit", { text: cmd, kind: "steer" })).toEqual({
        ok: false,
        reason: { code: "run_active" },
        message: expect.any(String),
      });
      expect(await controller.act("session.submit", { text: cmd, kind: "followUp" })).toEqual({
        ok: false,
        reason: { code: "run_active" },
        message: expect.any(String),
      });
    }
    // None of them were queued as Steers or Follow-ups.
    expect(controller.state().queue.items).toEqual([]);

    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();

    // Idle `/compact` returns failed(NO_COMPACTION) when no compaction port is configured.
    expect(
      await controller.act("session.submit", { text: "/compact keep tests", kind: "steer" }),
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: NO_COMPACTION },
      message: expect.any(String),
    });
  });

  it("delegates /compact and /compact [focus] (including multi-line) to session.compact and propagates refusals", async () => {
    const held = heldCompactions();
    const { controller } = setup({ compact: held.compact });

    // No focus: omits focus field.
    expect(await controller.act("session.submit", { text: "/compact", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    expect(held.requests).toHaveLength(1);
    expect(held.requests[0]?.focus).toBeUndefined();
    expect(controller.state().compaction).toBeDefined();

    // While Manual Compaction is active, `/compact` and `/help` are refused with `compacting`.
    expect(await controller.act("session.submit", { text: "/compact", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });
    expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });

    held.end();
    await controller.idle();

    // Whitespace-only focus is treated as no focus.
    expect(
      await controller.act("session.submit", { text: "/compact   \n\t  ", kind: "steer" }),
    ).toEqual({ ok: true, handled: true });
    expect(held.requests).toHaveLength(2);
    expect(held.requests[1]?.focus).toBeUndefined();
    held.end();
    await controller.idle();

    // Multi-line focus is trimmed on both ends while preserving internal newlines.
    expect(
      await controller.act("session.submit", {
        text: "/compact   keep failing tests\nand migration notes  ",
        kind: "steer",
      }),
    ).toEqual({ ok: true, handled: true });
    expect(held.requests).toHaveLength(3);
    expect(held.requests[2]?.focus).toBe("keep failing tests\nand migration notes");
    held.end();
    await controller.idle();

    // Oversized focus propagates `focus_too_long`.
    expect(
      await controller.act("session.submit", {
        text: `/compact ${"x".repeat(2_001)}`,
        kind: "steer",
      }),
    ).toEqual({
      ok: false,
      reason: { code: "focus_too_long", limit: 2_000 },
      message: expect.any(String),
    });

    // Nothing to compact propagates `nothing_to_compact`.
    const empty = setup({
      compact: () => ({ started: false }),
    });
    expect(
      await empty.controller.act("session.submit", { text: "/compact", kind: "steer" }),
    ).toEqual({
      ok: false,
      reason: { code: "nothing_to_compact" },
      message: expect.any(String),
    });
  });

  it("asks the Client to open the settings with /settings, idle or during an Agent Run", async () => {
    const opens = { ok: true, handled: true, clientAction: { type: "open_settings" } } as const;
    const { controller, fakes } = setup();
    expect(await controller.act("session.submit", { text: "/settings", kind: "steer" })).toEqual(
      opens,
    );
    expect(fakes.runs).toHaveLength(0);

    await controller.act("session.submit", { text: "running", kind: "steer" });
    for (const kind of ["steer", "followUp"] as const) {
      expect(await controller.act("session.submit", { text: "/settings", kind })).toEqual(opens);
    }
    expect(controller.state().queue.items).toEqual([]);

    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("asks the Client to open the Scoped Models list, idle or during an Agent Run", async () => {
    const opens = {
      ok: true,
      handled: true,
      clientAction: { type: "open_scoped_models" },
    } as const;
    const { controller, fakes } = setup();
    const open = () => controller.act("session.submit", { text: "/scoped-models", kind: "steer" });
    expect(await open()).toEqual(opens);
    await controller.act("session.submit", { text: "running", kind: "steer" });
    expect(await open()).toEqual(opens);
    expect(controller.state().queue.items).toEqual([]);
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("asks the Client to open the Trust dialog with /trust, idle or during an Agent Run", async () => {
    const opens = { ok: true, handled: true, clientAction: { type: "open_trust" } } as const;
    const { controller, fakes } = setup();
    expect(await controller.act("session.submit", { text: "/trust", kind: "steer" })).toEqual(
      opens,
    );
    expect(fakes.runs).toHaveLength(0);

    await controller.act("session.submit", { text: "running", kind: "steer" });
    for (const kind of ["steer", "followUp"] as const) {
      expect(await controller.act("session.submit", { text: "/trust", kind })).toEqual(opens);
    }
    expect(controller.state().queue.items).toEqual([]);

    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("gives /settings to the input hook first, which can handle or replace it", async () => {
    const seen: string[] = [];
    const { controller } = setup({
      extensions: {
        dispatchInput: async ({ text }) => {
          seen.push(text);
          if (text === "prefs") return { action: "continue", text: "/settings", transformed: true };
          return { action: "handled" };
        },
      },
    });

    expect(await controller.act("session.submit", { text: "/settings", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    expect(await controller.act("session.submit", { text: "prefs", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "open_settings" },
    });
    expect(seen).toEqual(["/settings", "prefs"]);
  });

  it("refuses unexpected arguments on zero-argument built-ins with invalid_args", async () => {
    const { controller, fakes } = setup();
    for (const name of [
      "new",
      "resume",
      "reload",
      "settings",
      "trust",
      "hotkeys",
      "help",
      "quit",
    ]) {
      expect(
        await controller.act("session.submit", { text: `/${name} extra`, kind: "steer" }),
      ).toEqual({
        ok: false,
        reason: {
          code: "invalid_args",
          command: name,
          message: `/${name} takes no arguments.`,
        },
        message: expect.any(String),
      });
    }

    // During an active run, the built-ins a run allows still fail with invalid_args (not run_active).
    await controller.act("session.submit", { text: "running", kind: "steer" });
    for (const name of ["help", "settings"]) {
      expect(
        await controller.act("session.submit", { text: `/${name} extra`, kind: "steer" }),
      ).toEqual({
        ok: false,
        reason: {
          code: "invalid_args",
          command: name,
          message: `/${name} takes no arguments.`,
        },
        message: expect.any(String),
      });
    }
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });
});

describe("SessionController slash commands — /help", () => {
  it("emits ephemeral Session notice rows grouped by source, runs during active runs, and is not persisted to Session file", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, notices } = setup({
        sessionFile: file,
        extensions: {
          dispatchInput: passthroughInput,
          listCommands: () => [
            {
              extensionId: "deploy-ext",
              name: "deploy",
              description: "Deploy a release",
              argumentHint: "<env>",
            },
          ],
        },
        promptTemplates: [
          makeTemplate({
            name: "review",
            description: "Review changes",
            argumentHint: "[target]",
            source: "repo",
          }),
          makeTemplate({
            name: "plan",
            description: "Draft a plan",
            source: "user",
          }),
        ],
      });

      // Start an active run so we also verify /help executes immediately during a run and writes nothing extra to Session file.
      expect(await controller.act("session.submit", { text: "do work", kind: "steer" })).toEqual({
        ok: true,
        runId: "run-1",
      });
      const linesBeforeHelp = (await savedLines(folder)).length;

      expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual({
        ok: true,
        handled: true,
      });

      // Not queued into Prompt Queue and nothing written to Session file.
      expect(controller.state().queue.items).toEqual([]);
      expect(await savedLines(folder)).toHaveLength(linesBeforeHelp);

      const helpTexts = notices().map((n) => n.text);
      expect(helpTexts.length).toBeGreaterThanOrEqual(3);
      const joined = helpTexts.join("\n");
      // Grouped by source: built-ins, extensions, prompt templates.
      expect(joined).toContain("/new");
      expect(joined).toContain("/compact [focus]");
      expect(joined).toContain("/settings — View and edit Coding Agent settings");
      expect(joined).toContain("/help");
      expect(joined).toContain("/deploy <env>");
      expect(joined).toContain("ext:deploy-ext");
      expect(joined).toContain("/review [target]");
      expect(joined).toContain("repo");
      expect(joined).toContain("/plan");
      expect(joined).toContain("user");

      fakes.runs[0]?.settle(FAILED_RESULT);
      await controller.idle();
    });
  });
});

describe("SessionController slash commands — Extension Commands and ambiguous_command", () => {
  it("dispatches extension commands asynchronously, passes active runId, and isolates errors", async () => {
    const handlerGate = Promise.withResolvers<void>();
    const invocations: Array<{
      extensionId: string;
      name: string;
      invokedName: string;
      args: string;
      runId?: string;
      signal?: AbortSignal;
    }> = [];
    let shouldFail = false;

    const { controller, fakes, notices } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [
          { extensionId: "ops-ext", name: "deploy", description: "Deploy service" },
        ],
        dispatchCommand: async (inv) => {
          invocations.push(inv);
          if (shouldFail) throw new Error("deploy failed");
          await handlerGate.promise;
        },
      },
    });

    // Idle invocation returns { ok: true, handled: true } immediately while handler is still pending.
    const idleReply = await controller.act("session.submit", {
      text: "/deploy staging --dry-run",
      kind: "steer",
    });
    expect(idleReply).toEqual({ ok: true, handled: true, commandId: "extension-command-1" });
    await Bun.sleep(0);
    expect(invocations).toEqual([
      {
        extensionId: "ops-ext",
        name: "deploy",
        invokedName: "deploy",
        args: "staging --dry-run",
        signal: expect.any(AbortSignal),
      },
    ]);
    handlerGate.resolve();

    // Active-run invocation passes active runId and does not enqueue into Prompt Queue.
    expect(await controller.act("session.submit", { text: "work", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    shouldFail = true;
    const activeReply = await controller.act("session.submit", {
      text: "/deploy prod",
      kind: "steer",
    });
    expect(activeReply).toEqual({ ok: true, handled: true, commandId: "extension-command-2" });
    expect(controller.state().queue.items).toEqual([]);
    await Bun.sleep(0);

    expect(invocations[1]).toEqual({
      extensionId: "ops-ext",
      name: "deploy",
      invokedName: "deploy",
      args: "prod",
      runId: "run-1",
      signal: expect.any(AbortSignal),
    });
    // Error is isolated and reported via an error Session notice naming extensionId and command.
    expect(notices()).toEqual([
      expect.objectContaining({
        tone: "error",
        text: expect.stringContaining("ops-ext"),
      }),
    ]);
    expect(notices()[0]?.text).toContain("/deploy");
    expect(notices()[0]?.text).toContain("deploy failed");

    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("tells how each Extension Command ended, for the latest COMMAND_ENDS_KEPT commands", async () => {
    const { controller } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [
          { extensionId: "ops-ext", name: "fine", description: "Succeeds" },
          { extensionId: "ops-ext", name: "boom", description: "Throws" },
          { extensionId: "ops-ext", name: "refused", description: "Reports a failure" },
        ],
        dispatchCommand: async ({ name }) => {
          if (name === "boom") throw new Error("boom");
          return name === "refused" ? { ok: false, message: "refused" } : undefined;
        },
      },
    });
    const commandOf = async (text: string): Promise<string> => {
      const reply = await controller.act("session.submit", { text, kind: "followUp" });
      if (!reply.ok || !("handled" in reply) || reply.commandId === undefined) {
        throw new Error(`no Extension Command for ${text}`);
      }
      return reply.commandId;
    };

    expect(await controller.extensionCommandEnd(await commandOf("/fine"))).toBe("succeeded");
    expect(await controller.extensionCommandEnd(await commandOf("/boom"))).toBe("failed");
    expect(await controller.extensionCommandEnd(await commandOf("/refused"))).toBe("failed");
    expect(controller.extensionCommandEnd("extension-command-99")).toBeUndefined();

    const first = "extension-command-1";
    for (let count = 3; count < COMMAND_ENDS_KEPT; count++) await commandOf("/fine");
    expect(controller.extensionCommandEnd(first)).toBeDefined();
    const last = await commandOf("/fine");
    expect(controller.extensionCommandEnd(first)).toBeUndefined();
    expect(await controller.extensionCommandEnd(last)).toBe("succeeded");
    await controller.idle();
  });

  it("refuses reserved bare names with ambiguous_command and dispatches disambiguated :1/:2 names", async () => {
    const invocations: Array<{
      extensionId: string;
      name: string;
      invokedName: string;
      args: string;
      signal?: AbortSignal;
    }> = [];
    const { controller, fakes } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [
          { extensionId: "ext-a", name: "deploy", description: "Deploy A" },
          { extensionId: "ext-b", name: "deploy", description: "Deploy B" },
        ],
        dispatchCommand: async (inv) => {
          invocations.push(inv);
        },
      },
      // A prompt template with the colliding bare name must NOT claim it.
      promptTemplates: [makeTemplate({ name: "deploy", source: "repo" })],
    });

    const refused = await controller.act("session.submit", {
      text: "/deploy staging",
      kind: "steer",
    });
    expect(refused).toEqual({
      ok: false,
      reason: {
        code: "ambiguous_command",
        command: "deploy",
        candidates: ["deploy:1", "deploy:2"],
        message: "/deploy is registered more than once; use one of /deploy:1, /deploy:2.",
      },
      message: expect.any(String),
    });
    expect(fakes.runs).toHaveLength(0);

    expect(
      await controller.act("session.submit", { text: "/deploy:2 staging", kind: "steer" }),
    ).toEqual({ ok: true, handled: true, commandId: "extension-command-1" });
    await Bun.sleep(0);
    expect(invocations).toEqual([
      {
        extensionId: "ext-b",
        name: "deploy",
        invokedName: "deploy:2",
        args: "staging",
        signal: expect.any(AbortSignal),
      },
    ]);
  });
});

describe("SessionController slash commands — Prompt Templates", () => {
  it("expands at submit time (idle and active-run steer/followUp) and records only expanded text", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, appended } = setup({
        sessionFile: file,
        promptTemplates: [
          makeTemplate({
            name: "review",
            body: `Review "$1" focusing on \${2:-correctness}`,
            source: "repo",
          }),
        ],
      });

      // Idle: starts a run with expanded text.
      expect(
        await controller.act("session.submit", {
          text: '/review "src/app.ts" security',
          kind: "steer",
        }),
      ).toEqual({ ok: true, runId: "run-1" });
      expect(fakes.runs[0]?.objective).toBe('Review "src/app.ts" focusing on security');

      // Session view log and Session file record only the expanded text.
      const runStarted = appended().find((entry) => entry.type === "run_started");
      expect(runStarted?.type === "run_started" ? runStarted.data.task.objective : undefined).toBe(
        'Review "src/app.ts" focusing on security',
      );
      const saved = await savedLines(folder);
      const savedStart = saved.find((line) => line.type === "run_started");
      expect(savedStart).toBeDefined();
      expect(JSON.stringify(savedStart)).toContain('Review \\"src/app.ts\\" focusing on security');
      expect(JSON.stringify(savedStart)).not.toContain("/review");

      // Active run: expands at submit time and enqueues matching `kind`.
      const steerReply = await controller.act("session.submit", {
        text: "/review auth.ts",
        kind: "steer",
      });
      expect(steerReply).toMatchObject({ ok: true, itemId: expect.any(String) });
      const followUpReply = await controller.act("session.submit", {
        text: "/review db.ts perf",
        kind: "followUp",
      });
      expect(followUpReply).toMatchObject({ ok: true, itemId: expect.any(String) });

      expect(controller.state().queue.items).toEqual([
        expect.objectContaining({
          kind: "steer",
          text: 'Review "auth.ts" focusing on correctness',
        }),
        expect.objectContaining({
          kind: "followUp",
          text: 'Review "db.ts" focusing on perf',
        }),
      ]);

      fakes.runs[0]?.settle(FAILED_RESULT);
      await controller.idle();
    });
  });

  it("does not re-run input hooks or re-dispatch when expanded text starts with /", async () => {
    let hookCalls = 0;
    const { controller, fakes } = setup({
      extensions: {
        dispatchInput: async (event) => {
          hookCalls += 1;
          return { action: "continue", text: event.text, transformed: false };
        },
      },
      promptTemplates: [
        makeTemplate({
          name: "dangerous",
          body: "/quit",
          source: "repo",
        }),
      ],
    });

    expect(await controller.act("session.submit", { text: "/dangerous", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    expect(hookCalls).toBe(1);
    expect(fakes.runs[0]?.objective).toBe("/quit");
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("refuses with empty_text when a Prompt Template expands to whitespace-only", async () => {
    const { controller, fakes } = setup({
      promptTemplates: [
        makeTemplate({
          name: "only-arg",
          body: "   $1   ",
          source: "user",
        }),
      ],
    });

    expect(await controller.act("session.submit", { text: "/only-arg", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "empty_text" },
      message: expect.any(String),
    });
    expect(fakes.runs).toHaveLength(0);
  });

  it("keeps the first Prompt Template body when duplicate template names are supplied", async () => {
    const { controller, fakes } = setup({
      promptTemplates: [
        makeTemplate({ name: "dup", body: "first $1", source: "user" }),
        makeTemplate({ name: "dup", body: "second $1", source: "repo" }),
      ],
    });

    expect(await controller.act("session.submit", { text: "/dup arg", kind: "steer" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    expect(fakes.runs[0]?.objective).toBe("first arg");
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
  });
});

describe("SessionController slash commands — /reload rebuilds registry and state", () => {
  it("reloads extensions and prompt templates, rebuilds SlashCommandRegistry, emits diagnostics, and updates projected state", async () => {
    let extCommands = [{ extensionId: "ext-a", name: "oldcmd", description: "Old command" }];
    let reloadCount = 0;

    const { controller, fakes, notices, updates } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => extCommands,
        reload: async () => {
          reloadCount += 1;
          extCommands = [{ extensionId: "ext-b", name: "newcmd", description: "New command" }];
          return {
            ok: true,
            loaded: [],
            failed: [],
            skipped: [],
            systemPrompt: "reloaded prompt",
          };
        },
      },
      promptTemplates: [makeTemplate({ name: "oldtpl", body: "old $1", source: "repo" })],
      reloadPromptTemplates: async () => ({
        templates: [makeTemplate({ name: "newtpl", body: "new $1", source: "user" })],
        diagnostics: [
          {
            code: "invalid_frontmatter",
            source: "repo",
            path: "/repo/.coding-agent/prompts/broken.md",
            message: "Invalid Prompt Template frontmatter: bad yaml",
            fatal: false,
          },
        ],
      }),
    });

    expect(controller.state().slashCommands.map((e) => e.name)).toEqual([
      "new",
      "resume",
      "compact",
      "export",
      "debug",
      "bug-report",
      "reload",
      "packages",
      "model",
      "thinking",
      "scoped-models",
      "settings",
      "login",
      "logout",
      "trust",
      "hotkeys",
      "help",
      "quit",
      "oldcmd",
      "oldtpl",
    ]);

    const updatesBefore = updates.length;
    expect(await controller.act("session.submit", { text: "/reload", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    expect(reloadCount).toBe(1);

    // Projected state updated and published to subscribers.
    expect(controller.state().slashCommands.map((e) => e.name)).toEqual([
      "new",
      "resume",
      "compact",
      "export",
      "debug",
      "bug-report",
      "reload",
      "packages",
      "model",
      "thinking",
      "scoped-models",
      "settings",
      "login",
      "logout",
      "trust",
      "hotkeys",
      "help",
      "quit",
      "newcmd",
      "newtpl",
    ]);
    const stateUpdates = updates
      .slice(updatesBefore)
      .filter((u) => u.type === "state")
      .map((u) => u.state.slashCommands.map((e) => e.name));
    expect(stateUpdates[stateUpdates.length - 1]).toContain("newcmd");
    expect(stateUpdates[stateUpdates.length - 1]).toContain("newtpl");

    // Prompt template diagnostic emitted as a warning Session notice.
    expect(notices().some((n) => n.text.includes("Invalid Prompt Template frontmatter"))).toBe(
      true,
    );

    // New prompt template expands; old prompt template falls through as normal text.
    expect(
      await controller.act("session.submit", { text: "/newtpl hello", kind: "steer" }),
    ).toEqual({ ok: true, runId: "run-1" });
    expect(fakes.runs[0]?.objective).toBe("new hello");
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();

    expect(
      await controller.act("session.submit", { text: "/oldtpl hello", kind: "steer" }),
    ).toEqual({ ok: true, runId: "run-2" });
    expect(fakes.runs[1]?.objective).toBe("/oldtpl hello");
    fakes.runs[1]?.settle(SUCCEEDED);
    await controller.idle();
  });

  it("replaces the keys of the Keybindings File, with its notices as warnings", async () => {
    const { controller, notices } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: SYSTEM_PROMPT,
        }),
      },
      keybindings: { "session.new": ["ctrl+t"] },
      reloadKeybindings: async () => ({
        path: "/home/dev/.coding-agent/keybindings.json",
        overrides: { "picker.open": [] },
        notices: ["Ignored an entry."],
      }),
    });

    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });

    expect(controller.state().keybindings).toEqual({ "picker.open": [] });
    expect(controller.state().keyTableRevision).toBe(1);
    expect(notices().map(({ text, tone }) => [text, tone])).toEqual([
      ["Ignored an entry.", "warning"],
    ]);
    // A Session switch keeps the keys: they belong to the person, not to the Session.
    expect(await controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(controller.state().keybindings).toEqual({ "picker.open": [] });
  });

  it("keeps the keys when the reload fails, and still publishes the shortcuts loaded by then", async () => {
    const extensionUi = createExtensionUiStore({ onNotify: () => {} });
    extensionUi.setShortcuts([{ command: "ext.git.old", key: "ctrl+g" }]);
    let reads = 0;
    let during: unknown;
    const { controller, updates } = setup({
      extensionUi,
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => {
          extensionUi.setShortcuts([{ command: "ext.git.new", key: "ctrl+l" }]);
          during = controller.state().shortcuts;
          return { ok: false, message: "no system prompt" };
        },
      },
      keybindings: { "session.new": ["ctrl+t"] },
      reloadKeybindings: async () => {
        reads += 1;
        return { path: "", overrides: {}, notices: [] };
      },
    });

    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: false });

    expect(reads).toBe(0);
    expect(during).toEqual([{ command: "ext.git.old", key: "ctrl+g" }]);
    const last = updates.at(-1);
    expect(last?.type === "state" && last.state.shortcuts).toEqual([
      { command: "ext.git.new", key: "ctrl+l" },
    ]);
    expect(controller.state().keybindings).toEqual({ "session.new": ["ctrl+t"] });
    expect(controller.state().keyTableRevision).toBeUndefined();
  });

  it("turns unexpected reloadPromptTemplates failures into a Session notice without crashing reload", async () => {
    const { controller, notices } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: SYSTEM_PROMPT,
        }),
      },
      promptTemplates: [makeTemplate({ name: "keep", body: "kept", source: "repo" })],
      reloadPromptTemplates: async () => {
        throw new Error("disk unreadable");
      },
    });

    expect(await controller.act("session.submit", { text: "/reload", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });
    expect(notices().some((n) => n.text.includes("disk unreadable"))).toBe(true);
    // Keeps previous templates when reload discovery throws.
    expect(controller.state().slashCommands.map((e) => e.name)).toContain("keep");
  });

  it("resolves dispatched extension command names (including :<n> disambiguation) via SlashCommandRegistry", () => {
    const { controller } = setup({
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [
          { extensionId: "ext-alpha", name: "deploy", description: "Alpha deploy" },
          { extensionId: "ext-beta", name: "deploy", description: "Beta deploy" },
          { extensionId: "ext-alpha", name: "status", description: "Status" },
        ],
      },
      promptTemplates: [makeTemplate({ name: "review", body: "Check $1", source: "repo" })],
    });

    expect(controller.resolveExtensionCommand("status")).toEqual({
      extensionId: "ext-alpha",
      registeredName: "status",
    });
    expect(controller.resolveExtensionCommand("deploy:1")).toEqual({
      extensionId: "ext-alpha",
      registeredName: "deploy",
    });
    expect(controller.resolveExtensionCommand("deploy:2")).toEqual({
      extensionId: "ext-beta",
      registeredName: "deploy",
    });
    expect(controller.resolveExtensionCommand("deploy")).toBeUndefined();
    expect(controller.resolveExtensionCommand("compact")).toBeUndefined();
    expect(controller.resolveExtensionCommand("review")).toBeUndefined();
    expect(controller.resolveExtensionCommand("unknown")).toBeUndefined();
    expect(controller.resolveExtensionCommand("")).toBeUndefined();
    expect(controller.resolveExtensionCommand("status extra")).toBeUndefined();
  });
});

describe("SessionController slash commands — Skills", () => {
  async function writeSkillFile(
    root: string,
    name: string,
    content: string,
    options: {
      readonly kind?: "directory" | "flat";
      readonly source?: Skill["source"];
      readonly disableModelInvocation?: boolean;
      readonly confinedToRepoRoot?: boolean;
      readonly description?: string;
    } = {},
  ): Promise<Skill> {
    const kind = options.kind ?? "flat";
    if (kind === "directory") {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      const filePath = join(dir, "SKILL.md");
      await writeFile(filePath, content, "utf8");
      return {
        name,
        description: options.description ?? `Skill ${name}`,
        disableModelInvocation: options.disableModelInvocation ?? false,
        kind: "directory",
        filePath,
        canonicalFilePath: await realpath(filePath),
        canonicalBaseDir: await realpath(dir),
        source: options.source ?? "user",
        confinedToRepoRoot: options.confinedToRepoRoot ?? false,
      };
    }
    const filePath = join(root, `${name}.md`);
    await writeFile(filePath, content, "utf8");
    return {
      name,
      description: options.description ?? `Skill ${name}`,
      disableModelInvocation: options.disableModelInvocation ?? false,
      kind: "flat",
      filePath,
      canonicalFilePath: await realpath(filePath),
      source: options.source ?? "user",
      confinedToRepoRoot: options.confinedToRepoRoot ?? false,
    };
  }

  it("refuses unknown /skill:<missing> and bare /skill: both idle and during an active run, while bare /skill falls through", async () => {
    await withTemporaryDirectory(async (dir) => {
      const pdf = await writeSkillFile(dir, "pdf", "---\ndescription: PDF\n---\nExtract text.");
      const { controller, fakes } = setup({ root: dir, skills: [pdf] });

      // Idle refusals
      expect(
        await controller.act("session.submit", { text: "/skill:missing", kind: "steer" }),
      ).toEqual({
        ok: false,
        reason: { code: "unknown_skill", name: "missing", message: 'Unknown Skill "missing".' },
        message: expect.any(String),
      });
      expect(await controller.act("session.submit", { text: "/skill:", kind: "steer" })).toEqual({
        ok: false,
        reason: { code: "unknown_skill", name: "", message: "Missing Skill name after /skill:." },
        message: expect.any(String),
      });
      expect(fakes.runs).toHaveLength(0);

      // Bare /skill follows standard ADR 0014 fallthrough and starts a run
      const bare = await controller.act("session.submit", { text: "/skill", kind: "steer" });
      expect(bare).toEqual({ ok: true, runId: "run-1" });
      expect(fakes.runs[0]?.objective).toBe("/skill");

      // Active run: unknown_skill is refused immediately before Prompt Queue enqueue
      expect(
        await controller.act("session.submit", { text: "/skill:nope arg", kind: "steer" }),
      ).toEqual({
        ok: false,
        reason: { code: "unknown_skill", name: "nope", message: 'Unknown Skill "nope".' },
        message: expect.any(String),
      });
      expect(await controller.act("session.submit", { text: "/skill:", kind: "followUp" })).toEqual(
        {
          ok: false,
          reason: { code: "unknown_skill", name: "", message: "Missing Skill name after /skill:." },
          message: expect.any(String),
        },
      );
      expect(controller.state().queue.items).toEqual([]);
      fakes.runs[0]?.settle(SUCCEEDED);
    });
  });

  it("runs input hooks before /skill:<name> dispatch and does not re-run hooks or re-parse leading / on expanded text", async () => {
    await withTemporaryDirectory(async (dir) => {
      const slashBody = await writeSkillFile(
        dir,
        "slash-body",
        "---\ndescription: Starts with slash\n---\n/help should stay literal",
      );
      const seenInputs: InputEvent[] = [];
      const { controller, fakes } = setup({
        root: dir,
        skills: [slashBody],
        extensions: {
          dispatchInput: async (event) => {
            seenInputs.push(event);
            if (event.text === "alias") {
              return { action: "continue", text: "/skill:slash-body extra", transformed: true };
            }
            if (event.text === "/skill:slash-body stop") {
              return { action: "handled", transformed: false };
            }
            return { action: "continue", text: event.text, transformed: false };
          },
        },
      });

      expect(
        await controller.act("session.submit", { text: "/skill:slash-body stop", kind: "steer" }),
      ).toEqual({ ok: true, handled: true });
      expect(fakes.runs).toHaveLength(0);

      const transformed = await controller.act("session.submit", { text: "alias", kind: "steer" });
      expect(transformed).toEqual({ ok: true, runId: "run-1" });
      expect(fakes.runs[0]?.objective).toBe(
        '<skill name="slash-body">\n/help should stay literal\n</skill>\n\nextra',
      );
      expect(seenInputs).toEqual([
        { text: "/skill:slash-body stop", kind: "task" },
        { text: "alias", kind: "task" },
      ]);
      fakes.runs[0]?.settle(SUCCEEDED);
    });
  });

  it("expands /skill:<name> into Prompt Queue while busy and refuses during Manual Compaction", async () => {
    await withTemporaryDirectory(async (dir) => {
      const review = await writeSkillFile(
        dir,
        "review",
        "---\ndescription: Review\n---\nCheck edge cases.",
      );
      const compactions = heldCompactions();
      const { controller, fakes } = setup({
        root: dir,
        skills: [review],
        compact: compactions.compact,
      });

      // Start an active run
      await controller.act("session.submit", { text: "first task", kind: "steer" });
      const queuedSteer = await controller.act("session.submit", {
        text: "/skill:review focus on auth",
        kind: "steer",
      });
      const queuedFollowUp = await controller.act("session.submit", {
        text: "/skill:review",
        kind: "followUp",
      });
      expect(queuedSteer).toEqual({ ok: true, itemId: expect.any(String) });
      expect(queuedFollowUp).toEqual({ ok: true, itemId: expect.any(String) });
      expect(controller.state().queue.items).toEqual([
        {
          id: expect.any(String),
          kind: "steer",
          text: '<skill name="review">\nCheck edge cases.\n</skill>\n\nfocus on auth',
        },
        {
          id: expect.any(String),
          kind: "followUp",
          text: '<skill name="review">\nCheck edge cases.\n</skill>',
        },
      ]);
      // Clear queue and finish run so we can start Manual Compaction
      controller.act("queue.dequeue", {});
      fakes.runs[0]?.settle(SUCCEEDED);
      await controller.idle();

      // During Manual Compaction, /skill:<name> is refused with compacting
      const compacting = await controller.act("session.compact", {});
      expect(compacting.ok).toBe(true);
      expect(
        await controller.act("session.submit", { text: "/skill:review", kind: "steer" }),
      ).toEqual({ ok: false, reason: { code: "compacting" }, message: expect.any(String) });
      expect(
        await controller.act("session.submit", { text: "/skill:missing", kind: "steer" }),
      ).toEqual({ ok: false, reason: { code: "compacting" }, message: expect.any(String) });
      compactions.end();
      await controller.idle();
    });
  });

  it("persists and displays expanded text, handles disable-model-invocation: true in /help, and refuses empty/failed expansion", async () => {
    await withTemporaryDirectory(async (dir) => {
      const manual = await writeSkillFile(
        dir,
        "release",
        "---\ndescription: Release checklist\ndisable-model-invocation: true\n---\nTag and publish.",
        {
          kind: "directory",
          source: "repo",
          disableModelInvocation: true,
          confinedToRepoRoot: true,
        },
      );
      const emptySkill = await writeSkillFile(dir, "empty", "---\ndescription: Empty\n---\n   ");
      const brokenSkill = await writeSkillFile(dir, "broken", "---\ndescription: Broken\n---\nhi");
      await unlink(brokenSkill.canonicalFilePath);

      const sessionFile = createSessionFile(sessionFileOptions(dir));
      const { controller, fakes, notices } = setup({
        root: dir,
        sessionFile,
        skills: [manual, emptySkill, brokenSkill],
      });

      // Attach TUI adapter to verify slashCommands projection, unknown_skill forwarding, and Session view display
      let latestModel: Parameters<Parameters<typeof attachTui>[1]>[0]["model"] | undefined;
      let capturedOnAction:
        | Parameters<Parameters<typeof attachTui>[1]>[0]["handlers"]["onAction"]
        | undefined;
      const attached = attachTui(controller, (props) => {
        latestModel = props.model;
        capturedOnAction = props.handlers.onAction;
        return {
          update(next) {
            latestModel = next;
          },
          emergencyTeardown() {},
          async unmount() {},
        };
      });

      expect(latestModel?.slashCommands?.find((entry) => entry.name === "skill:release")).toEqual({
        name: "skill:release",
        source: { kind: "skill", origin: "repo", disableModelInvocation: true },
        description: "Skill release",
        argumentHint: "[args]",
      });

      // TUI adapter forwards unknown_skill refusal unchanged, with the sentence the TUI does not read
      expect(
        await capturedOnAction?.("session.submit", { text: "/skill:ghost", kind: "steer" }),
      ).toEqual({
        ok: false,
        reason: { code: "unknown_skill", name: "ghost", message: 'Unknown Skill "ghost".' },
        ...{ message: 'There is no Skill named "ghost".' },
      });

      // /help renders Skills group with (repo, manual)
      expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual({
        ok: true,
        handled: true,
      });
      expect(
        notices().some((n) =>
          n.text.includes("Skills:\n  /skill:release [args] — Skill release (repo, manual)"),
        ),
      ).toBe(true);

      // Empty body + empty args -> empty_text
      expect(
        await controller.act("session.submit", { text: "/skill:empty", kind: "steer" }),
      ).toEqual({ ok: false, reason: { code: "empty_text" }, message: expect.any(String) });

      // Missing file on disk -> failed (never falls through raw /skill:broken)
      expect(
        await controller.act("session.submit", { text: "/skill:broken", kind: "steer" }),
      ).toMatchObject({ ok: false, reason: { code: "failed", message: expect.any(String) } });
      expect(fakes.runs).toHaveLength(0);

      // Explicit /skill:release expands and persists/displays expanded text
      const submitted = await controller.act("session.submit", {
        text: "/skill:release v1.2.3",
        kind: "steer",
      });
      expect(submitted).toEqual({ ok: true, runId: "run-1" });
      const expandedObjective = fakes.runs[0]?.objective ?? "";
      expect(expandedObjective).toContain('<skill name="release">');
      expect(expandedObjective).toContain(`Base directory: ${manual.canonicalBaseDir}`);
      expect(expandedObjective).toContain("Tag and publish.");
      expect(expandedObjective).toEndWith("</skill>\n\nv1.2.3");

      // Session view shows expanded text
      expect(
        latestModel?.sessionView.some(
          (row) => row.kind === "user" && row.text === expandedObjective,
        ),
      ).toBe(true);

      // Session file persists expanded text (not raw /skill:release)
      fakes.runs[0]?.settle(SUCCEEDED);
      await controller.idle();
      const lines = await savedLines(dir);
      const savedStart = lines.find((line) => line.type === "run_started");
      expect(savedStart).toBeDefined();
      expect(JSON.stringify(savedStart)).toContain(JSON.stringify(expandedObjective));
      expect(JSON.stringify(savedStart)).not.toContain("/skill:release");
      attached.detach();
    });
  });

  it("keeps ExtensionCommandContext.sendUserMessage strictly non-re-entrant for /skill:<name>", async () => {
    await withTemporaryDirectory(async (dir) => {
      const pdf = await writeSkillFile(dir, "pdf", "---\ndescription: PDF\n---\nExpanded body.");
      const { controller, fakes } = setup({ root: dir, skills: [pdf] });

      const reply = await controller.commandActions.sendUserMessage("/skill:pdf arg1");
      expect(reply).toEqual({ ok: true });
      expect(fakes.runs).toHaveLength(1);
      expect(fakes.runs[0]?.objective).toBe("/skill:pdf arg1");
      fakes.runs[0]?.settle(SUCCEEDED);
    });
  });
});

describe("SessionController Packages (ADR 0030 §5)", () => {
  const entry = (
    scope: "global" | "repository" | "temporary",
    identity: string,
    status: "installed" | "untrusted" | "pinned",
    counts = { extensions: 0, skills: 0, prompts: 0 },
  ) => ({
    scope,
    canonicalIdentity: `raw:${identity}`,
    redactedIdentity: identity,
    sourceType: "npm" as const,
    status,
    pinned: status === "pinned",
    filtered: false,
    counts,
    installedPath: `/secret/${identity}`,
  });

  const packages = {
    snapshot: () => [
      entry("temporary", "npm:temp", "installed"),
      entry("repository", "npm:repo", "untrusted"),
      entry("global", "npm:glob", "pinned", { extensions: 2, skills: 1, prompts: 3 }),
    ],
    repositoryTrust: () => "untrusted" as const,
  };

  it("shows /packages grouped by Package Scope as notices, also during an Agent Run", async () => {
    const { controller, notices } = setup({ packages });
    await controller.act("session.submit", { text: "task", kind: "steer" });

    expect(await controller.act("session.submit", { text: "/packages", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });

    const text = notices()
      .map((notice) => notice.text)
      .join("\n");
    expect(text).toContain(
      "Global packages:\n  npm:glob — pinned (2 extensions, 1 skill, 3 prompts)",
    );
    expect(text).toContain(
      "Repository packages:\n  npm:repo — untrusted (0 extensions, 0 skills, 0 prompts)",
    );
    expect(text).toContain("Temporary packages:\n  npm:temp — installed");
    expect(text.indexOf("Global")).toBeLessThan(text.indexOf("Repository"));
    expect(text.indexOf("Repository")).toBeLessThan(text.indexOf("Temporary"));
    expect(text).toContain("coding-agent packages install");
    expect(text).not.toContain("/secret/");
  });

  it("says so when no Package is configured", async () => {
    const { controller, notices } = setup();
    await controller.act("session.submit", { text: "/packages", kind: "steer" });
    expect(
      notices()
        .map((notice) => notice.text)
        .join("\n"),
    ).toContain("No Packages are configured.");
  });

  it("refuses /packages arguments with invalid_args", async () => {
    const { controller, notices } = setup({ packages });
    expect(
      await controller.act("session.submit", { text: "/packages list", kind: "steer" }),
    ).toMatchObject({ ok: false, reason: { code: "invalid_args", command: "packages" } });
    expect(notices()).toHaveLength(0);
  });

  it("returns redacted entries and the repository trust from packages.list", async () => {
    const { controller } = setup({
      packages,
      redact: (text) => text.replace("npm:temp", "npm:[x]"),
    });
    const reply = await controller.act("packages.list", {});
    expect(reply).toEqual({
      ok: true,
      repositoryTrust: "untrusted",
      packages: [
        {
          canonicalIdentity: "npm:[x]",
          scope: "temporary",
          sourceType: "npm",
          status: "installed",
          counts: { extensions: 0, skills: 0, prompts: 0 },
        },
        {
          canonicalIdentity: "npm:repo",
          scope: "repository",
          sourceType: "npm",
          status: "untrusted",
          counts: { extensions: 0, skills: 0, prompts: 0 },
        },
        {
          canonicalIdentity: "npm:glob",
          scope: "global",
          sourceType: "npm",
          status: "pinned",
          counts: { extensions: 2, skills: 1, prompts: 3 },
        },
      ],
    });
  });

  it("refuses extensions.cancelReload with no_reload while nothing reloads", async () => {
    const { controller } = setup();
    expect(await controller.act("extensions.cancelReload", {})).toMatchObject({
      ok: false,
      reason: { code: "no_reload" },
    });
  });

  it("shows redacted reload progress and aborts the Package signal on cancelReload", async () => {
    const gate = Promise.withResolvers<void>();
    let seen: AbortSignal | undefined;
    const { controller } = setup({
      redact: (text) => text.replace("token", "[x]"),
      extensions: {
        dispatchInput: passthroughInput,
        reload: async (_sessionId, control) => {
          seen = control.signal;
          control.onPackageProgress("Installing npm:token...");
          await gate.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });

    const reload = controller.act("extensions.reload", {});
    await Bun.sleep(0);
    expect(controller.state().reload).toEqual({ progress: "Installing npm:[x]..." });

    expect(await controller.act("extensions.cancelReload", {})).toEqual({ ok: true });
    expect(seen?.aborted).toBe(true);
    gate.resolve();
    expect(await reload).toMatchObject({ ok: true });
    expect(controller.state().reload).toBeUndefined();
  });

  it("installs after trust.decide with progress, and a cancel keeps the saved trust", async () => {
    const gate = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const decisions: string[] = [];
    let seen: AbortSignal | undefined;
    const { controller } = setup({
      projectTrust: {
        repoRoot: "/repo",
        state: () => ({ decision: "undecided", resources: [] }) as never,
        subscribe: () => () => {},
        decide: async (choice) => {
          decisions.push(choice);
          return { ok: true, state: {} as never };
        },
      },
      extensions: {
        dispatchInput: passthroughInput,
        reload: async (_sessionId, control) => {
          seen = control.signal;
          control.onPackageProgress("Installing npm:repo-tools...");
          await gate.promise;
          control.onPackageProgress(undefined);
          await loading.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });

    const decided = controller.act("trust.decide", { choice: "trust" });
    await Bun.sleep(0);
    expect(controller.state().reload).toEqual({ progress: "Installing npm:repo-tools..." });

    expect(await controller.act("extensions.cancelReload", {})).toEqual({ ok: true });
    expect(seen?.aborted).toBe(true);
    gate.resolve();
    await Bun.sleep(0);
    // The installs are over, so their line goes while the Extensions still load.
    expect(controller.state().reload).toEqual({});
    loading.resolve();

    expect(await decided).toMatchObject({ ok: true, reload: { ok: true } });
    expect(decisions).toEqual(["trust"]);
    expect(controller.state().reload).toBeUndefined();
  });

  it("publishes a state without reload when the reload after trust.decide is refused", async () => {
    const handler = Promise.withResolvers<void>();
    const { controller, updates } = setup({
      // A running Extension Command keeps the Session busy, so `idle` does not change.
      extensions: {
        dispatchInput: passthroughInput,
        listCommands: () => [{ extensionId: "ops", name: "deploy", description: "Deploy" }],
        dispatchCommand: async () => {
          await handler.promise;
          return undefined;
        },
      },
      projectTrust: {
        repoRoot: "/repo",
        state: () => ({ decision: "undecided", resources: [] }) as never,
        subscribe: () => () => {},
        decide: async () => ({ ok: true, state: {} as never }),
      },
    });

    await controller.act("session.submit", { text: "/deploy", kind: "steer" });
    expect(await controller.act("trust.decide", { choice: "trust" })).toMatchObject({
      ok: true,
      reload: { ok: false },
    });

    const published = updates.flatMap((update) => (update.type === "state" ? [update.state] : []));
    expect(published.at(-1)?.reload).toBeUndefined();
    handler.resolve();
  });

  const refusedPackages = <C extends string>(code: C) => ({
    ok: false as const,
    reason: { code },
    message: expect.any(String),
  });

  it("refuses /packages with compacting during Manual Compaction", async () => {
    const held = heldCompactions();
    const { controller, notices } = setup({ packages, compact: held.compact });
    await controller.act("session.compact", {});

    expect(await controller.act("session.submit", { text: "/packages", kind: "steer" })).toEqual(
      refusedPackages("compacting"),
    );
    expect(notices()).toHaveLength(0);
    held.end();
    await controller.idle();
  });

  it("refuses /packages with reloading during an Extension Reload", async () => {
    const gate = Promise.withResolvers<void>();
    const { controller } = setup({
      packages,
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => {
          await gate.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });
    const reload = controller.act("extensions.reload", {});
    await Bun.sleep(0);

    expect(await controller.act("session.submit", { text: "/packages", kind: "steer" })).toEqual(
      refusedPackages("reloading"),
    );
    gate.resolve();
    await reload;
  });

  it("refuses /packages and packages.list with stopping", async () => {
    const { controller } = setup({ packages });
    await controller.stop();

    expect(await controller.act("session.submit", { text: "/packages", kind: "steer" })).toEqual(
      refusedPackages("stopping"),
    );
    expect(await controller.act("packages.list", {})).toEqual(refusedPackages("stopping"));
  });
});
