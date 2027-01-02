import { randomUUID } from "node:crypto";
import { BUILD_INFO } from "../build-info.ts";
import {
  type InitializeResult,
  type OptionalParamsAction,
  RPC_PROTOCOL_VERSION,
  type RpcAction,
  type RpcMcpServers,
  type RpcParams,
  type RpcResults,
  type RpcState,
  type RpcUpdate,
} from "../rpc/protocol.ts";
import type { SlashCommandEntry } from "../slash-commands.ts";
import { agentCommand, childEnvironment, type Environment } from "./agent-command.ts";
import { startAgentProcess } from "./agent-process.ts";
import { CodingAgentError, type SessionEnd } from "./coding-agent-error.ts";
import type { PromptResult } from "./prompt-result.ts";
import { createPrompts, type SubmitOptions } from "./prompts.ts";
import { createQuestions, type QuestionOptions } from "./questions.ts";

export interface StartSessionOptions extends QuestionOptions {
  /** Defaults to the working directory, or with `session` to the Repository Root of that Session. */
  readonly repoRoot?: string;
  readonly model?: string;
  /** The id of a saved Session, or the start of it. */
  readonly session?: string;
  /** Added to the environment of the program. `undefined` removes a variable. */
  readonly env?: Environment;
  /** The full path of a compiled `coding-agent`, needed where the program is compiled or bundled. */
  readonly executable?: string;
  /** Other flags of `coding-agent rpc`. */
  readonly args?: readonly string[];
  /** Sends the saved entries of a resumed Session to `onUpdate` before `startSession` returns. */
  readonly history?: boolean;
  /** MCP Servers passed to the Session with literal values (no `${VAR}` expansion). */
  readonly mcpServers?: RpcMcpServers;
  /** Stops the start. It does nothing once `startSession` has returned. */
  readonly signal?: AbortSignal;
  readonly onUpdate?: (update: RpcUpdate) => void;
  /** The text that the child writes to standard error. */
  readonly onStderr?: (text: string) => void;
}

type ParamsOf<A extends RpcAction> = A extends OptionalParamsAction
  ? [params?: RpcParams[A]]
  : [params: RpcParams[A]];

export interface Session extends AsyncDisposable {
  readonly id: string;
  readonly state: RpcState;
  readonly commands: readonly SlashCommandEntry[];
  /** Resolves however the child ends, and does not keep the program running. */
  readonly closed: Promise<SessionEnd>;
  /**
   * Sends `text` and returns once its run has succeeded, or once a Slash Command has handled it.
   * Everything else is thrown as a `CodingAgentError`, whose `result` has what there was.
   */
  prompt(text: string, options?: SubmitOptions): Promise<PromptResult>;
  /** Cancels whatever runs, empties the Prompt Queue, and returns once nothing runs. */
  cancel(): Promise<void>;
  request<A extends RpcAction>(method: A, ...params: ParamsOf<A>): Promise<RpcResults[A]>;
  /**
   * Ends the Session, and kills the child if that takes more than 10 s. A prompt that still waits
   * throws `cancelled`.
   */
  close(): Promise<void>;
}

const PARENT_ID = randomUUID();

const flag = (name: string, value: string | undefined): string[] =>
  value === undefined ? [] : [`--${name}=${value}`];

const startCancelled = ({ reason }: AbortSignal): CodingAgentError =>
  new CodingAgentError("cancelled", "The start of the Session was cancelled.", { cause: reason });

async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await work;
  if (signal.aborted) throw startCancelled(signal);
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(startCancelled(signal));
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function startSession(options: StartSessionOptions = {}): Promise<Session> {
  const {
    repoRoot,
    model,
    session,
    env,
    executable,
    args = [],
    history = false,
    mcpServers,
    signal,
  } = options;
  if (signal?.aborted) throw startCancelled(signal);

  let current: InitializeResult | undefined;
  let follow: ((update: RpcUpdate) => void) | undefined;
  const agent = await startAgentProcess({
    command: [
      ...agentCommand(executable),
      "rpc",
      ...flag("repo-root", repoRoot),
      ...flag("model", model),
      ...flag("session", session),
      ...args,
    ],
    fromExecutable: executable !== undefined,
    env: childEnvironment(process.env, env),
    onUpdate(update) {
      if (current !== undefined && update.type === "state") {
        current = { ...current, state: update.state };
      } else if (current !== undefined && update.type === "commands") {
        current = { ...current, commands: update.commands };
      }
      follow?.(update);
      options.onUpdate?.(update);
    },
    onStderr: options.onStderr,
  });

  let opened: InitializeResult;
  try {
    opened = await unlessAborted(
      agent.request("initialize", {
        protocolVersion: RPC_PROTOCOL_VERSION,
        client: { name: "coding-agent-sdk", version: BUILD_INFO.version },
        dialogs: options.onDialog !== undefined,
        history,
        parentId: PARENT_ID,
        ...(mcpServers === undefined ? {} : { mcpServers }),
      }),
      signal,
    );
  } catch (error) {
    await agent.close();
    throw error;
  }
  current = opened;
  const latest = () => current ?? opened;
  const prompts = createPrompts(agent, () => latest().state);
  const questions = createQuestions(agent, options, prompts.giveUp);
  follow = (update) => {
    prompts.take(update);
    if (update.type === "state") questions.take(update.state);
  };

  function request<A extends RpcAction>(method: A, ...[params]: ParamsOf<A>) {
    return method === "session.submit"
      ? (prompts.submit(params as RpcParams["session.submit"]) as Promise<RpcResults[A]>)
      : agent.request(method, params as RpcParams[A] | undefined);
  }

  return {
    id: opened.state.session.id,
    get state() {
      return latest().state;
    },
    get commands() {
      return latest().commands;
    },
    closed: agent.ended,
    prompt: prompts.prompt,
    cancel: prompts.cancel,
    request,
    close: prompts.close,
    [Symbol.asyncDispose]: prompts.close,
  };
}
