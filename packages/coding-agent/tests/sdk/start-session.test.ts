import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RpcUpdate,
  type Session,
  type StartSessionOptions,
  startSession,
} from "@coding-agent/coding-agent/sdk";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { eventually, isAlive } from "../support/mcp-agent.ts";
import { onWindows } from "../support/platform.ts";
import { bunLikeShebang, compileExecutable, removeDirectory } from "../support/process.ts";
import {
  eventOf,
  expectNothingLeftBehind,
  linesOf,
  pidIn,
  type RpcFixture,
  willKeepBusy,
  withRpc,
  withRpcFixture,
  writeExtension,
} from "../support/rpc-process.ts";
import { thrownBy } from "../support/thrown-by.ts";

const sdkProgram = join(import.meta.dir, "../support/sdk-program.ts");
const MODEL = "anthropic/claude-haiku-4-5";

const isolatedEnv = (fixture: RpcFixture): Record<string, string | undefined> => ({
  ...Object.fromEntries(Object.keys(process.env).map((name) => [name, undefined])),
  PATH: process.env.PATH ?? "",
  ...fixture.env,
});

const startIn = (fixture: RpcFixture, { env, ...options }: StartSessionOptions = {}) =>
  startSession({
    repoRoot: fixture.root,
    model: MODEL,
    env: { ...isolatedEnv(fixture), ...env },
    ...options,
  });

async function tellsItsPid(fixture: RpcFixture) {
  const pidFile = join(fixture.directory, "agent.pid");
  const body = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));`;
  return { pidFile, args: ["--extension", await writeExtension(fixture, "tells-pid", body)] };
}

const settled = async (fixture: RpcFixture, { id }: Session) =>
  eventOf(await linesOf(fixture, id), "run_settled") !== undefined;

async function sayHello(fixture: RpcFixture, session: Session): Promise<void> {
  await session.request("session.submit", { text: "Say hello", kind: "followUp" });
  await eventually(() => settled(fixture, session), "end of the run");
  await eventually(() => session.state.idle, "idle state");
}

const noticesIn = (updates: readonly RpcUpdate[]): string[] =>
  updates.flatMap((update) =>
    update.type === "appended" && update.entry.type === "session_notice" ? [update.entry.text] : [],
  );

describe("startSession", () => {
  it(
    "opens a Session, follows it and closes it",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { pidFile, args } = await tellsItsPid(fixture);
        const updates: RpcUpdate[] = [];
        const session = await startIn(fixture, { args, onUpdate: (sent) => updates.push(sent) });
        const agentPid = await pidIn(pidFile);

        expect(session.state).toMatchObject({
          idle: true,
          session: { id: session.id, root: fixture.root, name: "" },
        });
        expect(session.commands.map(({ name }) => name)).toContain("compact");
        expect((await session.request("model.list")).models.length).toBeGreaterThan(0);
        await sayHello(fixture, session);
        expect(session.state.session.name).not.toBe("");
        expect(updates.some(({ type }) => type === "appended")).toBe(true);

        expect(await Promise.race([session.closed, Bun.sleep(50).then(() => "open")])).toBe("open");
        await session.close();
        expect(await session.closed).toEqual({ exitCode: 0, stderr: "" });
        await session.close();
        await expectNothingLeftBehind(fixture, { sessionId: session.id, pids: [agentPid] });
      });
    },
    TEST_MS,
  );

  it(
    "closes the Session at the end of `await using`",
    async () => {
      await withRpcFixture(async (fixture) => {
        let closed: Session["closed"];
        {
          await using session = await startIn(fixture);
          closed = session.closed;
        }
        expect(await closed).toMatchObject({ exitCode: 0 });
        await expectNothingLeftBehind(fixture, { pids: [] });
      });
    },
    TEST_MS,
  );

  it(
    "gives the child the environment of the program with `env` on top, and keeps its own",
    async () => {
      await withRpcFixture(async (fixture) => {
        const seen = join(fixture.directory, "env.json");
        const path = await writeExtension(
          fixture,
          "shows-env",
          `await Bun.write(${JSON.stringify(seen)}, JSON.stringify(process.env));`,
        );
        process.env.SDK_TEST_OWN = "own";
        process.env.SDK_TEST_REMOVED = "own";
        try {
          const env: Record<string, string | undefined> = {
            ...isolatedEnv(fixture),
            SDK_TEST_ADDED: "added",
          };
          delete env.SDK_TEST_OWN;
          const session = await startSession({
            repoRoot: fixture.root,
            model: MODEL,
            env,
            args: ["--extension", path],
          });
          await session.close();
          expect(process.env.SDK_TEST_REMOVED).toBe("own");
        } finally {
          delete process.env.SDK_TEST_OWN;
          delete process.env.SDK_TEST_REMOVED;
        }
        const child = await Bun.file(seen).json();
        expect(child).toMatchObject({ SDK_TEST_OWN: "own", SDK_TEST_ADDED: "added" });
        expect(child).not.toHaveProperty("SDK_TEST_REMOVED");
      });
    },
    TEST_MS,
  );

  it(
    "gives the saved entries of a resumed Session before it returns, only with `history`",
    async () => {
      await withRpcFixture(async (fixture) => {
        const first = await startIn(fixture);
        await sayHello(fixture, first);
        await first.close();

        const savedEntries = async (history: boolean) => {
          const entries: string[] = [];
          const session = await startIn(fixture, {
            session: first.id,
            history,
            onUpdate: (sent) => sent.type === "appended" && entries.push(sent.entry.type),
          });
          const before = [...entries];
          expect(session.id).toBe(first.id);
          await session.close();
          return before;
        };
        expect(await savedEntries(true)).toContain("run_settled");
        expect(await savedEntries(false)).toEqual([]);
      });
    },
    TEST_MS,
  );
});

describe("a start that fails", () => {
  it(
    "throws the refusal of the Session",
    async () => {
      await withRpcFixture(async (fixture) => {
        expect(await thrownBy(startIn(fixture, { session: "0b8f7a2e" }))).toMatchObject({
          name: "CodingAgentError",
          code: "refused",
          message: expect.stringContaining("No Session 0b8f7a2e"),
          reason: { code: "session_unavailable" },
        });
        await expectNothingLeftBehind(fixture, { pids: [] });
      });
    },
    TEST_MS,
  );

  it(
    "throws what the child said about a wrong flag",
    async () => {
      await withRpcFixture(async (fixture) => {
        let stderr = "";
        const onStderr = (text: string) => {
          stderr += text;
        };
        expect(await thrownBy(startIn(fixture, { args: ["--nope"], onStderr }))).toMatchObject({
          code: "ended",
          exitCode: 2,
          stderr: expect.stringContaining('unknown flag "--nope"'),
        });
        expect(stderr).toContain('unknown flag "--nope"');
      });
    },
    TEST_MS,
  );

  it(
    "throws `cancelled` when its signal aborts, once the child is gone",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { pidFile, args } = await tellsItsPid(fixture);
        const go = join(fixture.directory, "go");
        const slow = await writeExtension(
          fixture,
          "slow",
          `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(20);`,
        );
        const controller = new AbortController();
        const opening = startIn(fixture, {
          args: [...args, "--extension", slow],
          signal: controller.signal,
        });
        const agentPid = await pidIn(pidFile);
        controller.abort("changed my mind");
        await Bun.write(go, "");

        expect(await thrownBy(opening)).toMatchObject({
          code: "cancelled",
          cause: "changed my mind",
        });
        expect(isAlive(agentPid)).toBe(false);
        await expectNothingLeftBehind(fixture, { pids: [] });
      });
    },
    TEST_MS,
  );

  it(
    "throws `cancelled` when its signal aborts while the child is being started",
    async () => {
      await withRpcFixture(async (fixture) => {
        const controller = new AbortController();
        const opening = startIn(fixture, { signal: controller.signal });
        controller.abort();

        expect(await thrownBy(opening)).toMatchObject({ code: "cancelled" });
        await expectNothingLeftBehind(fixture, { pids: [] });
      });
    },
    TEST_MS,
  );

  it("starts nothing when its signal was aborted before", async () => {
    expect(
      await thrownBy(startSession({ executable: "not looked at", signal: AbortSignal.abort() })),
    ).toMatchObject({ code: "cancelled" });
  });
});

describe("request", () => {
  it(
    "throws the typed reason of a refusal, and `invalid` for a bad call",
    async () => {
      await withRpcFixture(async (fixture) => {
        await using session = await startIn(fixture);

        expect(
          await thrownBy(session.request("queue.delete", { itemId: "no-such-item" })),
        ).toMatchObject({ code: "refused", reason: { code: expect.any(String) } });
        expect(await thrownBy(session.request("no.such.method" as "model.list"))).toMatchObject({
          code: "invalid",
        });
        expect(
          await thrownBy(
            // @ts-expect-error `model.select` needs the provider and the id of a model.
            session.request("model.select", { id: "x" }),
          ),
        ).toMatchObject({ code: "invalid", message: expect.stringContaining("params.") });
        expect(
          await thrownBy(
            // @ts-expect-error the SDK sends `initialize` itself.
            session.request("initialize", {}),
          ),
        ).toMatchObject({ code: "invalid" });
      });
    },
    TEST_MS,
  );

  it(
    "throws `ended` when the child crashes",
    async () => {
      await withRpcFixture(async (fixture) => {
        const crashes = await writeExtension(
          fixture,
          "crashes",
          `api.on("input", async () => {
             setTimeout(() => { throw new Error("broken on purpose"); }, 0);
             await new Promise(() => {});
           });`,
        );
        const session = await startIn(fixture, { args: ["--extension", crashes] });

        const ended = {
          exitCode: 70,
          stderr: expect.stringContaining("internal error: broken on purpose"),
        };
        expect(
          await thrownBy(session.request("session.submit", { text: "crash", kind: "followUp" })),
        ).toMatchObject({ code: "ended", ...ended });
        expect(await session.closed).toEqual(ended);
        expect(await thrownBy(session.request("model.list"))).toMatchObject({ code: "ended" });
        await session.close();
      });
    },
    TEST_MS,
  );
});

it(
  "kills a child that is stuck for 10 s, and its Session opens again",
  async () => {
    await withRpcFixture(async (fixture) => {
      const stuck = await writeExtension(
        fixture,
        "stuck",
        `api.on("session_shutdown", () => Bun.sleepSync(60_000));`,
      );
      const session = await startIn(fixture, { args: ["--extension", stuck] });
      await sayHello(fixture, session);

      const at = performance.now();
      await session.close();
      expect(performance.now() - at).toBeWithin(9_900, 15_000);
      expect(await session.closed).toMatchObject({ exitCode: null });

      await using again = await startIn(fixture, { session: session.id });
      expect(again.id).toBe(session.id);
    });
  },
  TEST_MS,
);

describe("a program", () => {
  async function runProgram(
    fixture: RpcFixture,
    ending: "forget" | "stay",
    body: (program: Bun.Subprocess<"ignore", "pipe", "pipe">) => Promise<void>,
  ): Promise<void> {
    const busyFile = willKeepBusy(fixture);
    const { pidFile, args } = await tellsItsPid(fixture);
    const options: StartSessionOptions = { repoRoot: fixture.root, model: MODEL, args };
    const child = Bun.spawn(
      [...bunLikeShebang, sdkProgram, JSON.stringify(options), busyFile, ending],
      {
        env: { PATH: process.env.PATH ?? "", ...fixture.env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      },
    );
    try {
      const { value } = await child.stdout.getReader().read();
      const sessionId = new TextDecoder().decode(value).trim();
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      await body(child);

      const pids = [await pidIn(pidFile), await pidIn(busyFile)];
      await eventually(() => !pids.some(isAlive), "end of the agent and its command");
      expect(eventOf(await linesOf(fixture, sessionId), "run_settled")).toMatchObject({
        data: { result: { outcome: "cancelled" } },
      });
      await expectNothingLeftBehind(fixture, { sessionId, pids });
    } finally {
      child.kill("SIGKILL");
    }
  }

  it(
    "that forgets to close exits by itself, and then its child saves and ends",
    async () => {
      await withRpcFixture(async (fixture) => {
        await runProgram(fixture, "forget", async (child) => {
          expect(await Promise.race([child.exited, Bun.sleep(10_000)])).toBe(0);
          expect(await new Response(child.stderr).text()).toBe("");
        });
      });
    },
    TEST_MS,
  );

  it(
    "that is killed, with its process group, leaves a child that saves and ends",
    async () => {
      await withRpcFixture(async (fixture) => {
        await runProgram(fixture, "stay", async (child) => {
          if (onWindows) child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
          await child.exited;
        });
      });
    },
    TEST_MS,
  );
});

it(
  "hides the notice of another Coding Agent only between the Sessions of one program",
  async () => {
    await withRpcFixture(async (fixture) => {
      const startWithNotices = async () => {
        const updates: RpcUpdate[] = [];
        const session = await startIn(fixture, { onUpdate: (sent) => updates.push(sent) });
        return { session, notices: noticesIn(updates) };
      };
      await using first = (await startWithNotices()).session;
      const second = await startWithNotices();
      await using _second = second.session;
      expect(second.notices).toEqual([]);

      await withRpc(fixture, {}, async (other) => {
        await other.open();
        const sent = other.received.flatMap((message) =>
          "method" in message ? [message.params] : [],
        );
        expect(noticesIn(sent)).toEqual([
          expect.stringContaining("2 other Coding Agents are running"),
        ]);

        const third = await startWithNotices();
        await using _third = third.session;
        expect(third.notices).toEqual([
          expect.stringContaining("Another Coding Agent is running in "),
        ]);
        expect(first.state.idle).toBe(true);
      });
    });
  },
  TEST_MS,
);

describe("a compiled coding-agent", () => {
  let directory = "";
  let executable = "";
  beforeAll(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-sdk-compiled-")));
    executable = await compileExecutable(
      join(import.meta.dir, "../../src/cli.ts"),
      join(directory, "coding-agent"),
    );
  }, 120_000);
  afterAll(() => removeDirectory(directory), TEST_MS);

  it(
    "given as `executable` opens a Session, runs a prompt with an Approval and closes",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(
          { tool: "bash", input: { command: "echo allowed > allowed.txt" } },
          { text: "Done." },
        );
        const session = await startIn(fixture, { executable });
        await session.request("session.submit", { text: "Write the file", kind: "followUp" });
        await eventually(() => session.state.run?.approval !== undefined, "Approval");
        await session.request("run.resolveApproval", {
          runId: session.state.run?.id ?? "",
          approvalId: session.state.run?.approval?.approvalId ?? "",
          decision: "allow",
        });
        await eventually(() => settled(fixture, session), "end of the run");
        expect(existsSync(join(fixture.root, "allowed.txt"))).toBe(true);

        await session.close();
        expect(await session.closed).toEqual({ exitCode: 0, stderr: "" });
        await expectNothingLeftBehind(fixture, { sessionId: session.id, pids: [] });
      });
    },
    TEST_MS,
  );
});
