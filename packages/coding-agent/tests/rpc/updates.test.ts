import { describe, expect, it } from "bun:test";
import type { RunEvent } from "@coding-agent/agent-core";
import type { AssistantMessage } from "@coding-agent/ai";
import type { RpcAgentMessage, RpcUpdate } from "../../src/rpc/protocol.ts";
import type { RpcSession, ServeRpcOptions } from "../../src/rpc/serve.ts";
import { rpcUpdates, withoutProviderData } from "../../src/rpc/updates.ts";
import { RUN_LIMITS_BY_PROFILE } from "../../src/run-config.ts";
import {
  type ControllerState,
  createSessionController,
  type SessionControllerOptions,
} from "../../src/session-controller.ts";
import type { SessionLogEntry } from "../../src/session-log.ts";
import { waitFor } from "../support/fake-tui.ts";
import { INITIALIZE, startProgram } from "../support/rpc-program.ts";
import { scriptedAgent } from "../support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "../support/session-file.ts";

const RAW_USAGE = { inputTokens: 1, outputTokens: 1, raw: { providerOnly: "raw-usage-value" } };

function sessionWith(options: Partial<SessionControllerOptions> = {}) {
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "Test." },
    root: "/repo",
    model: { provider: "scripted", id: "scripted" },
    limits: { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 },
    openRun: scriptedAgent({ usage: RAW_USAGE }).open,
    ...options,
  } as SessionControllerOptions);
  const session: RpcSession = {
    ok: true,
    controller,
    close: async () => {
      controller.stop();
      await controller.idle();
      return { session: { id: controller.sessionId, name: "", folder: "/sessions" } };
    },
  };
  return { session, controller };
}

const programFor = (
  options: Partial<SessionControllerOptions> = {},
  rest: Partial<ServeRpcOptions> = {},
) => {
  const { session, controller } = sessionWith(options);
  return { ...startProgram({ open: async () => session, ...rest }), controller };
};

const submit = (text: string) => ({ text, kind: "followUp" as const });

const updatesIn = (received: readonly RpcAgentMessage[]): RpcUpdate[] =>
  received.flatMap((message) => ("method" in message ? [message.params] : []));

const entriesIn = (received: readonly RpcAgentMessage[]) =>
  updatesIn(received).flatMap((update) => (update.type === "appended" ? [update.entry] : []));

const statesIn = (received: readonly RpcAgentMessage[]) =>
  updatesIn(received).flatMap((update) => (update.type === "state" ? [update.state] : []));

const shown = (message: RpcAgentMessage): string => {
  if (!("method" in message)) return `reply ${message.id}`;
  const { params } = message;
  if (params.type === "appended") return params.entry.type;
  return params.type;
};

async function untilApproval(controller: ReturnType<typeof sessionWith>["controller"]) {
  await waitFor(() => controller.state().run?.approval !== undefined, "the Approval");
  const run = controller.state().run;
  if (run?.approval === undefined) throw new Error("the Approval closed");
  return { runId: run.id, approvalId: run.approval.approvalId };
}

const notice = (id: string, text: string): SessionLogEntry => ({
  type: "session_notice",
  id,
  text,
});

const SAVED: SessionLogEntry = {
  type: "submission_not_started",
  submissionId: "submission-1",
  text: "an earlier task",
};

describe("session.update", () => {
  it("sends a run's entries and each state whole, without provider data or the TUI's fields", async () => {
    const program = programFor();
    await program.request("initialize", INITIALIZE);
    await program.request("session.submit", submit("Fix it"));
    const approval = await untilApproval(program.controller);
    await waitFor(
      () => statesIn(program.received).some((state) => state.run?.approval !== undefined),
      "the state with the Approval",
    );
    await program.request("run.resolveApproval", { ...approval, decision: "allow" });
    await program.controller.idle();
    await waitFor(
      () => entriesIn(program.received).some((entry) => entry.type === "run_settled"),
      "run_settled",
    );

    const types = entriesIn(program.received).map((entry) => entry.type);
    expect(types).toContain("run_started");
    expect(types).toContain("approval_requested");
    expect(types).toContain("assistant_message_completed");
    const states = statesIn(program.received);
    const withApproval = states.find((state) => state.run?.approval !== undefined);
    expect(withApproval?.run).toMatchObject({ approval: { approvalId: approval.approvalId } });
    expect(withApproval?.idle).toBe(false);
    expect(states.at(-1)?.idle).toBe(true);
    for (const state of states) {
      expect(Object.keys(state)).not.toContain("slashCommands");
      expect(Object.keys(state)).not.toContain("keybindings");
      expect(Object.keys(state)).not.toContain("shortcuts");
    }
    expect(program.lines.join("\n")).not.toContain("raw-usage-value");
    await program.end();
  });

  it("gives a program that reads late everything, in order", async () => {
    const gate = Promise.withResolvers<void>();
    const { session, controller } = sessionWith();
    const written: string[] = [];
    const decoder = new TextDecoder();
    // Takes the first line, then nothing until the gate opens.
    const output = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (written.length > 0) await gate.promise;
        written.push(...decoder.decode(chunk).split("\n").filter(Boolean));
      },
    });
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const send = input.writable.getWriter();
    const line = (message: object) =>
      send.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    const { serveRpc } = await import("../../src/rpc/serve.ts");
    const ended = serveRpc({ input: input.readable, output, open: async () => session });

    await line({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE });
    await waitFor(() => controller.state().session.id === SAVED_SESSION_ID, "the opening");
    await line({ jsonrpc: "2.0", id: 2, method: "session.submit", params: submit("Fix it") });
    const approval = await untilApproval(controller);
    await line({
      jsonrpc: "2.0",
      id: 3,
      method: "run.resolveApproval",
      params: { ...approval, decision: "allow" },
    });
    // The run settles while the program reads nothing.
    await controller.idle();
    expect(written.length).toBeLessThan(2);

    gate.resolve();
    await waitFor(() => written.some((text) => text.includes('"run_settled"')), "run_settled");
    const messages = written.map((text) => JSON.parse(text) as RpcAgentMessage);
    const order = messages.map(shown);
    expect(order.slice(0, 2)).toEqual(["reply 1", "reply 2"]);
    expect(order.indexOf("run_started")).toBeGreaterThan(order.indexOf("reply 2"));
    expect(order.indexOf("run_settled")).toBeGreaterThan(order.indexOf("approval_requested"));
    expect(order).toContain("reply 3");
    await send.close();
    expect(await ended).toMatchObject({ outcome: "closed" });
  });

  it("closes the Session as at the end of input when too much waits for the reader", async () => {
    const warnings: string[] = [];
    const reads = Promise.withResolvers<void>();
    const never = new WritableStream<Uint8Array>({ write: () => reads.promise });
    const { session, controller } = sessionWith();
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const send = input.writable.getWriter();
    const { serveRpc } = await import("../../src/rpc/serve.ts");
    let closed = false;
    const ended = serveRpc({
      input: input.readable,
      output: never,
      open: async () => ({
        ...session,
        close: async () => {
          closed = true;
          return session.close();
        },
      }),
      warn: (text) => warnings.push(text),
      maxUnsentBytes: 4096,
    });
    ended.catch(() => undefined);
    const line = (message: object) =>
      send.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    await line({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE });
    await line({ jsonrpc: "2.0", id: 2, method: "session.submit", params: submit("Fix it") });
    await waitFor(() => closed, "the Session to close");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("as if standard input had ended");
    expect(controller.state().run).toBeUndefined();
    // The last output still waits for the reader, as at the end of input.
    reads.resolve();
    expect(await ended).toMatchObject({ outcome: "closed" });
  });

  it("closes a Session that opens after too much waited for the reader", async () => {
    const warnings: string[] = [];
    const never = new WritableStream<Uint8Array>({ write: () => new Promise(() => undefined) });
    const { session } = sessionWith();
    const opens = Promise.withResolvers<void>();
    let closed = false;
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const send = input.writable.getWriter();
    const { serveRpc } = await import("../../src/rpc/serve.ts");
    const ended = serveRpc({
      input: input.readable,
      output: never,
      open: async () => {
        await opens.promise;
        return {
          ...session,
          close: async () => {
            closed = true;
            return session.close();
          },
        };
      },
      warn: (text) => warnings.push(text),
      maxUnsentBytes: 4096,
    });
    ended.catch(() => undefined);
    const encoder = new TextEncoder();
    await send.write(
      encoder.encode(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE })}\n`,
      ),
    );
    // Each line that is not JSON gets an error reply, which nobody reads.
    await send.write(encoder.encode("not json\n".repeat(200)));
    await waitFor(() => warnings.length > 0, "the warning");
    opens.resolve();
    await waitFor(() => closed, "the Session to close");
  });
});

describe("history", () => {
  const opened = (history: boolean) => {
    const { session, controller } = sessionWith({
      session: {
        id: SAVED_SESSION_ID,
        systemPrompt: "Test.",
        log: [SAVED, notice("coding-agent/notice-1", "An Extension failed to load.")],
      },
    } as Partial<SessionControllerOptions>);
    const program = startProgram({ open: async () => session });
    return { program, controller, params: { ...INITIALIZE, history } };
  };

  it("sends each saved entry as an update before the reply to initialize", async () => {
    const { program, params } = opened(true);
    await program.request("initialize", params);
    expect(program.received.map(shown)).toEqual([
      "submission_not_started",
      "session_notice",
      "reply 1",
    ]);
    await program.end();
  });

  it("refuses a request that comes while the history is sent", async () => {
    const { session, controller } = sessionWith({
      session: {
        id: SAVED_SESSION_ID,
        systemPrompt: "Test.",
        // Three, so that the last one waits for the reader to take the one before.
        log: [SAVED, SAVED, SAVED],
      },
    } as Partial<SessionControllerOptions>);
    const reads = Promise.withResolvers<void>();
    const written: string[] = [];
    const decoder = new TextDecoder();
    // Takes the first line, then nothing until the program reads again.
    const output = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (written.length > 0) await reads.promise;
        written.push(...decoder.decode(chunk).split("\n").filter(Boolean));
      },
    });
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const send = input.writable.getWriter();
    const line = (message: object) =>
      send.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    const { serveRpc } = await import("../../src/rpc/serve.ts");
    const ended = serveRpc({ input: input.readable, output, open: async () => session });

    await line({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { ...INITIALIZE, history: true },
    });
    await waitFor(() => written.length > 0, "the first saved entry");
    await line({ jsonrpc: "2.0", id: 2, method: "session.submit", params: submit("Fix it") });
    reads.resolve();
    await waitFor(() => written.length === 5, "the replies");
    const messages = written.map((text) => JSON.parse(text) as RpcAgentMessage);
    expect(messages.map(shown)).toEqual([
      "submission_not_started",
      "submission_not_started",
      "submission_not_started",
      "reply 2",
      "reply 1",
    ]);
    expect(messages[3]).toMatchObject({ error: { data: { code: "not_initialized" } } });
    expect(controller.state().run).toBeUndefined();
    await send.close();
    expect(await ended).toMatchObject({ outcome: "closed" });
  });

  it("sends only the notices of this opening without it", async () => {
    const { program, params } = opened(false);
    await program.request("initialize", params);
    expect(program.received.map(shown)).toEqual(["session_notice", "reply 1"]);
    await program.end();
  });
});

describe("Slash Commands", () => {
  it("turns a typed /new into the Client Action new_session where one Session is kept", async () => {
    const program = programFor({ switchesSessions: false });
    await program.request("initialize", INITIALIZE);
    expect(await program.request("session.submit", submit("/new"))).toMatchObject({
      result: { handled: true, clientAction: { type: "new_session" } },
    });
    expect(await program.request("session.submit", submit("/resume"))).toMatchObject({
      result: { handled: true, clientAction: { type: "open_picker" } },
    });
    expect(program.controller.state().session.id).toBe(SAVED_SESSION_ID);
    await program.end();
  });

  it("refuses /new and /resume during an Agent Run, as the TUI does", async () => {
    const program = programFor({ switchesSessions: false });
    await program.request("initialize", INITIALIZE);
    await program.request("session.submit", submit("Fix it"));
    await untilApproval(program.controller);
    for (const text of ["/new", "/resume"]) {
      expect(await program.request("session.submit", { text, kind: "followUp" })).toMatchObject({
        error: { code: 1, data: { code: "run_active" } },
      });
    }
    await program.end();
  });

  it("refuses an Extension's newSession with a code of its own", async () => {
    const { controller } = sessionWith({ switchesSessions: false });
    expect(await controller.commandActions.newSession()).toEqual({
      ok: false,
      code: "one_session_per_process",
      message: "This Client keeps one Session for each process, so it cannot start a new one.",
    });
  });
});

describe("rpcUpdates", () => {
  const state = (names: readonly string[]) =>
    ({
      run: undefined,
      slashCommands: names.map((name) => ({ name, description: name, source: "builtin" })),
      keybindings: {},
    }) as unknown as ControllerState;

  it("sends the Slash Commands only when they change", () => {
    const updatesOf = rpcUpdates({ history: false });
    expect(updatesOf({ type: "opened", log: [], state: state(["new"]) })).toEqual({
      history: [],
      live: [],
    });
    expect(updatesOf({ type: "state", state: state(["new"]) }).live.map((u) => u.type)).toEqual([
      "state",
    ]);
    const changed = updatesOf({ type: "state", state: state(["new", "deploy"]) }).live;
    expect(changed.map((update) => update.type)).toEqual(["state", "commands"]);
    expect(changed[1]).toMatchObject({ commands: [{ name: "new" }, { name: "deploy" }] });
    expect(changed[0]).not.toHaveProperty("state.slashCommands");
  });
});

describe("withoutProviderData", () => {
  const message: AssistantMessage = {
    role: "assistant",
    model: "m",
    finishReason: { reason: "tool_call", rawReason: "tool_use" },
    usage: RAW_USAGE,
    content: [
      { type: "text", text: "Looking." },
      { type: "reasoning", text: "think", signature: "sig-reasoning" },
      { type: "toolCall", id: "c1", name: "bash", arguments: {}, signature: "sig-call" },
    ] as AssistantMessage["content"],
  };
  const envelope = { runId: "run-1", sequence: 3, occurredAt: "2026-12-31T00:00:00.000Z" };

  it("drops signatures and raw usage from a completed message and a settled run", () => {
    const completed = {
      ...envelope,
      type: "assistant_message_completed",
      data: { assistantMessageId: "a1", message },
    } as unknown as RunEvent;
    const settled = {
      ...envelope,
      type: "run_settled",
      data: { result: { status: "succeeded", finalMessage: message } },
    } as unknown as RunEvent;
    for (const entry of [completed, settled]) {
      const shownEntry = JSON.stringify(withoutProviderData(entry));
      expect(shownEntry).not.toContain("sig-");
      expect(shownEntry).not.toContain("raw-usage-value");
      expect(shownEntry).toContain('"inputTokens":1');
      expect(shownEntry).toContain("Looking.");
    }
  });

  it("drops raw usage from a routing call and keeps every other entry as it is", () => {
    const call = {
      type: "routing_call",
      usage: RAW_USAGE,
      accountingComplete: true,
    } as unknown as SessionLogEntry;
    expect(withoutProviderData(call)).toEqual({
      type: "routing_call",
      usage: { inputTokens: 1, outputTokens: 1 },
      accountingComplete: true,
    } as never);
    expect(withoutProviderData(SAVED)).toBe(SAVED);
  });
});
