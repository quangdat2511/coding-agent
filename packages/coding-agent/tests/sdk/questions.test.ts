import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ApprovalAnswer,
  OpenApproval,
  PendingExtensionDialog,
  Session,
} from "@coding-agent/coding-agent/sdk";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { eventually } from "../support/mcp-agent.ts";
import { bunLikeShebang } from "../support/process.ts";
import {
  eventOf,
  linesOf,
  type RpcFixture,
  withRpcFixture,
  writeExtension,
} from "../support/rpc-process.ts";
import { MODEL, startIn } from "../support/sdk-session.ts";
import { thrownBy } from "../support/thrown-by.ts";

const program = join(import.meta.dir, "../support/sdk-prompt-program.ts");

const willWriteFile = ({ model }: RpcFixture): void =>
  model.willReply(
    { tool: "bash", input: { command: "echo allowed > allowed.txt" } },
    { text: "Done." },
  );
const isWritten = ({ root }: RpcFixture): boolean => existsSync(join(root, "allowed.txt"));

const approvalIn = async (fixture: RpcFixture, { id }: Session) =>
  (eventOf(await linesOf(fixture, id), "approval_resolved") as { data: object } | undefined)?.data;

// `/ask` runs `body` and writes what that returns as JSON.
async function askCommand(fixture: RpcFixture, body: string) {
  const answers = join(fixture.directory, "answers.json");
  const path = await writeExtension(
    fixture,
    "asks",
    `api.registerCommand("ask", {
       description: "Asks",
       async handler(args, ctx) {
         const answers = await (async () => { ${body} })();
         await Bun.write(${JSON.stringify(answers)}, JSON.stringify(answers));
       },
     });`,
  );
  return { args: ["--extension", path], answers: () => Bun.file(answers).json() };
}

const THREE_DIALOGS = `return Promise.all([
  ctx.ui.confirm("Go on?"),
  ctx.ui.select("Which one?", ["left", "right"]),
  ctx.ui.input("Your name?"),
]);`;

describe("an Approval", () => {
  it(
    "is given by `allow` as a rule, without asking",
    async () => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        const asked: OpenApproval[] = [];
        await using session = await startIn(fixture, {
          allow: ["bash"],
          onApproval: (approval) => {
            asked.push(approval);
            return "deny";
          },
        });

        expect(await session.prompt("Write the file")).toMatchObject({
          text: "Done.",
          deniedCalls: [],
        });
        expect(isWritten(fixture)).toBe(true);
        expect(asked).toEqual([]);
        expect(await approvalIn(fixture, session)).toMatchObject({
          status: "allowed",
          decidedBy: "policy",
        });
      });
    },
    TEST_MS,
  );

  it(
    "is denied without a handler, and the result names the tool",
    async () => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        await using session = await startIn(fixture, { allow: ["Bash"] });

        expect(await session.prompt("Write the file")).toMatchObject({
          outcome: "succeeded",
          deniedCalls: [
            {
              toolCallId: expect.any(String),
              toolName: "bash",
              decidedBy: "policy",
              reason: expect.stringContaining("`allow`"),
            },
          ],
        });
        expect(isWritten(fixture)).toBe(false);
      });
    },
    TEST_MS,
  );

  it.each<{ answer: ApprovalAnswer; resolved: object; written: boolean }>([
    { answer: "allow", resolved: { status: "allowed", decidedBy: "user" }, written: true },
    {
      answer: { decision: "deny", reason: "Not on a Friday.", decidedBy: "policy" },
      resolved: { status: "denied", decidedBy: "policy", reason: "Not on a Friday." },
      written: false,
    },
  ])(
    "is answered by `onApproval`: $answer",
    async ({ answer, resolved, written }) => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        const asked: OpenApproval[] = [];
        await using session = await startIn(fixture, {
          onApproval: async (approval) => {
            asked.push(approval);
            await Bun.sleep(20);
            return answer;
          },
        });

        await session.prompt("Write the file");
        expect(asked).toMatchObject([
          { toolName: "bash", arguments: { command: "echo allowed > allowed.txt" } },
        ]);
        expect(isWritten(fixture)).toBe(written);
        expect(await approvalIn(fixture, session)).toMatchObject(resolved);
      });
    },
    TEST_MS,
  );
});

describe("an Extension Dialog", () => {
  it(
    "gets no answer at once without `onDialog`",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { args, answers } = await askCommand(
          fixture,
          `return [ctx.hasUI, await ctx.ui.confirm("Go on?")];`,
        );
        await using session = await startIn(fixture, { args });

        await session.prompt("/ask");
        expect(await answers()).toEqual([false, false]);
      });
    },
    TEST_MS,
  );

  it(
    "is answered by `onDialog`, one at a time and in order",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { args, answers } = await askCommand(fixture, THREE_DIALOGS);
        const steps: string[] = [];
        const values = { confirm: true, select: "right", input: null, editor: null };
        await using session = await startIn(fixture, {
          args,
          onDialog: async ({ kind, title }) => {
            steps.push(title);
            await Bun.sleep(20);
            steps.push("answered");
            return values[kind];
          },
        });

        expect(await session.prompt("/ask")).toMatchObject({ outcome: "handled" });
        expect(await answers()).toEqual([true, "right", null]);
        expect(steps).toEqual([
          "Go on?",
          "answered",
          "Which one?",
          "answered",
          "Your name?",
          "answered",
        ]);
      });
    },
    TEST_MS,
  );

  it(
    "aborts its signal when it closes by itself, and the next one does not wait for its handler",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { args, answers } = await askCommand(
          fixture,
          `return Promise.all([
             ctx.ui.confirm("Too slow?", undefined, { timeout: 100 }),
             ctx.ui.confirm("Go on?"),
           ]);`,
        );
        const signals: AbortSignal[] = [];
        await using session = await startIn(fixture, {
          args,
          onDialog: ({ title }, { signal }) => {
            signals.push(signal);
            return title === "Go on?" ? true : new Promise(() => {});
          },
        });

        await session.prompt("/ask");
        expect(await answers()).toEqual([false, true]);
        expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
      });
    },
    TEST_MS,
  );

  it(
    "closes at `cancel()`, and then its command can end",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { args } = await askCommand(fixture, THREE_DIALOGS);
        const asked: { dialog: PendingExtensionDialog; signal: AbortSignal }[] = [];
        await using session = await startIn(fixture, {
          args,
          onDialog: (dialog, { signal }) => {
            asked.push({ dialog, signal });
            return new Promise(() => {});
          },
        });

        const error = thrownBy(session.prompt("/ask"));
        await eventually(() => asked.length > 0, "the first dialog");
        await session.cancel();
        expect(await error).toMatchObject({ code: "cancelled" });
        expect(session.state.extensionCommands).toBeUndefined();
        expect(asked.every(({ signal }) => signal.aborted)).toBe(true);
      });
    },
    TEST_MS,
  );
});

describe("a handler that fails", () => {
  const broken = new Error("broken on purpose");

  it(
    "counts as no, and the prompt throws with its error as the cause",
    async () => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        await using session = await startIn(fixture, {
          onApproval: () => Promise.reject(broken),
        });

        const prompts = [session.prompt("Write the file"), session.prompt("Two")];
        const errors = await Promise.all(prompts.map(thrownBy));
        expect(errors).toMatchObject([
          { code: "cancelled", result: { outcome: "cancelled" } },
          { code: "refused" },
        ]);
        expect((errors[0] as Error).cause).toBe(broken);
        expect(isWritten(fixture)).toBe(false);
      });
    },
    TEST_MS,
  );

  it.each([
    { what: "a command", prompt: "/ask" },
    { what: "a Tool Call", prompt: "List the files" },
  ])(
    "is not asked the other questions of $what that the cancel closes",
    async ({ prompt }) => {
      await withRpcFixture(async (fixture) => {
        const asks = `await Promise.all(["1", "2", "3"].map((title) => ctx.ui.confirm(title)));`;
        const path = await writeExtension(
          fixture,
          "asks",
          `api.registerCommand("ask", { description: "Asks", async handler(args, ctx) { ${asks} } });
           api.on("tool_call", async (event, ctx) => { ${asks} });`,
        );
        fixture.model.willReply({ tool: "ls", input: {} }, { text: "Done." });
        const asked: string[] = [];
        await using session = await startIn(fixture, {
          args: ["--extension", path],
          onDialog: ({ title }) => {
            asked.push(title);
            return Promise.reject(broken);
          },
        });

        expect(await thrownBy(session.prompt(prompt))).toMatchObject({
          code: "cancelled",
          cause: broken,
        });
        await eventually(() => session.state.idle, "end of the cancel");
        expect(asked).toEqual(["1"]);
      });
    },
    TEST_MS,
  );

  it(
    "reports each of its errors only through the prompt, as long as the command runs",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { args, answers } = await askCommand(
          fixture,
          `const first = await ctx.ui.confirm("One?");
           return [first, await ctx.ui.confirm("Two?")];`,
        );
        await using session = await startIn(fixture, {
          args,
          onDialog: () => Promise.reject(broken),
        });

        expect(await thrownBy(session.prompt("/ask"))).toMatchObject({
          code: "cancelled",
          cause: broken,
        });
        expect(session.state.idle).toBe(true);
        expect(await answers()).toEqual([false, false]);
      });
    },
    TEST_MS,
  );

  it.each([
    { what: "a decision that does not exist", answer: "maybe" },
    { what: "nothing", answer: undefined },
  ])(
    "also fails with $what as the answer to an Approval",
    async ({ answer }) => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        await using session = await startIn(fixture, {
          onApproval: () => answer as ApprovalAnswer,
        });

        expect(await thrownBy(session.prompt("Write the file"))).toMatchObject({
          code: "cancelled",
          cause: { code: "invalid", message: expect.stringContaining("onApproval") },
        });
        expect(isWritten(fixture)).toBe(false);
      });
    },
    TEST_MS,
  );

  it.each([
    { kind: "confirm", question: `ctx.ui.confirm("?")`, no: false },
    { kind: "select", question: `ctx.ui.select("?", ["left", "right"])`, no: null },
  ])(
    "also fails with a wrong answer to a $kind dialog",
    async ({ question, no }) => {
      await withRpcFixture(async (fixture) => {
        const { args, answers } = await askCommand(fixture, `return [await ${question}];`);
        await using session = await startIn(fixture, { args, onDialog: () => "yes" });

        expect(await thrownBy(session.prompt("/ask"))).toMatchObject({
          code: "cancelled",
          cause: { code: "invalid", message: expect.stringContaining("onDialog") },
        });
        await eventually(() => session.state.idle, "end of the command");
        expect(await answers()).toEqual([no]);
      });
    },
    TEST_MS,
  );
});

describe("a program", () => {
  async function runProgram(fixture: RpcFixture, mode: "prompt" | "broken-handler") {
    const options = JSON.stringify({ repoRoot: fixture.root, model: MODEL });
    const child = Bun.spawn([...bunLikeShebang, program, options, mode], {
      env: { PATH: process.env.PATH ?? "", ...fixture.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        Promise.race([child.exited, Bun.sleep(20_000)]),
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout: stdout.trim(), stderr };
    } finally {
      child.kill("SIGKILL");
    }
  }

  it(
    "runs as long as a prompt is pending, and no longer",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Hello.", heldUntil: Bun.sleep(1_500) });
        expect(await runProgram(fixture, "prompt")).toEqual({
          exitCode: 0,
          stdout: "Hello.",
          stderr: "",
        });
      });
    },
    TEST_MS,
  );

  it(
    "gets the error of a handler as its own unhandled error when no prompt waits",
    async () => {
      await withRpcFixture(async (fixture) => {
        willWriteFile(fixture);
        expect(await runProgram(fixture, "broken-handler")).toMatchObject({
          exitCode: 1,
          stderr: expect.stringContaining("broken on purpose"),
        });
        expect(isWritten(fixture)).toBe(false);
      });
    },
    TEST_MS,
  );
});
