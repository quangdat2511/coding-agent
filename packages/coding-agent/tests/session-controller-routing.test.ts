import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunRequest,
  type ModelAgentRuns,
  sessionRunModelOf,
  virtualRunModelOf,
} from "../src/agent-run-factory.ts";
import type { SessionModelConfig } from "../src/model-port.ts";
import { type ModelId, RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  ROUTING_UNDER_WAY,
  type SessionControllerOptions,
  type SessionSwitch,
  type SessionSwitcher,
} from "../src/session-controller.ts";
import { createSessionExporter } from "../src/session-export.ts";
import { createSessionFile } from "../src/session-file.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import {
  ROUTING_CANCELLED,
  type RouteOutcome,
  type RouteRequest,
} from "../src/virtual-model-routing.ts";
import { waitFor } from "./support/fake-tui.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import { SAVED_SESSION_ID, savedLines, sessionFileOptions } from "./support/session-file.ts";

const ROUTER = { provider: "router", id: "auto" };
const FLASH = { provider: "google", id: "gemini-flash" };
const KEPT = "Kept router/auto: it failed to pick a model: no idea";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const configOf = ({ provider, id }: ModelId): SessionModelConfig => ({
  model: { provider, id, name: id },
  bindModel: () => undefined,
  sampling: { maxOutputTokens: null, temperature: null },
});

const picked = (fields: Partial<Extract<RouteOutcome, { ok: true }>> = {}): RouteOutcome => ({
  ok: true,
  model: { ...configOf(FLASH), thinkingLevel: "low" },
  acceptState: () => undefined,
  ...fields,
});

// A Session on a Virtual Model whose routing waits for the test.
async function start(
  selected: "virtual" | "physical" = "virtual",
  rebuildSystemPrompt?: NonNullable<SessionControllerOptions["extensions"]>["rebuildSystemPrompt"],
  {
    sessions,
    holdAborted = false,
    switchesSessions,
  }: { sessions?: SessionSwitcher; holdAborted?: boolean; switchesSessions?: boolean } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), "coding-agent-routing-"));
  folders.push(folder);
  const requests: AgentRunRequest[] = [];
  const agent = scriptedAgent({ requests });
  const routes: { request: RouteRequest; end: (outcome: RouteOutcome) => void }[] = [];
  const prepare = (config: SessionModelConfig): ModelAgentRuns => ({
    modelConfig: config,
    selection: {
      model: { provider: config.model.provider, id: config.model.id },
      ...(config.thinkingLevel === undefined ? {} : { thinkingLevel: config.thinkingLevel }),
    },
    open: (request) => {
      const opened = agent.open(request, config.model);
      return opened.ok ? { ...opened, turnOutputCap: null } : opened;
    },
    get model(): never {
      throw new Error("no naming here");
    },
    contextWindow: () => 1_000,
    compact: () => ({ started: false }),
  });
  let items = 0;
  let submissions = 0;
  const pages = join(folder, "pages");
  // Runs after the Action was accepted and before the exporter reads the Session file.
  let beforeExport = async (): Promise<void> => undefined;
  const exporter = createSessionExporter({
    folder: sessionFileOptions(folder).folder,
    cwd: pages,
    redact: (text) => text,
    buildInfo: { version: "0.0.0", commit: null },
    now: () => "2026-12-24T00:00:00.000Z",
  });
  const controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: "Test.",
      file: createSessionFile(sessionFileOptions(folder)),
    },
    root: "/repo",
    ...(sessions === undefined ? {} : { sessions }),
    ...(switchesSessions === undefined ? {} : { switchesSessions }),
    ...(rebuildSystemPrompt === undefined
      ? {}
      : {
          extensions: {
            dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
            rebuildSystemPrompt,
          },
        }),
    limits: RUN_LIMITS_BY_PROFILE.default,
    ...(selected === "virtual"
      ? virtualRunModelOf(ROUTER, "high")
      : sessionRunModelOf(prepare(configOf(FLASH)))),
    models: {
      check: (model) =>
        model.provider === "router"
          ? { ok: false, code: "not_found", message: "not a known model" }
          : { ok: true, value: configOf(model) },
      prepare,
      virtual: {
        has: ({ provider }) => provider === "router",
        route: (request) =>
          new Promise((resolve) => {
            routes.push({ request, end: resolve });
            if (holdAborted) return;
            request.signal.addEventListener("abort", () =>
              resolve({ ok: false, cancelled: true, message: ROUTING_CANCELLED }),
            );
          }),
      },
    },
    exportSession: async (...asked) => {
      await beforeExport();
      return await exporter(...asked);
    },
    newItemId: () => `queued-${++items}`,
    newSubmissionId: () => `submission-${++submissions}`,
    systemPromptAndToolsTokens: () => 0,
  });
  const log: SessionLogEntry[] = [];
  controller.subscribe((update: ControllerUpdate) => {
    if (update.type === "appended") log.push(update.entry);
  });
  const submit = (text: string) => controller.act("session.submit", { text, kind: "followUp" });
  // Ends the active run at its Approval.
  const settle = async (decision: "allow" | "cancel" = "allow") => {
    let approvalId = "";
    let runId = "";
    await waitFor(() => {
      const last = log.findLast((entry) => entry.type === "approval_requested");
      if (last?.type !== "approval_requested" || last.runId !== controller.state().run?.id) {
        return false;
      }
      approvalId = last.data.approvalId;
      runId = last.runId;
      return true;
    }, "an Approval");
    if (decision === "cancel") await controller.act("run.cancel", { runId });
    else await controller.act("run.resolveApproval", { runId, approvalId, decision });
  };
  const routed = async (count: number) => {
    await waitFor(() => routes.length === count, `routing ${count}`);
    const route = routes[count - 1];
    if (route === undefined) throw new Error("no routing");
    return route;
  };
  const records = async () =>
    (await savedLines(folder)).map(({ record, type }) => (record === "event" ? type : record));
  const notices = () => log.flatMap((e) => (e.type === "session_notice" ? [e.text] : []));
  return {
    controller,
    log,
    requests,
    submit,
    settle,
    routed,
    records,
    notices,
    folder,
    pages: () => readdir(pages).catch((): string[] => []),
    holdExport: (hold: () => Promise<void>) => {
      beforeExport = hold;
    },
  };
}

const routingCall = (submissionId = "submission-1") => ({
  occurredAt: "2026-12-24T00:00:00.000Z",
  callId: "call-1",
  submissionId,
  virtualModel: ROUTER,
  physicalModel: FLASH,
  subscriptionBacked: false,
});

describe("a Coding Task on a Virtual Model", () => {
  it("gets the system prompt of tools that changed while the model was picked", async () => {
    const session = await start("virtual", async () => ({
      ok: true,
      systemPrompt: "Rebuilt.",
      toolNames: ["mcp_echo"],
    }));
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    session.controller.toolRegistryChanged();
    end(picked());
    expect(await reply).toMatchObject({ ok: true });
    expect(session.requests.map(({ systemPrompt }) => systemPrompt)).toEqual(["Rebuilt."]);
    await session.settle();
  });

  it("accepts no state and opens no Agent Run when that system prompt cannot be built", async () => {
    let accepted = false;
    const session = await start("virtual", async () => ({ ok: false, message: "no prompt" }));
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    session.controller.toolRegistryChanged();
    end(
      picked({
        acceptState: () => {
          accepted = true;
        },
      }),
    );
    expect(await reply).toMatchObject({ ok: false, reason: { code: "failed" } });
    expect(accepted).toBe(false);
    expect(session.requests).toEqual([]);
  });

  it("is saved before routing, then runs on the picked model while the selection stays", async () => {
    const session = await start();
    const reply = session.submit("Fix it");
    const { request, end } = await session.routed(1);

    expect(request).toMatchObject({
      virtualModel: ROUTER,
      submissionId: "submission-1",
      prompt: "Fix it",
      thinkingLevel: "high",
    });
    expect(request).not.toHaveProperty("lastPhysicalModel");
    expect(await session.records()).toEqual([
      "header",
      "system_prompt",
      "session_model_selected",
      "coding_task_submitted",
    ]);
    expect((await savedLines(session.folder))[2]).toMatchObject({ model: ROUTER, kind: "virtual" });
    expect(session.controller.state().run).toBeUndefined();

    request.calls.started(routingCall());
    request.calls.completed({
      ...routingCall(),
      outcome: "completed",
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 },
      },
      accountingComplete: true,
    });
    expect(session.controller.state().session.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      costUsd: 0.2,
    });
    let runsAtAccept = -1;
    end(
      picked({
        notice: "Adjusted Thinking Level from high to low for google/gemini-flash.",
        acceptState: () => {
          runsAtAccept = session.requests.length;
        },
      }),
    );
    expect(await reply).toMatchObject({ ok: true, runId: expect.any(String) });
    expect(runsAtAccept).toBe(0);
    expect(session.notices()).toEqual([
      "Adjusted Thinking Level from high to low for google/gemini-flash.",
    ]);
    const { run, session: shown } = session.controller.state();
    expect(run?.selection).toEqual({ model: FLASH, thinkingLevel: "low" });
    expect(run?.virtualSelection).toEqual({ model: ROUTER, thinkingLevel: "high" });
    expect(shown).toMatchObject({ model: ROUTER, virtual: true, thinkingLevel: "high" });
    await session.settle();
    await session.controller.idle();

    expect(session.controller.state().session.lastRun).toEqual({
      model: FLASH,
      thinkingLevel: "low",
    });
    await session.controller.act("thinking.set", { level: "max" });
    expect(session.controller.state().session.lastRun).toBeUndefined();
    // The physical Context Window is the one that the next request is measured against.
    expect(session.controller.state().session.context?.window).toBe(1_000);
    const records = await session.records();
    expect(records.slice(4, 7)).toEqual([
      "routing_call_started",
      "routing_call_completed",
      "run_started",
    ]);

    const next = session.submit("And this");
    const second = await session.routed(2);
    expect(second.request.lastPhysicalModel).toEqual(FLASH);
    second.end(picked());
    await next;
    await session.controller.act("model.select", FLASH);
    expect(session.controller.state().run?.virtualSelection?.model).toEqual(ROUTER);
    await session.controller.act("model.select", ROUTER);
    await session.settle("cancel");
    await session.controller.idle();
    expect(session.controller.state().session.lastRun).toBeUndefined();
    expect(
      (await session.records()).filter((record) => record === "session_model_selected"),
    ).toHaveLength(3);
  });

  it("does not start when no model is picked, keeps the selection and gives the reason", async () => {
    const session = await start();
    const reply = session.submit("Fix it");
    const { request, end } = await session.routed(1);
    request.calls.completed({ ...routingCall(), outcome: "failed", accountingComplete: false });
    end({ ok: false, cancelled: false, message: KEPT });

    expect(await reply).toEqual({
      ok: false,
      reason: { code: "failed", message: KEPT },
      message: expect.any(String),
    });
    await session.controller.idle();
    expect(session.requests).toEqual([]);
    expect(session.controller.state().session.model).toMatchObject(ROUTER);
    // The failed call may have cost something, so the cost of the Session is not known.
    expect(session.controller.state().session.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect((await savedLines(session.folder)).at(-1)).toMatchObject({
      record: "coding_task_not_started",
      submissionId: "submission-1",
      reason: KEPT,
    });
    // The Session goes on.
    const again = session.submit("Fix it");
    (await session.routed(2)).end(picked());
    expect(await again).toMatchObject({ ok: true });
    await session.settle();
    await session.controller.idle();
  });

  it("refuses what would change the Session while the model is being picked", async () => {
    const session = await start();
    const { controller } = session;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    const refusal = {
      ok: false,
      reason: { code: "failed", message: ROUTING_UNDER_WAY },
      message: expect.any(String),
    } as const;

    expect(await session.submit("Another")).toEqual(refusal);
    expect(await controller.act("model.select", FLASH)).toEqual(refusal);
    expect(await controller.act("model.cycle", { direction: "next" })).toEqual(refusal);
    expect(await controller.act("thinking.set", { level: null })).toEqual(refusal);
    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual(refusal);
    expect(
      await controller.act("settings.update", {
        key: "compaction.enabled",
        scope: "repo",
        value: false,
      }),
    ).toEqual(refusal);
    expect(await controller.act("session.compact", {})).toEqual(refusal);
    const reloadRefusal = {
      ok: false,
      reason: { code: "routing_active" },
      message: expect.any(String),
    } as const;
    expect(await controller.act("extensions.reload", {})).toEqual(reloadRefusal);
    expect(await session.submit("/reload")).toEqual(reloadRefusal);
    expect(await controller.commandActions.reload()).toEqual({
      ok: false,
      code: "routing_active",
    });
    // The current Session is no switch, so it ends no routing.
    expect(
      await controller.act("session.resume", { sessionId: SAVED_SESSION_ID, discard: 0 }),
    ).toMatchObject({ ok: false, reason: { code: "current" } });
    expect(await session.submit("/resume")).toMatchObject({
      ok: true,
      clientAction: { type: "open_picker" },
    });
    expect(await controller.commandActions.sendUserMessage("Another")).toEqual({
      ok: false,
      code: "failed",
      message: ROUTING_UNDER_WAY,
    });

    end(picked());
    expect(await reply).toMatchObject({ ok: true });
    await session.settle();
    await controller.idle();
    expect(session.requests).toHaveLength(1);
  });

  it("exports no page while the model is being picked, by /export or by the Action", async () => {
    const session = await start();
    const { controller } = session;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    const refusal = {
      ok: false,
      reason: { code: "task_starting" },
      message: expect.any(String),
    } as const;

    expect(await session.submit("/export")).toEqual(refusal);
    expect(await controller.act("session.export", {})).toEqual(refusal);
    expect(await session.pages()).toEqual([]);

    end(picked());
    await reply;
    expect(await session.submit("/export")).toMatchObject({ ok: true, handled: true });
    expect(await session.pages()).toHaveLength(1);
    await session.settle();
  });

  it.each(["virtual", "physical"] as const)(
    "exports no page when a Coding Task on a %s model comes before the Session file is read",
    async (selected) => {
      const session = await start(selected);
      const first = session.submit("First");
      if (selected === "virtual") (await session.routed(1)).end(picked());
      await first;
      await session.settle();
      await session.controller.idle();

      let second: ReturnType<typeof session.submit> | undefined;
      session.holdExport(async () => {
        second = session.submit("Second");
        if (selected === "virtual") await session.routed(2);
      });
      const exported = await session.submit("/export");
      const shown = await Promise.all(
        (await session.pages()).map((page) =>
          readFile(join(session.folder, "pages", page), "utf8"),
        ),
      );
      expect(shown.join("")).not.toContain("Coding Agent stopped first");
      if (selected === "virtual") {
        expect(exported).toEqual({
          ok: false,
          reason: { code: "task_starting" },
          message: expect.any(String),
        });
        expect(shown).toEqual([]);
        (await session.routed(2)).end(picked());
      }
      expect(await second).toMatchObject({ ok: true });
      await session.settle();
    },
  );

  it("asks before /quit discards Follow-ups while the model is being picked", async () => {
    const session = await start();
    const { controller } = session;
    const first = session.submit("first");
    (await session.routed(1)).end(picked());
    await first;
    await session.submit("second");
    await session.submit("third");
    await session.settle();
    const { request } = await session.routed(2);

    expect(await session.submit("/quit")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_quit", count: 1 },
    });
    expect(request.signal.aborted).toBe(false);
    expect(controller.act("app.quit", { discard: 1 })).toEqual({ ok: true });
    expect(request.signal.aborted).toBe(true);
    await controller.idle();
  });

  it.each(["quit", "/quit", "signal"] as const)(
    "is recorded as not started on a %s",
    async (how) => {
      const session = await start();
      const { controller } = session;
      const reply = session.submit("Fix it");
      const { request } = await session.routed(1);
      if (how === "quit") {
        expect(controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
      } else if (how === "/quit") {
        expect(await session.submit("/quit")).toEqual({ ok: true, handled: true });
      } else {
        controller.stop("SIGTERM");
      }
      expect(request.signal.aborted).toBe(true);
      expect((await reply).ok).toBe(false);
      await controller.idle();
      expect(session.requests).toEqual([]);
      expect((await savedLines(session.folder)).at(-1)).toMatchObject({
        record: "coding_task_not_started",
        reason: ROUTING_CANCELLED,
      });
    },
  );

  it("routes each Follow-up, and puts one back when no model is picked", async () => {
    const session = await start();
    const { controller } = session;
    const first = session.submit("first");
    (await session.routed(1)).end(picked());
    await first;
    expect(await session.submit("second")).toEqual({ ok: true, itemId: "queued-1" });
    expect(await session.submit("third")).toEqual({ ok: true, itemId: "queued-2" });
    await session.settle();

    const { request, end } = await session.routed(2);
    expect(request.prompt).toBe("second");
    let idle = false;
    void controller.idle().then(() => {
      idle = true;
    });
    expect(controller.act("queue.sendNow", { itemId: "queued-2" })).toEqual({
      ok: false,
      reason: { code: "failed", message: ROUTING_UNDER_WAY },
      message: expect.any(String),
    });
    // The end of an edit starts nothing while the model is being picked.
    controller.act("queue.edit", { itemId: "queued-2" });
    controller.act("queue.editEnd", { itemId: "queued-2" });
    await Bun.sleep(0);
    expect(idle).toBe(false);
    end({ ok: false, cancelled: false, message: KEPT });
    await controller.idle();

    expect(controller.state().queue).toMatchObject({
      items: [{ text: "second" }, { text: "third" }],
      waiting: "failed",
    });
    expect(session.notices()).toEqual([
      `The next Follow-up could not start: ${KEPT}. It is back at the head of the queue.`,
    ]);
    expect(controller.act("queue.sendNow", { itemId: "queued-1" })).toEqual({ ok: true });
    (await session.routed(3)).end(picked());
    await session.settle("cancel");
    await controller.idle();
    expect(session.requests).toHaveLength(2);
  });
});

describe("idle while a Virtual Model picks (ADR 0025 §5.8)", () => {
  it("stays false while the model is being picked, until the run it opens settles", async () => {
    const session = await start();
    const { controller } = session;
    expect(controller.state().idle).toBe(true);
    const first = session.submit("first");
    const { end } = await session.routed(1);
    // No Agent Run is open yet.
    expect(controller.state().run).toBeUndefined();
    expect(controller.state().idle).toBe(false);
    end(picked());
    await first;
    expect(controller.state()).toMatchObject({ idle: false, run: { id: expect.any(String) } });
    await session.settle();
    await controller.idle();
    expect(controller.state().idle).toBe(true);
  });

  it("stops the picking on a cancel without a run id, and the Follow-ups wait", async () => {
    const session = await start();
    const { controller } = session;
    const first = session.submit("first");
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    // The router may still answer: no run opens.
    (await session.routed(1)).end(picked());
    expect(await first).toMatchObject({ ok: false });
    expect(controller.state().idle).toBe(true);
    expect(session.requests).toHaveLength(0);
    expect(await controller.act("run.cancel", {})).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });

    // A Follow-up whose model is being picked goes back to wait, as after a cancelled run.
    const second = session.submit("second");
    (await session.routed(2)).end(picked());
    await second;
    expect(await session.submit("third")).toEqual({ ok: true, itemId: "queued-1" });
    await session.settle();
    await session.routed(3);
    expect(controller.state().idle).toBe(false);
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    await controller.idle();
    expect(controller.state()).toMatchObject({
      idle: true,
      queue: { items: [{ id: "queued-1", text: "third" }], waiting: "cancelled" },
    });
    expect(session.notices()).toEqual([]);
  });

  it("leaves no cancel behind when a listener cancels, without a run id, the run a pick opened", async () => {
    const session = await start();
    const { controller } = session;
    let cancelled: Promise<unknown> | undefined;
    controller.subscribe((update) => {
      if (cancelled === undefined && update.type === "state" && update.state.run !== undefined) {
        cancelled = controller.act("run.cancel", {});
      }
    });
    const first = session.submit("first");
    (await session.routed(1)).end(picked());
    await first;
    expect(await cancelled).toEqual({ ok: true });
    await controller.idle();

    // A later pick that fails for a real reason is reported as before.
    const second = session.submit("second");
    (await session.routed(2)).end(picked());
    await second;
    expect(await session.submit("third")).toEqual({ ok: true, itemId: "queued-1" });
    await session.settle();
    (await session.routed(3)).end({ ok: false, cancelled: false, message: KEPT });
    await controller.idle();
    expect(controller.state().queue).toMatchObject({
      items: [{ id: "queued-1", text: "third" }],
      waiting: "failed",
    });
    expect(session.notices()).toEqual([
      `The next Follow-up could not start: ${KEPT}. It is back at the head of the queue.`,
    ]);
  });
});

const NEW_SESSION_ID = "new-1";
const RECORDED_USAGE = { inputTokens: 7, outputTokens: 1 };

// Opens an unsaved Session. `opening` runs once its lock is asked for.
function switcher(opening: () => unknown = () => undefined) {
  const seen = { opened: 0, abandoned: 0 };
  const open = async (
    current: Parameters<SessionSwitcher["openNew"]>[0],
  ): Promise<{ ok: true; opened: SessionSwitch }> => {
    await opening();
    seen.opened += 1;
    return {
      ok: true,
      opened: {
        ...current,
        open: () => ({ id: NEW_SESSION_ID, systemPrompt: "Test." }),
        commit: () => undefined,
        abandon: () => {
          seen.abandoned += 1;
        },
      },
    };
  };
  const sessions: SessionSwitcher = {
    list: async () => [],
    openNew: open,
    resume: async (sessionId, current) =>
      sessionId === "held" ? { ok: false, reason: { code: "held" } } : open(current),
  };
  return { sessions, seen };
}

const CANCELLED: RouteOutcome = { ok: false, cancelled: true, message: ROUTING_CANCELLED };

describe("cancelling the routing of a Coding Task", () => {
  it("names it in the state until it ends, then starts nothing and gives the reason", async () => {
    const session = await start();
    const { controller } = session;
    let together = false;
    controller.subscribe((update) => {
      if (update.type !== "state") return;
      together ||= update.state.run !== undefined && update.state.routing !== undefined;
    });
    const reply = session.submit("Fix it");
    await session.routed(1);
    expect(controller.state().routing).toEqual({ submissionId: "submission-1" });
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    expect(await reply).toMatchObject({
      ok: false,
      reason: { code: "failed", message: ROUTING_CANCELLED },
    });
    await controller.idle();
    expect(controller.state().routing).toBeUndefined();
    expect(session.requests).toEqual([]);
    expect((await savedLines(session.folder)).at(-1)).toMatchObject({
      record: "coding_task_not_started",
      reason: ROUTING_CANCELLED,
    });

    const next = session.submit("Again");
    (await session.routed(2)).end(picked());
    expect(await next).toMatchObject({ ok: true });
    expect(together).toBe(false);
    await session.settle();
    await controller.idle();
  });

  it("wins over a model that was picked at the same moment", async () => {
    const session = await start("virtual", undefined, { holdAborted: true });
    let accepted = false;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    end(
      picked({
        acceptState: () => {
          accepted = true;
        },
      }),
    );
    await session.controller.act("run.cancel", {});
    expect(await reply).toMatchObject({ ok: false, reason: { message: ROUTING_CANCELLED } });
    expect(accepted).toBe(false);
    expect(session.requests).toEqual([]);
  });

  it("wins from a listener of the notice about the picked model", async () => {
    const session = await start();
    const { controller } = session;
    let accepted = false;
    let cancelled: Promise<unknown> | undefined;
    controller.subscribe((update) => {
      if (update.type === "appended" && update.entry.type === "session_notice") {
        cancelled ??= controller.act("run.cancel", {});
      }
    });
    const reply = session.submit("Fix it");
    (await session.routed(1)).end(
      picked({
        notice: "The Thinking Level was adjusted.",
        acceptState: () => {
          accepted = true;
        },
      }),
    );
    expect(await reply).toMatchObject({ ok: false, reason: { message: ROUTING_CANCELLED } });
    expect(await cancelled).toEqual({ ok: true });
    expect(accepted).toBe(false);
    expect(session.requests).toEqual([]);
    const records = await session.records();
    expect(records.at(-1)).toBe("coding_task_not_started");
    expect(records).not.toContain("run_started");
  });

  it("wins while the system prompt is built after the model was picked", async () => {
    const building = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const session = await start("virtual", async () => {
      building.resolve();
      await release.promise;
      return { ok: true, systemPrompt: "Rebuilt.", toolNames: [] };
    });
    let accepted = false;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    session.controller.toolRegistryChanged();
    end(
      picked({
        acceptState: () => {
          accepted = true;
        },
      }),
    );
    await building.promise;
    await session.controller.act("run.cancel", {});
    release.resolve();
    expect(await reply).toMatchObject({ ok: false, reason: { message: ROUTING_CANCELLED } });
    expect(accepted).toBe(false);
    expect(session.requests).toEqual([]);
  });

  it("lets no other Coding Task in before it is recorded as not started", async () => {
    const session = await start();
    const { controller } = session;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    end({ ok: false, cancelled: false, message: KEPT });
    // One submission in each microtask, up to the first that the end of the routing lets in.
    const refused: ReturnType<typeof session.submit>[] = [];
    while (controller.state().routing !== undefined) {
      refused.push(session.submit("Too early"));
      await Promise.resolve();
    }
    const next = session.submit("Next");
    expect(refused.length).toBeGreaterThan(0);
    for (const other of await Promise.all(refused)) {
      expect(other).toMatchObject({ ok: false, reason: { message: ROUTING_UNDER_WAY } });
    }
    expect((await reply).ok).toBe(false);
    const second = await session.routed(2);
    expect(second.request.prompt).toBe("Next");
    const order = (await savedLines(session.folder)).flatMap(({ record, submissionId }) =>
      submissionId === undefined ? [] : [[record, submissionId]],
    );
    expect(order.slice(-2)).toEqual([
      ["coding_task_not_started", "submission-1"],
      [expect.any(String), "submission-2"],
    ]);
    second.end(picked());
    expect(await next).toMatchObject({ ok: true });
    await session.settle();
    await controller.idle();
  });
});

describe("switching Session while the model is being picked", () => {
  // As in RPC mode (ADR 0025 §5.6): the routing belongs to the one Session and goes on.
  it("is left alone by /new and newSession where the Client keeps one Session", async () => {
    const { sessions, seen } = switcher();
    const session = await start("virtual", undefined, { sessions, switchesSessions: false });
    const { controller } = session;
    const reply = session.submit("Fix it");
    const { end } = await session.routed(1);
    expect(await session.submit("/new")).toMatchObject({
      ok: true,
      clientAction: { type: "new_session" },
    });
    expect(await controller.commandActions.newSession()).toMatchObject({
      ok: false,
      code: "one_session_per_process",
    });
    expect(controller.state()).toMatchObject({
      session: { id: SAVED_SESSION_ID },
      routing: { submissionId: "submission-1" },
    });
    expect(seen.opened).toBe(0);
    end(picked());
    expect(await reply).toMatchObject({ ok: true });
    await session.settle();
    await controller.idle();
  });

  it.each(["session.new", "/new", "newSession", "session.resume"] as const)(
    "cancels the routing and finishes its records first, on %s",
    async (how) => {
      let atOpening: readonly unknown[] = [];
      const { sessions, seen } = switcher(async () => {
        atOpening = await session.records();
      });
      const session = await start("virtual", undefined, { sessions, holdAborted: true });
      const { controller } = session;
      const reply = session.submit("Fix it");
      const { request, end } = await session.routed(1);
      request.calls.started(routingCall());

      const act = () => {
        switch (how) {
          case "session.new":
            return controller.act("session.new", { discard: 0 });
          case "/new":
            return session.submit("/new");
          case "newSession":
            return controller.commandActions.newSession();
          case "session.resume":
            return controller.act("session.resume", { sessionId: "other", discard: 0 });
        }
      };
      const switched = act();
      await waitFor(() => request.signal.aborted, "the abort");
      await Bun.sleep(0);
      // The switch waits for the cleanup.
      expect(seen.opened).toBe(0);
      expect(controller.state().session.id).toBe(SAVED_SESSION_ID);

      request.calls.completed({
        ...routingCall(),
        outcome: "cancelled",
        usage: RECORDED_USAGE,
        accountingComplete: false,
      });
      end(CANCELLED);
      expect(await switched).toMatchObject({ ok: true });
      expect((await reply).ok).toBe(false);
      expect(controller.state().session.id).toBe(NEW_SESSION_ID);
      expect(controller.state().session.usage).toBeUndefined();
      expect(session.requests).toEqual([]);
      expect(atOpening.slice(-3)).toEqual([
        "routing_call_started",
        "routing_call_completed",
        "coding_task_not_started",
      ]);
      expect(await session.records()).toEqual([...atOpening]);
      expect(await savedLines(session.folder)).toContainEqual(
        expect.objectContaining({
          record: "routing_call_completed",
          outcome: "cancelled",
          usage: RECORDED_USAGE,
          accountingComplete: false,
        }),
      );
    },
  );

  it("keeps the Session, without its routing, when the other one cannot be opened", async () => {
    const { sessions } = switcher();
    const session = await start("virtual", undefined, { sessions });
    const { controller } = session;
    const reply = session.submit("Fix it");
    await session.routed(1);
    expect(await controller.act("session.resume", { sessionId: "held", discard: 0 })).toMatchObject(
      { ok: false, reason: { code: "held" } },
    );
    expect(await reply).toMatchObject({ ok: false, reason: { message: ROUTING_CANCELLED } });
    expect(controller.state().session.id).toBe(SAVED_SESSION_ID);
  });

  it("asks about the Follow-up being routed too, and cancels nothing until then", async () => {
    const { sessions } = switcher();
    const session = await start("virtual", undefined, { sessions });
    const { controller } = session;
    const first = session.submit("first");
    (await session.routed(1)).end(picked());
    await first;
    await session.submit("second");
    await session.submit("third");
    await session.settle();
    const { request } = await session.routed(2);

    expect(await session.submit("/new")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_new", count: 2 },
    });
    expect(await controller.commandActions.newSession()).toMatchObject({
      ok: false,
      code: "pending_follow_ups",
    });
    expect(request.signal.aborted).toBe(false);
    expect(await controller.act("session.new", { discard: 2 })).toMatchObject({ ok: true });
    expect(request.signal.aborted).toBe(true);
    expect(controller.state().queue.items).toEqual([]);
    expect(session.requests).toHaveLength(1);
  });

  it("is refused when a Coding Task starts routing while the other Session opens", async () => {
    const opening = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { sessions, seen } = switcher(() => {
      asked.resolve();
      return opening.promise;
    });
    const session = await start("virtual", undefined, { sessions });
    const { controller } = session;
    const switched = controller.act("session.new", { discard: 0 });
    await asked.promise;
    const reply = session.submit("Fix it");
    const { request, end } = await session.routed(1);
    opening.resolve();
    expect(await switched).toMatchObject({
      ok: false,
      reason: { code: "failed", message: ROUTING_UNDER_WAY },
    });
    expect(seen.abandoned).toBe(1);
    expect(request.signal.aborted).toBe(false);
    end(picked());
    expect(await reply).toMatchObject({ ok: true });
    await session.settle();
    await controller.idle();
  });
});

describe("selecting a Virtual Model", () => {
  it("is saved with its kind and takes any Thinking Level", async () => {
    const session = await start("physical");
    const { controller } = session;
    const first = session.submit("first");
    await session.settle();
    expect(await first).toMatchObject({ ok: true });
    await controller.idle();

    expect(await controller.act("model.select", ROUTER)).toEqual({ ok: true });
    expect((await savedLines(session.folder)).at(-1)).toMatchObject({
      record: "session_model_selected",
      model: ROUTER,
      kind: "virtual",
    });
    expect(await controller.act("thinking.set", { level: "max" })).toEqual({ ok: true });
    expect(controller.state().session).toMatchObject({ model: ROUTER, thinkingLevel: "max" });
    expect(session.notices()).toEqual([
      "Model: router/auto · thinking default",
      "Model: router/auto · thinking max",
    ]);

    expect(await controller.act("model.select", FLASH)).toEqual({ ok: true });
    expect((await savedLines(session.folder)).at(-1)).toMatchObject({
      model: FLASH,
      kind: "physical",
    });
  });
});
