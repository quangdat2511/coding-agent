import { createInterface } from "node:readline";
import { BUILD_INFO } from "../build-info.ts";
import type { AttachClient } from "../interactive.ts";
import type { ActionId, ControllerActions, ControllerState } from "../session-controller.ts";
import type { SessionLogEntry } from "../session-log.ts";
import type { FoundGatedResource } from "../trust/project-trust.ts";

const METHODS = [
  "session.submit",
  "session.compact",
  "session.export",
  "compaction.cancel",
  "run.cancel",
  "run.resolveApproval",
  "dialog.resolve",
  "trust.decide",
  "model.list",
  "model.select",
  "thinking.set",
  "queue.sendNow",
  "queue.delete",
  "queue.dequeue",
  "extensions.reload",
] as const satisfies readonly ActionId[];

export type RpcMethod = (typeof METHODS)[number];

export type RpcState = Omit<ControllerState, "slashCommands"> & {
  readonly idle: boolean;
  readonly trust?: { readonly resources: readonly FoundGatedResource[] };
};

export type RpcCommand = ControllerState["slashCommands"][number];

export type RpcUpdate =
  | { readonly kind: "appended"; readonly entry: SessionLogEntry }
  | { readonly kind: "state"; readonly state: RpcState }
  | { readonly kind: "commands"; readonly commands: readonly RpcCommand[] };

export interface RpcInitializeResult {
  readonly protocolVersion: 1;
  readonly agent: { readonly version: string };
  readonly state: RpcState;
  readonly commands: readonly RpcCommand[];
}

export type RpcResult<M extends RpcMethod> = Extract<
  Awaited<ControllerActions[M]["reply"]>,
  { readonly ok: true }
>;

const isMethod = (method: string): method is RpcMethod =>
  (METHODS as readonly string[]).includes(method);

export const attachRpcClient: AttachClient = (controller, { projectTrust, end }) => {
  const write = (message: object): void => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const update = (params: RpcUpdate): void => write({ method: "session.update", params });

  const stateNow = (): RpcState => {
    const { slashCommands: _, ...state } = controller.state();
    const trust = projectTrust?.state();
    return {
      ...state,
      idle:
        state.run === undefined && state.compaction === undefined && state.queue.items.length === 0,
      ...(trust?.ask ? { trust: { resources: trust.resources } } : {}),
    };
  };

  let log: SessionLogEntry[] = [];
  let ready = false;
  let commands = controller.state().slashCommands;

  const publishState = (): void => {
    if (!ready) return;
    update({ kind: "state", state: stateNow() });
    const latest = controller.state().slashCommands;
    if (latest === commands) return;
    commands = latest;
    update({ kind: "commands", commands });
  };

  const unsubscribe = controller.subscribe((change) => {
    if (change.type === "opened") log = [...change.log];
    else if (change.type === "appended") {
      if (ready) update({ kind: "appended", entry: change.entry });
      else log.push(change.entry);
    }
    if (change.type !== "appended") publishState();
  });
  const unsubscribeTrust = projectTrust?.subscribe(publishState);

  const handle = async (id: string | number, method: string, params: unknown): Promise<void> => {
    if (method === "initialize") {
      const { history } = params as { history?: boolean };
      const shown = history ? log : log.filter((entry) => entry.type === "session_notice");
      if (history) for (const entry of shown) update({ kind: "appended", entry });
      commands = controller.state().slashCommands;
      write({
        id,
        result: {
          protocolVersion: 1,
          agent: { version: BUILD_INFO.version },
          state: stateNow(),
          commands,
        } satisfies RpcInitializeResult,
      });
      ready = true;
      if (!history) for (const entry of shown) update({ kind: "appended", entry });
      return;
    }
    if (!isMethod(method)) {
      write({ id, error: { code: -32601, message: `Unknown method ${method}` } });
      return;
    }
    const reply = await controller.act(method, params as never);
    if (reply.ok) {
      const { ok: _, ...result } = reply;
      write({ id, result });
    } else {
      const { reason } = reply;
      const message = "message" in reason ? reason.message : reason.code;
      write({ id, error: { code: 1, message, data: reason } });
    }
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const read = async (): Promise<void> => {
    for await (const line of lines) {
      if (line.trim() === "") continue;
      const { id, method, params } = JSON.parse(line) as {
        id: string | number;
        method: string;
        params?: unknown;
      };
      void handle(id, method, params ?? {}).catch((error: unknown) => {
        write({ id, error: { code: -32603, message: String(error) } });
      });
    }
    end("the client closed the connection");
  };
  void read();

  return {
    detach() {
      unsubscribe();
      unsubscribeTrust?.();
      lines.close();
    },
  };
};
