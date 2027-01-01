import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { git, initRepository } from "../support/git.ts";
import { LOOPBACK_MODEL_FLAGS } from "../support/loopback-model.ts";
import { eventually } from "../support/mcp-agent.ts";
import {
  noFullDevice,
  noPseudoTerminal,
  noSignalHandlers,
  onWindows,
} from "../support/platform.ts";
import {
  bunLikeShebang,
  compileExecutable,
  removeDirectory,
  startOnTerminal,
} from "../support/process.ts";
import {
  allowTheCall,
  eventOf,
  expectEnding,
  expectNothingLeftBehind,
  INITIALIZE_LINE,
  linesOf,
  openBusySession,
  type RpcFixture,
  type RpcProcess,
  rpcFromSource,
  rpcWithExitFile,
  rpcWithShortLimit,
  withRpc,
  withRpcFixture,
  writeExtension,
} from "../support/rpc-process.ts";
import { INITIALIZE } from "../support/rpc-program.ts";

const rpcParent = join(import.meta.dir, "../support/rpc-parent.ts");

const hangsOnShutdown = (fixture: RpcFixture, name: string) =>
  writeExtension(
    fixture,
    name,
    `api.on("session_shutdown", async () => {
       await Bun.write(${JSON.stringify(join(fixture.directory, `${name}.stopping`))}, "");
       await new Promise(() => {});
     });`,
  );

const reachedShutdown = ({ directory }: RpcFixture, name: string) =>
  existsSync(join(directory, `${name}.stopping`));

// Extensions shut down one after the other, 5 s each, so together they outlast every limit.
const twoThatHang = async (fixture: RpcFixture) => [
  ...["--extension", await hangsOnShutdown(fixture, "first")],
  ...["--extension", await hangsOnShutdown(fixture, "second")],
];

const crashLogs = async ({ home }: RpcFixture) =>
  (await readdir(join(home, "logs")).catch(() => [])).filter((name) => name.startsWith("crash-"));

describe("a normal end", () => {
  it(
    "comes when standard input ends, and cancels the run",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, {}, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0, sessionId, childPids: [commandPid] });
        });
      });
    },
    TEST_MS,
  );

  it(
    "comes when the parent is killed",
    async () => {
      await withRpcFixture(async (fixture) => {
        const exitFile = join(fixture.directory, "exit.json");
        const chatty = await writeExtension(
          fixture,
          "chatty",
          `api.on("session_shutdown", async () => {
             for (let line = 0; line < 3; line++) {
               process.stderr.write("stopping\\n");
               process.stdout.write("stopping\\n");
               console.log("stopping");
               await Bun.sleep(20);
             }
           });`,
        );
        await withRpc(
          fixture,
          {
            command: [...bunLikeShebang, rpcParent, ...rpcWithExitFile],
            args: ["--extension", chatty],
            env: { CLI_TEST_EXIT_FILE: exitFile },
          },
          async (parent) => {
            const { sessionId, commandPid } = await openBusySession(fixture, parent);
            parent.signal("SIGKILL");
            await eventually(
              async () => existsSync(exitFile) && Bun.file(exitFile).size > 0,
              "end of the agent",
            );
            const { pid, exitCode } = JSON.parse(await Bun.file(exitFile).text());
            expect(exitCode).toBe(0);
            await expectNothingLeftBehind(fixture, { sessionId, pids: [pid, commandPid] });
          },
        );
      });
    },
    TEST_MS,
  );

  it(
    "comes with /quit, after its reply",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, {}, async (agent) => {
          const sessionId = await agent.open();
          expect(await agent.submit("Say hello")).toHaveProperty("result.runId");
          await eventually(
            async () => "result" in (await agent.submit("/quit")),
            "a /quit that no run refuses",
          );
          await expectEnding(fixture, agent, { exitCode: 0, sessionId });
        });
      });
    },
    TEST_MS,
  );

  it(
    "comes when the program closes standard output, and cancels the run",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, {}, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          await agent.closeOutput();
          agent.send("queue.dequeue");
          await expectEnding(fixture, agent, { exitCode: 0, sessionId, childPids: [commandPid] });
        });
      });
    },
    TEST_MS,
  );

  it(
    "comes when standard input ends before initialize",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, {}, async (agent) => {
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
          expect(agent.received).toEqual([]);
        });
      });
    },
    TEST_MS,
  );
});

describe("a refused initialize", () => {
  it.each([
    {
      why: "a wrong version",
      args: [],
      params: { protocolVersion: 9 },
      code: "unsupported_version",
    },
    {
      why: "a Session that is not there",
      args: ["--session", "0b8f7a2e"],
      params: INITIALIZE,
      code: "session_unavailable",
    },
  ])(
    "for $why is sent, and exits 2",
    async ({ args, params, code }) => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, { args }, async (agent) => {
          expect(await agent.request("initialize", params)).toMatchObject({
            error: { code: 1, data: { code } },
          });
          await expectEnding(fixture, agent, { exitCode: 2 });
        });
      });
    },
    TEST_MS,
  );
});

describe.skipIf(noSignalHandlers)("a signal", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "%s cancels the run and exits 130",
    async (signal) => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, {}, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          agent.signal(signal);
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
          const settled = eventOf(await linesOf(fixture, sessionId), "run_settled");
          expect(settled).toMatchObject({
            data: { result: { outcome: "cancelled", cancellation: { reason: signal } } },
          });
        });
      });
    },
    TEST_MS,
  );

  it(
    "that is the second one ends the process at once",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, { args: await twoThatHang(fixture) }, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          agent.signal("SIGTERM");
          await eventually(() => reachedShutdown(fixture, "first"), "the shutdown");
          agent.signal("SIGINT");
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
          expect(reachedShutdown(fixture, "second")).toBe(false);
        });
      });
    },
    TEST_MS,
  );

  it(
    "is followed by a forced stop when the shutdown hangs",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = await twoThatHang(fixture);
        await withRpc(fixture, { args, command: rpcWithShortLimit }, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          agent.signal("SIGTERM");
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
          expect(reachedShutdown(fixture, "second")).toBe(false);
        });
      });
    },
    TEST_MS,
  );
});

describe("a shutdown that hangs after the end of standard input", () => {
  it(
    "is forced to stop",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = await twoThatHang(fixture);
        await withRpc(fixture, { args, command: rpcWithShortLimit }, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
        });
      });
    },
    TEST_MS,
  );

  it(
    "is forced to stop after 8 s in the product",
    async () => {
      await withRpcFixture(async (fixture) => {
        await withRpc(fixture, { args: await twoThatHang(fixture) }, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          const at = performance.now();
          await agent.closeInput();
          await agent.exited;
          expect(performance.now() - at).toBeGreaterThan(7_500);
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
        });
      });
    },
    TEST_MS,
  );
});

describe("a crash", () => {
  it(
    "exits 70 with two lines on standard error and a Crash Log of RPC mode",
    async () => {
      await withRpcFixture(async (fixture) => {
        const crashes = await writeExtension(
          fixture,
          "crashes",
          `api.on("input", async ({ text }) => {
             if (text === "crash") setTimeout(() => { throw new Error("broken on purpose"); }, 0);
             return { action: "continue", text };
           });`,
        );
        await withRpc(fixture, { args: ["--extension", crashes] }, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          agent.send("session.submit", { text: "crash", kind: "followUp" });
          await expectEnding(fixture, agent, { exitCode: 70, sessionId, childPids: [commandPid] });
          expect(await agent.stderr).toMatch(
            /^coding-agent: internal error: broken on purpose\ncoding-agent: crash log written to .+\n$/,
          );
          const [log, ...others] = await crashLogs(fixture);
          expect(others).toEqual([]);
          expect(await Bun.file(join(fixture.home, "logs", log ?? "")).json()).toMatchObject({
            runtime: { entryMode: "rpc", subcommand: "rpc" },
          });
        });
      });
    },
    TEST_MS,
  );
});

it.skipIf(noFullDevice)(
  "exits 2 when standard output is full",
  async () => {
    await withRpcFixture(async (fixture) => {
      const output = openSync("/dev/full", "w");
      try {
        const child = Bun.spawn([...rpcFromSource, ...LOOPBACK_MODEL_FLAGS], {
          cwd: fixture.root,
          env: { PATH: process.env.PATH ?? "", ...fixture.env },
          stdin: new Blob([INITIALIZE_LINE]),
          stdout: output,
          stderr: "pipe",
        });
        expect(await new Response(child.stderr).text()).toBe("");
        expect(await child.exited).toBe(2);
      } finally {
        closeSync(output);
      }
    });
  },
  TEST_MS,
);

describe("--worktree", () => {
  const inWorktree = async (
    fixture: RpcFixture,
    body: (agent: RpcProcess) => Promise<void>,
  ): Promise<{ stderr: string; kept: boolean }> => {
    await initRepository(fixture.root);
    let stderr = "";
    await withRpc(fixture, { args: ["--worktree", "fix-login"] }, async (agent) => {
      await body(agent);
      stderr = await agent.stderr;
    });
    const worktrees = await git(fixture.root, "worktree", "list", "--porcelain");
    return { stderr, kept: worktrees.includes("coding-agent/fix-login") };
  };

  it(
    "is cleaned up after a normal end, which standard error tells",
    async () => {
      await withRpcFixture(async (fixture) => {
        const ended = await inWorktree(fixture, async (agent) => {
          await agent.open();
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
        });
        expect(ended).toEqual({
          stderr: "Worktree fix-login removed: nothing in it would be lost\n",
          kept: false,
        });
      });
    },
    TEST_MS,
  );

  it.skipIf(noSignalHandlers)(
    "is kept after a signal",
    async () => {
      await withRpcFixture(async (fixture) => {
        const ended = await inWorktree(fixture, async (agent) => {
          const { sessionId, commandPid } = await openBusySession(fixture, agent);
          agent.signal("SIGTERM");
          await expectEnding(fixture, agent, { exitCode: 130, sessionId, childPids: [commandPid] });
        });
        expect(ended).toEqual({ stderr: "", kept: true });
      });
    },
    TEST_MS,
  );
});

describe("an Extension Dialog", () => {
  const dialogExtension = (fixture: RpcFixture) =>
    writeExtension(
      fixture,
      "asks",
      `const write = (name, value) =>
         Bun.write(${JSON.stringify(fixture.directory)} + "/" + name, String(value));
       api.registerCommand("ask", {
         description: "Asks",
         async handler(_args, ctx) {
           const answer = ctx.ui.confirm("Go on?");
           await write("asked", ctx.hasUI);
           await write("answered", await answer);
         },
       });`,
    );
  const wrote = async ({ directory }: RpcFixture, name: string) => {
    const file = Bun.file(join(directory, name));
    return (await file.exists()) ? await file.text() : "";
  };

  it.each([
    { dialogs: false, answeredAtOnce: true },
    { dialogs: true, answeredAtOnce: false },
  ])(
    "waits for an answer only from a program that takes dialogs: $dialogs",
    async ({ dialogs, answeredAtOnce }) => {
      await withRpcFixture(async (fixture) => {
        const args = ["--extension", await dialogExtension(fixture)];
        await withRpc(fixture, { args }, async (agent) => {
          await agent.request("initialize", { ...INITIALIZE, dialogs });
          agent.send("session.submit", { text: "/ask", kind: "followUp" });
          const last = answeredAtOnce ? "answered" : "asked";
          await eventually(async () => (await wrote(fixture, last)) !== "", "the dialog");
          await agent.request("model.list");
          expect(await wrote(fixture, "asked")).toBe(String(dialogs));
          expect(await wrote(fixture, "answered")).toBe(answeredAtOnce ? "false" : "");
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
        });
      });
    },
    TEST_MS,
  );
});

describe("standard output", () => {
  it(
    "carries only the protocol when an Extension prints",
    async () => {
      await withRpcFixture(async (fixture) => {
        const prints = await writeExtension(
          fixture,
          "prints",
          `const { writeSync } = await import("node:fs");
           console.log("by console.log");
           console.info("by console.info");
           process.stdout.write("by process.stdout.write\\n");
           if (${!onWindows}) {
             await Bun.write(Bun.stdout, "by Bun.write\\n");
             const writer = Bun.stdout.writer();
             writer.write("by Bun.stdout.writer\\n");
             await writer.flush();
             writeSync(1, "by writeSync\\n");
             await Bun.spawn([process.execPath, "-e", "console.log('by a child')"], {
               stdout: "inherit",
             }).exited;
           }`,
        );
        await withRpc(fixture, { args: ["--extension", prints] }, async (agent) => {
          await agent.open();
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
          const guarded = ["console.log", "console.info", "process.stdout.write"];
          const moved = ["Bun.write", "Bun.stdout.writer", "writeSync", "a child"];
          const stderr = await agent.stderr;
          for (const way of onWindows ? guarded : [...guarded, ...moved]) {
            expect(stderr).toContain(`by ${way}\n`);
          }
        });
      });
    },
    TEST_MS,
  );

  it(
    "loses no reply to text without a line end just before it",
    async () => {
      await withRpcFixture(async (fixture) => {
        const strays = await writeExtension(
          fixture,
          "strays",
          `const { writeSync } = await import("node:fs");
           api.on("input", async () => {
             writeSync(1, "stray");
             return { action: "handled" };
           });`,
        );
        await withRpc(fixture, { args: ["--extension", strays] }, async (agent) => {
          await agent.open();
          expect(await agent.submit("Say hello")).toMatchObject({ result: { handled: true } });
          await agent.closeInput();
          await expectEnding(fixture, agent, {
            exitCode: 0,
            stray: onWindows ? ["stray"] : [],
          });
        });
      });
    },
    TEST_MS,
  );
});

it.skipIf(noPseudoTerminal)(
  "says in a terminal that it expects a program, and goes on",
  async () => {
    await withRpcFixture(async (fixture) => {
      const { child, output, write } = startOnTerminal(
        [...rpcFromSource, ...LOOPBACK_MODEL_FLAGS],
        { cwd: fixture.root, env: fixture.env },
      );
      try {
        await eventually(() => output().includes("expects a program"), "the hint");
        write(INITIALIZE_LINE);
        await eventually(() => output().includes('"result":{"protocolVersion":1'), "the reply");
        write("\x04");
        expect(await child.exited).toBe(0);
      } finally {
        child.kill("SIGKILL");
      }
    });
  },
  TEST_MS,
);

describe("the compiled executable", () => {
  let directory = "";
  let executable = "";
  beforeAll(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-rpc-compiled-")));
    executable = await compileExecutable(
      join(import.meta.dir, "../../src/cli.ts"),
      join(directory, "coding-agent"),
    );
  }, 120_000);
  afterAll(() => removeDirectory(directory), TEST_MS);

  it(
    "opens a Session, runs a prompt with an Approval and closes",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(
          { tool: "bash", input: { command: "echo allowed > allowed.txt" } },
          { text: "Done." },
        );
        await withRpc(fixture, { command: [executable, "rpc"] }, async (agent) => {
          const sessionId = await agent.open();
          expect(await agent.submit("Write the file")).toHaveProperty("result.runId");
          await allowTheCall(fixture, agent, sessionId);
          await eventually(() => fixture.model.requests.length === 2, "the second Model Turn");
          expect(await Bun.file(join(fixture.root, "allowed.txt")).text()).toBe("allowed\n");
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0, sessionId });
        });
      });
    },
    TEST_MS,
  );
});
