import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Compile } from "typebox/schema";
import agentMessages from "../../src/rpc/agent-messages.schema.json";
import type { RpcAgentMessage, RpcId } from "../../src/rpc/protocol.ts";
import { sessionsFolder } from "../../src/sessions-folder.ts";
import { STEP_MS } from "./fake-tui-driver.ts";
import { LOOPBACK_MODEL_FLAGS, type LoopbackModel } from "./loopback-model.ts";
import { eventually, isAlive, type McpFixture, withMcpFixture } from "./mcp-agent.ts";
import { onWindows } from "./platform.ts";
import { bunLikeShebang } from "./process.ts";
import { INITIALIZE } from "./rpc-program.ts";
import { type SavedLine, savedLines } from "./session-file.ts";

export const INITIALIZE_LINE = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE })}\n`;

const agentMessage = Compile(agentMessages);
const busyChild = join(import.meta.dir, "busy-child.ts");

export const rpcFromSource = [...bunLikeShebang, join(import.meta.dir, "../../src/cli.ts"), "rpc"];
export const rpcWithExitFile = [
  ...bunLikeShebang,
  join(import.meta.dir, "cli-exit-file.ts"),
  "rpc",
];
export const rpcWithShortLimit = [
  ...bunLikeShebang,
  join(import.meta.dir, "cli-short-limit.ts"),
  "rpc",
];

export type RpcFixture = Pick<McpFixture, "directory" | "root" | "home" | "env"> & {
  readonly model: LoopbackModel;
};

export const withRpcFixture = (body: (fixture: RpcFixture) => Promise<void>): Promise<void> =>
  withMcpFixture(body);

export interface StartRpc {
  readonly args?: readonly string[];
  readonly command?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export function startRpc(
  { root, env }: RpcFixture,
  { args = [], command = rpcFromSource, env: extraEnv = {} }: StartRpc = {},
) {
  const child = Bun.spawn([...command, ...LOOPBACK_MODEL_FLAGS, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", ...env, ...extraEnv },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const received: RpcAgentMessage[] = [];
  const stray: string[] = [];
  const output = child.stdout.getReader();
  const read = (async () => {
    const decoder = new TextDecoder();
    let partial = "";
    for (;;) {
      const { done, value } = await output.read();
      if (done) break;
      partial += decoder.decode(value, { stream: true });
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        try {
          received.push(JSON.parse(line) as RpcAgentMessage);
        } catch {
          stray.push(line);
        }
      }
    }
    if (partial !== "") stray.push(partial);
  })();
  const exited = Promise.all([child.exited, read]).then(([exitCode]) => ({
    exitCode,
    killedBy: child.signalCode,
  }));

  let ids = 0;
  const send = (method: string, params?: unknown): RpcId => {
    const id = ++ids;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    child.stdin.flush();
    return id;
  };
  async function request(method: string, params?: unknown): Promise<RpcAgentMessage> {
    const id = send(method, params);
    const find = () => received.find((message) => "id" in message && message.id === id);
    await eventually(() => find() !== undefined || child.exitCode !== null, `reply to ${method}`);
    const reply = find();
    if (reply === undefined) {
      throw new Error(`ended (${child.exitCode}) before it answered ${method}: ${await stderr}`);
    }
    return reply;
  }
  return {
    pid: child.pid,
    received,
    stray,
    stderr,
    exited,
    send,
    request,
    async open(): Promise<string> {
      const reply = await request("initialize", INITIALIZE);
      if (!("result" in reply)) throw new Error(`not opened: ${JSON.stringify(reply)}`);
      const { state } = reply.result as { state: { session: { id: string } } };
      return state.session.id;
    },
    submit: (text: string) => request("session.submit", { text, kind: "followUp" }),
    closeInput: async () => void (await child.stdin.end()),
    closeOutput: () => output.cancel(),
    signal: (name: "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGKILL") => child.kill(name),
    async stop() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

export type RpcProcess = ReturnType<typeof startRpc>;

export async function withRpc(
  fixture: RpcFixture,
  options: StartRpc,
  body: (agent: RpcProcess) => Promise<void>,
): Promise<void> {
  const agent = startRpc(fixture, options);
  try {
    await body(agent);
  } finally {
    await agent.stop();
  }
}

// A Worktree has a sessions folder of its own.
const sessionsFoldersOf = async ({ home, root }: RpcFixture): Promise<string[]> => {
  const parent = dirname(sessionsFolder(home, root));
  const names = await readdir(parent).catch(() => []);
  return names.map((name) => join(parent, name));
};

export async function linesOf(fixture: RpcFixture, sessionId: string): Promise<SavedLine[]> {
  for (const folder of await sessionsFoldersOf(fixture)) {
    const lines = await savedLines(folder, sessionId).catch(() => []);
    if (lines.length > 0) return lines;
  }
  return [];
}

export const eventOf = (lines: readonly SavedLine[], type: string) =>
  lines.find((line) => line.record === "event" && line.type === type);

export async function allowTheCall(
  fixture: RpcFixture,
  agent: RpcProcess,
  sessionId: string,
): Promise<void> {
  const requested = async () =>
    eventOf(await linesOf(fixture, sessionId), "approval_requested") as
      | { runId: string; data: { approvalId: string } }
      | undefined;
  await eventually(async () => (await requested()) !== undefined, "Approval");
  const approval = await requested();
  expect(
    await agent.request("run.resolveApproval", {
      runId: approval?.runId,
      approvalId: approval?.data.approvalId,
      decision: "allow",
    }),
  ).toHaveProperty("result");
}

export const inBash = (path: string) => `"${path.replaceAll("\\", "/")}"`;

export async function pidIn(path: string): Promise<number> {
  const pid = async () =>
    (await Bun.file(path).exists()) ? Number(await Bun.file(path).text()) : 0;
  await eventually(async () => (await pid()) > 0, `process id in ${path}`);
  return await pid();
}

export function willKeepBusy({ directory, model }: RpcFixture): string {
  const pidFile = join(directory, "busy.pid");
  model.willReply({
    tool: "bash",
    input: { command: [process.execPath, busyChild, pidFile].map(inBash).join(" ") },
  });
  return pidFile;
}

export async function openBusySession(fixture: RpcFixture, agent: RpcProcess) {
  const pidFile = willKeepBusy(fixture);
  const sessionId = await agent.open();
  expect(await agent.submit("Keep busy")).toHaveProperty("result.runId");
  await allowTheCall(fixture, agent, sessionId);
  return { sessionId, commandPid: await pidIn(pidFile) };
}

export interface Ending {
  readonly exitCode: number;
  readonly sessionId?: string;
  readonly childPids?: readonly number[];
  readonly stray?: readonly string[];
}

const heldLocks = async (fixture: RpcFixture): Promise<string[]> => {
  const names = await Promise.all((await sessionsFoldersOf(fixture)).map((path) => readdir(path)));
  return names.flat().filter((name) => name.endsWith(".lock"));
};

export async function expectEnding(
  fixture: RpcFixture,
  agent: RpcProcess,
  { exitCode, sessionId, childPids = [], stray = [] }: Ending,
): Promise<void> {
  const ended = await Promise.race([agent.exited, Bun.sleep(STEP_MS)]);
  if (ended === undefined) throw new Error(`still runs after ${STEP_MS} ms`);
  expect({ ...ended, stderr: ended.exitCode === exitCode ? "" : await agent.stderr }).toEqual({
    exitCode,
    killedBy: null,
    stderr: "",
  });
  await expectNothingLeftBehind(fixture, { sessionId, pids: [agent.pid, ...childPids] });

  expect(agent.received.filter((message) => !agentMessage.Check(message))).toEqual([]);
  // On Windows each protocol line also starts with a line end.
  expect(agent.stray.filter((line) => !(onWindows && line === ""))).toEqual([...stray]);
}

export async function expectNothingLeftBehind(
  fixture: RpcFixture,
  { sessionId, pids }: { readonly sessionId?: string; readonly pids: readonly number[] },
): Promise<void> {
  await eventually(() => !pids.some(isAlive), `end of the processes ${pids.join(", ")}`);
  expect(await heldLocks(fixture)).toEqual([]);
  if (sessionId === undefined) return;

  await withRpc(
    fixture,
    { command: rpcFromSource, args: ["--session", sessionId] },
    async (again) => {
      expect(await again.open()).toBe(sessionId);
      await again.closeInput();
      expect(await again.exited).toEqual({ exitCode: 0, killedBy: null });
    },
  );
  const lines = await linesOf(fixture, sessionId);
  const runs = lines.filter((line) => line.record === "event" && line.type === "run_started");
  expect(runs.length).toBeGreaterThan(0);
  for (const { runId } of runs) {
    const ends = lines.filter(
      (line) =>
        line.runId === runId &&
        (line.record === "interrupted" || (line.record === "event" && line.type === "run_settled")),
    );
    expect(ends).toHaveLength(1);
  }
}

export async function writeExtension(
  { directory }: RpcFixture,
  name: string,
  body: string,
): Promise<string> {
  const path = join(directory, `${name}.ts`);
  await Bun.write(path, `export default async (api) => {\n${body}\n};\n`);
  return path;
}

export const hangsOnShutdown = (fixture: RpcFixture, name: string) =>
  writeExtension(
    fixture,
    name,
    `api.on("session_shutdown", async () => {
       await Bun.write(${JSON.stringify(join(fixture.directory, `${name}.stopping`))}, "");
       await new Promise(() => {});
     });`,
  );

export const reachedShutdown = ({ directory }: RpcFixture, name: string) =>
  existsSync(join(directory, `${name}.stopping`));

// Extensions shut down one after the other, 5 s each, so together they outlast every limit.
export const twoThatHang = async (fixture: RpcFixture) => [
  ...["--extension", await hangsOnShutdown(fixture, "first")],
  ...["--extension", await hangsOnShutdown(fixture, "second")],
];

export const crashLogs = async ({ home }: RpcFixture) =>
  (await readdir(join(home, "logs")).catch(() => [])).filter((name) => name.startsWith("crash-"));
