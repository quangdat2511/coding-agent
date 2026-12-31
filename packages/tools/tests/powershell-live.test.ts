import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExecuteContext } from "@coding-agent/agent-core";
import {
  createChildProcessLauncher,
  createWorkspaceResolver,
  powershellTool,
  type ShellHost,
} from "../src/index.ts";
import { processShellHost } from "../src/shell.ts";
import { noPwsh, notWindows } from "./platform.ts";
import { exitsSoon, isAlive } from "./support/processes.ts";

const host = processShellHost();
const legacy: ShellHost = {
  ...host,
  isExecutable: (path) => basename(path).toLowerCase() !== "pwsh.exe" && host.isExecutable(path),
};

async function run(
  shell: ShellHost,
  command: string,
  options: {
    cwd?: "sub dir";
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: ExecuteContext["onProgress"];
    credentials?: string[];
  } = {},
) {
  const configured = createChildProcessLauncher(options.credentials ?? ["CDA502_PROVIDER_KEY"]);
  if (!configured.ok) throw new Error(configured.message);
  const repo = await realpath(await mkdtemp(join(tmpdir(), "powershell-live-")));
  try {
    const resolved = await createWorkspaceResolver(repo);
    if (!resolved.ok) throw new Error(resolved.message);
    if (options.cwd) {
      await mkdir(join(repo, options.cwd));
      await writeFile(join(repo, options.cwd, "marker.txt"), "inside");
    }
    const context: ExecuteContext = {
      workspace: resolved.workspace,
      signal: options.signal ?? new AbortController().signal,
      onProgress: options.onProgress ?? (() => {}),
    };
    const tool = powershellTool(configured.launcher, shell);
    const prepared = await tool.prepare(
      { command, cwd: options.cwd, timeoutMs: options.timeoutMs },
      context,
    );
    if (!prepared.ok) throw new Error(prepared.message);
    return await tool.execute(prepared.prepared, context);
  } finally {
    configured.launcher.terminateAll();
    await rm(repo, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (const [name, shell, skip, version] of [
  ["pwsh.exe", host, noPwsh, 7],
  ["powershell.exe", legacy, notWindows, 5],
] as const) {
  describe.skipIf(skip)(name, () => {
    it("runs the expected shell in the requested repo subdirectory", async () => {
      const result = await run(
        shell,
        '[Console]::Write("$($PSVersionTable.PSVersion.Major) $(Get-Content marker.txt)")',
        { cwd: "sub dir" },
      );
      expect(result.content).toBe(`${version} inside\n[exit code: 0]`);
      expect(result).toMatchObject({ isError: false, exitCode: 0 });
    }, 15_000);

    it("captures alternating stdout and stderr and preserves explicit failure", async () => {
      const result = await run(
        shell,
        [
          "[Console]::Out.Write('one')",
          "Start-Sleep -Milliseconds 200",
          "[Console]::Error.Write('two')",
          "Start-Sleep -Milliseconds 200",
          "[Console]::Out.Write('three')",
          "exit 9",
        ].join("; "),
      );
      expect(result).toMatchObject({
        error: { code: "NON_ZERO_EXIT" },
        content: "onetwothree\n[exit code: 9; partial changes may remain]",
        exitCode: 9,
      });
    }, 15_000);

    it("closes stdin and applies execution settings before stripping credentials", async () => {
      const telemetry = "POWERSHELL_TELEMETRY_OPTOUT";
      const key = "CDA502_PROVIDER_KEY";
      const saved = new Map([telemetry, key].map((name) => [name, process.env[name]] as const));
      try {
        delete process.env[telemetry];
        process.env[key] = "synthetic";
        const command =
          '[Console]::Write("$([Console]::In.Read())|$env:CI|$env:TERM|$env:POWERSHELL_TELEMETRY_OPTOUT|$env:CDA502_PROVIDER_KEY")';
        expect((await run(shell, command)).content).toBe("-1|1|dumb|1|\n[exit code: 0]");
        process.env[telemetry] = "0";
        expect((await run(shell, command)).content).toBe("-1|1|dumb|0|\n[exit code: 0]");
        delete process.env[telemetry];
        expect((await run(shell, command, { credentials: [key, telemetry] })).content).toBe(
          "-1|1|dumb||\n[exit code: 0]",
        );
      } finally {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }, 15_000);

    it("round-trips Vietnamese on the console and sends exactly UTF-8 plus CRLF to a native process", async () => {
      const text = "Xin chào Việt Nam";
      const bun = process.execPath.replaceAll("'", "''");
      const command = `[Console]::Write('${text}|'); '${text}' | & '${bun}' -e 'process.stdout.write(Buffer.from(await Bun.stdin.arrayBuffer()).toString(\`hex\`))'`;
      const result = await run(shell, command);
      const bytes = Buffer.from(`${text}\r\n`).toString("hex");
      expect(result.content).toBe(`${text}|${bytes}\n[exit code: 0]`);
    }, 15_000);

    for (const reason of ["TIMEOUT", "SIGNAL"] as const) {
      it(`kills a live descendant on ${reason}`, async () => {
        const controller = new AbortController();
        let pid: number | undefined;
        try {
          const result = await run(
            shell,
            [
              "$child = Start-Process -FilePath ping.exe -ArgumentList '-n 45 127.0.0.1' -PassThru -NoNewWindow",
              '[Console]::Write("child=$($child.Id);")',
              "$child.WaitForExit()",
            ].join("; "),
            {
              signal: controller.signal,
              timeoutMs: reason === "TIMEOUT" ? 6_000 : 12_000,
              onProgress({ output }) {
                const match = /child=(\d+);/.exec(output);
                if (!match || pid !== undefined) return;
                const child = Number(match[1]);
                if (!isAlive(child)) return;
                pid = child;
                if (reason === "SIGNAL") controller.abort();
              },
            },
          );
          expect(result).toMatchObject({ error: { code: reason } });
          // Stopped by the tool, so the command has no exit code of its own.
          expect(result).not.toHaveProperty("exitCode");
          if (pid === undefined) throw new Error(`No live descendant observed: ${result.content}`);
          if (await exitsSoon(pid)) pid = undefined;
          expect(pid).toBeUndefined();
        } finally {
          if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
        }
      }, 20_000);
    }
  });
}

describe.skipIf(notWindows)("Windows PowerShell 5.1 exit handling", () => {
  it("accepts redirected native stderr on success and distinguishes native failures", async () => {
    // Redirecting native stderr creates a NativeCommandError record in Windows PowerShell.
    const stderr = "cmd.exe /d /c 'echo diagnostic 1>&2' 2>&1";
    const success = await run(legacy, stderr);
    expect(success.content).toContain("diagnostic");
    expect(success.content).toEndWith("[exit code: 0]");
    const failedWithStderr = await run(
      legacy,
      "cmd.exe /d /c 'echo diagnostic 1>&2 & exit 3' 2>&1",
    );
    expect(failedWithStderr.content).toContain("diagnostic");
    expect(failedWithStderr.content).toEndWith("[exit code: 1; partial changes may remain]");
  }, 15_000);

  it("propagates the exact native exit code only when requested", async () => {
    const failure = await run(legacy, "cmd.exe /d /c exit 3");
    expect(failure.content).toEndWith("[exit code: 1; partial changes may remain]");
    const explicit = await run(legacy, "cmd.exe /d /c exit 3; exit $LASTEXITCODE");
    expect(explicit.content).toEndWith("[exit code: 3; partial changes may remain]");
  }, 15_000);

  it("preserves the parser error for a trailing continuation backtick", async () => {
    const result = await run(legacy, "[Console]::Write('done') `");
    expect(result.content).toContain("IncompleteString");
    expect(result.content).toEndWith("[exit code: 1; partial changes may remain]");
  }, 15_000);
});
