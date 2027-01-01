import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { setTimeout as sleep, setImmediate as turn } from "node:timers/promises";
import { MAX_LINE_BYTES } from "../rpc/lines.ts";
import type {
  RpcAgentMessage,
  RpcFailure,
  RpcId,
  RpcMethod,
  RpcParams,
  RpcResults,
  RpcUpdate,
} from "../rpc/protocol.ts";
import type { Environment } from "./agent-command.ts";
import { CodingAgentError, type CodingAgentErrorDetails } from "./coding-agent-error.ts";

export interface SessionEnd {
  /** Null when a signal killed the child. */
  readonly exitCode: number | null;
  /** The last lines of its standard error. */
  readonly stderr: string;
}

export interface AgentProcessOptions {
  readonly command: readonly string[];
  readonly env: Environment;
  readonly onUpdate: (update: RpcUpdate) => void;
  readonly onStderr?: ((text: string) => void) | undefined;
}

export interface AgentProcess {
  request<M extends RpcMethod>(method: M, params: RpcParams[M] | undefined): Promise<RpcResults[M]>;
  close(): Promise<void>;
  readonly ended: Promise<SessionEnd>;
}

const KILL_AFTER_MS = 10_000;
const LAST_OUTPUT_MS = 1_000;
const KEPT_STDERR_LENGTH = 16 * 1024;
const LONGEST_INTERVAL_MS = 2 ** 31 - 1;

// What a handler of the program throws is the program's own unhandled error.
function tell<T>(handler: ((value: T) => void) | undefined, value: T): void {
  try {
    handler?.(value);
  } catch (error) {
    void Promise.reject(error);
  }
}

function messageIn(line: string): RpcAgentMessage | undefined {
  try {
    const message = JSON.parse(line) as RpcAgentMessage | null;
    return message?.jsonrpc === "2.0" ? message : undefined;
  } catch {
    return undefined;
  }
}

const errorOf = ({ error }: RpcFailure): CodingAgentError =>
  error.code === 1
    ? new CodingAgentError("refused", error.message, {
        reason: error.data as CodingAgentErrorDetails["reason"],
      })
    : new CodingAgentError("invalid", error.message);

const endedError = (end: SessionEnd): CodingAgentError =>
  new CodingAgentError(
    "ended",
    end.exitCode === null
      ? "Coding Agent was killed."
      : `Coding Agent ended with exit code ${end.exitCode}.`,
    end,
  );

/**
 * One `coding-agent rpc` child. The program stays alive for it only while a call is pending, so one
 * that forgets to close can still exit, which closes the child's standard input.
 */
export function startAgentProcess(options: AgentProcessOptions): AgentProcess {
  const [file = "", ...args] = options.command;
  const child = spawn(file, args, {
    env: { ...options.env },
    stdio: "pipe",
    detached: true,
    windowsHide: true,
  });
  // Once, and never `ref()` again: switching it around each call hangs on Bun.
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    (pipe as { unref?: () => void }).unref?.();
  }

  const calls = new Map<RpcId, PromiseWithResolvers<unknown>>();
  const ended = Promise.withResolvers<SessionEnd>();
  let failure: CodingAgentError | undefined;
  let closing: Promise<void> | undefined;
  let lastId = 0;

  let waiting = 0;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  async function keepRunningFor<T>(call: Promise<T>): Promise<T> {
    waiting += 1;
    keepAlive ??= setInterval(() => undefined, LONGEST_INTERVAL_MS);
    try {
      return await call;
    } finally {
      waiting -= 1;
      if (waiting === 0) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
    }
  }

  function finish(error: CodingAgentError, end: SessionEnd): void {
    failure ??= error;
    for (const call of calls.values()) call.reject(failure);
    calls.clear();
    ended.resolve(end);
  }

  const lines: string[] = [];
  let partial = "";
  let resting = false;

  function takesReply(line: string): boolean {
    const message = messageIn(line);
    if (message === undefined) return false;
    if ("method" in message) {
      if (message.method === "session.update") tell(options.onUpdate, message.params);
      return false;
    }
    if (message.id === null) return false;
    const call = calls.get(message.id);
    if (call === undefined) return false;
    calls.delete(message.id);
    if ("error" in message) call.reject(errorOf(message));
    else call.resolve(message.result);
    return true;
  }

  // What follows a reply waits for the next turn, so the caller has its answer before that.
  function takeLines(): void {
    while (!resting && lines.length > 0) {
      if (!takesReply(lines.shift() ?? "")) continue;
      resting = true;
      setImmediate(() => {
        resting = false;
        takeLines();
      });
    }
  }

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const [end = "", ...rest] = chunk.split("\n");
    partial += end;
    for (const next of rest) {
      lines.push(partial);
      partial = next;
    }
    takeLines();
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(-KEPT_STDERR_LENGTH);
    tell(options.onStderr, text);
  });

  // A write to a child that is gone fails here, and its end already rejects the call.
  child.stdin.on("error", () => undefined);

  // The two versions of @types/node in this repository hide these events from the type of `child`.
  const events = child as unknown as EventEmitter;
  const outputClosed = new Promise<void>((resolve) => events.once("close", () => resolve()));
  async function readLastOutput(): Promise<void> {
    // A process that the child left behind can hold its output open.
    await Promise.race([outputClosed, sleep(LAST_OUTPUT_MS, undefined, { ref: false })]);
    child.stdout.destroy();
    child.stderr.destroy();
    while (lines.length > 0) await turn();
  }

  events.once("exit", async (exitCode: number | null) => {
    await readLastOutput();
    const end = { exitCode, stderr };
    finish(endedError(end), end);
  });
  events.on("error", (cause: Error) => {
    if (child.pid !== undefined) return;
    const message = `Coding Agent cannot be started, check the option \`executable\`: ${cause.message}`;
    finish(new CodingAgentError("invalid", message, { cause }), { exitCode: null, stderr });
  });

  async function request<M extends RpcMethod>(
    method: M,
    params: RpcParams[M] | undefined,
  ): Promise<RpcResults[M]> {
    lastId += 1;
    const id = lastId;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      const limit = `${MAX_LINE_BYTES / (1024 * 1024)} MiB`;
      throw new CodingAgentError("invalid", `A request can have at most ${limit}.`);
    }
    if (failure !== undefined) throw failure;
    const call = Promise.withResolvers<unknown>();
    calls.set(id, call);
    if (closing === undefined) child.stdin.write(`${line}\n`);
    return (await keepRunningFor(call.promise)) as RpcResults[M];
  }

  async function endChild(): Promise<void> {
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    await ended.promise;
    clearTimeout(kill);
  }

  return {
    request,
    ended: ended.promise,
    close() {
      closing ??= endChild();
      return keepRunningFor(closing);
    },
  };
}
