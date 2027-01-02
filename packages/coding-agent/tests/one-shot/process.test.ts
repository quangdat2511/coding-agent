import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { saveApiKeyLogin } from "../../src/credentials-file.ts";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { LOOPBACK_MODEL_FLAGS, lastToolResult } from "../support/loopback-model.ts";
import { noPseudoTerminal } from "../support/platform.ts";
import { bunLikeShebang, startOnTerminal } from "../support/process.ts";
import { type RpcFixture, withRpcFixture, writeExtension } from "../support/rpc-process.ts";

// One-shot mode in real processes (ADR 0026 §§1, 3, 4.1, 4.2, 5), with the loopback model.

const cli = join(import.meta.dir, "../../src/cli.ts");

interface OneShot {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  // Leaves out the provider's key, for a Credentials File or no credentials at all.
  readonly withoutKey?: boolean;
  // Leaves out `--provider` and `--model`.
  readonly withoutModel?: boolean;
}

async function oneShot(
  { root, env }: RpcFixture,
  prompt: string,
  { args = [], env: extraEnv = {}, withoutKey = false, withoutModel = false }: OneShot = {},
) {
  const { ANTHROPIC_API_KEY: _key, ...withoutKeyEnv } = env;
  const child = Bun.spawn(
    [...bunLikeShebang, cli, "-p", prompt, ...(withoutModel ? [] : LOOPBACK_MODEL_FLAGS), ...args],
    {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", ...(withoutKey ? withoutKeyEnv : env), ...extraEnv },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

const writeCall = (path: string, content = "written") =>
  ({ text: "I'll write the file.", tool: "write", input: { path, content } }) as const;

const fileText = async (path: string): Promise<string | undefined> => {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.text() : undefined;
};

describe("the answer", () => {
  it(
    "is the only text on standard output, and the resume line goes to standard error",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "The answer is 42." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "what is the answer?");

        expect(exitCode).toBe(0);
        expect(stdout).toBe("The answer is 42.\n");
        expect(stderr).toMatch(/saved\. Resume: coding-agent --session [0-9a-f]{8}/u);
        expect(stderr).not.toContain("The answer is 42.");
        expect(fixture.model.lastRequest().messages[0]).toMatchObject({ role: "user" });
      });
    },
    TEST_MS,
  );

  it(
    "stays alone on standard output when an Extension prints, which goes to standard error",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = [
          "--extension",
          await writeExtension(fixture, "noisy", `console.log("NOISE load");`),
        ];
        fixture.model.willReply({ text: "42" });
        const answered = await oneShot(fixture, "what is the answer?", { args });

        expect(answered.exitCode).toBe(0);
        expect(answered.stdout).toBe("42\n");
        expect(answered.stderr).toContain("NOISE load");

        fixture.model.willReply({ streamError: "the model broke" });
        const failed = await oneShot(fixture, "answer this", { args });
        expect(failed.exitCode).toBe(1);
        expect(failed.stdout).toBe("");
      });
    },
    TEST_MS,
  );

  it(
    "is not printed after a failed run, which exits 1",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ streamError: "the model broke", text: "Half an ans" });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "answer this");

        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("coding-agent: the run failed:");
      });
    },
    TEST_MS,
  );
});

describe("the Approvals", () => {
  it(
    "are denied without --allow, and the model and standard error name the flag",
    async () => {
      await withRpcFixture(async (fixture) => {
        const target = join(fixture.root, "notes.txt");
        fixture.model.willReply(writeCall(target), { text: "I could not write it." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "write a note");

        // A denied call does not change the exit code (ADR 0026 §3).
        expect(exitCode).toBe(0);
        expect(stdout).toBe("I could not write it.\n");
        expect(await fileText(target)).toBeUndefined();
        const result = lastToolResult(fixture.model.lastRequest());
        expect(result.isError).toBe(true);
        expect(result.text).toContain("approval denied by policy");
        expect(result.text).toContain("Nobody can answer Approvals in one-shot mode");
        expect(result.text).toContain("--allow write");
        expect(stderr.trimEnd().split("\n").at(-1)).toBe(
          "Denied: write (1). To allow them: --allow write",
        );
        // Standard error is no terminal here, so no line shows each Tool Call.
        expect(stderr).not.toContain("> write:");
      });
    },
    TEST_MS,
  );

  it(
    "run for the tools that --allow names, and the others stay denied",
    async () => {
      await withRpcFixture(async (fixture) => {
        const allowed = join(fixture.root, "allowed.txt");
        fixture.model.willReply(
          writeCall(allowed),
          { tool: "edit", input: { path: allowed, oldText: "written", newText: "edited" } },
          { text: "Wrote it, could not edit it." },
        );
        const { exitCode, stdout, stderr } = await oneShot(fixture, "write then edit", {
          args: ["--allow", "write"],
        });

        expect(exitCode).toBe(0);
        expect(stdout).toBe("Wrote it, could not edit it.\n");
        expect(await fileText(allowed)).toBe("written");
        expect(stderr).toContain("Denied: edit (1). To allow them: --allow write,edit");
      });
    },
    TEST_MS,
  );

  it(
    "all run with --allow all",
    async () => {
      await withRpcFixture(async (fixture) => {
        const target = join(fixture.root, "all.txt");
        fixture.model.willReply(writeCall(target), { text: "Done." });
        const { exitCode, stderr } = await oneShot(fixture, "write", { args: ["--allow", "all"] });

        expect(exitCode).toBe(0);
        expect(await fileText(target)).toBe("written");
        expect(stderr).not.toContain("Denied:");
      });
    },
    TEST_MS,
  );

  it(
    "refuse an unknown name with exit 2 before the run, and list the valid ones",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, "write", {
          args: ["--allow", "write,wirte"],
        });

        expect(exitCode).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain("coding-agent: --allow names no tool of this Session: wirte.");
        expect(stderr).toMatch(/The tools are: .*\bedit\b.*\bwrite\b/u);
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );

  it(
    "give only a line on standard error for a wrong MCP tool name",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Fine." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "hello", {
          args: ["--allow", "mcp__nowhere__tool"],
        });

        expect(exitCode).toBe(0);
        expect(stdout).toBe("Fine.\n");
        expect(stderr).toContain(
          "coding-agent: --allow names no tool of a connected MCP Server: mcp__nowhere__tool.",
        );
      });
    },
    TEST_MS,
  );

  it(
    "wait for the MCP Servers for the names of the MCP Resource tools",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Fine." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "hello", {
          args: ["--allow", "read_mcp_resource,list_mcp_resources"],
        });

        expect(exitCode).toBe(0);
        expect(stdout).toBe("Fine.\n");
        expect(stderr).toContain(
          "coding-agent: --allow names no tool of a connected MCP Server: read_mcp_resource, list_mcp_resources.",
        );
      });
    },
    TEST_MS,
  );

  it(
    "name the skipped Extension before they refuse a name that its tool would have given",
    async () => {
      await withRpcFixture(async (fixture) => {
        const folder = join(fixture.root, ".coding-agent", "extensions");
        await mkdir(folder, { recursive: true });
        await Bun.write(join(folder, "deploy.ts"), "export default () => {};\n");
        const { exitCode, stderr } = await oneShot(fixture, "deploy it", {
          args: ["--allow", "deploy"],
        });

        expect(exitCode).toBe(2);
        const skipped = stderr.indexOf("Repository Extension");
        expect(skipped).toBeGreaterThanOrEqual(0);
        expect(stderr.indexOf("--allow names no tool of this Session: deploy.")).toBeGreaterThan(
          skipped,
        );
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );

  it.skipIf(noPseudoTerminal)(
    "show a Tool Call's control characters as escapes on the terminal",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(
          { tool: "bash", input: { command: "echo hi #\u001b[2K\u001b[1A" } },
          { text: "Done." },
        );
        const { child, output } = startOnTerminal(
          [...bunLikeShebang, cli, "-p", "run it", ...LOOPBACK_MODEL_FLAGS],
          { cwd: fixture.root, env: fixture.env },
        );

        expect(await child.exited).toBe(0);
        expect(output()).toContain("> bash: echo hi #\\u001b[2K\\u001b[1A");
        expect(output()).not.toContain("#\u001b[2K");
      });
    },
    TEST_MS,
  );

  it.skipIf(noPseudoTerminal)(
    "show one line for each Tool Call when standard error is a terminal",
    async () => {
      // Bun opens a pseudo-terminal for a child only on POSIX.
      await withRpcFixture(async (fixture) => {
        const target = join(fixture.root, "shown.txt");
        fixture.model.willReply(writeCall(target), { text: "Done." });
        const { child, output } = startOnTerminal(
          [...bunLikeShebang, cli, "-p", "write", ...LOOPBACK_MODEL_FLAGS, "--allow", "write"],
          { cwd: fixture.root, env: fixture.env },
        );

        expect(await child.exited).toBe(0);
        expect(output()).toContain(`> write: ${target}`);
      });
    },
    TEST_MS,
  );
});

describe("the Session", () => {
  it(
    "goes on with --continue after a first call",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Noted: banana." });
        const first = await oneShot(fixture, "remember the word banana");
        expect(first.exitCode).toBe(0);

        fixture.model.willReply({ text: "It was banana." });
        const second = await oneShot(fixture, "which word?", { args: ["--continue"] });

        expect(second.exitCode).toBe(0);
        expect(second.stdout).toBe("It was banana.\n");
        const sent = JSON.stringify(fixture.model.lastRequest().messages);
        expect(sent).toContain("remember the word banana");
        expect(sent).toContain("Noted: banana.");
        const resume = (text: string) => /--session ([0-9a-f]+)/u.exec(text)?.[1];
        expect(resume(second.stderr)).toBe(resume(first.stderr));
      });
    },
    TEST_MS,
  );

  it(
    "works with a key in a Credentials File",
    async () => {
      await withRpcFixture(async (fixture) => {
        const saved = await saveApiKeyLogin(fixture.home, "anthropic", "sk-loopback-model");
        expect(saved.ok).toBe(true);
        fixture.model.willReply({ text: "From the file." });
        const { exitCode, stdout } = await oneShot(fixture, "hello", { withoutKey: true });

        expect(exitCode).toBe(0);
        expect(stdout).toBe("From the file.\n");
      });
    },
    TEST_MS,
  );

  it(
    "exits 2 without a model or credentials",
    async () => {
      await withRpcFixture(async (fixture) => {
        const noModel = await oneShot(fixture, "hello", { withoutKey: true, withoutModel: true });
        expect(noModel.exitCode).toBe(2);
        expect(noModel.stdout).toBe("");
        expect(noModel.stderr).toContain("No model is selected.");

        const noKey = await oneShot(fixture, "hello", { withoutKey: true });
        expect(noKey.exitCode).toBe(2);
        expect(noKey.stdout).toBe("");
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );

  it(
    "never asks Project Trust, and standard error names what was skipped",
    async () => {
      await withRpcFixture(async (fixture) => {
        const folder = join(fixture.root, ".coding-agent", "extensions");
        await mkdir(folder, { recursive: true });
        await Bun.write(join(folder, "local.ts"), "export default () => {};\n");
        fixture.model.willReply({ text: "Fine." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "hello");

        expect(exitCode).toBe(0);
        expect(stdout).toBe("Fine.\n");
        expect(stderr).toContain("Repository Extension");
        expect(stderr).toContain("pass --trust-project");
        expect(stderr).not.toContain("/trust");
      });
    },
    TEST_MS,
  );
});

describe("a prompt that starts no run", () => {
  const commands = (fixture: RpcFixture) =>
    writeExtension(
      fixture,
      "commands",
      `api.registerCommand("probe", {
         description: "Writes ctx.hasUI",
         async handler(_args, ctx) {
           await Bun.write(${JSON.stringify(join(fixture.directory, "has-ui"))}, String(ctx.hasUI));
         },
       });
       api.registerCommand("boom", {
         description: "Throws",
         async handler() {
           throw new Error("boom went the command");
         },
       });`,
    );

  it(
    "exits 0 after an Extension Command, which sees ctx.hasUI false",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = ["--extension", await commands(fixture)];
        const { exitCode, stdout } = await oneShot(fixture, "/probe", { args });

        expect(exitCode).toBe(0);
        expect(stdout).toBe("");
        expect(await fileText(join(fixture.directory, "has-ui"))).toBe("false");
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );

  it(
    "exits 1 when its Extension Command throws",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = ["--extension", await commands(fixture)];
        const { exitCode, stdout, stderr } = await oneShot(fixture, "/boom", { args });

        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("boom went the command");
      });
    },
    TEST_MS,
  );

  it(
    "exits 1 when its Manual Compaction fails, and says why",
    async () => {
      await withRpcFixture(async (fixture) => {
        // A small Kept Messages budget leaves the first Coding Task to compact.
        await Bun.write(
          join(fixture.home, "settings.json"),
          JSON.stringify({ compaction: { keptMessagesBudget: 1 } }),
        );
        fixture.model.willReply({ text: "Noted." });
        expect((await oneShot(fixture, "remember the word banana")).exitCode).toBe(0);
        fixture.model.willReply({ text: "Also noted." });
        const second = await oneShot(fixture, "and the word cherry", { args: ["--continue"] });
        expect(second.exitCode).toBe(0);

        fixture.model.willReply({ status: 400, message: "The summary was refused." });
        const { exitCode, stdout, stderr } = await oneShot(fixture, "/compact", {
          args: ["--continue"],
        });

        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("coding-agent: the compaction failed:");
        expect(stderr).toContain("The summary was refused.");
      });
    },
    TEST_MS,
  );

  it(
    "reports the Debug Log path and counts on standard error for /debug",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, "/debug");

        expect(exitCode).toBe(0);
        expect(stdout).toBe("");
        const match =
          /Debug log written \(\d+ errors?, \d+ collisions?, \d+ warnings?\): (.+)/u.exec(stderr);
        expect(match).not.toBeNull();
        expect(await fileText(match?.[1]?.trim() ?? "")).toContain('"schemaVersion": 1');
      });
    },
    TEST_MS,
  );

  it(
    "reports the Bug Report path and review reminder on standard error for /bug-report",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, "/bug-report");

        expect(exitCode).toBe(0);
        expect(stdout).toBe("");
        const match = /Bug Report written to (.+)\. Review it before sharing\./u.exec(stderr);
        expect(match).not.toBeNull();
        const reportPath = match?.[1]?.trim() ?? "";
        expect(reportPath.startsWith(fixture.root)).toBe(true);
        expect(await fileText(reportPath)).toContain("# Coding Agent Bug Report");
      });
    },
    TEST_MS,
  );

  it.each([
    ["/settings", "needs the Full-screen TUI"],
    ["/hotkeys", "needs the Full-screen TUI"],
    ["/login", "coding-agent auth login"],
    ["/logout", "coding-agent auth logout"],
  ])(
    "refuses %s with exit 2",
    async (command, said) => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, command);

        expect(exitCode).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain(said);
      });
    },
    TEST_MS,
  );
});

describe("the command line", () => {
  it(
    "exits 1 when --package fails to resolve",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, "hello", {
          args: ["--package", "./no-such-package"],
        });

        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("no-such-package");
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );

  it(
    "exits 2 on a second prompt, before anything opens",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { exitCode, stdout, stderr } = await oneShot(fixture, "one", {
          args: ["-p", "two"],
        });

        expect(exitCode).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain("-p takes one prompt and was given twice");
        expect(fixture.model.requests).toHaveLength(0);
      });
    },
    TEST_MS,
  );
});
