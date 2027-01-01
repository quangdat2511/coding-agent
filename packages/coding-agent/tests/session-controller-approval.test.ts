import { describe, expect, it, onTestFinished } from "bun:test";
import type { ProposedChange, RunEvent, RunLimits } from "@coding-agent/agent-core";
import { DENIED_APPROVAL_PREFIXES } from "../src/compaction/tool-result-pruning.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type SessionController,
} from "../src/session-controller.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { waitFor } from "./support/fake-tui.ts";
import { type ScriptedAgentOptions, scriptedAgent } from "./support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "./support/session-file.ts";

// The open Approval in the Session Controller's state (ADR 0025 §5.8, §6), and who decided it
// (§4.1).

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };

function start(
  options: {
    redact?: (text: string) => string;
    change?: ProposedChange;
    preparedInput?: ScriptedAgentOptions["preparedInput"];
  } = {},
) {
  const agent = scriptedAgent({
    ...(options.change === undefined ? {} : { change: options.change }),
    ...(options.preparedInput === undefined ? {} : { preparedInput: options.preparedInput }),
  });
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "Test." },
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
    limits: LIMITS,
    openRun: agent.open,
    ...(options.redact === undefined ? {} : { redact: options.redact }),
  });
  // A failed expectation must not leave a run waiting on its Approval.
  onTestFinished(() => controller.stop());
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const log = () => updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));
  return { controller, updates, log };
}

const ofType = <T extends RunEvent["type"]>(log: readonly SessionLogEntry[], type: T) =>
  log.filter((entry): entry is Extract<RunEvent, { type: T }> => entry.type === type);

// Submits a Coding Task and waits for its Approval. The ids come from the state, as a Client's do.
async function submit(controller: SessionController) {
  const reply = await controller.act("session.submit", { text: "Run the tests", kind: "steer" });
  if (!reply.ok || !("runId" in reply)) throw new Error(`no run: ${JSON.stringify(reply)}`);
  await waitFor(() => controller.state().run?.approval !== undefined, "the open Approval");
  const approval = controller.state().run?.approval;
  if (approval === undefined) throw new Error("no open Approval");
  return { runId: reply.runId, approvalId: approval.approvalId, toolCallId: approval.toolCallId };
}

describe("the open Approval in the controller's state", () => {
  it("holds the ids, summary, tool name and arguments, redacted, until the Approval closes", async () => {
    const { controller, updates, log } = start({
      redact: (text) => text.replaceAll("bun", "[redacted]"),
    });
    const { runId, approvalId, toolCallId } = await submit(controller);

    expect(ofType(log(), "approval_requested").map((event) => event.data)).toEqual([
      { approvalId, toolCallId, summary: "Run [redacted] test", policy: "ask" },
    ]);
    expect(controller.state().run?.approval).toEqual({
      approvalId,
      toolCallId,
      summary: "Run [redacted] test",
      toolName: "bash",
      arguments: { command: "[redacted] test" },
      paths: [],
    });
    // The Client gets it in a state update, not only by asking.
    expect(
      updates.some((update) => update.type === "state" && update.state.run?.approval !== undefined),
    ).toBe(true);

    const decided = await controller.act("run.resolveApproval", {
      runId,
      approvalId,
      decision: "allow",
    });
    expect(decided).toEqual({ ok: true });
    expect(controller.state().run?.approval).toBeUndefined();
    await controller.idle();
    expect(controller.state().run).toBeUndefined();
  });

  it("keeps the next Approval that opens before the answer to the last one returns", async () => {
    const agent = scriptedAgent({ commands: ["bun test", "bun run lint"] });
    let current: SessionController | undefined;
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "Test." },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      // The answer returns only once the controller shows the next Approval, the order in which
      // a quick prepare of the next call can finish.
      openRun: (request) => {
        const opened = agent.open(request);
        if (!opened.ok) return opened;
        const { run } = opened;
        const dispatch: typeof run.dispatch = async (command) => {
          const result = await run.dispatch(command);
          if (command.type === "resolve_approval" && result.accepted) {
            await waitFor(() => {
              const open = current?.state().run?.approval;
              return open !== undefined && open.approvalId !== command.approvalId;
            }, "the next Approval");
          }
          return result;
        };
        return { ...opened, run: { ...run, dispatch } };
      },
    });
    current = controller;
    onTestFinished(() => controller.stop());
    const { runId, approvalId } = await submit(controller);
    expect(controller.state().run?.approval?.summary).toBe("Run bun test");

    await controller.act("run.resolveApproval", { runId, approvalId, decision: "deny" });

    expect(controller.state().run?.approval).toMatchObject({
      summary: "Run bun run lint",
      arguments: { command: "bun run lint" },
    });
  });

  it("closes the open Approval as cancelled on a cancel", async () => {
    const { controller, log } = start();
    const { runId } = await submit(controller);

    expect(await controller.act("run.cancel", { runId })).toEqual({ ok: true });
    // The run is still open here, so this sees the cancel close the Approval, not the run end.
    expect(controller.state().run).toBeDefined();
    expect(controller.state().run?.approval).toBeUndefined();
    await controller.idle();

    expect(ofType(log(), "approval_resolved").map((event) => event.data.status)).toEqual([
      "cancelled",
    ]);
    expect(controller.state().run).toBeUndefined();
  });

  it("shows the raw arguments when the prepared input is not JSON", async () => {
    const { controller } = start({
      preparedInput: (input) => {
        const circular: Record<string, unknown> = { ...input };
        circular.self = circular;
        return circular as typeof input;
      },
    });
    const { runId, approvalId } = await submit(controller);

    expect(controller.state().run?.approval?.arguments).toEqual({ command: "bun test" });
    expect(() => JSON.stringify(controller.state())).not.toThrow();

    await controller.act("run.resolveApproval", { runId, approvalId, decision: "deny" });
    await controller.idle();
    expect(controller.state().run).toBeUndefined();
  });

  it("shows the change the tool proposes, redacted, and never saves it", async () => {
    const { controller, log } = start({
      redact: (text) => text.replaceAll("sk-secret", "[redacted]"),
      change: { before: 'const key = "sk-secret";\n', after: "const key = env.KEY;\n" },
    });
    const { runId, approvalId } = await submit(controller);

    expect(controller.state().run?.approval?.change).toEqual({
      before: 'const key = "[redacted]";\n',
      after: "const key = env.KEY;\n",
    });

    await controller.act("run.resolveApproval", {
      runId,
      approvalId,
      decision: "allow",
    });
    await controller.idle();
    // The log is what the Session file saves.
    expect(JSON.stringify(log())).not.toContain("env.KEY");
  });
});

describe("who decided an Approval", () => {
  it("records a denial by a rule as one, in the record and the text for the model", async () => {
    const { controller, log } = start();
    const { runId, approvalId, toolCallId } = await submit(controller);

    const decided = await controller.act("run.resolveApproval", {
      runId,
      approvalId,
      decision: "deny",
      reason: "no commands",
      decidedBy: "policy",
    });
    expect(decided).toEqual({ ok: true });
    await controller.idle();

    expect(ofType(log(), "approval_resolved").map((event) => event.data)).toEqual([
      {
        approvalId,
        toolCallId,
        status: "denied",
        decidedBy: "policy",
        reason: "no commands",
      },
    ]);
    const completed = ofType(log(), "tool_call_completed")[0]?.data;
    expect(completed?.outcome).toBe("denied");
    expect(completed?.result).toMatchObject({
      content: "approval denied by policy: no commands",
      metadata: { approval: { status: "denied", decidedBy: "policy", reason: "no commands" } },
    });
    // A prune keeps a denial by a rule by this text (ADR 0013 §18.3).
    expect(completed?.result.content.startsWith(`${DENIED_APPROVAL_PREFIXES.policy}: `)).toBe(true);
  });

  it("records the person as the one who decided by default", async () => {
    const { controller, log } = start();
    const { runId, approvalId } = await submit(controller);

    await controller.act("run.resolveApproval", {
      runId,
      approvalId,
      decision: "deny",
    });
    await controller.idle();

    expect(ofType(log(), "approval_resolved")[0]?.data.decidedBy).toBe("user");
    const content = ofType(log(), "tool_call_completed")[0]?.data.result.content;
    expect(content).toBe("approval denied by user");
    // A prune keeps a denied Approval by this text (ADR 0013 §18.3).
    expect(content).toBe(DENIED_APPROVAL_PREFIXES.user);
  });
});
