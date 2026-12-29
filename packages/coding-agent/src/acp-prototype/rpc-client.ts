import type { ControllerActions } from "../session-controller.ts";
import type { RpcInitializeResult, RpcMethod, RpcResult, RpcUpdate } from "./rpc-child.ts";

export class RpcRefusal extends Error {
  constructor(
    readonly reason: { readonly code: string; readonly [key: string]: unknown },
    message: string,
  ) {
    super(message);
  }
}

export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

export class ChildEnded extends Error {
  constructor(readonly exit: ChildExit) {
    super(exit.stderr.trim() || `the Session process ended with exit code ${exit.code}`);
  }
}

export interface RpcChild {
  readonly pid: number;
  readonly exited: Promise<ChildExit>;
  initialize(params: { readonly history: boolean }): Promise<RpcInitializeResult>;
  act<M extends RpcMethod>(method: M, params: ControllerActions[M]["args"]): Promise<RpcResult<M>>;
  close(): Promise<ChildExit>;
}

interface Waiting {
  readonly resolve: (value: never) => void;
  readonly reject: (error: Error) => void;
}

export function startRpcChild(options: {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly onUpdate: (update: RpcUpdate) => void;
  readonly log: (direction: "to" | "from" | "stderr" | "exit", value: unknown) => void;
}): RpcChild {
  const { command, cwd, env, onUpdate, log } = options;
  const child = Bun.spawn([...command], {
    cwd,
    env: { ...env },
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map<number, Waiting>();
  let nextId = 1;
  let stderr = "";
  let ended: ChildExit | undefined;

  const receive = (line: string): void => {
    const message = JSON.parse(line) as {
      id?: number;
      result?: never;
      error?: { code: number; message: string; data?: { code: string } };
      params?: RpcUpdate;
    };
    log("from", message);
    if (message.id === undefined) {
      if (message.params) onUpdate(message.params);
      return;
    }
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error === undefined) pending?.resolve(message.result as never);
    else {
      const { data, message: text } = message.error;
      pending?.reject(new RpcRefusal(data ?? { code: "internal" }, text));
    }
  };

  const readOutput = async (): Promise<void> => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of child.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line !== "") receive(line);
    }
  };
  const readErrors = async (): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      const text = decoder.decode(chunk, { stream: true });
      stderr = (stderr + text).slice(-8_192);
      log("stderr", text);
    }
  };

  const exited = Promise.all([child.exited, readOutput(), readErrors()]).then(() => {
    ended = { code: child.exitCode, signal: child.signalCode, stderr };
    log("exit", { code: ended.code, signal: ended.signal });
    for (const { reject } of waiting.values()) reject(new ChildEnded(ended));
    waiting.clear();
    return ended;
  });

  const request = <T>(method: string, params: unknown): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (ended !== undefined) {
        reject(new ChildEnded(ended));
        return;
      }
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      const message = { jsonrpc: "2.0", id, method, params };
      log("to", message);
      child.stdin.write(`${JSON.stringify(message)}\n`);
      child.stdin.flush();
    });

  return {
    pid: child.pid,
    exited,
    initialize: (params) =>
      request("initialize", {
        protocolVersion: 1,
        client: { name: "coding-agent-acp", version: "prototype" },
        dialogs: true,
        ...params,
      }),
    act: (method, params) => request(method, params),
    async close() {
      child.stdin.end();
      const kill = setTimeout(() => {
        try {
          process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
        } catch {}
      }, 10_000);
      const exit = await exited;
      clearTimeout(kill);
      return exit;
    },
  };
}
