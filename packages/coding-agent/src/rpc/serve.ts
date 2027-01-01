import { BUILD_INFO } from "../build-info.ts";
import type { ClosedSession, ComposedSession, SessionRefusal } from "../open-session.ts";
import type { SessionController } from "../session-controller.ts";
import { readLines } from "./lines.ts";
import { createOutbox, MAX_UNSENT_BYTES } from "./outbox.ts";
import {
  type InitializeParams,
  type InitializeResult,
  RPC_PROTOCOL_VERSION,
  type RpcFailure,
  type RpcId,
  type RpcMethod,
  type RpcRefusals,
  type RpcRequest,
  type RpcUpdate,
} from "./protocol.ts";
import { readRequest } from "./requests.ts";
import { rpcStateOf, rpcUpdates } from "./updates.ts";

export type RpcSession = Pick<ComposedSession, "ok" | "controller" | "close">;

export interface ServeRpcOptions {
  readonly input: ReadableStream<Uint8Array>;
  readonly output: WritableStream<Uint8Array>;
  readonly open: (params: InitializeParams) => Promise<RpcSession | SessionRefusal>;
  readonly signal?: AbortSignal;
  readonly onEnding?: () => void;
  // A line for a person on standard error. Defaults to `process.stderr`.
  readonly warn?: (line: string) => void;
  // Seam for tests: the bytes of live messages that may wait for the reader (ADR 0025 §5.9).
  readonly maxUnsentBytes?: number;
}

export type RpcEnd =
  | { readonly outcome: "closed"; readonly closed: ClosedSession }
  | { readonly outcome: "never_opened" }
  | { readonly outcome: "refused"; readonly refusal?: SessionRefusal };

type ActionRequest = Exclude<RpcRequest, { readonly method: "initialize" }>;

const MiB = 1024 * 1024;

const overflowWarning = (limit: number) =>
  `coding-agent rpc: more than ${limit / MiB} MiB of output waits for the program to read it, so the Session closes as if standard input had ended.`;

const NOT_INITIALIZED = "The Session is not open: send initialize first and wait for its reply.";
const ALREADY_INITIALIZED = "initialize was already sent; it opens the only Session.";

export async function serveRpc(options: ServeRpcOptions): Promise<RpcEnd> {
  const reader = options.input.getReader();
  const failed = Promise.withResolvers<never>();
  const refused = Promise.withResolvers<RpcEnd>();
  const stopped = Promise.withResolvers<void>();
  const limit = options.maxUnsentBytes ?? MAX_UNSENT_BYTES;
  const warn = options.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const outbox = createOutbox(options.output, {
    onError: failed.reject,
    limit,
    // A reader that stopped ends the Session as the end of input does (ADR 0025 §5.9). The
    // ending starts now, so the limit of the process layer counts from the overflow.
    onOverflow() {
      warn(overflowWarning(limit));
      startEnding();
      stopped.resolve();
    },
  });
  const answering = new Set<Promise<void>>();
  // The open Session, to close at the end. Requests go to it only once `initialize` is answered.
  let session: RpcSession | undefined;
  let initialized = false;
  let opening: Promise<void> | undefined;
  let sessionOpened: Promise<RpcSession | SessionRefusal> | undefined;
  let lastSubmit: Promise<void> = Promise.resolve();
  let ending = false;

  function startEnding(): void {
    if (ending) return;
    ending = true;
    options.onEnding?.();
  }

  const refuse = (id: RpcId, message: string, data: RpcRefusals[RpcMethod]) =>
    outbox.reply({ jsonrpc: "2.0", id, error: { code: 1, message, data } });

  // Subscribing publishes the opening at once, so its history is returned before anything else.
  // The controller publishes a run just before it names it in a reply, in the same event loop turn.
  function forwardUpdates(
    controller: SessionController,
    params: InitializeParams,
  ): readonly RpcUpdate[] {
    const updatesOf = rpcUpdates({ history: params.history === true });
    const history: RpcUpdate[] = [];
    let lastRunId: string | undefined;
    controller.subscribe((update) => {
      const runId = update.type === "state" ? update.state.run?.id : undefined;
      if (runId !== undefined && runId !== lastRunId) {
        lastRunId = runId;
        outbox.holdUpdatesForOneTurn();
      }
      const forwarded = updatesOf(update);
      // Not `push(...)`: a long saved log has more entries than a call takes as arguments.
      for (const saved of forwarded.history) history.push(saved);
      for (const live of forwarded.live) outbox.update(live);
    });
    return history;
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
    const opens = options.open(params).then((opened) => {
      if (opened.ok) session = opened;
      return opened;
    });
    sessionOpened = opens;
    const opened = await opens;
    if (!opened.ok) {
      refuse(id, opened.message, { code: opened.code });
      refused.resolve({ outcome: "refused", refusal: opened });
      return;
    }
    const { controller } = opened;
    const history = forwardUpdates(controller, params);
    void controller.quitRequested.then(stopped.resolve);
    // The reply marks the end of the history (ADR 0025 §5.4).
    await outbox.sendHistory(history);
    const state = controller.state();
    const result: InitializeResult = {
      protocolVersion: RPC_PROTOCOL_VERSION,
      agent: { version: BUILD_INFO.version },
      state: rpcStateOf(state),
      commands: state.slashCommands,
    };
    outbox.reply({ jsonrpc: "2.0", id, result });
    initialized = true;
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
    if (!initialized || session === undefined) {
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
    // Only the opening, not the history: a program that stops reading the history and closes its
    // input still gets the Session closed (ADR 0025 §1). `close` waits for the reply to
    // `initialize` through `answering`.
    await sessionOpened;
  }

  async function close(): Promise<RpcEnd> {
    // An overflow can come while `initialize` still opens the Session, which must close too.
    await sessionOpened?.catch(() => undefined);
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
