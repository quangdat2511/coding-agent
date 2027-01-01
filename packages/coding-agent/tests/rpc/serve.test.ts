import { describe, expect, it } from "bun:test";
import { readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import manifest from "../../package.json" with { type: "json" };
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { openSession } from "../../src/open-session.ts";
import type { InitializeParams, RpcAgentMessage, RpcParams } from "../../src/rpc/protocol.ts";
import { type RpcSession, type ServeRpcOptions, serveRpc } from "../../src/rpc/serve.ts";
import { RUN_LIMITS_BY_PROFILE } from "../../src/run-config.ts";
import {
  createSessionController,
  type SessionControllerOptions,
  type SessionExtensions,
} from "../../src/session-controller.ts";
import { waitFor } from "../support/fake-tui.ts";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { READ_ONLY_RUN } from "../support/named-task.ts";
import { withTemporaryDirectory } from "../support/process.ts";
import { INITIALIZE, startProgram } from "../support/rpc-program.ts";
import { scriptedAgent } from "../support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "../support/session-file.ts";

function sessionWith(options: Partial<SessionControllerOptions> = {}) {
  const calls: string[] = [];
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "Test." },
    root: "/repo",
    model: { provider: "scripted", id: "scripted" },
    limits: { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 },
    openRun: scriptedAgent({ calls }).open,
    ...options,
  } as SessionControllerOptions);
  const session: RpcSession = {
    ok: true,
    controller,
    close: async () => {
      controller.stop();
      await controller.idle();
      calls.push("closed");
      return { session: { id: controller.sessionId, name: "", folder: "/sessions" } };
    },
  };
  return { session, controller, calls };
}

const programFor = (
  options: Partial<SessionControllerOptions> = {},
  rest: Partial<ServeRpcOptions> = {},
) => {
  const { session, controller, calls } = sessionWith(options);
  return { ...startProgram({ open: async () => session, ...rest }), controller, calls };
};

function slowlyOpening() {
  const { session, calls } = sessionWith();
  const gate = Promise.withResolvers<void>();
  const open = async () => {
    await gate.promise;
    return session;
  };
  return { program: startProgram({ open }), calls, finishOpening: gate.resolve };
}

function slowInputHook(slowText: string) {
  const gate = Promise.withResolvers<void>();
  const hooked: string[] = [];
  const extensions: SessionExtensions = {
    dispatchInput: async ({ text }) => {
      hooked.push(text);
      if (text === slowText) await gate.promise;
      return { action: "continue", text, transformed: false };
    },
  };
  return { extensions, hooked, finishHook: gate.resolve };
}

describe("initialize", () => {
  it("opens the Session with what the program says about itself and replies with it", async () => {
    const { session, controller } = sessionWith();
    const asked: InitializeParams[] = [];
    const program = startProgram({
      open: async (params) => {
        asked.push(params);
        return session;
      },
    });
    const params = { ...INITIALIZE, dialogs: true, history: true, parentId: "parent-1" };
    const { slashCommands, ...state } = controller.state();

    expect(await program.request("initialize", params)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agent: { version: manifest.version },
        state,
        commands: slashCommands,
      },
    });
    expect(asked).toEqual([params]);
    await program.end();
  });

  it("replies with the refusal of openSession, and serving ends", async () => {
    const refusal = {
      ok: false,
      code: "model_unavailable",
      message: "There is no such model.",
    } as const;
    const program = startProgram({ open: async () => refusal });
    expect(await program.request("initialize", INITIALIZE)).toMatchObject({
      error: {
        code: 1,
        message: "There is no such model.",
        data: { code: "model_unavailable" },
      },
    });
    expect(await program.ended).toEqual({ outcome: "refused", refusal });
  });

  it("refuses a version that the agent does not speak and names the ones it does", async () => {
    let opened = false;
    const program = startProgram({
      open: async () => {
        opened = true;
        return sessionWith().session;
      },
    });
    expect(
      await program.request("initialize", { ...INITIALIZE, protocolVersion: 2 }),
    ).toMatchObject({
      error: { code: 1, data: { code: "unsupported_version", supported: [1] } },
    });
    expect(await program.ended).toEqual({ outcome: "refused" });
    expect(opened).toBe(false);
  });

  it("refuses another version also when its fields are not ours", async () => {
    const program = programFor();
    const params = { protocolVersion: 2, program: "test-program", locale: "vi" };
    expect(await program.request("initialize", params)).toMatchObject({
      error: { code: 1, data: { code: "unsupported_version", supported: [1] } },
    });
    expect(await program.ended).toEqual({ outcome: "refused" });
  });

  it("refuses a second one, also while the first one opens the Session", async () => {
    const { program, finishOpening } = slowlyOpening();
    const refusal = { error: { code: 1, data: { code: "already_initialized" } } };
    const first = program.send("initialize", INITIALIZE);
    expect(await program.request("initialize", INITIALIZE)).toMatchObject(refusal);
    finishOpening();
    expect(await program.replyTo(first)).toMatchObject({ result: { protocolVersion: 1 } });
    expect(
      await program.request("initialize", { ...INITIALIZE, protocolVersion: 2 }),
    ).toMatchObject(refusal);
    expect(await program.request("queue.dequeue")).toHaveProperty("result");
    expect(await program.end()).toMatchObject({ outcome: "closed" });
  });

  it("comes before every other request, and is answered first", async () => {
    const { program, finishOpening } = slowlyOpening();
    const refusal = { error: { code: 1, data: { code: "not_initialized" } } };
    expect(await program.request("queue.dequeue")).toMatchObject(refusal);
    const first = program.send("initialize", INITIALIZE);
    expect(
      await program.request("session.submit", { text: "Fix it", kind: "followUp" }),
    ).toMatchObject(refusal);
    finishOpening();
    await program.replyTo(first);
    await program.end();
  });

  it("can be sent again after a wrong field", async () => {
    const program = programFor();
    expect(await program.request("initialize", { ...INITIALIZE, dialogs: "yes" })).toMatchObject({
      error: { code: -32602, data: { field: "params.dialogs" } },
    });
    expect(await program.request("initialize", INITIALIZE)).toHaveProperty("result");
    await program.end();
  });

  it("answers an input that ends while the Session opens, and closes the Session", async () => {
    const { program, calls, finishOpening } = slowlyOpening();
    const id = program.send("initialize", INITIALIZE);
    const ended = program.end();
    finishOpening();
    expect(await ended).toMatchObject({ outcome: "closed" });
    expect(await program.replyTo(id)).toHaveProperty("result");
    expect(calls).toEqual(["closed"]);
  });

  it("opens nothing when the input ends before it", async () => {
    expect(await programFor().end()).toEqual({ outcome: "never_opened" });
  });
});

const MAX_LINE_BYTES = 10 * 1024 * 1024;
const encoder = new TextEncoder();

async function openedProgram(...args: Parameters<typeof programFor>) {
  const program = programFor(...args);
  const reply = await program.request("initialize", INITIALIZE);
  expect(reply).toHaveProperty("result");
  return program;
}

describe("a line", () => {
  const requestOf = (bytes: number, id: number) => {
    const head = `{"jsonrpc":"2.0","id":${id},"method":"queue.dequeue"`;
    return `${head}${" ".repeat(bytes - head.length - 1)}}`;
  };

  it("can arrive in pieces, with others, and split inside a character", async () => {
    const program = await openedProgram();
    const request = { jsonrpc: "2.0", method: "run.cancel", params: { runId: "ngừng 🛑" } };
    const two = encoder.encode(
      `${JSON.stringify({ ...request, id: "một" })}\n${JSON.stringify({ ...request, id: "hai" })}\r\n`,
    );
    for (const byte of two) program.bytes(Uint8Array.of(byte));
    const refusal = { error: { code: 1, data: { code: "settled" } } };
    expect(await program.replyTo("một")).toMatchObject(refusal);
    expect(await program.replyTo("hai")).toMatchObject(refusal);
    await program.end();
  });

  it("of 10 MiB is read, and one byte more is refused and skipped", async () => {
    const program = await openedProgram();
    program.line(requestOf(MAX_LINE_BYTES, 90));
    expect(await program.replyTo(90)).toHaveProperty("result");
    program.line(requestOf(MAX_LINE_BYTES + 1, 91));
    expect(await program.request("queue.dequeue")).toHaveProperty("result");
    expect(program.received.flatMap((message) => ("id" in message ? [message.id] : []))).toEqual([
      1,
      90,
      null,
      2,
    ]);
    expect(await program.replyTo(null)).toMatchObject({
      error: { code: -32700, message: expect.stringContaining("10 MiB") },
    });
    await program.end();
  });

  it("over 10 MiB is refused once, before it ends", async () => {
    const program = await openedProgram();
    const chunk = new Uint8Array(MAX_LINE_BYTES).fill(0x20);
    for (let sent = 0; sent < 3; sent += 1) program.bytes(chunk);
    expect(await program.replyTo(null)).toMatchObject({ error: { code: -32700 } });
    program.line("");
    expect(await program.request("queue.dequeue")).toHaveProperty("result");
    expect(program.received).toHaveLength(3);
    await program.end();
  });

  it.each([
    ["is not JSON", encoder.encode('{"jsonrpc":\n')],
    ["is empty", encoder.encode("\n")],
    ["is not UTF-8", Uint8Array.of(0x22, 0xff, 0x22, 0x0a)],
  ])("that %s gets -32700, and the next one is read", async (_name, bytes) => {
    const program = await openedProgram();
    program.bytes(bytes);
    expect(await program.replyTo(null)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await program.request("queue.dequeue")).toHaveProperty("result");
    await program.end();
  });

  it("that the input ends in the middle of is not carried out", async () => {
    const program = await openedProgram();
    program.bytes(encoder.encode('{"jsonrpc":"2.0","id":7,"method":"queue.dequeue"}'));
    await program.end();
    expect(program.received.at(-1)).toMatchObject({ id: null, error: { code: -32700 } });
  });
});

describe("a request", () => {
  const cancel = { jsonrpc: "2.0", id: 9, method: "run.cancel", params: { runId: "run-1" } };

  it.each([
    ["a batch", [cancel]],
    ["an empty batch", []],
    ["no object", '"run.cancel"'],
    ["null", null],
    ["no id", { ...cancel, id: undefined }],
    ["a null id", { ...cancel, id: null }],
    ["an id of another type", { ...cancel, id: { secret: "sk-1" } }],
    ["an id that no number holds exactly", '{"jsonrpc":"2.0","id":9007199254740993,"method":"x"}'],
  ])("that is %s gets -32600 with a null id", async (_name, message) => {
    const program = await openedProgram();
    program.line(typeof message === "string" ? message : JSON.stringify(message));
    expect(await program.replyTo(null)).toMatchObject({ id: null, error: { code: -32600 } });
    await program.end();
  });

  it.each([
    "model.cycle",
    "queue.edit",
    "queue.editEnd",
    "settings.get",
    "settings.update",
    "session.list",
    "session.new",
    "session.resume",
    "app.quit",
    "login.resolve",
    "session.update",
    "toString",
    "__proto__",
    "",
  ])("for the method %p gets -32601", async (method) => {
    const program = await openedProgram();
    expect(await program.request(method, {})).toMatchObject({ error: { code: -32601 } });
    await program.end();
  });

  it("reaches each of the 15 Actions, which answers or refuses it", async () => {
    const params: Omit<RpcParams, "initialize"> = {
      "session.submit": { text: " ", kind: "steer" },
      "session.compact": { focus: "tests" },
      "session.export": { path: "out.html" },
      "compaction.cancel": { compactionId: "c-1" },
      "run.cancel": { runId: "run-1" },
      "run.resolveApproval": { runId: "run-1", approvalId: "a-1", decision: "deny", reason: "No" },
      "dialog.resolve": { dialogId: "d-1", value: null },
      "trust.decide": { choice: "later" },
      "model.list": {},
      "model.select": { provider: "scripted", id: "other" },
      "thinking.set": { level: null },
      "queue.sendNow": { itemId: "q-1" },
      "queue.delete": { itemId: "q-1" },
      "queue.dequeue": {},
      "extensions.reload": {},
    };
    const program = await openedProgram();
    const outcomes = await Promise.all(
      Object.entries(params).map(async ([method, args]) => {
        const reply = await program.request(method, args);
        if (reply === undefined || !("error" in reply)) return `${method}: result`;
        return `${method}: ${reply.error.code === 1 ? reply.error.data.code : reply.error.code}`;
      }),
    );
    expect(outcomes).toEqual([
      "session.submit: empty_text",
      "session.compact: failed",
      "session.export: not_saved",
      "compaction.cancel: settled",
      "run.cancel: settled",
      "run.resolveApproval: settled",
      "dialog.resolve: settled",
      "trust.decide: write_failed",
      "model.list: failed",
      "model.select: failed",
      "thinking.set: failed",
      "queue.sendNow: not_queued",
      "queue.delete: not_queued",
      "queue.dequeue: result",
      "extensions.reload: failed",
    ]);
    await program.end();
  });

  const approval = { runId: "r", approvalId: "a", decision: "allow" };
  it.each<[string, string, object]>([
    ["jsonrpc", "a wrong version of JSON-RPC", { ...cancel, jsonrpc: "SECRET" }],
    ["jsonrpc", "no version of JSON-RPC", { ...cancel, jsonrpc: undefined }],
    ["method", "no method", { ...cancel, method: undefined }],
    ["method", "a method that is no text", { ...cancel, method: ["SECRET"] }],
    ["SECRETIVE", "an unknown field", { ...cancel, SECRETIVE: "SECRET" }],
    ["params", "no params", { ...cancel, method: "queue.delete", params: undefined }],
    ["params", "params in a list", { ...cancel, params: ["SECRET"] }],
    ["params.itemId", "a missing param", { ...cancel, method: "queue.delete", params: {} }],
    ["params.runId", "a param of another type", { ...cancel, params: { runId: 4711 } }],
    [
      "params.a/b",
      "an unknown param with a slash",
      { ...cancel, params: { runId: "r", "a/b": 1 } },
    ],
    ["params.force", "an unknown param", { ...cancel, params: { runId: "r", force: "SECRET" } }],
    [
      "params.x",
      "a param where there are none",
      { ...cancel, method: "model.list", params: { x: "SECRET" } },
    ],
    [
      "params.decision",
      "a value outside its list",
      { ...cancel, method: "run.resolveApproval", params: { ...approval, decision: "SECRET" } },
    ],
    [
      "params.level",
      "a value that no choice takes",
      { ...cancel, method: "thinking.set", params: { level: "SECRET" } },
    ],
    [
      "params.client.version",
      "a missing field inside a param",
      { ...cancel, method: "initialize", params: { ...INITIALIZE, client: { name: "SECRET" } } },
    ],
  ])("gets -32602 that names %s for %s, and never its value", async (field, _name, message) => {
    const program = await openedProgram();
    program.line(JSON.stringify(message));
    expect(await program.replyTo(9)).toMatchObject({
      error: { code: -32602, message: expect.stringContaining(`"${field}"`), data: { field } },
    });
    const reply = program.lines.at(-1);
    expect(reply).not.toContain('SECRET"');
    expect(reply).not.toContain("4711");
    await program.end();
  });
});

const submit = (text: string) => ({ text, kind: "followUp" as const });

type Update = Extract<RpcAgentMessage, { readonly method: string }>["params"];

const updatesOf: ServeRpcOptions["updatesOf"] = (update) =>
  update.type === "opened" ? [] : ([update] as unknown as readonly Update[]);

const shown = (message: RpcAgentMessage): string => {
  if ("error" in message) return `error ${message.id}`;
  if ("result" in message) return `reply ${message.id}`;
  const { params } = message;
  if (params.type === "appended") return params.entry.type;
  if (params.type === "commands") return "commands";
  return params.state.run === undefined ? "state" : `state of ${params.state.run.id}`;
};

const openApproval = async (program: Awaited<ReturnType<typeof openedProgram>>) => {
  await waitFor(() => program.controller.state().run?.approval !== undefined, "the Approval");
  const run = program.controller.state().run;
  if (run?.approval === undefined) throw new Error("the Approval closed");
  return { runId: run.id, approvalId: run.approval.approvalId };
};

describe("the order", () => {
  it("does not let a second prompt overtake one with a slow input hook", async () => {
    const { extensions, hooked, finishHook } = slowInputHook("first");
    const program = await openedProgram({ extensions });
    const first = program.send("session.submit", submit("first"));
    const second = program.send("session.submit", submit("second"));
    await program.request("queue.dequeue");
    expect(hooked).toEqual(["first"]);
    finishHook();

    expect(await program.replyTo(first)).toMatchObject({ result: { runId: "run-1" } });
    expect(await program.replyTo(second)).toHaveProperty("result.itemId");
    expect(hooked).toEqual(["first", "second"]);
    expect(program.received.map(shown)).toEqual(["reply 1", "reply 4", "reply 2", "reply 3"]);
    await program.end();
  });

  it("lets run.cancel through while a prompt waits", async () => {
    const { extensions, finishHook } = slowInputHook("slow");
    const program = await openedProgram({ extensions });
    await program.request("session.submit", submit("Fix it"));
    const { runId } = await openApproval(program);
    const slow = program.send("session.submit", submit("slow"));
    expect(await program.request("run.cancel", { runId })).toMatchObject({ result: {} });
    await program.controller.idle();
    expect(program.received.some((message) => "id" in message && message.id === slow)).toBe(false);
    finishHook();
    expect(await program.replyTo(slow)).toHaveProperty("result.runId");
    await program.end();
  });

  it("goes on after a refused prompt", async () => {
    const program = await openedProgram();
    const empty = program.send("session.submit", submit(" "));
    const next = program.send("session.submit", submit("Fix it"));
    expect(await program.replyTo(empty)).toMatchObject({
      error: { code: 1, message: "There is no text to send.", data: { code: "empty_text" } },
    });
    expect(await program.replyTo(next)).toHaveProperty("result.runId");
    await program.end();
  });

  it("sends the reply that names a run before the updates of that run", async () => {
    const program = await openedProgram({}, { updatesOf });
    const id = program.send("session.submit", submit("Fix it"));
    await openApproval(program);
    await waitFor(() => program.received.map(shown).includes("approval_requested"), "the updates");
    const order = program.received.map(shown);
    expect(order.slice(0, 3)).toEqual(["reply 1", `reply ${id}`, "state of run-1"]);
    expect(order).toContain("run_started");
    await program.end();
    expect(program.received.map(shown)).toContain("run_settled");
  });

  it("sends the updates of a run that no waiting prompt names", async () => {
    const { extensions, finishHook } = slowInputHook("slow");
    const program = await openedProgram({ extensions }, { updatesOf });
    await program.request("session.submit", submit("Fix it"));
    await program.request("session.submit", submit("Then this"));
    const { runId } = await openApproval(program);
    await program.request("run.cancel", { runId });
    await program.controller.idle();
    const item = program.controller.state().queue.items[0];
    const slow = program.send("session.submit", submit("slow"));
    expect(await program.request("queue.sendNow", { itemId: item?.id })).toHaveProperty("result");
    const { runId: next } = await openApproval(program);
    await waitFor(
      () => program.received.map(shown).includes(`state of ${next}`),
      "the updates of the second run",
    );
    expect(program.received.some((message) => "id" in message && message.id === slow)).toBe(false);
    finishHook();
    await program.end();
  });
});

describe("an Approval", () => {
  it("stays open after a malformed answer", async () => {
    const program = await openedProgram();
    await program.request("session.submit", submit("Fix it"));
    const approval = await openApproval(program);
    for (const wrong of [{ decision: "yes" }, { decision: "allow", decidedBy: "me" }, {}]) {
      expect(await program.request("run.resolveApproval", { ...approval, ...wrong })).toMatchObject(
        { error: { code: -32602 } },
      );
      expect(await openApproval(program)).toEqual(approval);
    }
    expect(
      await program.request("run.resolveApproval", { ...approval, decision: "deny" }),
    ).toMatchObject({ result: {} });
    expect(program.controller.state().run?.approval).toBeUndefined();
    await program.end();
  });
});

describe("the end", () => {
  it("cancels the run, answers what still waits and closes the Session", async () => {
    const { extensions, finishHook } = slowInputHook("slow");
    const program = await openedProgram({ extensions });
    await program.request("session.submit", submit("Fix it"));
    await openApproval(program);
    const slow = program.send("session.submit", submit("slow"));
    const last = program.send("session.submit", submit("last"));
    const ended = program.end();
    await waitFor(() => program.calls.includes("closed"), "the Session to close");
    expect(program.calls).toContain("dispatch:cancel");
    finishHook();
    expect(await ended).toEqual({
      outcome: "closed",
      closed: { session: { id: SAVED_SESSION_ID, name: "", folder: "/sessions" } },
    });
    const stopping = { error: { code: 1, data: { code: "stopping" } } };
    expect(await program.replyTo(slow)).toMatchObject(stopping);
    expect(await program.replyTo(last)).toMatchObject(stopping);
  });

  it("comes with /quit, whose reply is sent first", async () => {
    let endings = 0;
    const program = await openedProgram({}, { onEnding: () => endings++ });
    const quit = program.send("session.submit", submit("/quit"));
    expect(await program.ended).toMatchObject({ outcome: "closed" });
    expect(await program.replyTo(quit)).toHaveProperty("result");
    expect(program.calls).toContain("closed");
    expect(endings).toBe(1);
  });

  it("comes with an abort, which cancels the run while the input stays open", async () => {
    const stop = new AbortController();
    const program = await openedProgram({}, { signal: stop.signal });
    await program.request("session.submit", submit("Fix it"));
    await openApproval(program);
    stop.abort("SIGTERM");
    expect(await program.ended).toMatchObject({ outcome: "closed" });
    expect(program.calls).toContain("dispatch:cancel");
  });

  it("comes at once with an abort before the opening", async () => {
    const program = startProgram({
      open: async () => sessionWith().session,
      signal: AbortSignal.abort("SIGTERM"),
    });
    expect(await program.ended).toEqual({ outcome: "never_opened" });
  });

  it("is told as soon as the input ends, while the Session still opens", async () => {
    let endings = 0;
    const { session } = sessionWith();
    const gate = Promise.withResolvers<void>();
    const program = startProgram({
      open: async () => {
        await gate.promise;
        return session;
      },
      onEnding: () => endings++,
    });
    program.send("initialize", INITIALIZE);
    const ended = program.end();
    await waitFor(() => endings === 1, "the ending to be told");
    gate.resolve();
    expect(await ended).toMatchObject({ outcome: "closed" });
    expect(endings).toBe(1);
  });

  it("closes the Session when the output fails, and fails with the same error", async () => {
    const { session, calls } = sessionWith();
    const broken = new Error("EPIPE");
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE },
      { jsonrpc: "2.0", id: 2, method: "queue.dequeue" },
    ];
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const request of requests) {
          controller.enqueue(encoder.encode(`${JSON.stringify(request)}\n`));
        }
      },
    });
    const output = new WritableStream<Uint8Array>({
      write() {
        throw broken;
      },
    });
    const failure = serveRpc({ input, output, open: async () => session }).catch(
      (error: unknown) => error,
    );
    expect(await failure).toBe(broken);
    expect(calls).toEqual(["closed"]);
  });

  it("fails when the last reply cannot be written", async () => {
    const broken = new Error("ENOSPC");
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("not JSON"));
        controller.close();
      },
    });
    const output = new WritableStream<Uint8Array>({
      write: async () => {
        await Bun.sleep(5);
        throw broken;
      },
    });
    const open = async () => sessionWith().session;
    const failure = serveRpc({ input, output, open }).catch((error: unknown) => error);
    expect(await failure).toBe(broken);
  });

  it("fails with the error of an opening that throws", async () => {
    const program = startProgram({
      open: async () => {
        throw new Error("a defect");
      },
    });
    program.send("initialize", INITIALIZE);
    expect(await program.ended.catch((error: unknown) => error)).toEqual(new Error("a defect"));
    expect(program.received).toEqual([]);
  });
});

it("escapes the characters that some line readers take for line ends", async () => {
  const program = await openedProgram();
  const id = "a\u2028b\u2029c\u0085d";
  program.line(JSON.stringify({ jsonrpc: "2.0", id, method: "queue.dequeue" }));
  expect(await program.replyTo(id)).toHaveProperty("result");
  expect(program.lines.at(-1)).toContain("a\\u2028b\\u2029c\\u0085d");
  await program.end();
});

describe("a Session from openSession", () => {
  const secret = "sk-test-credential-value";

  const openIn = async (home: string, model: string, extensions: readonly string[] = []) => {
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    return startProgram({
      open: () =>
        openSession({
          args: {
            model: { provider: "google", id: model },
            repoRoot: home,
            approvalPolicy: "ask",
            extensions,
          },
          // The test Client sends `dialogs: false` in `initialize` (ADR 0025 §4.2).
          hasUI: false,
          cwd: home,
          env: {
            CODING_AGENT_HOME: join(home, "agent-home"),
            GOOGLE_API_KEY: secret,
            CODING_AGENT_OFFLINE: "1",
            CODING_AGENT_CACHE_DIR: join(home, "cache"),
          },
          userHome: home,
          signal: new AbortController().signal,
          launcher: launcher.launcher,
          onProgress: () => {},
          newSessionId: () => SAVED_SESSION_ID,
        }),
    });
  };

  it(
    "keeps the order of two prompts when an Extension is slow on the first",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const home = await realpath(directory);
        const extension = join(home, "slow.ts");
        await writeFile(
          extension,
          `export default (api) => {
             api.on("input", async ({ text }) => {
               if (text === "first") await new Promise((done) => setTimeout(done, 50));
               return { action: "handled" };
             });
           };`,
        );
        const program = await openIn(home, READ_ONLY_RUN.model, [extension]);
        const opened = await program.request("initialize", INITIALIZE);
        expect(opened).toMatchObject({
          result: { state: { session: { id: SAVED_SESSION_ID, root: home } } },
        });
        const first = program.send("session.submit", submit("first"));
        const second = program.send("session.submit", submit("second"));
        expect(await program.replyTo(second)).toMatchObject({ result: { handled: true } });
        expect(program.received.map(shown)).toEqual([
          "reply 1",
          `reply ${first}`,
          `reply ${second}`,
        ]);

        expect(await program.end()).toMatchObject({
          outcome: "closed",
          closed: { session: { id: SAVED_SESSION_ID } },
        });
        const files = await readdir(join(home, "agent-home"), { recursive: true });
        expect(files.filter((name) => name.endsWith(".lock"))).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "is refused with the code and the message of openSession",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const program = await openIn(await realpath(directory), "no-such-model");
        expect(await program.request("initialize", INITIALIZE)).toMatchObject({
          error: {
            code: 1,
            message: expect.stringContaining("no-such-model"),
            data: { code: "model_unavailable" },
          },
        });
        expect(await program.ended).toMatchObject({
          outcome: "refused",
          refusal: { code: "model_unavailable" },
        });
      });
    },
    TEST_MS,
  );
});
