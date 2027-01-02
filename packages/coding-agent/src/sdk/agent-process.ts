import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { type EventEmitter, once } from "node:events";
import type { Readable } from "node:stream";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { MAX_LINE_BYTES } from "../rpc/lines.ts";
import type {
  RpcAgentMessage,
  RpcFailure,
  RpcId,
  RpcMethod,
  RpcParams,
  RpcResults,
  RpcSuccess,
  RpcUpdate,
} from "../rpc/protocol.ts";
import type { Environment } from "./agent-command.ts";
import {
  CodingAgentError,
  type CodingAgentErrorDetails,
  type SessionEnd,
} from "./coding-agent-error.ts";

export interface AgentProcessOptions {
  readonly command: readonly string[];
  readonly fromExecutable?: boolean | undefined;
  readonly env: Environment;
  readonly onUpdate: (update: RpcUpdate) => void;
  readonly onStderr?: ((text: string) => void) | undefined;
}

export interface AgentProcess {
  request<M extends RpcMethod>(method: M, params: RpcParams[M] | undefined): Promise<RpcResults[M]>;
  /** Keeps the program running until `call` has settled. */
  keepRunningFor<T>(call: Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly ended: Promise<SessionEnd>;
}

const KILL_AFTER_MS = 10_000;
const LAST_OUTPUT_MS = 1_000;
const KEPT_STDERR_LENGTH = 16 * 1024;
const LONGEST_INTERVAL_MS = 2 ** 31 - 1;

// What a handler of the program throws is the program's own unhandled error.
function callHandler<T>(handler: ((value: T) => void) | undefined, value: T): void {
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

export const endedError = (end: SessionEnd): CodingAgentError =>
  new CodingAgentError(
    "ended",
    end.exitCode === null
      ? "Coding Agent was killed."
      : `Coding Agent ended with exit code ${end.exitCode}.`,
    end,
  );

// The two versions of @types/node in this repository hide the events from the type of a child.
const eventsOf = (child: ChildProcessWithoutNullStreams) => child as unknown as EventEmitter;

async function spawnAgent({
  command,
  fromExecutable = false,
  env,
}: AgentProcessOptions): Promise<ChildProcessWithoutNullStreams> {
  const [file = "", ...args] = command;
  try {
    const child = spawn(file, args, {
      env: { ...env },
      stdio: "pipe",
      detached: true,
      windowsHide: true,
    });
    await once(eventsOf(child), "spawn");
    return child;
  } catch (cause) {
    const source = fromExecutable ? ", which the option `executable` sets" : "";
    throw new CodingAgentError(
      "invalid",
      `Coding Agent cannot be started from ${file}${source}: ${cause}`,
      { cause },
    );
  }
}

function readLines(output: Readable, take: (lines: readonly string[]) => void): void {
  let partial = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    const [end = "", ...rest] = chunk.split("\n");
    partial += end;
    const lines: string[] = [];
    for (const next of rest) {
      lines.push(partial);
      partial = next;
    }
    take(lines);
  });
}

function lineOf(request: object): string {
  let line: string;
  try {
    line = JSON.stringify(request);
  } catch (cause) {
    throw new CodingAgentError("invalid", `The request cannot be written as JSON: ${cause}`, {
      cause,
    });
  }
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
    const limit = `${MAX_LINE_BYTES / (1024 * 1024)} MiB`;
    throw new CodingAgentError("invalid", `A request can have at most ${limit}.`);
  }
  return line;
}

export async function startAgentProcess(options: AgentProcessOptions): Promise<AgentProcess> {
  const child = await spawnAgent(options);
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

  const lines: string[] = [];
  let resting = false;

  function settleCall(reply: RpcSuccess | RpcFailure): boolean {
    const call = reply.id === null ? undefined : calls.get(reply.id);
    if (reply.id === null || call === undefined) return false;
    calls.delete(reply.id);
    if ("error" in reply) call.reject(errorOf(reply));
    else call.resolve(reply.result);
    return true;
  }

  // What follows a reply waits for the next turn, so the caller has its answer before that.
  function takeLines(): void {
    while (!resting && lines.length > 0) {
      const message = messageIn(lines.shift() ?? "");
      if (message === undefined) continue;
      if ("method" in message) {
        if (message.method === "session.update") callHandler(options.onUpdate, message.params);
        continue;
      }
      if (!settleCall(message)) continue;
      resting = true;
      setImmediate(() => {
        resting = false;
        takeLines();
      });
    }
  }

  readLines(child.stdout, (read) => {
    lines.push(...read);
    takeLines();
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(-KEPT_STDERR_LENGTH);
    callHandler(options.onStderr, text);
  });

  // A write to a child that is gone fails here, and its end already rejects the call.
  child.stdin.on("error", () => undefined);

  const events = eventsOf(child);
  const outputClosed = new Promise<void>((resolve) => events.once("close", () => resolve()));
  async function readLastOutput(): Promise<void> {
    // A process that the child left behind can hold its output open.
    await Promise.race([outputClosed, sleep(LAST_OUTPUT_MS, undefined, { ref: false })]);
    child.stdout.destroy();
    child.stderr.destroy();
    while (lines.length > 0) await nextTurn();
  }

  events.once("exit", async (exitCode: number | null) => {
    await readLastOutput();
    const end = { exitCode, stderr };
    failure = endedError(end);
    for (const call of calls.values()) call.reject(failure);
    calls.clear();
    ended.resolve(end);
  });
  // A kill that fails comes here, and the child still ends with its own exit.
  events.on("error", () => undefined);

  async function request<M extends RpcMethod>(
    method: M,
    params: RpcParams[M] | undefined,
  ): Promise<RpcResults[M]> {
    if (failure !== undefined) throw failure;
    lastId += 1;
    const id = lastId;
    const line = lineOf({ jsonrpc: "2.0", id, method, params });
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
    keepRunningFor,
    ended: ended.promise,
    close() {
      closing ??= endChild();
      return keepRunningFor(closing);
    },
  };
}
