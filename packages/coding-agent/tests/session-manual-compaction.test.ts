import { describe, expect, it } from "bun:test";
import type { CompactionOutcome, RunLimits } from "@coding-agent/agent-core";
import type { ModelStream, ModelStreamEvent } from "@coding-agent/ai";
import type { AgentRunRequest } from "../src/agent-run-factory.ts";
import { createManualCompaction } from "../src/compaction/manual-compaction.ts";
import type { SummaryCompactionOutcome } from "../src/compaction/run-compaction.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerActions,
  type ControllerState,
  createSessionController,
  NO_COMPACTION,
  type SessionControllerOptions,
  UNREQUESTED_CANCELLATION,
} from "../src/session-controller.ts";
import { noLongerSavedNotice, type SessionFile } from "../src/session-file.ts";
import type { SessionLogEntry, StoredCompaction } from "../src/session-log.ts";
import { sized, user } from "./support/compaction-messages.ts";
import { fakeModel, notesEvents, requestText, type Sent } from "./support/fake-session-model.ts";
import { waitFor } from "./support/fake-tui.ts";
import { heldCompactions } from "./support/held-compactions.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import { noSubmissionRecords, SAVED_SESSION_ID } from "./support/session-file.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "Test.";
const NOW = "2026-12-13T08:00:00.000Z";
const USAGE = { inputTokens: 900, outputTokens: 120 };
// A budget of 100 estimated tokens: one Coding Task that answers with 120 tokens passes it.
const KEPT_MESSAGES_BUDGET = 100;

// The Session's model for the summary request. It reports USAGE at once, then waits for the test
// to answer or fail, so a compaction stays running until then.
function gatedSummaryModel() {
  const sent: Sent[] = [];
  const gate = Promise.withResolvers<readonly ModelStreamEvent[]>();
  const model = fakeModel(
    (): ModelStream => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "turn_delta", usage: USAGE };
        yield* await gate.promise;
      },
      result: () => new Promise<never>(() => undefined),
    }),
    sent,
  );
  return {
    model,
    sent,
    answer: (notes: string) => gate.resolve(notesEvents(notes, USAGE)),
    fail: (message: string) => gate.resolve([{ type: "error", error: { message } }]),
  };
}

function recordingFile() {
  const compactions: StoredCompaction[] = [];
  let failing = false;
  const file: SessionFile = {
    save: () => undefined,
    ...noSubmissionRecords,
    saveName: () => undefined,
    saveExtensionEntry: () => undefined,
    saveExtensionMessage: () => undefined,
    saveUsage: () => undefined,
    saveCompaction: (compaction) => {
      if (failing) throw new Error("disk full");
      compactions.push(compaction);
    },
  };
  return {
    file,
    compactions,
    failWrites: () => {
      failing = true;
    },
  };
}

type StartOptions = Partial<Omit<SessionControllerOptions, "session">> & {
  readonly answer?: string;
};

function start({ answer = sized(120), ...options }: StartOptions = {}) {
  const requests: AgentRunRequest[] = [];
  const agent = scriptedAgent({ requests, answer });
  const summaryModel = gatedSummaryModel();
  const saved = recordingFile();
  let ids = 0;
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: SYSTEM_PROMPT, file: saved.file },
    root: "/repo",
    model: { provider: "scripted", id: "scripted" },
    limits: LIMITS,
    openRun: agent.open,
    compact: createManualCompaction({
      model: summaryModel.model,
      repoRoot: "/repo",
      keptMessagesBudget: KEPT_MESSAGES_BUDGET,
      contextWindow: undefined,
      systemPromptAndToolsTokens: () => 0,
    }),
    ids: { next: (kind) => `${kind}-${++ids}` },
    now: () => NOW,
    systemPromptAndToolsTokens: () => 0,
    ...options,
  });
  const log: SessionLogEntry[] = [];
  controller.subscribe((update) => {
    if (update.type === "appended") log.push(update.entry);
  });
  return { controller, requests, summaryModel, saved, log };
}

type Started = ReturnType<typeof start>;

const notices = (log: readonly SessionLogEntry[]) =>
  log.flatMap((entry) => (entry.type === "session_notice" ? [entry.text] : []));

const compactionsIn = (log: readonly SessionLogEntry[]) =>
  log.filter((entry) => entry.type === "compaction");

type SubmitReply = Awaited<ControllerActions["session.submit"]["reply"]>;

function runIdOf(reply: SubmitReply): string {
  if (!reply.ok || !("runId" in reply)) throw new Error(`no run: ${JSON.stringify(reply)}`);
  return reply.runId;
}

function itemIdOf(reply: SubmitReply): string {
  if (!reply.ok || !("itemId" in reply)) {
    throw new Error(`nothing queued: ${JSON.stringify(reply)}`);
  }
  return reply.itemId;
}

async function approvalOf({ log }: Started, runId: string): Promise<string> {
  let approvalId: string | undefined;
  await waitFor(() => {
    for (const entry of log) {
      if (entry.type === "approval_requested" && entry.runId === runId) {
        approvalId = entry.data.approvalId;
      }
    }
    return approvalId !== undefined;
  }, "an Approval");
  return approvalId ?? "";
}

// Runs one scripted Coding Task to its end: allowed at its Approval, so it succeeds.
async function runTask(started: Started, objective: string): Promise<void> {
  const { controller } = started;
  const runId = runIdOf(await controller.act("session.submit", { text: objective, kind: "steer" }));
  const approvalId = await approvalOf(started, runId);
  await controller.act("run.resolveApproval", { runId, approvalId, decision: "allow" });
  await controller.idle();
}

async function compactionIdOf(started: Started, focus?: string): Promise<string> {
  const reply = await started.controller.act(
    "session.compact",
    focus === undefined ? {} : { focus },
  );
  if (!reply.ok) throw new Error(`refused: ${JSON.stringify(reply.reason)}`);
  return reply.compactionId;
}

describe("session.compact", () => {
  it("is refused with run_active during an Agent Run and writes nothing", async () => {
    const started = start();
    const { controller } = started;
    const runId = runIdOf(await controller.act("session.submit", { text: "first", kind: "steer" }));
    await approvalOf(started, runId);

    expect(await controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    expect(started.summaryModel.sent).toHaveLength(0);
    expect(compactionsIn(started.log)).toEqual([]);
    expect(started.saved.compactions).toEqual([]);

    await controller.act("run.cancel", { runId });
    await controller.idle();
  });

  it("replies with its compactionId at once and shows it in the state until its entry is published", async () => {
    const started = start();
    const { controller, summaryModel, saved } = started;
    await runTask(started, "first");
    const usageBefore = controller.state().session.usage?.inputTokens ?? 0;
    const shownAtEntry: ControllerState["compaction"][] = [];
    controller.subscribe((update) => {
      if (update.type === "appended" && update.entry.type === "compaction") {
        shownAtEntry.push(controller.state().compaction);
      }
    });

    expect(await controller.act("session.compact", {})).toEqual({
      ok: true,
      compactionId: "compaction-1",
    });
    const shown = { id: "compaction-1", startedAt: Date.parse(NOW) };
    expect(controller.state().compaction).toEqual(shown);
    await waitFor(() => summaryModel.sent.length === 1, "the summary request");
    expect(compactionsIn(started.log)).toEqual([]);

    summaryModel.answer("## Goal\nRun the tests");
    await controller.idle();

    expect(shownAtEntry).toEqual([shown]);
    expect(controller.state().compaction).toBeUndefined();
    expect(saved.compactions).toEqual([
      expect.objectContaining({
        occurredAt: NOW,
        compactionId: "compaction-1",
        outcome: "completed",
        cutPoint: 3,
        usage: USAGE,
      }),
    ]);
    expect(compactionsIn(started.log)).toEqual([
      { type: "compaction", ...(saved.compactions[0] as StoredCompaction) },
    ]);
    expect(controller.state().session.usage?.inputTokens).toBe(usageBefore + USAGE.inputTokens);
    expect(controller.state().session.context?.estimated).toBe(true);

    // The next Coding Task starts from the compacted Transcript and knows the latest compaction.
    await runTask(started, "second");
    const next = started.requests.at(-1);
    const record = saved.compactions[0];
    if (record?.outcome !== "completed") throw new Error("not completed");
    expect(next?.transcript?.[0]).toEqual(record.summary);
    expect(next?.transcript).toHaveLength(2);
    expect(next?.latestCompaction).toEqual({ details: record.details, lengthAfter: 2 });
  });

  it("copies the earlier prompts word for word into <user_messages>, from the Session's log", async () => {
    const started = start();
    const { controller, summaryModel, saved } = started;
    await runTask(started, "  first  prompt ");
    await runTask(started, "second prompt");

    await compactionIdOf(started);
    await waitFor(() => summaryModel.sent.length === 1, "the summary request");
    summaryModel.answer("## Goal\nRun the tests");
    await controller.idle();

    const record = saved.compactions[0];
    if (record?.outcome !== "completed") throw new Error("not completed");
    expect(record.details?.userMessages).toEqual(["  first  prompt ", "second prompt"]);
    expect(record.summary.content).toContain(
      "<user_messages>\n<message>\n  first  prompt \n</message>\n<message>\nsecond prompt\n" +
        "</message>\n</user_messages>",
    );
    expect(record.summary.content).not.toContain("<current_task>");

    // A later Coding Task's run knows where the Person Messages of its Transcript are: the summary
    // and the answers are none.
    await runTask(started, "third prompt");
    await runTask(started, "fourth prompt");
    const next = started.requests.at(-1);
    expect(next?.transcript?.[0]).toEqual(record.summary);
    expect(next?.transcript?.[2]).toEqual(user("third prompt"));
    expect(next?.personMessages).toEqual([2]);
  });

  it("takes focus text of 2,000 code points, trimmed, with Vietnamese letters and emoji", async () => {
    const started = start();
    await runTask(started, "first");
    const focus = "ệ🙂".repeat(1_000);
    expect(focus.length).toBe(3_000);

    await compactionIdOf(started, `  ${focus}\n`);
    await waitFor(() => started.summaryModel.sent.length === 1, "the summary request");

    expect(requestText(started.summaryModel.sent[0]?.context)).toContain(
      `<focus>\n${focus}\n</focus>`,
    );
    started.summaryModel.answer("Notes");
    await started.controller.idle();
  });

  it("refuses focus text of 2,001 code points with focus_too_long and calls no model", async () => {
    const started = start();
    await runTask(started, "first");

    expect(
      await started.controller.act("session.compact", { focus: `${"ệ🙂".repeat(1_000)}a` }),
    ).toEqual({
      ok: false,
      reason: { code: "focus_too_long", limit: 2_000 },
      message: expect.any(String),
    });
    expect(started.summaryModel.sent).toHaveLength(0);
    expect(started.controller.state().compaction).toBeUndefined();
  });

  it("takes whitespace-only focus text as no focus", async () => {
    const started = start();
    await runTask(started, "first");

    await compactionIdOf(started, " \n\t ");
    await waitFor(() => started.summaryModel.sent.length === 1, "the summary request");

    expect(requestText(started.summaryModel.sent[0]?.context)).not.toContain("<focus>");
    started.summaryModel.answer("Notes");
    await started.controller.idle();
  });

  it("has nothing to compact before the first Assistant Message", async () => {
    const started = start();

    expect(await started.controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "nothing_to_compact" },
      message: expect.any(String),
    });
    expect(started.summaryModel.sent).toHaveLength(0);
    expect(started.saved.compactions).toEqual([]);
    expect(compactionsIn(started.log)).toEqual([]);
  });

  it("has nothing to compact while the Transcript is within the Kept Messages budget", async () => {
    const started = start({ answer: "All tests pass." });
    await runTask(started, "first");

    expect(await started.controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "nothing_to_compact" },
      message: expect.any(String),
    });
    expect(started.summaryModel.sent).toHaveLength(0);
    expect(started.saved.compactions).toEqual([]);
    expect(compactionsIn(started.log)).toEqual([]);
  });

  it("has nothing to compact right after a compaction", async () => {
    const started = start();
    await runTask(started, "first");
    await compactionIdOf(started);
    started.summaryModel.answer("Notes");
    await started.controller.idle();

    expect(await started.controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "nothing_to_compact" },
      message: expect.any(String),
    });
    expect(started.summaryModel.sent).toHaveLength(1);
    expect(started.saved.compactions).toHaveLength(1);
    expect(compactionsIn(started.log)).toHaveLength(1);
  });

  it("writes a failed record with the usage when the summary request fails", async () => {
    const started = start();
    await runTask(started, "first");
    await compactionIdOf(started);

    started.summaryModel.fail("529 overloaded_error");
    await started.controller.idle();

    expect(started.saved.compactions).toEqual([
      {
        occurredAt: NOW,
        compactionId: "compaction-1",
        outcome: "failed",
        failure: { message: "the summary request failed: 529 overloaded_error" },
        usage: USAGE,
      },
    ]);
    expect(notices(started.log)).toEqual([]);
  });

  it("writes a failed record for a result that applyCompaction refuses, and keeps the Transcript", async () => {
    const compacted: CompactionOutcome = {
      outcome: "compacted",
      summary: user("Notes"),
      cutPoint: 99,
      usage: USAGE,
    };
    const started = start({
      compact: () => ({ started: true, outcome: Promise.resolve(compacted) }),
    });
    await runTask(started, "first");
    await compactionIdOf(started);
    await started.controller.idle();

    expect(started.saved.compactions).toEqual([
      {
        occurredAt: NOW,
        compactionId: "compaction-1",
        outcome: "failed",
        failure: { message: "the Cut Point must be a whole number from 1 to 4, got 99" },
        usage: USAGE,
      },
    ]);
    await runTask(started, "second");
    expect(started.requests.at(-1)?.transcript?.[0]).toEqual({ role: "user", content: "first" });
    expect(started.requests.at(-1)?.latestCompaction).toBeUndefined();
  });

  it("writes a failed record for a cancellation nobody asked for", async () => {
    const cancelled: CompactionOutcome = { outcome: "cancelled", usage: USAGE };
    const started = start({
      compact: () => ({ started: true, outcome: Promise.resolve(cancelled) }),
    });
    await runTask(started, "first");
    await compactionIdOf(started);
    await started.controller.idle();

    expect(started.saved.compactions).toEqual([
      {
        occurredAt: NOW,
        compactionId: "compaction-1",
        outcome: "failed",
        failure: { message: UNREQUESTED_CANCELLATION },
        usage: USAGE,
      },
    ]);
  });

  it("keeps the compacted Transcript when its record cannot be written", async () => {
    const started = start();
    await runTask(started, "first");
    started.saved.failWrites();
    await compactionIdOf(started);
    started.summaryModel.answer("Notes");
    await started.controller.idle();

    expect(notices(started.log)).toEqual([noLongerSavedNotice("disk full")]);
    expect(compactionsIn(started.log)).toHaveLength(1);
    await runTask(started, "second");
    expect(started.requests.at(-1)?.transcript?.[0]?.content).toContain("<compaction_summary>");
  });

  it("is refused with failed when no compaction is available, and with stopping after a signal", async () => {
    const started = start({ compact: undefined });
    await runTask(started, "first");

    expect(await started.controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "failed", message: NO_COMPACTION },
      message: expect.any(String),
    });
    started.controller.stop();
    expect(await started.controller.act("session.compact", {})).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
  });
});

describe("compaction.cancel", () => {
  it("writes a cancelled record with the usage, and a second cancel is refused with settled", async () => {
    const started = start();
    await runTask(started, "first");
    const compactionId = await compactionIdOf(started);
    await waitFor(() => started.summaryModel.sent.length === 1, "the summary request");

    expect(
      await started.controller.act("compaction.cancel", { compactionId: "compaction-other" }),
    ).toEqual({ ok: false, reason: { code: "settled" }, message: expect.any(String) });
    expect(await started.controller.act("compaction.cancel", { compactionId })).toEqual({
      ok: true,
    });
    await started.controller.idle();

    expect(started.saved.compactions).toEqual([
      { occurredAt: NOW, compactionId, outcome: "cancelled", usage: USAGE },
    ]);
    expect(started.controller.state().compaction).toBeUndefined();
    expect(await started.controller.act("compaction.cancel", { compactionId })).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });
    await runTask(started, "second");
    expect(started.requests.at(-1)?.transcript?.[0]).toEqual({ role: "user", content: "first" });
  });

  it("writes cancelled once cancelled, even when the compaction then reports a summary", async () => {
    const late = Promise.withResolvers<SummaryCompactionOutcome>();
    const started = start({ compact: () => ({ started: true, outcome: late.promise }) });
    await runTask(started, "first");
    const compactionId = await compactionIdOf(started);

    await started.controller.act("compaction.cancel", { compactionId });
    late.resolve({ outcome: "compacted", summary: user("Notes"), cutPoint: 2, usage: USAGE });
    await started.controller.idle();

    expect(started.saved.compactions).toEqual([
      { occurredAt: NOW, compactionId, outcome: "cancelled", usage: USAGE },
    ]);
    await runTask(started, "second");
    expect(started.requests.at(-1)?.transcript?.[0]).toEqual({ role: "user", content: "first" });
  });

  it("is refused with stopping after a signal", async () => {
    const started = start();
    started.controller.stop();

    expect(
      await started.controller.act("compaction.cancel", { compactionId: "compaction-1" }),
    ).toEqual({ ok: false, reason: { code: "stopping" }, message: expect.any(String) });
  });
});

describe("while a Manual Compaction runs", () => {
  it("refuses what opens a run or changes the Session with compacting, and lets the queue be edited", async () => {
    const held = heldCompactions();
    const started = start({ compact: held.compact });
    const { controller } = started;
    const runId = runIdOf(await controller.act("session.submit", { text: "first", kind: "steer" }));
    await approvalOf(started, runId);
    const itemId = itemIdOf(
      await controller.act("session.submit", { text: "next", kind: "followUp" }),
    );
    await controller.act("run.cancel", { runId });
    await controller.idle();
    await compactionIdOf(started);
    const compacting = {
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    } as const;

    expect(await controller.act("session.submit", { text: "more", kind: "steer" })).toEqual(
      compacting,
    );
    expect(await controller.act("session.submit", { text: "/help", kind: "steer" })).toEqual(
      compacting,
    );
    expect(controller.act("queue.sendNow", { itemId })).toEqual(compacting);
    expect(await controller.act("session.new", { discard: 1 })).toEqual(compacting);
    expect(await controller.act("session.resume", { sessionId: "other", discard: 1 })).toEqual(
      compacting,
    );
    expect(await controller.act("extensions.reload", {})).toEqual(compacting);
    expect(controller.act("app.quit", { discard: 1 })).toEqual(compacting);
    expect(await controller.act("session.compact", {})).toEqual(compacting);

    expect(controller.state().queue.waiting).toBe("cancelled");
    expect(controller.act("queue.edit", { itemId })).toEqual({ ok: true });
    expect(controller.act("queue.editEnd", { itemId, text: "edited" })).toEqual({ ok: true });
    expect(controller.state().queue.items).toEqual([
      { id: itemId, kind: "followUp", text: "edited" },
    ]);
    expect(controller.act("queue.delete", { itemId })).toEqual({ ok: true });
    expect(controller.act("queue.dequeue", {})).toEqual({ ok: true, texts: [] });
    expect(started.requests).toHaveLength(1);
    expect(controller.state().run).toBeUndefined();

    held.end();
    await controller.idle();
    expect(controller.state().compaction).toBeUndefined();
  });

  it("still runs Extension Shortcuts", async () => {
    const held = heldCompactions();
    const shortcuts: string[] = [];
    const started = start({
      compact: held.compact,
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        runShortcut: async (command) => {
          shortcuts.push(command);
        },
      },
    });
    await compactionIdOf(started);

    await started.controller.runShortcut("ext.demo.go");

    expect(shortcuts).toEqual(["ext.demo.go"]);
    held.end();
    await started.controller.idle();
  });

  it.each(["completed", "failed", "cancelled"] as const)(
    "opens the head Follow-up's run once a %s compaction ends, when its edit ended during the compaction",
    async (outcome) => {
      const held = heldCompactions();
      const started = start({ compact: held.compact });
      const { controller } = started;
      const runId = runIdOf(
        await controller.act("session.submit", { text: "first", kind: "steer" }),
      );
      const approvalId = await approvalOf(started, runId);
      const itemId = itemIdOf(
        await controller.act("session.submit", { text: "next", kind: "followUp" }),
      );
      expect(controller.act("queue.edit", { itemId })).toEqual({ ok: true });
      await controller.act("run.resolveApproval", { runId, approvalId, decision: "allow" });
      await controller.idle();
      // The edit holds the queue after the success.
      expect(started.requests).toHaveLength(1);
      const compactionId = await compactionIdOf(started);

      expect(controller.act("queue.editEnd", { itemId })).toEqual({ ok: true });
      expect(started.requests).toHaveLength(1);
      expect(controller.state().run).toBeUndefined();

      const transcript = held.requests[0]?.transcript ?? [];
      if (outcome === "completed") {
        held.end({
          outcome: "compacted",
          summary: user("Notes"),
          cutPoint: transcript.findLastIndex(({ role }) => role === "assistant"),
        });
      } else if (outcome === "failed") {
        held.end({ outcome: "failed", message: "overloaded" });
      } else {
        await controller.act("compaction.cancel", { compactionId });
      }
      await waitFor(() => started.requests.length === 2, "the Follow-up's run");

      expect(compactionsIn(started.log)).toEqual([
        expect.objectContaining({ outcome: outcome === "completed" ? "completed" : outcome }),
      ]);
      expect(controller.state().queue.items).toEqual([]);
      const followUp = controller.state().run?.id;
      if (followUp === undefined) throw new Error("no Follow-up run");
      await approvalOf(started, followUp);
      await controller.act("run.cancel", { runId: followUp });
      await controller.idle();
    },
  );

  it("makes idle() wait for it, and a signal writes the cancelled record before idle() resolves", async () => {
    const started = start();
    await runTask(started, "first");
    await compactionIdOf(started);
    await waitFor(() => started.summaryModel.sent.length === 1, "the summary request");
    let idle = false;
    const waiting = started.controller.idle().then(() => {
      idle = true;
    });
    await Bun.sleep(10);
    expect(idle).toBe(false);

    started.controller.stop("SIGINT");
    await waiting;

    expect(started.saved.compactions).toEqual([
      { occurredAt: NOW, compactionId: "compaction-1", outcome: "cancelled", usage: USAGE },
    ]);
    expect(compactionsIn(started.log)).toHaveLength(1);
    expect(started.controller.state().compaction).toBeUndefined();
  });
});
