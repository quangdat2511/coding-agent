import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { createMcpLogger } from "../../src/mcp/logger.ts";
import {
  McpStdioTransport,
  type SpawnedStdioChild,
  taskkillExecutablePath,
} from "../../src/mcp/stdio-transport.ts";
import { onWindows } from "../support/platform.ts";

class FakeStdioChild extends EventEmitter implements SpawnedStdioChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly directKills: Array<NodeJS.Signals | number | undefined> = [];

  constructor(readonly pid: number) {
    super();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.directKills.push(signal);
    return true;
  }

  complete(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

// The process group that a fake server leads: the server itself and the processes it started.
// `endsOn` says what ends the latter. Signal 0 only asks whether anyone is left.
function fakeGroup(child: FakeStdioChild, endsOn?: "SIGTERM" | "SIGKILL") {
  const signals: string[] = [];
  let othersAlive = endsOn !== undefined;
  return {
    signals,
    killProcess: (pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        if (!othersAlive) throw new Error("ESRCH");
      }
      if (signal === 0) return;
      signals.push(`${pid}:${signal}`);
      if (signal === endsOn || signal === "SIGKILL") othersAlive = false;
    },
  };
}

describe("mcp/stdio-transport", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("resolves Windows taskkill.exe from SYSTEMROOT or WINDIR case-insensitively", () => {
    expect(taskkillExecutablePath({ SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\taskkill.exe",
    );
    expect(taskkillExecutablePath({ windir: "E:\\Windows" })).toBe(
      "E:\\Windows\\System32\\taskkill.exe",
    );
    expect(taskkillExecutablePath({})).toBe("C:\\Windows\\System32\\taskkill.exe");
  });

  test("POSIX teardown escalates stdin-close -> process.kill(-pid, SIGTERM) -> process.kill(-pid, SIGKILL)", async () => {
    const child = new FakeStdioChild(4242);
    const events: string[] = [];
    let spawnOpts: Record<string, unknown> | undefined;

    child.stdin.on("finish", () => {
      events.push("stdin-end");
    });

    const transport = new McpStdioTransport({
      serverName: "posix-stub",
      command: "fake-mcp",
      args: ["--stdio"],
      platform: "linux",
      stdinCloseGraceMs: 25,
      sigtermGraceMs: 25,
      spawnProcess: (_cmd, _args, opts) => {
        spawnOpts = opts as unknown as Record<string, unknown>;
        return child;
      },
      killProcess: (pid, sig) => {
        if (child.signalCode !== null) throw new Error("ESRCH");
        if (sig === 0) return;
        events.push(`kill:${pid}:${sig}`);
        if (sig === "SIGKILL") {
          child.complete(null, "SIGKILL");
        }
      },
    });

    await transport.start();
    expect(spawnOpts?.detached).toBe(true);
    expect(transport.pid).toBe(4242);

    await transport.close();
    expect(events).toEqual(["stdin-end", "kill:-4242:SIGTERM", "kill:-4242:SIGKILL"]);
  });

  test.each([
    { left: "nothing", endsOn: undefined, expected: [] },
    {
      left: "a process that SIGTERM ends",
      endsOn: "SIGTERM" as const,
      expected: ["-5151:SIGTERM"],
    },
    {
      left: "a process that ignores SIGTERM",
      endsOn: "SIGKILL" as const,
      expected: ["-5151:SIGTERM", "-5151:SIGKILL"],
    },
  ])(
    "POSIX teardown of a server that exits after stdin close and leaves $left",
    async ({ endsOn, expected }) => {
      const child = new FakeStdioChild(5151);
      const group = fakeGroup(child, endsOn);
      child.stdin.on("finish", () => {
        setTimeout(() => child.complete(0, null), 5);
      });

      const transport = new McpStdioTransport({
        serverName: "graceful",
        command: "fake-mcp",
        platform: "darwin",
        stdinCloseGraceMs: 100,
        sigtermGraceMs: 100,
        spawnProcess: () => child,
        killProcess: group.killProcess,
      });

      await transport.start();
      await transport.close();
      expect(group.signals).toEqual([...expected]);
    },
  );

  test("POSIX teardown of a server that exits on SIGTERM kills what ignored it", async () => {
    const child = new FakeStdioChild(6161);
    const group = fakeGroup(child, "SIGKILL");
    const transport = new McpStdioTransport({
      serverName: "sigterm",
      command: "fake-mcp",
      platform: "linux",
      stdinCloseGraceMs: 25,
      sigtermGraceMs: 25,
      spawnProcess: () => child,
      killProcess: (pid, signal) => {
        group.killProcess(pid, signal);
        if (signal === "SIGTERM") child.complete(null, "SIGTERM");
      },
    });

    await transport.start();
    await transport.close();
    expect(group.signals).toEqual(["-6161:SIGTERM", "-6161:SIGKILL"]);
  });

  test("a POSIX server that crashes closes at once, then what it left is ended", async () => {
    const child = new FakeStdioChild(7171);
    const group = fakeGroup(child, "SIGKILL");
    const transport = new McpStdioTransport({
      serverName: "crash",
      command: "fake-mcp",
      platform: "linux",
      stdinCloseGraceMs: 25,
      sigtermGraceMs: 25,
      spawnProcess: () => child,
      killProcess: group.killProcess,
    });
    let closes = 0;
    transport.onclose = () => {
      closes += 1;
    };

    await transport.start();
    child.complete(null, "SIGSEGV");
    expect(closes).toBe(1);
    expect(group.signals).toEqual([]);

    // The SDK lets go of a transport that closed, so nobody has to call close().
    await Bun.sleep(150);
    expect(group.signals).toEqual(["-7171:SIGTERM", "-7171:SIGKILL"]);

    await transport.close();
    expect(group.signals).toHaveLength(2);
    expect(closes).toBe(1);
  });

  test("Windows teardown spawns detached:false, windowsHide:true and invokes taskkill /T /F /PID", async () => {
    const child = new FakeStdioChild(7777);
    let spawnOpts: Record<string, unknown> | undefined;
    const events: string[] = [];

    child.stdin.on("finish", () => {
      events.push("stdin-end");
    });

    const transport = new McpStdioTransport({
      serverName: "win-stub",
      command: "fake-mcp.exe",
      platform: "win32",
      baseEnv: { SYSTEMROOT: "C:\\Windows" },
      stdinCloseGraceMs: 25,
      spawnProcess: (_cmd, _args, opts) => {
        spawnOpts = opts as unknown as Record<string, unknown>;
        return child;
      },
      runTaskkill: async (exe, pid) => {
        events.push(`taskkill:${exe}:${pid}`);
        child.complete(1, null);
        return true;
      },
    });

    await transport.start();
    expect(spawnOpts?.detached).toBe(false);
    expect(spawnOpts?.windowsHide).toBe(true);

    await transport.close();
    expect(events).toEqual(["stdin-end", "taskkill:C:\\Windows\\System32\\taskkill.exe:7777"]);
  });

  test("Windows teardown falls back to child.kill() when taskkill fails", async () => {
    const child = new FakeStdioChild(8888);

    const transport = new McpStdioTransport({
      serverName: "win-fallback",
      command: "fake-mcp.exe",
      platform: "win32",
      stdinCloseGraceMs: 20,
      spawnProcess: () => child,
      runTaskkill: async () => false,
    });

    await transport.start();
    const closePromise = transport.close();
    setTimeout(() => child.complete(1, null), 40);
    await closePromise;

    expect(child.directKills.length).toBe(1);
  });

  test("frames JSON-RPC messages over stdin/stdout and drains stderr to MCP logger", async () => {
    const home = await mkdtemp(join(tmpdir(), "coding-agent-stdio-log-"));
    tempDirs.push(home);
    const logger = createMcpLogger({ home });
    const child = new FakeStdioChild(9090);

    const received: JSONRPCMessage[] = [];
    const sentRaw: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => {
      sentRaw.push(chunk.toString("utf8"));
    });

    const transport = new McpStdioTransport({
      serverName: "echo-srv",
      command: "fake-mcp",
      logger,
      platform: "linux",
      stdinCloseGraceMs: 20,
      spawnProcess: () => child,
      killProcess: () => {
        child.complete(0, null);
      },
    });

    transport.onmessage = (msg) => received.push(msg);
    await transport.start();

    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(sentRaw.join("")).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');

    // Deliver split JSON line across two chunks + stderr output
    child.stdout.write('{"jsonrpc":"2.0","id":1,');
    child.stdout.write('"result":{}}\n');
    child.stderr.write("diagnostic stderr line\n");

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(received).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);

    child.complete(0, null);
    await transport.close();
    await logger.flush();

    const logContent = await readFile(logger.logPath, "utf8");
    expect(logContent).toContain("[echo-srv] [stderr] diagnostic stderr line");
  });

  test("line-buffers stderr across chunks so split secrets are redacted and exposes stderr accessor", async () => {
    const home = await mkdtemp(join(tmpdir(), "coding-agent-stdio-stderr-buf-"));
    tempDirs.push(home);
    const redactor = createAddOnlyRedactor([{ reveal: () => "super-secret-token-98765" }]);
    const logger = createMcpLogger({ home, redactor });
    const child = new FakeStdioChild(9191);

    const transport = new McpStdioTransport({
      serverName: "buf-srv",
      command: "fake-mcp",
      logger,
      platform: "linux",
      stdinCloseGraceMs: 20,
      spawnProcess: () => child,
      killProcess: () => child.complete(0, null),
    });

    expect("stderr" in transport && "pid" in transport).toBe(true);
    await transport.start();
    expect(transport.stderr).toBe(child.stderr);

    // Split secret across two pipe chunks before newline
    child.stderr.write("auth failed for super-secret-");
    child.stderr.write("token-98765 during boot\n");
    child.stderr.write("trailing without newline");
    child.complete(0, null);
    await transport.close();
    await logger.flush();

    const logContent = await readFile(logger.logPath, "utf8");
    expect(logContent).not.toContain("super-secret-token-98765");
    expect(logContent).toContain("[buf-srv] [stderr] auth failed for [redacted] during boot");
    expect(logContent).toContain("[buf-srv] [stderr] trailing without newline");
  });

  // Windows has no POSIX process groups or SIGTERM handlers; tested via mocked Windows teardown above.
  test.skipIf(onWindows)(
    "real POSIX process-tree teardown kills spawned child and grandchild process",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "coding-agent-real-stdio-"));
      tempDirs.push(home);
      const pidFile = join(home, "grandchild.pid");

      const script = [
        `const { spawn } = require("node:child_process");`,
        `const { writeFileSync } = require("node:fs");`,
        `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        `console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/ready" }));`,
        `process.on("SIGTERM", () => {});`, // Ignore SIGTERM to verify SIGKILL escalation
        `setInterval(() => {}, 10000);`,
      ].join("\n");

      const transport = new McpStdioTransport({
        serverName: "real-tree",
        command: process.execPath,
        args: ["-e", script],
        stdinCloseGraceMs: 50,
        sigtermGraceMs: 50,
      });

      let readyResolve: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      transport.onmessage = () => readyResolve?.();

      await transport.start();
      await ready;

      const grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      // Verify grandchild is alive before close
      expect(() => process.kill(grandchildPid, 0)).not.toThrow();

      await transport.close();

      // Wait briefly for kernel to reap SIGKILLed grandchild
      const deadline = Date.now() + 1_000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise((r) => setTimeout(r, 20));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    },
  );
});
