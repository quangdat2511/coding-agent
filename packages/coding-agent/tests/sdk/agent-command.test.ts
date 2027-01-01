import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCommand, childEnvironment } from "../../src/sdk/agent-command.ts";
import { CodingAgentError } from "../../src/sdk/coding-agent-error.ts";
import { compileExecutable, removeDirectory, runProcess } from "../support/process.ts";

const sdk = join(import.meta.dir, "../../src/sdk/index.ts");
const cli = join(import.meta.dir, "../../src/cli.ts");

describe("what the SDK starts", () => {
  it("is our cli.ts, with Bun and the flags of its shebang", async () => {
    const [shebang] = (await Bun.file(cli).text()).split("\n");
    const [bun, ...rest] = agentCommand(undefined, "linux");

    expect(bun).toBe(process.execPath);
    expect(rest.at(-1)).toBe(cli);
    expect(`#!/usr/bin/env -S bun ${rest.slice(0, -1).join(" ")}`).toBe(shebang ?? "");
  });

  it("reads an empty config file that we ship on Windows", async () => {
    const config = agentCommand(undefined, "win32").find((flag) => flag.startsWith("--config="));
    const file = Bun.file(config?.slice("--config=".length) ?? "");

    expect(await file.exists()).toBe(true);
    expect(await file.text()).toBe("");
  });

  it("is the executable, when its full path is given", () => {
    expect(agentCommand(process.execPath)).toEqual([process.execPath]);
  });

  it.each(["coding-agent", "./coding-agent", ""])(
    "is never searched for: the executable %p is refused",
    (executable) => {
      expect(() => agentCommand(executable)).toThrow(
        expect.objectContaining({
          name: "CodingAgentError",
          code: "invalid",
          message: expect.stringContaining("`executable`"),
        }),
      );
    },
  );
});

describe("a program without our cli.ts", () => {
  let directory = "";
  beforeAll(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-sdk-bundle-")));
    await mkdir(join(directory, "dist"));
    await Bun.write(join(directory, "cli.ts"), 'console.log("the cli.ts of the program");\n');
    await Bun.write(
      join(directory, "program.ts"),
      `import { startSession } from ${JSON.stringify(sdk)};
       await startSession().catch(({ code, message }) => console.log(code, message));\n`,
    );
  });
  afterAll(() => removeDirectory(directory));

  const expectRefusal = async (command: readonly string[]) => {
    const { stdout, stderr } = await runProcess(command, { cwd: directory });
    expect(stderr).toBe("");
    expect(stdout).toMatch(/^invalid .*`executable`/);
  };

  it("is told to give the option, when it is bundled beside a cli.ts of its own", async () => {
    const program = join(directory, "program.ts");
    const outfile = join(directory, "dist/program.js");
    const bundle = [process.execPath, "build", program, "--target", "bun", "--outfile", outfile];
    expect(await runProcess(bundle)).toMatchObject({ exitCode: 0 });

    await expectRefusal([process.execPath, outfile]);
  }, 30_000);

  it("is told to give the option, when it is compiled", async () => {
    await expectRefusal([
      await compileExecutable(join(directory, "program.ts"), join(directory, "program")),
    ]);
  }, 120_000);
});

describe("the environment of the child", () => {
  it("is that of the program, with `env` added and its undefined variables removed", () => {
    const own = { ANTHROPIC_API_KEY: "key", HOME: "/home/ana", SHELL: undefined };
    const added = { ANTHROPIC_API_KEY: "other", HOME: undefined, EXTRA: "1" };

    expect(childEnvironment(own, added, "linux")).toEqual({
      ANTHROPIC_API_KEY: "other",
      EXTRA: "1",
    });
    expect(childEnvironment(own, undefined, "linux")).toEqual({
      ANTHROPIC_API_KEY: "key",
      HOME: "/home/ana",
    });
    expect(own.HOME).toBe("/home/ana");
  });

  it.each([
    { platform: "win32" as const, expected: { PATH: "C:\\tools" } },
    { platform: "linux" as const, expected: { Path: "C:\\", Api_Key: "key", PATH: "C:\\tools" } },
  ])("takes names in any case for the same one only on Windows: $platform", (row) => {
    const added = { PATH: "C:\\tools", API_KEY: undefined };
    expect(childEnvironment({ Path: "C:\\", Api_Key: "key" }, added, row.platform)).toEqual(
      row.expected,
    );
  });
});

it("gives an error with a code", () => {
  const cause = new Error("why");
  const error = new CodingAgentError("ended", "gone", { cause, exitCode: 70, stderr: "crashed" });

  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ code: "ended", exitCode: 70, stderr: "crashed", cause });
});
