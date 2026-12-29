import { type ChildProcess, type SpawnOptions, spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { buildSafeStdioEnv } from "./env.ts";
import type { McpLogger } from "./logger.ts";

export const DEFAULT_STDIO_STDIN_CLOSE_GRACE_MS = 1_000;
export const DEFAULT_STDIO_SIGTERM_GRACE_MS = 1_000;
const POSIX_TREE_POLL_MS = 25;
const POSIX_SIGKILL_WAIT_MS = 500;
export const DEFAULT_STDIO_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export const DEFAULT_STDERR_MAX_LINE_BYTES = 64 * 1024;

export interface SpawnedStdioChild {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "spawn", listener: () => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type StdioSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedStdioChild;

export type StdioKillFn = (pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => void;

export type RunTaskkillFn = (taskkillExe: string, pid: number) => Promise<boolean>;

export interface McpStdioTransportOptions {
  readonly serverName: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly logger?: McpLogger;
  readonly onStderr?: (text: string) => void;
  readonly maxBufferBytes?: number;
  readonly maxStderrLineBytes?: number;
  readonly stdinCloseGraceMs?: number;
  readonly sigtermGraceMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly spawnProcess?: StdioSpawnFn;
  readonly killProcess?: StdioKillFn;
  readonly runTaskkill?: RunTaskkillFn;
  readonly registerExitHook?: boolean;
}

interface LivePidEntry {
  readonly platform: NodeJS.Platform;
  readonly taskkillPath: string;
}

const liveStdioPids = new Map<number, LivePidEntry>();
let exitHookRegistered = false;

export function taskkillExecutablePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const getEnvValue = (name: string): string | undefined =>
    Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const systemRoot =
    [getEnvValue("SYSTEMROOT"), getEnvValue("WINDIR")].find(
      (value) => value !== undefined && value !== "" && win32.isAbsolute(value),
    ) ?? "C:\\Windows";
  return win32.join(systemRoot, "System32", "taskkill.exe");
}

export function cleanupLiveStdioPidsSync(
  killFn: (pid: number, sig: "SIGKILL") => void = (pid, sig) => process.kill(pid, sig),
  taskkillSync: (exe: string, pid: number) => void = (exe, pid) => {
    spawnSync(exe, ["/T", "/F", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
  },
): void {
  for (const [pid, entry] of liveStdioPids) {
    if (entry.platform === "win32") {
      try {
        taskkillSync(entry.taskkillPath, pid);
      } catch {
        // Best-effort exit cleanup.
      }
    } else {
      try {
        killFn(-pid, "SIGKILL");
      } catch {
        try {
          killFn(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }
  }
  liveStdioPids.clear();
}

function ensureProcessExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    cleanupLiveStdioPidsSync();
  });
}

async function defaultRunTaskkill(taskkillExe: string, pid: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const killer = spawn(taskkillExe, ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      }) as unknown as SpawnedStdioChild;
      killer.on("error", () => resolve(false));
      killer.once("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function hasExited(child: SpawnedStdioChild): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: SpawnedStdioChild, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(hasExited(child));
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

export class McpStdioTransport implements Transport {
  private readonly _options: McpStdioTransportOptions;
  private readonly _platform: NodeJS.Platform;
  private readonly _baseEnv: Readonly<Record<string, string | undefined>>;
  private readonly _spawnProcess: StdioSpawnFn;
  private readonly _killProcess: StdioKillFn;
  private readonly _runTaskkill: RunTaskkillFn;
  private readonly _maxBufferBytes: number;
  private readonly _maxStderrLineBytes: number;
  private readonly _stdinCloseGraceMs: number;
  private readonly _sigtermGraceMs: number;
  private readonly _registerExitHook: boolean;

  private _child: SpawnedStdioChild | undefined;
  private _started = false;
  private _didSpawn = false;
  private _closing = false;
  private _closed = false;
  private _closePromise: Promise<void> | undefined;
  private _posixTreeEnd: Promise<void> | undefined;
  private _buffer: Buffer = Buffer.alloc(0);
  private _flushStderrFinal: (() => void) | undefined;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(options: McpStdioTransportOptions) {
    this._options = options;
    this._platform = options.platform ?? process.platform;
    this._baseEnv = options.baseEnv ?? process.env;
    this._spawnProcess =
      options.spawnProcess ??
      ((cmd, args, opts) =>
        spawn(cmd, args, opts) as unknown as ChildProcess as unknown as SpawnedStdioChild);
    this._killProcess = options.killProcess ?? ((pid, sig) => process.kill(pid, sig));
    this._runTaskkill = options.runTaskkill ?? defaultRunTaskkill;
    this._maxBufferBytes = options.maxBufferBytes ?? DEFAULT_STDIO_MAX_BUFFER_BYTES;
    this._maxStderrLineBytes = Math.max(
      1,
      options.maxStderrLineBytes ?? DEFAULT_STDERR_MAX_LINE_BYTES,
    );
    this._stdinCloseGraceMs = options.stdinCloseGraceMs ?? DEFAULT_STDIO_STDIN_CLOSE_GRACE_MS;
    this._sigtermGraceMs = options.sigtermGraceMs ?? DEFAULT_STDIO_SIGTERM_GRACE_MS;
    this._registerExitHook = options.registerExitHook ?? options.spawnProcess === undefined;
  }

  get pid(): number | null {
    return this._child?.pid ?? null;
  }

  // Exposed alongside `pid` so `@modelcontextprotocol/client` v2's `detectProbeTransportKind()`
  // recognizes this transport as `"stdio"` instead of `"http"`.
  get stderr(): Readable | null {
    return this._child?.stderr ?? null;
  }

  get didSpawn(): boolean {
    return this._didSpawn;
  }

  async start(): Promise<void> {
    if (this._started) {
      throw new Error("McpStdioTransport already started");
    }
    this._started = true;

    const env = buildSafeStdioEnv(this._options.env, this._baseEnv, this._platform);
    const isWindows = this._platform === "win32";
    const spawnOptions: SpawnOptions = {
      ...(this._options.cwd === undefined ? {} : { cwd: this._options.cwd }),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: !isWindows,
      ...(isWindows ? { windowsHide: true } : {}),
    };

    const child = this._spawnProcess(
      this._options.command,
      [...(this._options.args ?? [])],
      spawnOptions,
    );
    this._child = child;

    if (this._registerExitHook && child.pid !== undefined) {
      ensureProcessExitHook();
      liveStdioPids.set(child.pid, {
        platform: this._platform,
        taskkillPath: taskkillExecutablePath(this._baseEnv),
      });
    }

    // Drain stderr continuously with line buffering so pipe buffers never deadlock and secrets
    // split across chunks are reassembled before redaction.
    const stderrDecoder = new TextDecoder("utf-8");
    let stderrPending = "";
    const emitStderrLine = (line: string): void => {
      if (line.length === 0) return;
      this._options.logger?.logStderr(this._options.serverName, line);
      this._options.onStderr?.(line);
    };
    const flushStderrChunk = (text: string, final: boolean): void => {
      if (text.length > 0) {
        stderrPending += text.replace(/\r\n/g, "\n");
      }
      for (;;) {
        const newlineIdx = stderrPending.indexOf("\n");
        if (newlineIdx === -1) break;
        const line = stderrPending.slice(0, newlineIdx).replace(/\r$/, "");
        stderrPending = stderrPending.slice(newlineIdx + 1);
        emitStderrLine(line);
      }
      while (Buffer.byteLength(stderrPending, "utf8") > this._maxStderrLineBytes) {
        const cut = Math.max(1, Math.floor(this._maxStderrLineBytes / 4));
        emitStderrLine(stderrPending.slice(0, cut));
        stderrPending = stderrPending.slice(cut);
      }
      if (final && stderrPending.length > 0) {
        emitStderrLine(stderrPending.replace(/\r$/, ""));
        stderrPending = "";
      }
    };
    child.stderr?.on("data", (chunk: Buffer | Uint8Array) => {
      flushStderrChunk(stderrDecoder.decode(chunk, { stream: true }), false);
    });
    const flushFinal = (): void => {
      flushStderrChunk(stderrDecoder.decode(), true);
    };
    this._flushStderrFinal = flushFinal;
    child.stderr?.on("end", flushFinal);

    child.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
      this._handleStdoutChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.stdout?.on("error", (error: Error) => {
      this.onerror?.(error);
    });

    child.stdin?.on("error", (error: Error) => {
      if (!this._closing) {
        this.onerror?.(error);
      }
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onSpawnError = (error: Error): void => {
        if (!settled) {
          settled = true;
          this._unregisterLivePid();
          reject(error);
        } else {
          this.onerror?.(error);
        }
      };

      const onSpawn = (): void => {
        this._didSpawn = true;
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      child.on("error", onSpawnError);
      child.once("spawn", onSpawn);

      child.once("exit", () => {
        // A server that crashes can leave processes it started behind. The SDK drops a transport
        // once it reports its close, so nobody else would end them.
        if (this._platform === "win32") this._unregisterLivePid();
        else void this._endPosixTree(child);
        if (!settled) {
          settled = true;
          resolve();
        }
        this._emitClosed();
      });

      // Custom fake child implementations in tests may already have a pid without emitting "spawn".
      if (this._options.spawnProcess !== undefined && child.pid !== undefined) {
        this._didSpawn = true;
        settled = true;
        resolve();
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this._child;
    if (child === undefined || child.stdin === null || this._closing || this._closed) {
      throw new Error("McpStdioTransport is not connected");
    }
    const payload = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      const stdin = child.stdin;
      if (stdin === null) {
        reject(new Error("McpStdioTransport stdin is unavailable"));
        return;
      }
      if (stdin.write(payload, "utf8")) {
        resolve();
      } else {
        const onDrain = (): void => {
          stdin.off("error", onError);
          resolve();
        };
        const onError = (err: Error): void => {
          stdin.off("drain", onDrain);
          reject(err);
        };
        stdin.once("drain", onDrain);
        stdin.once("error", onError);
      }
    });
  }

  async close(): Promise<void> {
    if (this._closePromise !== undefined) {
      return this._closePromise;
    }
    this._closing = true;
    this._closePromise = this._performClose();
    return this._closePromise;
  }

  private async _performClose(): Promise<void> {
    const child = this._child;
    if (child === undefined) {
      this._emitClosed();
      return;
    }

    try {
      // Step 1: Close stdin and wait up to 1 s for graceful exit.
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
      if (this._platform === "win32") {
        if (await waitForExit(child, this._stdinCloseGraceMs)) return;
        const pid = child.pid;
        // Windows: taskkill /T /F /PID <pid>, fallback child.kill().
        let killed = false;
        if (pid !== undefined) {
          const exe = taskkillExecutablePath(this._baseEnv);
          killed = await this._runTaskkill(exe, pid);
        }
        if (!killed && !hasExited(child)) {
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        }
        await waitForExit(child, 500);
        return;
      }

      await this._endPosixTree(child);
    } finally {
      this._flushStderrFinal?.();
      this._flushStderrFinal = undefined;
      this._unregisterLivePid();
      this._buffer = Buffer.alloc(0);
      this._child = undefined;
      this._emitClosed();
    }
  }

  /**
   * Ends the server and every process left in its group. Each wait is for the whole group, because
   * a server that exits can leave processes it started behind. The group stays known to the exit
   * hook until then, for a host that exits first.
   */
  private _endPosixTree(child: SpawnedStdioChild): Promise<void> {
    this._posixTreeEnd ??= this._performPosixTreeEnd(child).finally(() => {
      if (child.pid !== undefined) liveStdioPids.delete(child.pid);
    });
    return this._posixTreeEnd;
  }

  private async _performPosixTreeEnd(child: SpawnedStdioChild): Promise<void> {
    if (await this._waitForPosixTreeExit(child, this._stdinCloseGraceMs)) return;

    // POSIX Step 2: SIGTERM to the entire process group (-pid), fallback child.kill("SIGTERM").
    this._signalPosixTree(child, "SIGTERM");
    if (await this._waitForPosixTreeExit(child, this._sigtermGraceMs)) return;

    // POSIX Step 3: SIGKILL to the entire process group (-pid), fallback child.kill("SIGKILL").
    this._signalPosixTree(child, "SIGKILL");
    await this._waitForPosixTreeExit(child, POSIX_SIGKILL_WAIT_MS);
  }

  /** Whether the server and every process left in its group ended within the timeout. */
  private async _waitForPosixTreeExit(
    child: SpawnedStdioChild,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    if (!(await waitForExit(child, timeoutMs))) return false;
    while (this._posixGroupAlive(child)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, POSIX_TREE_POLL_MS));
    }
    return true;
  }

  private _posixGroupAlive(child: SpawnedStdioChild): boolean {
    if (child.pid === undefined) return false;
    try {
      this._killProcess(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private _signalPosixTree(child: SpawnedStdioChild, signal: "SIGTERM" | "SIGKILL"): void {
    if (child.pid !== undefined) {
      try {
        this._killProcess(-child.pid, signal);
        return;
      } catch {
        // Group exited or child is not a process group leader; fall back to direct child handle.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }

  private _handleStdoutChunk(chunk: Buffer): void {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    if (this._buffer.length > this._maxBufferBytes) {
      const error = new Error(
        `MCP stdio message from "${this._options.serverName}" exceeded ${this._maxBufferBytes} bytes`,
      );
      this._buffer = Buffer.alloc(0);
      this.onerror?.(error);
      void this.close();
      return;
    }

    for (;;) {
      const newlineIndex = this._buffer.indexOf(0x0a);
      if (newlineIndex === -1) break;
      const lineBytes = this._buffer.subarray(0, newlineIndex);
      this._buffer = this._buffer.subarray(newlineIndex + 1);
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as JSONRPCMessage;
        this.onmessage?.(parsed);
      } catch (error) {
        this.onerror?.(
          error instanceof Error ? error : new Error(`Invalid JSON-RPC message: ${String(error)}`),
        );
      }
    }
  }

  private _unregisterLivePid(): void {
    const pid = this._child?.pid;
    if (pid !== undefined) {
      liveStdioPids.delete(pid);
    }
  }

  private _emitClosed(): void {
    if (this._closed) return;
    this._closed = true;
    this.onclose?.();
  }
}
