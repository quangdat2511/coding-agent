import { BUILD_INFO } from "../build-info.ts";
import type { ClosedSession, ComposedSession, SessionRefusal } from "../open-session.ts";
import type {
  ControllerState,
  ControllerUpdate,
  SessionController,
} from "../session-controller.ts";
import { readLines } from "./lines.ts";
import { createOutbox } from "./outbox.ts";
import {
  type InitializeParams,
  type InitializeResult,
  RPC_PROTOCOL_VERSION,
  type RpcFailure,
  type RpcId,
  type RpcMethod,
  type RpcRefusals,
  type RpcRequest,
  type RpcState,
  type RpcUpdate,
  STATE_KEYS_LEFT_OUT,
} from "./protocol.ts";
import { readRequest } from "./requests.ts";

export type RpcSession = Pick<ComposedSession, "ok" | "controller" | "close">;

type UpdatesOf = (update: ControllerUpdate) => readonly RpcUpdate[];

export interface ServeRpcOptions {
  readonly input: ReadableStream<Uint8Array>;
  readonly output: WritableStream<Uint8Array>;
  readonly open: (params: InitializeParams) => Promise<RpcSession | SessionRefusal>;
  readonly updatesOf?: UpdatesOf;
  readonly signal?: AbortSignal;
  readonly onEnding?: () => void;
}

export type RpcEnd =
  | { readonly outcome: "closed"; readonly closed: ClosedSession }
  | { readonly outcome: "never_opened" }
  | { readonly outcome: "refused"; readonly refusal?: SessionRefusal };

type ActionRequest = Exclude<RpcRequest, { readonly method: "initialize" }>;

const LEFT_OUT: ReadonlySet<string> = new Set(STATE_KEYS_LEFT_OUT);

const rpcStateOf = (state: ControllerState): RpcState =>
  Object.fromEntries(Object.entries(state).filter(([key]) => !LEFT_OUT.has(key))) as RpcState;

const NOT_INITIALIZED = "The Session is not open: send initialize first and wait for its reply.";
const ALREADY_INITIALIZED = "initialize was already sent; it opens the only Session.";

export async function serveRpc(options: ServeRpcOptions): Promise<RpcEnd> {
  const reader = options.input.getReader();
  const failed = Promise.withResolvers<never>();
  const refused = Promise.withResolvers<RpcEnd>();
  const stopped = Promise.withResolvers<void>();
  const outbox = createOutbox(options.output, failed.reject);
  const answering = new Set<Promise<void>>();
  let session: RpcSession | undefined;
  let opening: Promise<void> | undefined;
  let lastSubmit: Promise<void> = Promise.resolve();
  let ending = false;

  function startEnding(): void {
    if (ending) return;
    ending = true;
    options.onEnding?.();
  }

  const refuse = (id: RpcId, message: string, data: RpcRefusals[RpcMethod]) =>
    outbox.reply({ jsonrpc: "2.0", id, error: { code: 1, message, data } });

  // The controller publishes a run just before it names it in a reply, in the same event loop turn.
  function forwardUpdates(controller: SessionController, updatesOf: UpdatesOf): void {
    let lastRunId: string | undefined;
    controller.subscribe((update) => {
      const runId = update.type === "state" ? update.state.run?.id : undefined;
      if (runId !== undefined && runId !== lastRunId) {
        lastRunId = runId;
        outbox.holdUpdatesForOneTurn();
      }
      for (const forwarded of updatesOf(update)) outbox.update(forwarded);
    });
  }

  async function initialize(id: RpcId, params: InitializeParams): Promise<void> {
    if (params.protocolVersion !== RPC_PROTOCOL_VERSION) {
      refuse(id, `This agent speaks protocol version ${RPC_PROTOCOL_VERSION}.`, {
        code: "unsupported_version",
        supported: [RPC_PROTOCOL_VERSION],
      });
      refused.resolve({ outcome: "refused" });
      return;
    }
    const opened = await options.open(params);
    if (!opened.ok) {
      refuse(id, opened.message, { code: opened.code });
      refused.resolve({ outcome: "refused", refusal: opened });
      return;
    }
    session = opened;
    const { controller } = opened;
    if (options.updatesOf !== undefined) forwardUpdates(controller, options.updatesOf);
    void controller.quitRequested.then(stopped.resolve);
    const state = controller.state();
    const result: InitializeResult = {
      protocolVersion: RPC_PROTOCOL_VERSION,
      agent: { version: BUILD_INFO.version },
      state: rpcStateOf(state),
      commands: state.slashCommands,
    };
    outbox.reply({ jsonrpc: "2.0", id, result });
  }

  async function act(
    { controller }: RpcSession,
    { id, method, params = {} }: ActionRequest,
  ): Promise<void> {
    const reply = await controller.act(method, params);
    if (!reply.ok) {
      refuse(id, reply.message, reply.reason);
      return;
    }
    const { ok: _ok, ...result } = reply;
    outbox.reply({ jsonrpc: "2.0", id, result });
  }

  async function answer(request: RpcRequest | RpcFailure): Promise<void> {
    if ("error" in request) {
      outbox.reply(request);
      return;
    }
    if (request.method === "initialize") {
      if (opening !== undefined) {
        refuse(request.id, ALREADY_INITIALIZED, { code: "already_initialized" });
        return;
      }
      opening = initialize(request.id, request.params);
      return opening;
    }
    if (session === undefined) {
      refuse(request.id, NOT_INITIALIZED, { code: "not_initialized" });
      return;
    }
    const current = session;
    if (request.method !== "session.submit") return act(current, request);
    lastSubmit = lastSubmit.then(() => act(current, request));
    return lastSubmit;
  }

  async function readAll(): Promise<void> {
    for await (const line of readLines(reader)) {
      if (ending) return;
      const answered = answer(readRequest(line));
      answering.add(answered);
      answered.then(() => answering.delete(answered), failed.reject);
    }
  }

  async function untilEnd(): Promise<undefined> {
    await Promise.race([readAll(), stopped.promise]);
    startEnding();
    await opening;
  }

  async function close(): Promise<RpcEnd> {
    if (session === undefined) return { outcome: "never_opened" };
    const [closed] = await Promise.all([session.close(), ...answering]);
    return { outcome: "closed", closed };
  }

  async function serve(): Promise<RpcEnd> {
    const end = (await Promise.race([untilEnd(), refused.promise])) ?? (await close());
    startEnding();
    await outbox.flush();
    return end;
  }

  const stop = () => {
    const reason: unknown = options.signal?.reason;
    session?.controller.stop(typeof reason === "string" ? reason : undefined);
    stopped.resolve();
  };
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([serve(), failed.promise]);
  } catch (error) {
    startEnding();
    await opening?.catch(() => undefined);
    await session?.close();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", stop);
    reader.cancel().catch(() => undefined);
  }
}
