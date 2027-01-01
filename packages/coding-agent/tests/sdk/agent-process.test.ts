import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcUpdate } from "../../src/rpc/protocol.ts";
import { startAgentProcess } from "../../src/sdk/agent-process.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "../support/process.ts";
import type { AgentStep } from "../support/scripted-rpc-agent.ts";
import { thrownBy } from "../support/thrown-by.ts";

setDefaultTimeout(30_000);

const agentProcess = join(import.meta.dir, "../../src/sdk/agent-process.ts");
const scriptedAgent = join(import.meta.dir, "../support/scripted-rpc-agent.ts");

const reply = (id: number, result: object = {}) => JSON.stringify({ jsonrpc: "2.0", id, result });
const update = (text: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session.update",
    params: { type: "appended", entry: { text } },
  });
const textOf = (sent: RpcUpdate) =>
  sent.type === "appended" ? (sent.entry as unknown as { text: string }).text : sent.type;

async function start(steps: readonly AgentStep[]) {
  const seen: string[] = [];
  const see = (what: string) => void seen.push(what);
  const agent = await startAgentProcess({
    command: [...bunLikeShebang, scriptedAgent, JSON.stringify(steps)],
    env: process.env,
    onUpdate: (sent) => see(textOf(sent)),
    onStderr: (text) => see(`stderr: ${text}`),
  });
  return { agent, seen, see };
}

describe("standard output", () => {
  it("skips every line that is not a message", async () => {
    const stray = ["", "stray", "{", "5", "null", '{"id":1,"result":{"stray":true}}', "[]"];
    const { agent, seen } = await start([
      { afterRequest: true },
      {
        stdout: `${[...stray, update("one"), ...stray, reply(1, { runId: "run-1" })].join("\n")}\n`,
      },
      { afterInputEnds: true },
    ]);

    expect(await agent.request("model.list", {})).toEqual({ runId: "run-1" } as never);
    await agent.close();
    expect(seen).toEqual(["one"]);
  });

  it("is read whole when a message comes in pieces that split its characters", async () => {
    const bytes = [...Buffer.from(`${update("sửa lỗi 🙂")}\n${reply(1)}\n`)];
    const pieces = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, index) =>
      bytes.slice(index * 3, index * 3 + 3),
    );
    const { agent, seen } = await start([
      { afterRequest: true },
      ...pieces.flatMap((stdout) => [{ stdout }, { blockMs: 1 }]),
      { afterInputEnds: true },
    ]);

    await agent.request("model.list", {});
    await agent.close();
    expect(seen).toEqual(["sửa lỗi 🙂"]);
  });

  it("gives a caller its reply before the updates that follow it", async () => {
    const { agent, seen, see } = await start([
      { afterRequest: true },
      { stdout: `${update("before")}\n${reply(1)}\n${update("after")}\n${update("last")}\n` },
      { exit: 0 },
    ]);

    await agent.request("model.list", {});
    see("reply");
    await agent.ended;
    expect(seen).toEqual(["before", "reply", "after", "last"]);
  });
});

// In a program of its own, because the test runner keeps unhandled rejections to itself.
it("leaves what a handler throws to the program, and goes on", async () => {
  const steps: AgentStep[] = [
    { afterRequest: true },
    { stdout: `${update("one")}\n${update("two")}\n${reply(1)}\n` },
    { afterInputEnds: true },
  ];
  const command = [...bunLikeShebang, scriptedAgent, JSON.stringify(steps)];
  const program = `
    import { startAgentProcess } from ${JSON.stringify(agentProcess)};
    process.on("unhandledRejection", (error) => console.log("unhandled", error.message));
    const agent = await startAgentProcess({
      command: ${JSON.stringify(command)},
      env: process.env,
      onUpdate: ({ entry }) => { throw new Error(entry.text); },
    });
    await agent.request("model.list", {});
    await agent.close();
    console.log("closed");`;

  expect(await runProcess([...bunLikeShebang, "-e", program])).toMatchObject({
    exitCode: 0,
    stdout: "unhandled one\nunhandled two\nclosed\n",
  });
});

describe("the end of the child", () => {
  it("makes open and later calls throw, with the exit code and the end of standard error", async () => {
    const { agent, seen } = await start([
      { stderr: "x", times: 100_000 },
      { stderr: "\nlast words\n" },
      { afterRequest: true },
      { exit: 70 },
    ]);

    const calls = [agent.request("model.list", {}), agent.request("queue.dequeue", {})];
    for (const call of [...calls, agent.ended.then(() => agent.request("model.list", {}))]) {
      const error = await call.catch((thrown) => thrown);
      expect(error).toMatchObject({ code: "ended", exitCode: 70 });
      expect(error.stderr).toEndWith("\nlast words\n");
      expect(error.stderr.length).toBeLessThan(20_000);
    }
    expect(seen.join("").length).toBeGreaterThan(100_000);
    expect(await agent.ended).toMatchObject({ exitCode: 70 });
    await agent.close();
  });

  it("is not held up by a process that it left behind", async () => {
    const { agent } = await start([{ stderr: "bye\n" }, { leaveBehindMs: 15_000 }, { exit: 3 }]);

    const at = performance.now();
    expect(await agent.ended).toEqual({ exitCode: 3, stderr: "bye\n" });
    expect(performance.now() - at).toBeLessThan(10_000);
  });

  it("is what a later call throws, even one that could not be sent", async () => {
    const { agent } = await start([{ exit: 3 }]);
    await agent.ended;

    const text = "x".repeat(10 * 1024 * 1024);
    expect(
      await thrownBy(agent.request("session.submit", { text, kind: "followUp" })),
    ).toMatchObject({ code: "ended", exitCode: 3 });
  });

  it("answers what is asked once it closes with the same error", async () => {
    const { agent } = await start([{ afterInputEnds: true }]);

    const closing = agent.close();
    expect(await thrownBy(agent.request("model.list", {}))).toMatchObject({
      code: "ended",
      exitCode: 0,
    });
    await closing;
  });
});

describe("a request", () => {
  it.each([
    { error: { code: 1, message: "Gone.", data: { code: "settled" } }, code: "refused" },
    { error: { code: -32601, message: "There is no such method." }, code: "invalid" },
    { error: { code: -32602, message: "Wrong.", data: { field: "params.id" } }, code: "invalid" },
  ])("throws $code for the error $error.code", async ({ error, code }) => {
    const { agent } = await start([
      { afterRequest: true },
      { stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, error })}\n` },
      { afterInputEnds: true },
    ]);

    expect(await thrownBy(agent.request("run.cancel", {}))).toMatchObject({
      code,
      message: error.message,
      reason: code === "refused" ? error.data : undefined,
    });
    await agent.close();
  });

  it("over the limit of a line is never sent, since its refusal would name no request", async () => {
    const { agent } = await start([{ afterInputEnds: true }]);

    expect(
      await thrownBy(
        agent.request("session.submit", { text: "x".repeat(10 * 1024 * 1024), kind: "followUp" }),
      ),
    ).toMatchObject({ code: "invalid", message: expect.stringContaining("10 MiB") });
    await agent.close();
  });
});

it("throws `invalid` for a request that JSON cannot hold, and goes on", async () => {
  const { agent } = await start([
    { afterRequest: true },
    { stdout: `${reply(3)}\n` },
    { afterInputEnds: true },
  ]);
  const loop: Record<string, unknown> = {};
  loop.loop = loop;

  for (const params of [loop, { itemId: 1n }]) {
    expect(await thrownBy(agent.request("queue.delete", params as never))).toMatchObject({
      name: "CodingAgentError",
      code: "invalid",
      cause: expect.any(TypeError),
    });
  }
  expect(await thrownBy(agent.request("model.list", {}))).toBeUndefined();
  await agent.close();
});

describe("a child that cannot be started", () => {
  const startMissing = (file: string, fromExecutable?: boolean) =>
    thrownBy(
      startAgentProcess({
        command: [file],
        fromExecutable,
        env: process.env,
        onUpdate: () => undefined,
      }),
    );

  it.each(["no-such-file", "not-a-program"])(
    "throws `invalid` for the executable %s",
    async (name) => {
      await withTemporaryDirectory(async (directory) => {
        await writeFile(join(directory, "not-a-program"), "text\n", { mode: 0o755 });
        const executable = join(directory, name);

        expect(await startMissing(executable, true)).toMatchObject({
          name: "CodingAgentError",
          code: "invalid",
          message: expect.stringContaining(`${executable}, which the option \`executable\` sets: `),
        });
      });
    },
  );

  it("names the option only when the program gave it", async () => {
    await withTemporaryDirectory(async (directory) => {
      const bun = join(directory, "no-such-bun");

      expect(await startMissing(bun)).toMatchObject({
        code: "invalid",
        message: expect.stringContaining(`cannot be started from ${bun}: `),
      });
    });
  });
});
