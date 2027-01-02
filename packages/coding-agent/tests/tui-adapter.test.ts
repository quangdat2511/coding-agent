import { describe, expect, it } from "bun:test";
import type {
  AgentResult,
  AgentRun,
  AgentState,
  RunCommand,
  RunEvent,
  RunLimits,
} from "@coding-agent/agent-core";
import type { TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import type { PromptTemplate } from "../src/prompt-templates.ts";
import {
  createSessionController,
  type SessionSwitch,
  type SessionSwitcher,
} from "../src/session-controller.ts";
import { SettingsManager } from "../src/settings/manager.ts";
import { InMemorySettingsStorage } from "../src/settings/storage.ts";
import type { ExtensionCommandRegistration } from "../src/slash-commands.ts";
import { createProjectTrust } from "../src/trust/project-trust.ts";
import { InMemoryTrustStore } from "../src/trust/store.ts";
import { attachTui, type RequestArgumentCompletions } from "../src/tui-adapter.ts";
import { heldCompactions } from "./support/held-compactions.ts";

const LIMITS: RunLimits = {
  maxModelTurns: 8,
  maxToolCalls: 20,
  maxDurationMs: 60_000,
  maxConsecutiveRecoverableFailures: 3,
  cancellationGraceMs: 5_000,
};

const unusedOpenRun: OpenAgentRun = () => {
  throw new Error("openRun should not be called in this test");
};

const template = (
  name: string,
  description: string,
  origin: "cli" | "user" | "repo",
): PromptTemplate => ({
  name,
  description,
  body: `Body for ${name}: $1`,
  source: origin,
  filePath: `/prompts/${name}.md`,
});

describe("attachTui slashCommands and argument completions", () => {
  it("projects slashCommands into TuiModel on mount and updates them after extensions.reload", async () => {
    let currentCommands: readonly ExtensionCommandRegistration[] = [
      { extensionId: "ext-a", name: "deploy", description: "Deploy app", argumentHint: "<env>" },
    ];
    let currentTemplates: readonly PromptTemplate[] = [template("review", "Review diff", "repo")];

    const controller = createSessionController({
      session: { id: "11111111-1111-4111-8111-111111111111", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
      promptTemplates: currentTemplates,
      reloadPromptTemplates: async () => ({
        templates: currentTemplates,
        diagnostics: [],
      }),
      extensions: {
        dispatchInput: async (ev) => ({ action: "continue", text: ev.text, transformed: false }),
        listCommands: () => currentCommands,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "sys",
        }),
      },
    });

    let latestModel: TuiModel | undefined;
    const { detach } = attachTui(controller, (props): TuiHandle => {
      latestModel = props.model;
      return {
        update(next) {
          latestModel = next;
        },
        emergencyTeardown() {},
        async unmount() {},
      };
    });

    try {
      expect(latestModel?.slashCommands?.map((entry) => entry.name)).toEqual([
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
        "deploy",
        "review",
      ]);

      currentCommands = [{ extensionId: "ext-b", name: "status", description: "Show status" }];
      currentTemplates = [template("triage", "Triage issue", "cli")];
      const reloaded = await controller.act("extensions.reload", {});
      expect(reloaded.ok).toBe(true);

      expect(latestModel?.slashCommands?.map((entry) => entry.name)).toEqual([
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
        "status",
        "triage",
      ]);
      expect(latestModel?.slashCommands?.find((entry) => entry.name === "triage")?.source).toEqual({
        kind: "prompt",
        origin: "cli",
      });
    } finally {
      detach();
    }
  });

  it("forwards requestArgumentCompletions to renderTui's onRequestArgumentCompletions", async () => {
    const controller = createSessionController({
      session: { id: "22222222-2222-4222-8222-222222222222", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
    });

    const calls: Array<{ command: string; prefix: string; aborted: boolean }> = [];
    let capturedCallback: RequestArgumentCompletions | undefined;

    const { detach } = attachTui(
      controller,
      (props): TuiHandle => {
        capturedCallback = props.onRequestArgumentCompletions;
        return { update() {}, emergencyTeardown() {}, async unmount() {} };
      },
      {
        requestArgumentCompletions: async (command, argumentPrefix, signal) => {
          calls.push({ command, prefix: argumentPrefix, aborted: signal.aborted });
          return [{ value: "staging", label: "staging" }];
        },
      },
    );

    try {
      expect(capturedCallback).toBeDefined();
      const ac = new AbortController();
      const result = await capturedCallback?.("deploy", "st", ac.signal);
      expect(result).toEqual([{ value: "staging", label: "staging" }]);
      expect(calls).toEqual([{ command: "deploy", prefix: "st", aborted: false }]);
    } finally {
      detach();
    }
  });
});

const FAILED_RESULT: AgentResult = {
  runId: "run-1",
  outcome: "failed",
  failure: { code: "MODEL_FAILURE", message: "boom" },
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
} as unknown as AgentResult;

function createControllableOpenRun() {
  const runs: Array<{ settle: (result: AgentResult) => void }> = [];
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
        occurredAt: "2026-12-12T00:00:01.000Z",
        data: { result },
      });
      resultDeferred.resolve(result);
    };

    const run: AgentRun = {
      snapshot: () =>
        ({
          runId: id,
          phase: settled ? "failed" : objective === undefined ? "ready" : "streaming_model",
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
            occurredAt: "2026-12-12T00:00:00.000Z",
            data: { task: command.task, carriedMessages: 0 },
          });
          return { accepted: true, sequence };
        }
        return { accepted: true, sequence };
      },
      result: () => resultDeferred.promise,
    };

    runs.push({ settle });
    return { ok: true, run };
  };
  return { openRun, runs };
}

function createFakeSwitcher(openRun: OpenAgentRun): {
  switcher: SessionSwitcher;
  switched: string[];
} {
  const switched: string[] = [];
  let nextIndex = 1;
  const makeOpened = (id: string): SessionSwitch => ({
    model: { provider: "google", id: "gemini-test" },
    openRun,
    open: () => ({ id, systemPrompt: "sys" }),
    commit() {
      switched.push(id);
    },
    abandon() {},
  });
  const switcher: SessionSwitcher = {
    async list() {
      return [
        {
          id: "saved-session-1",
          name: "Previous work",
          lastActivity: Date.parse("2026-12-12T00:00:00.000Z"),
          status: { kind: "free" },
        },
      ];
    },
    async openNew() {
      return { ok: true, opened: makeOpened(`new-session-${nextIndex++}`) };
    },
    async resume(sessionId) {
      return { ok: true, opened: makeOpened(sessionId) };
    },
  };
  return { switcher, switched };
}

describe("attachTui ClientAction flows", () => {
  it("passes open_picker, confirm_new, and confirm_quit through to the TUI and completes each confirmation flow", async () => {
    const fakes = createControllableOpenRun();
    const { switcher, switched } = createFakeSwitcher(fakes.openRun);
    const controller = createSessionController({
      session: { id: "33333333-3333-4333-8333-333333333333", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fakes.openRun,
      sessions: switcher,
    });

    let latestModel: TuiModel | undefined;
    let handlers: TuiHandlers | undefined;
    const { detach } = attachTui(controller, (props): TuiHandle => {
      latestModel = props.model;
      handlers = props.handlers;
      return {
        update(next) {
          latestModel = next;
        },
        emergencyTeardown() {},
        async unmount() {},
      };
    });

    try {
      // 1. /resume -> open_picker -> session.list
      const resumeReply = await handlers?.onAction("session.submit", {
        text: "/resume",
        kind: "steer",
      });
      expect(resumeReply).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_picker" },
      });
      const listed = await handlers?.onAction("session.list", {});
      expect(listed).toMatchObject({
        ok: true,
        sessions: [{ id: "saved-session-1", name: "Previous work" }],
      });

      // Queue 1 waiting follow-up by failing a run while follow-up is queued.
      await handlers?.onAction("session.submit", { text: "start task", kind: "steer" });
      await handlers?.onAction("session.submit", { text: "waiting follow-up", kind: "followUp" });
      fakes.runs[0]?.settle(FAILED_RESULT);
      await controller.idle();
      expect(latestModel?.queue.items).toHaveLength(1);

      // 2. /new with waiting follow-ups -> confirm_new -> session.new({ discard: 1 })
      const newReply = await handlers?.onAction("session.submit", {
        text: "/new",
        kind: "steer",
      });
      expect(newReply).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "confirm_new", count: 1 },
      });
      expect(switched).toEqual([]);
      const confirmedNew = await handlers?.onAction("session.new", { discard: 1 });
      expect(confirmedNew).toMatchObject({ ok: true });
      expect(switched).toEqual(["new-session-1"]);
      expect(latestModel?.session.id).toBe("new-session-1");
      expect(latestModel?.queue.items).toHaveLength(0);

      // Queue 1 waiting follow-up in the new session for /quit confirmation.
      await handlers?.onAction("session.submit", { text: "second task", kind: "steer" });
      await handlers?.onAction("session.submit", { text: "pending follow-up", kind: "followUp" });
      fakes.runs[1]?.settle(FAILED_RESULT);
      await controller.idle();
      expect(latestModel?.queue.items).toHaveLength(1);

      // 3. /quit with waiting follow-ups -> confirm_quit -> app.quit({ discard: 1 })
      let quitResolved = false;
      void controller.quitRequested.then(() => {
        quitResolved = true;
      });
      const quitReply = await handlers?.onAction("session.submit", {
        text: "/quit",
        kind: "steer",
      });
      expect(quitReply).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "confirm_quit", count: 1 },
      });
      await Promise.resolve();
      expect(quitResolved).toBe(false);

      const confirmedQuit = handlers?.onAction("app.quit", { discard: 1 });
      expect(confirmedQuit).toEqual({ ok: true });
      await controller.quitRequested;
      expect(quitResolved).toBe(true);
    } finally {
      detach();
    }
  });
});

describe("attachTui Manual Compaction", () => {
  it("maps the running compaction into TuiModel, and drops it once its entry is in the Session view", async () => {
    const held = heldCompactions();
    const controller = createSessionController({
      session: { id: "11111111-1111-4111-8111-111111111111", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
      compact: held.compact,
      ids: { next: (kind) => `${kind}-1` },
      now: () => "2026-12-13T08:00:00.000Z",
    });
    const models: TuiModel[] = [];
    const { detach } = attachTui(controller, (props): TuiHandle => {
      models.push(props.model);
      return {
        update(next) {
          models.push(next);
        },
        emergencyTeardown() {},
        async unmount() {},
      };
    });

    try {
      expect(models.at(-1)?.compaction).toBeUndefined();
      expect(await controller.act("session.compact", {})).toEqual({
        ok: true,
        compactionId: "compaction-1",
      });
      expect(models.at(-1)?.compaction).toEqual({
        id: "compaction-1",
        startedAt: Date.parse("2026-12-13T08:00:00.000Z"),
      });

      held.end();
      await controller.idle();

      const shownRow = models.findIndex((model) =>
        model.sessionView.some((entry) => entry.id === "compaction-1"),
      );
      expect(shownRow).toBeGreaterThan(-1);
      expect(models.at(-1)?.compaction).toBeUndefined();
      expect(models.slice(shownRow + 1).every((model) => model.compaction === undefined)).toBe(
        true,
      );
    } finally {
      detach();
    }
  });
});

describe("attachTui settings", () => {
  it("carries open_settings, settings.get and settings.update between the TUI and the controller", async () => {
    const storage = new InMemorySettingsStorage();
    const controller = createSessionController({
      session: { id: "44444444-4444-4444-8444-444444444444", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
      settings: await SettingsManager.fromStorage(storage, { env: {} }),
    });
    let handlers: TuiHandlers | undefined;
    const { detach } = attachTui(controller, (props): TuiHandle => {
      handlers = props.handlers;
      return { update() {}, emergencyTeardown() {}, async unmount() {} };
    });

    try {
      expect(
        await handlers?.onAction("session.submit", { text: "/settings", kind: "steer" }),
      ).toEqual({ ok: true, handled: true, clientAction: { type: "open_settings" } });

      const opened = await handlers?.onAction("settings.get", {});
      const steeringMode = expect.objectContaining({
        key: "steeringMode",
        effectiveValue: "one-at-a-time",
        effectiveSource: "default",
      });
      expect(opened).toMatchObject({ ok: true, snapshot: { globalFile: {}, repoFile: {} } });
      expect(opened?.ok && opened.snapshot.entries).toContainEqual(steeringMode);

      const changed = await handlers?.onAction("settings.update", {
        key: "steeringMode",
        scope: "global",
        value: "all",
      });
      expect(changed).toMatchObject({ ok: true, persisted: true });
      expect(changed?.ok && changed.snapshot.entries).toContainEqual(
        expect.objectContaining({
          key: "steeringMode",
          effectiveValue: "all",
          effectiveSource: "global",
        }),
      );
      expect(storage.text("global")).toBe('{\n  "steeringMode": "all"\n}\n');

      expect(
        await handlers?.onAction("settings.update", {
          key: "scopedModels",
          scope: "global",
          value: null,
        }),
      ).toEqual({
        ok: false,
        reason: { code: "read_only" },
        // The sentence of the refusal, which the TUI does not read.
        ...{ message: "This setting is read-only here; edit it in settings.json." },
      });
    } finally {
      detach();
    }
  });
});

// ADR 0020 §7.1, ADR 0025 §4.3: the adapter copies the Project Trust of the controller's state into
// `TuiModel.projectTrust` and forwards the Trust dialog's choice. It decides nothing.
describe("attachTui Project Trust", () => {
  const DECIDED_AT = "2026-12-21T07:40:00.000Z";

  async function resolvedTrust() {
    const store = new InMemoryTrustStore({ platform: "linux", now: () => new Date(DECIDED_AT) });
    const projectTrust = createProjectTrust({
      repoRoot: "/repo",
      store,
      defaultProjectTrust: () => "ask",
      platform: "linux",
    });
    projectTrust.registerResource({
      id: "extensions",
      label: "Repository Extensions",
      detect: async () => [
        "/repo/.coding-agent/extensions/deploy.ts",
        "/repo/.coding-agent/extensions/sk-pasted.ts",
      ],
    });
    projectTrust.registerResource({ id: "settings", label: "Settings", detect: async () => [] });
    await projectTrust.refresh();
    return projectTrust;
  }

  const redact = (text: string) => text.replaceAll("sk-pasted", "[redacted]");

  function attached(controller: ReturnType<typeof createSessionController>) {
    let mounted: TuiModel | undefined;
    let latest: TuiModel | undefined;
    let handlers: TuiHandlers | undefined;
    const { detach } = attachTui(
      controller,
      (props): TuiHandle => {
        mounted = props.model;
        latest = props.model;
        handlers = props.handlers;
        return {
          update(next) {
            latest = next;
          },
          emergencyTeardown() {},
          async unmount() {},
        };
      },
      { redact },
    );
    return {
      detach,
      mounted: () => mounted,
      latest: () => latest,
      act: ((id, args) => handlers?.onAction(id, args as never)) as TuiHandlers["onAction"],
    };
  }

  it("mounts asking, forwards /trust and trust.decide, and follows Project Trust across a Session switch", async () => {
    const projectTrust = await resolvedTrust();
    const fakes = createControllableOpenRun();
    const { switcher } = createFakeSwitcher(fakes.openRun);
    const controller = createSessionController({
      session: { id: "44444444-4444-4444-8444-444444444444", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fakes.openRun,
      sessions: switcher,
      projectTrust,
      redact,
      reloadSettings: async () => {
        await projectTrust.refresh();
        return [];
      },
      extensions: {
        dispatchInput: async (ev) => ({ action: "continue", text: ev.text, transformed: false }),
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "sys",
        }),
      },
    });
    const tui = attached(controller);

    try {
      // With `ask` set, the TUI mounts with the Trust dialog showing. A resource with no path is
      // not listed, and the controller redacts the paths.
      expect(tui.mounted()?.projectTrust).toEqual({
        repoRoot: "/repo",
        state: { decision: "undecided", source: "none" },
        resources: [
          {
            label: "Repository Extensions",
            paths: [
              "/repo/.coding-agent/extensions/deploy.ts",
              "/repo/.coding-agent/extensions/[redacted].ts",
            ],
          },
        ],
        ask: true,
      });

      expect(await tui.act("session.submit", { text: "/trust", kind: "steer" })).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_trust" },
      });

      expect(await tui.act("trust.decide", { choice: "trust" })).toMatchObject({
        ok: true,
        reload: { ok: true },
      });
      expect(tui.latest()?.projectTrust).toMatchObject({
        state: { decision: "trusted", source: "saved", decidedAt: DECIDED_AT },
        ask: false,
      });

      // Project Trust belongs to the process, so a new Session keeps it.
      expect(await tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
      expect(tui.latest()?.session.id).toBe("new-session-1");
      expect(tui.latest()?.projectTrust?.state.decision).toBe("trusted");
    } finally {
      tui.detach();
    }

    // Detached, a change in Project Trust no longer reaches the TUI.
    await projectTrust.decide("distrust");
    expect(tui.latest()?.projectTrust?.state.decision).toBe("trusted");
  });

  it("draws a change that Project Trust tells its listeners, such as Esc's later", async () => {
    const projectTrust = await resolvedTrust();
    const controller = createSessionController({
      session: { id: "55555555-5555-4555-8555-555555555555", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
      projectTrust,
    });
    const tui = attached(controller);
    try {
      expect(await tui.act("trust.decide", { choice: "later" })).toEqual({ ok: true });
      expect(tui.latest()?.projectTrust).toMatchObject({
        state: { decision: "undecided", source: "none" },
        ask: false,
      });
    } finally {
      tui.detach();
    }
  });

  it("leaves projectTrust out of the model when it is given no Project Trust", () => {
    const controller = createSessionController({
      session: { id: "66666666-6666-4666-8666-666666666666", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: unusedOpenRun,
    });
    const tui = attached(controller);
    try {
      expect(tui.mounted()).toBeDefined();
      expect(tui.mounted()?.projectTrust).toBeUndefined();
    } finally {
      tui.detach();
    }
  });
});

it("counts projected Session view entries for diagnostics, skipping model turn events", async () => {
  const event = { runId: "run", occurredAt: "2026-12-12T00:00:00.000Z" };
  const model = { provider: "google", id: "gemini-test", name: "Gemini" };
  const controller = createSessionController({
    session: {
      id: "session",
      systemPrompt: "",
      log: [
        {
          ...event,
          type: "run_started",
          sequence: 1,
          data: { task: { objective: "hello" }, carriedMessages: 0 },
        },
        {
          ...event,
          type: "model_turn_started",
          sequence: 2,
          data: { model, modelTurnId: "turn", index: 0 },
        },
      ],
    },
    root: "/repo",
    limits: LIMITS,
    writeBugReport: async (_, tui) => ({ ok: true, path: String(tui.sessionViewEntryCount) }),
  });
  const { detach } = attachTui(controller, () => ({
    update() {},
    emergencyTeardown() {},
    async unmount() {},
  }));
  expect(await controller.act("bugReport.write", {})).toEqual({ ok: true, path: "1" });
  detach();
});
