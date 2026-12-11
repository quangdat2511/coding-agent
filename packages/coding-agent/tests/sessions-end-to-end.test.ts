// End-to-end tests of stage 1 (ADR 0009 §10): real Coding Agent processes on recorded provider
// responses, with CODING_AGENT_HOME in a temporary folder. A test runner has no terminal, so each
// process on the interactive path runs fake-tui-process.ts, which is cli.ts with the TUI swapped
// for fakeTui, and the test asks for Actions as keys would. Refusals that come before the TUI run
// the real cli.ts.
//
// The responses are live recordings of the named task, made with record-provider.ts (see
// tests/fixtures/named-task/README.md). Replay never compares a request with the recorded one, so
// each scenario takes the Model Turns whose Tool Calls it needs: a read-only run for a Coding Task
// that settles at once, the `bash` call of the named task's first turn for an Agent Run that waits
// on its Approval, and the `edit` of its sixth turn for a Worktree with uncommitted changes.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { cp, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { NOT_COMPLETED } from "../src/transcript-wording.ts";
import { worktreeFolderName } from "../src/worktree.ts";
import { branchExists, git } from "./support/git.ts";
import { NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import { REPLAY_FIXTURES_ENV_VAR, SENT_REQUESTS_ENV_VAR } from "./support/recorded-provider.ts";
import { savedLines } from "./support/session-file.ts";

const support = join(import.meta.dir, "support");
const cli = join(import.meta.dir, "..", "src", "cli.ts");
const fakeTuiProcess = join(support, "fake-tui-process.ts");
const replayProvider = join(support, "replay-provider.ts");

const secret = "sk-test-credential-value";
const provider = ["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model];

// A Coding Task that reads src/slugify.ts and answers: three Model Turns and no Approval.
const READ_TASK = "Say what slugify does.";
// The last of them, a text answer, settles a later Coding Task at once.
const TEXT_ANSWER = READ_ONLY_RUN.fixtures.at(-1) ?? "";
// `bash` with `bun test`, which waits on its Approval under the ask policy.
const BASH_CALL = "google/named-task/turn-1.txt";
// `edit` of src/slugify.ts, then the final text answer of the named task.
const EDIT_CALL = "google/named-task/turn-6.txt";
const EDIT_ANSWER = "google/named-task/turn-8.txt";

// The longest wait for one step, below the test's own timeout.
const STEP_MS = 20_000;
const TEST_MS = 90_000;

interface Look {
  readonly mounted: boolean;
  readonly startedInPicker: boolean;
  readonly model?: TuiModel;
}

interface Folders {
  readonly root: string;
  readonly home: string;
  readonly env: Record<string, string>;
}

// A Repository Root holding a copy of the named task's repository, and a CODING_AGENT_HOME beside
// it. Offline with an empty cache, so the prefetch of rg and fd never reaches the network.
async function withFolders(asRepository: boolean, body: (folders: Folders) => Promise<void>) {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "repo");
    await cp(NAMED_TASK_REPO, root, { recursive: true });
    if (asRepository) await commitAll(root);
    const home = join(directory, "agent-home");
    await body({
      root,
      home,
      env: {
        GOOGLE_API_KEY: secret,
        CODING_AGENT_HOME: home,
        CODING_AGENT_OFFLINE: "1",
        CODING_AGENT_CACHE_DIR: join(directory, "cache"),
      },
    });
  });
}

async function commitAll(root: string): Promise<void> {
  await git(root, "init", "--quiet", "-b", "main");
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "first");
}

// One Coding Agent on the interactive path, driven through fake-tui-process.ts.
function startAgent(
  args: readonly string[],
  { root, env }: Folders,
  fixtures: readonly string[],
  sentDir?: string,
) {
  const child = Bun.spawn(
    [...bunLikeShebang, "--preload", replayProvider, fakeTuiProcess, ...args],
    {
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
    },
  );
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

  const failure = async (what: string) =>
    new Error(
      `${what} (exit code ${child.exitCode}); standard error:\n${await stderr}` +
        (stray.length > 0 ? `\nother standard output:\n${stray.join("\n")}` : ""),
    );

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

type Agent = ReturnType<typeof startAgent>;

describe("Session Usage after Resume", () => {
  it(
    "resumes recorded Model Turns, renders their usage row, and adds the next Agent Run",
    async () => {
      await withFolders(false, async (folders) => {
        const a = startAgent(provider, folders, READ_ONLY_RUN.fixtures);
        let b: Agent | undefined;
        try {
          const first = await runCodingTask(a, READ_TASK);
          expect(first.session.usage).toMatchObject({ inputTokens: 3543, outputTokens: 1277 });
          await quit(a);

          b = startAgent([...provider, "--continue"], folders, [TEXT_ANSWER]);
          const resumed = await mounted(b);
          expect(resumed.session.id).toBe(first.session.id);
          expect(resumed.session.usage).toEqual(first.session.usage);
          const rendered = await runProcess([
            ...bunLikeShebang,
            join(support, "render-session-process.ts"),
            JSON.stringify(resumed),
          ]);
          expect(rendered.exitCode).toBe(0);
          const screen: string[] = JSON.parse(rendered.stdout);
          expect(screen.at(-3)).toContain("›");
          expect(screen.at(-2)).toContain("↑3.5k ↓1.3k");
          const next = await runCodingTask(b, "Now say what you read.");
          // turn-3.txt's final usageMetadata reports 1,982 input and 157 output tokens.
          expect(next.session.usage).toMatchObject({ inputTokens: 5525, outputTokens: 1434 });
          await quit(b);
        } finally {
          await a.stop();
          await b?.stop();
        }
      });
    },
    TEST_MS,
  );
});

const outcomes = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.status] : []));
const notices = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
const tasks = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "user" ? [entry.text] : []));
const toolCalls = (model: TuiModel) =>
  model.sessionView.flatMap((entry) =>
    entry.kind === "tool_call" ? [{ toolName: entry.toolName, status: entry.status }] : [],
  );

const mounted = (agent: Agent) => agent.waitUntil(() => true, "TUI");

// Submits a Coding Task while no Agent Run is active, allows every Approval it asks for, and waits
// until it settles.
async function runCodingTask(agent: Agent, text: string): Promise<TuiModel> {
  const settled = outcomes(await mounted(agent)).length;
  expect(await agent.act("session.submit", { text, kind: "steer" })).toMatchObject({ ok: true });
  for (;;) {
    const model = await agent.waitUntil(
      (next) => next.pendingApproval !== undefined || outcomes(next).length > settled,
      "Approval or settled Agent Run",
    );
    const approval = model.pendingApproval;
    if (approval === undefined) {
      return agent.waitUntil((next) => next.run === undefined, "idle Session");
    }
    await agent.act("run.resolveApproval", {
      runId: model.run?.id ?? "",
      approvalId: approval.approvalId,
      decision: "allow",
    });
    await agent.waitUntil(
      (next) => next.pendingApproval?.approvalId !== approval.approvalId,
      "decided Approval",
    );
  }
}

async function quit(agent: Agent): Promise<void> {
  expect(await agent.act("app.quit", { discard: 0 })).toEqual({ ok: true });
  expect(await agent.exited).toBe(0);
}

// What the provider was sent, in order, as replay-provider.ts wrote it.
async function sentBodies(directory: string): Promise<string[]> {
  const names = (await readdir(directory)).filter((name) => /^request-\d+\.json$/.test(name));
  const order = (name: string) => Number(/\d+/.exec(name)?.[0]);
  names.sort((a, b) => order(a) - order(b));
  return Promise.all(names.map((name) => Bun.file(join(directory, name)).text()));
}

const lockOf = (folder: string, sessionId: string) => join(folder, `${sessionId}.lock`);

// Whether the Session file holds an approval_requested yet. The process is still writing the file,
// so a read can end in the middle of a line: that counts as not yet.
async function approvalSaved(folder: string): Promise<boolean> {
  try {
    return (await savedLines(folder)).some(({ type }) => type === "approval_requested");
  } catch {
    return false;
  }
}

describe("two terminals on one Session", () => {
  it(
    "refuses the Session to B while A holds it, then B resumes it with A's Transcript",
    async () => {
      await withFolders(false, async (folders) => {
        const { root, home, env } = folders;
        const folder = sessionsFolder(home, root);
        const sentDir = join(home, "..", "sent-b");
        const a = startAgent(provider, folders, READ_ONLY_RUN.fixtures);
        let b: Agent | undefined;
        try {
          const first = await runCodingTask(a, READ_TASK);
          expect(outcomes(first)).toEqual(["succeeded"]);
          const sessionId = first.session.id;

          // The real cli.ts refuses before it needs a terminal.
          const refused = await runProcess([...bunLikeShebang, cli, ...provider, "--continue"], {
            cwd: root,
            env,
          });
          const holder = `PID ${a.pid}`;
          expect(refused.stderr).toBe(
            `coding-agent: The latest Session, "${READ_TASK}", is open in another terminal (${holder}). ` +
              "Quit it there, or use --resume to pick another Session. " +
              `If no Coding Agent is running as ${holder}, delete ${lockOf(folder, sessionId)}.\n`,
          );
          expect(refused.exitCode).toBe(2);
          expect(refused.stdout).toBe("");

          b = startAgent([...provider, "--resume"], folders, [TEXT_ANSWER], sentDir);
          await mounted(b);
          expect((await b.look()).startedInPicker).toBe(true);
          const listed = (await b.act("session.list")) as {
            ok: boolean;
            sessions: { id: string; status: { kind: string; pid?: number } }[];
          };
          expect(listed.ok).toBe(true);
          // The TUI dims a row whose status is openElsewhere (packages/tui/src/picker.ts).
          expect(listed.sessions.find(({ id }) => id === sessionId)?.status).toMatchObject({
            kind: "openElsewhere",
            pid: a.pid,
          });
          expect(await b.act("session.resume", { sessionId, discard: 0 })).toMatchObject({
            ok: false,
            reason: { code: "held", pid: a.pid },
          });

          await quit(a);
          expect(a.printed).toEqual([
            `Session "${READ_TASK}" saved. Resume: coding-agent --session ${sessionId.slice(0, 8)}\n`,
          ]);
          expect(existsSync(lockOf(folder, sessionId))).toBe(false);

          expect(await b.act("session.resume", { sessionId, discard: 0 })).toEqual({ ok: true });
          expect(tasks((await b.look()).model as TuiModel)).toEqual([READ_TASK]);
          const resumed = await runCodingTask(b, "Now say what you read.");
          expect(resumed.session.id).toBe(sessionId);
          expect(outcomes(resumed)).toEqual(["succeeded", "succeeded"]);

          // B's only request carries A's Coding Task, the file A read, and B's own.
          const [sent, ...more] = await sentBodies(sentDir);
          expect(more).toEqual([]);
          expect(sent).toContain(READ_TASK);
          expect(sent).toContain("export function slugify");
          expect(sent).toContain("Now say what you read.");
          const runs = (await savedLines(folder)).filter(({ type }) => type === "run_settled");
          expect(runs).toHaveLength(2);
          await quit(b);
        } finally {
          await a.stop();
          await b?.stop();
        }
      });
    },
    TEST_MS,
  );
});

describe("a crash while a Tool Call waits on its Approval", () => {
  it(
    "lets B take over the stale lock, close the cut-off call and run the next Coding Task",
    async () => {
      await withFolders(false, async (folders) => {
        const { root, home } = folders;
        const folder = sessionsFolder(home, root);
        const sentDir = join(home, "..", "sent-b");
        const a = startAgent(provider, folders, [BASH_CALL]);
        let b: Agent | undefined;
        try {
          await mounted(a);
          expect(
            await a.act("session.submit", { text: "Make the tests pass", kind: "steer" }),
          ).toMatchObject({ ok: true });
          const waiting = await a.waitUntil(
            (model) => model.pendingApproval !== undefined,
            "Approval of the bash call",
          );
          const sessionId = waiting.session.id;
          // The Tool Call is saved before A dies, so the Session file holds a cut-off call.
          for (
            const end = Date.now() + STEP_MS;
            !(await approvalSaved(folder));
            await Bun.sleep(25)
          ) {
            if (Date.now() > end) throw new Error("the Approval was never saved");
          }
          await a.stop();
          expect(existsSync(lockOf(folder, sessionId))).toBe(true);

          b = startAgent([...provider, "--continue"], folders, [TEXT_ANSWER], sentDir);
          const continued = await mounted(b);
          expect(continued.session.id).toBe(sessionId);
          expect(notices(continued)).toEqual([
            "The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished " +
              "Tool Calls are closed as not completed.",
          ]);
          expect(outcomes(continued)).toEqual(["interrupted"]);
          expect(toolCalls(continued)).toEqual([{ toolName: "bash", status: "cancelled" }]);
          const lock = JSON.parse(await Bun.file(lockOf(folder, sessionId)).text());
          expect(lock.pid).toBe(b.pid);

          const next = await runCodingTask(b, "Go on");
          expect(outcomes(next)).toEqual(["interrupted", "succeeded"]);
          const [sent] = await sentBodies(sentDir);
          expect(sent).toContain(JSON.stringify(NOT_COMPLETED).slice(1, -1));
          expect(sent).toContain("Go on");
          await quit(b);
        } finally {
          await a.stop();
          await b?.stop();
        }
      });
    },
    TEST_MS,
  );
});

describe("Worktrees", () => {
  const worktreePath = async ({ root, home }: Folders, name: string) =>
    join(home, "worktrees", worktreeFolderName(await realpath(join(root, ".git"))), name);

  it(
    "removes a clean Worktree and its branch at Quit, and prints the removed line",
    async () => {
      await withFolders(true, async (folders) => {
        const agent = startAgent([...provider, "--worktree"], folders, []);
        try {
          const model = await mounted(agent);
          const path = model.session.root;
          const name = path.split(/[\\/]/).at(-1) ?? "";
          expect(path).toBe(await worktreePath(folders, name));
          expect(existsSync(path)).toBe(true);
          expect(await branchExists(folders.root, `coding-agent/${name}`)).toBe(true);

          await quit(agent);
          expect(agent.printed).toEqual([
            `Worktree ${name} removed: nothing in it would be lost\n`,
          ]);
          expect(existsSync(path)).toBe(false);
          expect(await branchExists(folders.root, `coding-agent/${name}`)).toBe(false);
        } finally {
          await agent.stop();
        }
      });
    },
    TEST_MS,
  );

  it(
    "keeps a Worktree with an edited file at Quit, and --worktree <name> --continue resumes it",
    async () => {
      await withFolders(true, async (folders) => {
        const worktree = ["--worktree", "fix-login"];
        const first = startAgent([...provider, ...worktree], folders, [EDIT_CALL, EDIT_ANSWER]);
        let second: Agent | undefined;
        try {
          const path = await worktreePath(folders, "fix-login");
          const done = await runCodingTask(first, "Fix slugify");
          expect(outcomes(done)).toEqual(["succeeded"]);
          expect(toolCalls(done)).toEqual([{ toolName: "edit", status: "succeeded" }]);
          const sessionId = done.session.id;
          expect(await git(path, "status", "--porcelain")).toBe("M src/slugify.ts");

          await quit(first);
          const [kept, ...more] = first.printed;
          expect(more).toEqual([]);
          expect(kept).toStartWith("Worktree kept at ");
          expect(kept).toEndWith(
            "fix-login (branch coding-agent/fix-login): uncommitted changes. " +
              "Resume: coding-agent --worktree fix-login --continue\n",
          );
          expect(existsSync(path)).toBe(true);
          expect(await branchExists(folders.root, "coding-agent/fix-login")).toBe(true);

          second = startAgent([...provider, ...worktree, "--continue"], folders, []);
          const resumed = await mounted(second);
          expect(resumed.session).toMatchObject({ id: sessionId, root: path });
          expect(tasks(resumed)).toEqual(["Fix slugify"]);
          expect(notices(resumed)).toEqual([
            expect.stringMatching(/^Worktree fix-login reopened at /),
          ]);
          await quit(second);
          expect(existsSync(path)).toBe(true);
        } finally {
          await first.stop();
          await second?.stop();
        }
      });
    },
    TEST_MS,
  );
});
