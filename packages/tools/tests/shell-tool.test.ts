import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceResolver } from "@coding-agent/agent-core";
import type { ChildProcess, ChildProcessLauncher } from "../src/child-process.ts";
import { createWorkspaceResolver } from "../src/index.ts";
import { createShellParams, createShellTool } from "../src/shell-tool.ts";

let repo: string;
let workspace: WorkspaceResolver;

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "shell-tool-")));
  const created = await createWorkspaceResolver(repo);
  if (!created.ok) throw new Error(`expected a resolver, got: ${created.message}`);
  workspace = created.workspace;
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe("the shared shell-tool core", () => {
  it("uses argv supplied by the shell spec", async () => {
    const commands: string[][] = [];
    const launcher: ChildProcessLauncher = {
      terminateAll() {},
      launch(command) {
        commands.push([...command]);
        return {
          pid: 2_147_483_647,
          stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
          stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
          exited: Promise.resolve(0),
          exitCode: 0,
          signalCode: null,
          kill: () => undefined,
        } as unknown as ChildProcess;
      },
    };
    const tool = createShellTool(
      {
        name: "spec-shell",
        description: "Run a shell command for this test.",
        params: createShellParams("A test shell command"),
        defaultTimeoutMs: 30_000,
        find: () => ({ ok: true, shell: "powershell.exe" }),
        argv: (shell, command) => [shell, "-NoProfile", "-Command", command],
      },
      launcher,
      { platform: "win32", env: {}, isExecutable: () => true },
    );
    const signal = new AbortController().signal;
    const context = {
      workspace,
      signal,
      onProgress: () => undefined,
    };

    const prepared = await tool.prepare({ command: "Write-Output ready" }, context);
    if (!prepared.ok) throw new Error(`expected prepare to pass, got ${prepared.code}`);
    await tool.execute(prepared.prepared, context);

    expect(commands).toEqual([["powershell.exe", "-NoProfile", "-Command", "Write-Output ready"]]);
  });
});
