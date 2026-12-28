// Runs the Coding Agent as a real process with real MCP Servers: the interactive path through
// fake-tui-process.ts, a model on a loopback port, and stdio servers that a test controls through
// the files of their folder.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import {
  type Agent,
  fakeTuiProcess,
  mounted,
  runCodingTask,
  STEP_MS,
  startAgent,
} from "./fake-tui-driver.ts";
import {
  LOOPBACK_MODEL_FLAGS,
  type LoopbackModel,
  lastToolResult,
  startLoopbackModel,
} from "./loopback-model.ts";
import { bunLikeShebang, withTemporaryDirectory } from "./process.ts";

const serverScript = join(import.meta.dir, "mcp-stdio-server.ts");

export interface StdioTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface StdioServerBehavior {
  readonly tools: readonly StdioTool[];
  // Leaves `initialize` unanswered for as long as it is set.
  readonly holdInitialize?: boolean;
  // Outlives its standard input and SIGTERM.
  readonly stubborn?: boolean;
  // Starts a process of its own that outlives SIGTERM too.
  readonly startsProcess?: boolean;
}

export type StdioServerEvent =
  | {
      readonly event: "started";
      readonly pid: number;
      readonly grandchild?: number;
      readonly env: readonly string[];
    }
  | { readonly event: "received"; readonly method: string; readonly params: unknown }
  | { readonly event: "stdin_closed"; readonly at: number }
  | { readonly event: "sigterm" };

export const stdioTool = (name: string, description = `Tool ${name}`): StdioTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
});

export async function stdioServer(
  directory: string,
  name: string,
  behavior: StdioServerBehavior = { tools: [stdioTool("echo")] },
) {
  const folder = join(directory, `mcp-server-${name}`);
  await mkdir(folder, { recursive: true });
  const behave = (next: StdioServerBehavior) =>
    writeFile(join(folder, "behavior.json"), JSON.stringify(next));
  await behave(behavior);
  await writeFile(join(folder, "events.jsonl"), "");
  const events = async (): Promise<StdioServerEvent[]> =>
    (await readFile(join(folder, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as StdioServerEvent);
  return {
    // Its entry of an MCP Configuration File.
    config: { command: process.execPath, args: [serverScript, folder] },
    behave,
    events,
    starts: async () =>
      (await events()).flatMap((event) => (event.event === "started" ? [event] : [])),
    received: async (method: string) =>
      (await events()).flatMap((event) =>
        event.event === "received" && event.method === method ? [event.params] : [],
      ),
  };
}

export type StdioServer = Awaited<ReturnType<typeof stdioServer>>;

/** The process ids of every process that the server's starts made. */
export const processesOf = async (server: StdioServer): Promise<number[]> =>
  (await server.starts()).flatMap(({ pid, grandchild }) => [
    pid,
    ...(grandchild === undefined ? [] : [grandchild]),
  ]);

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function eventually(
  done: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = STEP_MS,
): Promise<void> {
  for (const end = Date.now() + timeoutMs; !(await done()); await Bun.sleep(25)) {
    if (Date.now() > end) throw new Error(`no ${what} within ${timeoutMs} ms`);
  }
}

/**
 * Whether all the servers were told to end at once: nobody waited for one before telling the next,
 * which takes the grace period of 1 s that each of these stubborn servers uses up.
 */
export async function closedInParallel(servers: readonly StdioServer[]): Promise<boolean> {
  const closed = await Promise.all(
    servers.map(async (server) =>
      (await server.events()).flatMap((event) => (event.event === "stdin_closed" ? event.at : [])),
    ),
  );
  if (closed.some((times) => times.length === 0)) return false;
  const first = closed.map((times) => times[0] ?? 0);
  return Math.max(...first) - Math.min(...first) < 1_000;
}

export interface McpFolders {
  readonly directory: string;
  readonly root: string;
  readonly home: string;
  readonly logPath: string;
  readonly authStorePath: string;
  readonly env: Record<string, string>;
  readonly model: LoopbackModel;
}

type McpServers = Readonly<Record<string, unknown>>;

export async function writeMcpConfig(folder: string, mcpServers: McpServers): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "mcp.json"), JSON.stringify({ mcpServers }));
}

export const repositoryFolder = ({ root }: McpFolders): string => join(root, ".coding-agent");

export async function withMcpFolders(body: (folders: McpFolders) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "repo");
    const home = join(directory, "agent-home");
    await mkdir(root, { recursive: true });
    const model = startLoopbackModel();
    try {
      await body({
        directory,
        root,
        home,
        logPath: join(home, "logs", "mcp.log"),
        authStorePath: join(home, "mcp-auth.json"),
        model,
        env: {
          ...model.env,
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(directory, "cache"),
          // Keeps the developer's own ~/.agents/skills/ out of the child.
          HOME: join(directory, "home"),
          // `/mcp login` opens no browser over SSH.
          SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
        },
      });
    } finally {
      await model.stop();
    }
  });
}

/**
 * Configures three servers that outlive their standard input and SIGTERM, and kills what is left of
 * them after the body.
 */
export async function withStubbornServers(
  behavior: StdioServerBehavior,
  body: (session: {
    readonly folders: McpFolders;
    readonly servers: readonly StdioServer[];
    readonly pids: () => Promise<number[]>;
  }) => Promise<void>,
): Promise<void> {
  await withMcpFolders(async (folders) => {
    const start = (name: string) =>
      stdioServer(folders.directory, name, { ...behavior, stubborn: true });
    const [one, two, three] = await Promise.all([start("one"), start("two"), start("three")]);
    await writeMcpConfig(folders.home, {
      one: one.config,
      two: two.config,
      three: three.config,
    });
    const servers = [one, two, three];
    const pids = async () => (await Promise.all(servers.map(processesOf))).flat();
    try {
      await body({ folders, servers, pids });
    } finally {
      for (const pid of (await pids()).filter(isAlive)) process.kill(pid, "SIGKILL");
    }
  });
}

const FROM_SOURCE: readonly string[] = [...bunLikeShebang, fakeTuiProcess];

/** Runs one Coding Agent process for the body, and leaves none behind when a step fails. */
export async function withMcpAgent(
  folders: McpFolders,
  body: (agent: Agent) => Promise<void>,
  {
    args = [],
    env = {},
    command = FROM_SOURCE,
  }: {
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    // Replaces the process that runs from source, for a compiled one.
    readonly command?: readonly string[];
  } = {},
): Promise<void> {
  const agent = startAgent(
    [...LOOPBACK_MODEL_FLAGS, ...args],
    { root: folders.root, env: { ...folders.env, ...env }, command },
    [],
  );
  try {
    await mounted(agent);
    await body(agent);
  } finally {
    await agent.stop();
  }
}

export const mcpStatus = (model: TuiModel): string | undefined =>
  model.statuses
    ?.find(({ key }) => key === "mcp")
    ?.spans.map(({ text }) => text)
    .join("");

export const awaitMcpStatus = (agent: Agent, status: string | undefined): Promise<TuiModel> =>
  agent.waitUntil((model) => mcpStatus(model) === status, `MCP status ${status}`);

export const noticesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));

export const awaitNotice = (agent: Agent, text: string): Promise<TuiModel> =>
  agent.waitUntil(
    (model) => noticesOf(model).some((notice) => notice.includes(text)),
    `notice "${text}"`,
  );

export const submit = (agent: Agent, text: string): Promise<unknown> =>
  agent.act("session.submit", { text, kind: "steer" });

export const awaitApproval = (agent: Agent): Promise<TuiModel> =>
  agent.waitUntil(({ pendingApproval }) => pendingApproval !== undefined, "an Approval");

export async function resolveApproval(agent: Agent, decision: "allow" | "deny"): Promise<void> {
  const { run, pendingApproval } = await mounted(agent);
  await agent.act("run.resolveApproval", {
    runId: run?.id ?? "",
    approvalId: pendingApproval?.approvalId ?? "",
    decision,
  });
}

/** Has the model call one tool, allows it, and hands back the result that the model was given. */
export async function callThroughModel(
  agent: Agent,
  { model }: McpFolders,
  tool: string,
  input: Readonly<Record<string, unknown>> = {},
): Promise<{ text: string; isError: boolean }> {
  model.willReply({ tool, input }, { text: "Done." });
  const before = model.requests.length;
  const settled = await runCodingTask(agent, `Call ${tool}`);
  // One request for the call and one with its result. Anything else is a failed Agent Run, whose
  // reason only the Session shows.
  if (model.requests.length !== before + 2) {
    const shown = settled.sessionView.filter(({ kind }) => kind === "outcome" || kind === "notice");
    throw new Error(
      `the model was sent ${model.requests.length - before} requests; the Session shows ${JSON.stringify(shown)}`,
    );
  }
  return lastToolResult(model.lastRequest());
}
