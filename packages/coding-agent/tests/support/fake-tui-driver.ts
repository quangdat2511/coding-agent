// One Coding Agent on the interactive path, run by a test through fake-tui-process.ts on recorded
// provider responses, and what a test asks of it.
import { expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./process.ts";
import { REPLAY_FIXTURES_ENV_VAR, SENT_REQUESTS_ENV_VAR } from "./recorded-provider.ts";

const renderSessionProcess = join(import.meta.dir, "render-session-process.ts");
export const fakeTuiProcess = join(import.meta.dir, "fake-tui-process.ts");
const replayProvider = join(import.meta.dir, "replay-provider.ts");

// The longest wait for one step, below the test's own timeout.
export const STEP_MS = 20_000;
export const TEST_MS = 90_000;

interface Look {
  readonly mounted: boolean;
  readonly startedInPicker: boolean;
  readonly model?: TuiModel;
}

export interface AgentFolders {
  readonly root: string;
  readonly env: Record<string, string>;
  // Replaces the process and its recorded provider, for a compiled one or a test that serves the
  // model itself.
  readonly command?: readonly string[];
}

export const outcomes = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.status] : []));

export function startAgent(
  args: readonly string[],
  {
    root,
    env,
    command = [...bunLikeShebang, "--preload", replayProvider, fakeTuiProcess],
  }: AgentFolders,
  fixtures: readonly string[],
  sentDir?: string,
) {
  const child = Bun.spawn([...command, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      ...env,
      [REPLAY_FIXTURES_ENV_VAR]: fixtures.join(","),
      ...(sentDir === undefined ? {} : { [SENT_REQUESTS_ENV_VAR]: sentDir }),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const printed: string[] = [];
  // Lines that are not the driver's JSON, such as a warning from Bun, shown when a step fails.
  const stray: string[] = [];
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  let lastId = 0;

  // Every answer is one JSON line, routed to the request with its id.
  const read = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      let end = buffered.indexOf("\n");
      while (end >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        end = buffered.indexOf("\n");
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          stray.push(line);
          continue;
        }
        if (typeof message.stdout === "string") printed.push(message.stdout);
        if (typeof message.id === "number") waiting.get(message.id)?.(message);
      }
    }
  })();
  const exited = Promise.all([child.exited, read]).then(([code]) => code);

  // Ends a process that is still running, because its standard error ends only when it does.
  const failure = async (what: string) => {
    const { exitCode } = child;
    child.kill("SIGKILL");
    return new Error(
      `${what} (exit code ${exitCode}); standard error:\n${await stderr}` +
        (stray.length > 0 ? `\nother standard output:\n${stray.join("\n")}` : ""),
    );
  };

  async function request(body: object): Promise<Record<string, unknown>> {
    if (child.exitCode !== null) throw await failure("the Coding Agent has ended");
    lastId += 1;
    const id = lastId;
    const answered = new Promise<Record<string, unknown>>((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    await child.stdin.flush();
    const answer = await Promise.race([answered, exited.then(() => undefined)]);
    waiting.delete(id);
    if (answer === undefined) throw await failure("the Coding Agent ended before it answered");
    if (typeof answer.error === "string") throw new Error(answer.error);
    return answer;
  }

  const look = async () => (await request({ look: true })) as unknown as Look;

  async function waitUntil(done: (model: TuiModel) => boolean, what: string): Promise<TuiModel> {
    for (const end = Date.now() + STEP_MS; ; await Bun.sleep(25)) {
      const { model } = await look();
      if (model !== undefined && done(model)) return model;
      if (Date.now() > end) {
        throw await failure(
          `no ${what} within ${STEP_MS} ms; the model was ${JSON.stringify(model)}`,
        );
      }
    }
  }

  return {
    pid: child.pid,
    printed,
    stderr,
    exited,
    look,
    waitUntil,
    act: async (id: string, args: object = {}) => (await request({ act: id, args })).reply,
    // Kills the process, as a crash would, and waits for it to end. Also leaves no process behind
    // when a test fails half way.
    stop: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

export type Agent = ReturnType<typeof startAgent>;

export const mounted = (agent: Agent) => agent.waitUntil(() => true, "TUI");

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

// Submits a Coding Task while no Agent Run is active, allows every Approval it asks for, and waits
// until it settles.
export async function runCodingTask(agent: Agent, text: string): Promise<TuiModel> {
  const settled = outcomes(await mounted(agent)).length;
  expect(await submit(agent, text)).toMatchObject({ ok: true });
  for (;;) {
    const model = await agent.waitUntil(
      (next) => next.pendingApproval !== undefined || outcomes(next).length > settled,
      "Approval or settled Agent Run",
    );
    const approval = model.pendingApproval;
    if (approval === undefined) {
      return agent.waitUntil((next) => next.run === undefined, "idle Session");
    }
    await resolveApproval(agent, "allow");
    await agent.waitUntil(
      (next) => next.pendingApproval?.approvalId !== approval.approvalId,
      "decided Approval",
    );
  }
}

export async function quit(agent: Agent): Promise<void> {
  expect(await agent.act("app.quit", { discard: 0 })).toEqual({ ok: true });
  expect(await agent.exited).toBe(0);
}

// What the provider was sent, in order, as replay-provider.ts wrote it.
export async function sentBodies(directory: string): Promise<string[]> {
  const names = (await readdir(directory)).filter((name) => /^request-\d+\.json$/.test(name));
  const order = (name: string) => Number(/\d+/.exec(name)?.[0]);
  names.sort((a, b) => order(a) - order(b));
  return Promise.all(names.map((name) => Bun.file(join(directory, name)).text()));
}

// The rows of the terminal that the public TUI draws for this model.
export async function screenOf(model: TuiModel): Promise<string[]> {
  return withTemporaryDirectory(async (directory) => {
    const file = join(directory, "model.json");
    await Bun.write(file, JSON.stringify(model));
    const rendered = await runProcess([...bunLikeShebang, renderSessionProcess, file]);
    expect(rendered.exitCode).toBe(0);
    return JSON.parse(rendered.stdout) as string[];
  });
}
