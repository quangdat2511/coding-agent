import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecuteContext, ToolProgress } from "@coding-agent/agent-core";
import { Value } from "typebox/value";
import type {
  ChildLaunchOptions,
  ChildProcess,
  ChildProcessLauncher,
  ShellHost,
} from "../src/index.ts";
import { createWorkspaceResolver, PowerShellParams, powershellTool } from "../src/index.ts";

const pwsh = "C:\\Tools\\pwsh.exe";
const legacy = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const windowsHost: ShellHost = {
  platform: "win32",
  env: { Path: "C:\\Tools" },
  isExecutable: (path) => path === pwsh,
};
const unusedLauncher: ChildProcessLauncher = {
  terminateAll() {},
  launch() {
    throw new Error("expected no process to be launched");
  },
};

let sandbox: string;
let context: ExecuteContext;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), "powershell-tool-")));
  const repo = join(sandbox, "repo");
  await mkdir(repo);
  const created = await createWorkspaceResolver(repo);
  if (!created.ok) throw new Error(created.message);
  context = { workspace: created.workspace, signal: new AbortController().signal, onProgress() {} };
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

function stream(
  ...chunks: (string | Uint8Array<ArrayBuffer>)[]
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

interface FakeExit {
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals;
  readonly waitForKill?: boolean;
}

function fakeLauncher({ exitCode, signalCode, waitForKill }: FakeExit = { exitCode: 0 }) {
  const launches: { argv: readonly string[]; options?: ChildLaunchOptions }[] = [];
  const finished = Promise.withResolvers<number>();
  if (!waitForKill) finished.resolve(exitCode ?? 128);
  const child = {
    // Outside the PID range of supported hosts. Simulated timeouts fall back to child.kill().
    pid: 2_147_483_647,
    stdout: stream(),
    stderr: stream(),
    exited: finished.promise,
    exitCode,
    signalCode: signalCode ?? null,
    kill: () => finished.resolve(exitCode ?? 128),
  } satisfies Pick<
    ChildProcess,
    "pid" | "stdout" | "stderr" | "exited" | "exitCode" | "signalCode" | "kill"
  >;
  const launcher: ChildProcessLauncher = {
    terminateAll() {},
    launch(argv, options) {
      if (launches.length > 0) throw new Error("no taskkill executable in the fixture");
      launches.push({ argv, options });
      return child as ChildProcess;
    },
  };
  return { launcher, launches, child };
}

async function execute(
  tool: ReturnType<typeof powershellTool>,
  command: string,
  timeoutMs?: number,
) {
  const prepared = await tool.prepare({ command, timeoutMs }, context);
  if (!prepared.ok) throw new Error(prepared.message);
  return tool.execute(prepared.prepared, context);
}

describe("running a PowerShell command", () => {
  it("launches PowerShell 7 with the exact flags, a two-way UTF-8 prefix and telemetry opt-out", async () => {
    const { launcher, launches } = fakeLauncher();
    const tool = powershellTool(launcher, windowsHost);
    const command = "Write-Output 'Tiếng Việt'";
    const prepared = await tool.prepare({ command }, context);
    if (!prepared.ok) throw new Error(prepared.message);

    expect(await tool.execute(prepared.prepared, context)).toEqual({
      isError: false,
      content: "(no output)\n[exit code: 0]",
      exitCode: 0,
    });
    expect(launches).toEqual([
      {
        argv: [
          pwsh,
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "try { [Console]::InputEncoding=New-Object System.Text.UTF8Encoding $false } catch {}; " +
            "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; " +
            "$OutputEncoding=New-Object System.Text.UTF8Encoding $false\n" +
            command,
        ],
        options: {
          cwd: context.workspace.repoRoot,
          detached: process.platform !== "win32",
          defaultEnv: { POWERSHELL_TELEMETRY_OPTOUT: "1" },
        },
      },
    ]);
  });
});

describe("preparing a PowerShell command", () => {
  it("checks schema before platform and refuses unsupported hosts before touching Path Jail", async () => {
    const workspace = {
      ...context.workspace,
      resolveExisting() {
        throw new Error("Path Jail must not run on an unsupported host");
      },
    };
    const tool = powershellTool(unusedLauncher, { ...windowsHost, platform: "linux" });

    expect(await tool.prepare({ command: "" }, { ...context, workspace })).toMatchObject({
      ok: false,
      code: "SCHEMA_VIOLATION",
    });
    expect(await tool.prepare({ command: "Get-Location" }, { ...context, workspace })).toEqual({
      ok: false,
      code: "TOOL_INTERNAL_ERROR",
      message: "PowerShell tool is only available on Windows",
    });
  });

  it("validates input, resolves cwd within the repository, and uses the Bash Approval format", async () => {
    const tool = powershellTool(unusedLauncher, windowsHost);
    for (const input of [
      { command: "" },
      { command: "Get-Location", timeoutMs: 0 },
      { command: "Get-Location", timeoutMs: 1.5 },
      { command: "Get-Location", timeoutMs: 120_001 },
      { command: "Get-Location", cwd: "" },
    ]) {
      expect(Value.Check(PowerShellParams, input)).toBe(false);
      expect(await tool.prepare(input, context)).toMatchObject({ code: "SCHEMA_VIOLATION" });
    }
    expect(Value.Check(PowerShellParams, { command: "Get-Location", timeoutMs: 120_000 })).toBe(
      true,
    );
    expect(await tool.prepare({ command: "Get-Location", cwd: sandbox }, context)).toMatchObject({
      code: "PATH_OUTSIDE_REPO",
    });

    await mkdir(join(context.workspace.repoRoot, "nested"));
    expect(
      await tool.prepare({ command: "Get-Location", cwd: "nested", timeoutMs: 120_000 }, context),
    ).toMatchObject({
      ok: true,
      prepared: { summary: 'run "Get-Location" in "nested"; timeout 120000 ms' },
    });
  });

  it("revalidates cwd after Approval and before checking executables", async () => {
    const tool = powershellTool(unusedLauncher, {
      ...windowsHost,
      isExecutable() {
        throw new Error("discovery must follow Path Jail");
      },
    });
    const directory = join(context.workspace.repoRoot, "nested");
    await mkdir(directory);

    const prepared = await tool.prepare({ command: "Get-Location", cwd: "nested" }, context);
    if (!prepared.ok) throw new Error(prepared.message);
    await rm(directory, { recursive: true });
    await writeFile(directory, "");

    expect(await tool.execute(prepared.prepared, context)).toMatchObject({
      isError: true,
      error: { code: "PATH_OUTSIDE_REPO" },
    });
  });
});

describe("wrapping commands for Windows PowerShell 5.1", () => {
  const host = { ...windowsHost, isExecutable: (path: string) => path === legacy };

  it("appends the native stderr exception and exit-1 fallback after a trailing comment", async () => {
    const { launcher, launches } = fakeLauncher();
    const tool = powershellTool(launcher, host);
    const command = "cmd /c exit 3 # run native command";
    await execute(tool, command);
    expect(launches[0]?.argv.at(-1)).toEndWith(
      "\n" +
        command +
        "\n;\nif ($?) { exit 0 }\n" +
        'if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\n' +
        "exit 1",
    );
  });

  it.each(["`", "`\r"])("preserves a command ending in %j", async (ending) => {
    const { launcher, launches } = fakeLauncher();
    const tool = powershellTool(launcher, host);
    const command = `Write-Output hello${ending}`;
    await execute(tool, command);
    expect(launches[0]?.argv.at(-1)).toEndWith(`\n${command}`);
  });
});

describe("PowerShell Tool Results", () => {
  it("reports an unavailable PowerShell during execution", async () => {
    const tool = powershellTool(unusedLauncher, { ...windowsHost, isExecutable: () => false });
    expect(await execute(tool, "Get-Location")).toMatchObject({
      isError: true,
      error: { code: "TOOL_INTERNAL_ERROR" },
    });
  });

  it("maps a non-zero exit, a signal, and a timeout", async () => {
    for (const [exit, timeout, code] of [
      [{ exitCode: 3 }, undefined, "NON_ZERO_EXIT"],
      [{ exitCode: null, signalCode: "SIGTERM" }, undefined, "SIGNAL"],
      [{ exitCode: null, waitForKill: true }, 10, "TIMEOUT"],
    ] as const) {
      const { launcher } = fakeLauncher(exit);
      expect(
        await execute(powershellTool(launcher, windowsHost), "Get-Location", timeout),
      ).toMatchObject({
        isError: true,
        error: { code },
      });
    }
  });

  it("does not launch if the call is cancelled before execution", async () => {
    const abort = new AbortController();
    const tool = powershellTool(unusedLauncher, windowsHost);
    const prepared = await tool.prepare({ command: "Get-Location" }, context);
    if (!prepared.ok) throw new Error(prepared.message);
    abort.abort();

    expect(
      await tool.execute(prepared.prepared, { ...context, signal: abort.signal }),
    ).toMatchObject({
      isError: true,
      error: { code: "SIGNAL" },
    });
  });

  it("keeps UTF-8 intact when stderr arrives between bytes of a stdout character", async () => {
    const { launcher, child } = fakeLauncher();
    child.stdout = stream(Uint8Array.of(0xc3), Uint8Array.of(0xa9));
    child.stderr = stream("!");

    const outcome = await execute(powershellTool(launcher, windowsHost), "Get-Location");

    expect(outcome.content).toBe("!é\n[exit code: 0]");
  });

  it("counts the bytes of both pipes in its progress, a split character included", async () => {
    const { launcher, child } = fakeLauncher();
    child.stdout = stream(Uint8Array.of(0xc3), Uint8Array.of(0xa9), "out\n");
    child.stderr = stream("err\n");
    const updates: ToolProgress[] = [];
    const tool = powershellTool(launcher, windowsHost);
    const prepared = await tool.prepare({ command: "Get-Location" }, context);
    if (!prepared.ok) throw new Error(prepared.message);

    await tool.execute(prepared.prepared, {
      ...context,
      onProgress: (update) => updates.push(update),
    });

    // 2 bytes of "é", split across two chunks, then 4 of "out\n" and 4 of "err\n".
    expect(updates.at(-1)).toEqual({ output: expect.stringContaining("é"), outputBytes: 10 });
  });

  it("collects both pipes in arrival order and bounds the result to 40 KiB", async () => {
    const { launcher, child } = fakeLauncher();
    child.stdout = stream("out\n", "á".repeat(24_000));
    child.stderr = stream("err\n", "end\n");
    const outcome = await execute(powershellTool(launcher, windowsHost), "Get-Location");

    expect(outcome).toMatchObject({ isError: false, truncated: true });
    expect(Buffer.byteLength(outcome.content, "utf8")).toBeLessThanOrEqual(40 * 1024);
    expect(outcome.content).toStartWith("out\nerr\n");
    expect(outcome.content).toEndWith("end\n[exit code: 0]");
  });
});
