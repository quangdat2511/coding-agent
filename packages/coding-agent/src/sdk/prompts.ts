import type { RpcLogEntry, RpcParams, RpcState, RpcUpdate } from "../rpc/protocol.ts";
import type { ClientAction, SubmitOutcome } from "../session-controller.ts";
import type { SessionLogEntry } from "../session-log.ts";
import { sessionUsageOf } from "../turn-cost.ts";
import { type AgentProcess, endedError } from "./agent-process.ts";
import {
  CodingAgentError,
  type CodingAgentErrorCode,
  type CodingAgentErrorDetails,
} from "./coding-agent-error.ts";
import type { PromptFailure, PromptOutcome, PromptResult } from "./prompt-result.ts";
import { createSequence } from "./sequence.ts";
import { createSessionWork, type Work } from "./session-work.ts";

type SubmitParams = RpcParams["session.submit"];

export interface SubmitOptions {
  /**
   * What to do with the text during a run. `followUp`, the default, starts it after that run has
   * succeeded, and `steer` gives it to that run.
   */
  readonly kind?: SubmitParams["kind"];
  /**
   * Cancels this prompt, which throws once its run or Extension Command has ended. The reason of
   * the signal is the `cause` of the error.
   */
  readonly signal?: AbortSignal;
}

export interface Prompts {
  prompt(text: string, options?: SubmitOptions): Promise<PromptResult>;
  submit(params: SubmitParams): Promise<SubmitOutcome>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  giveUp(error: unknown): Promise<void>;
  take(update: RpcUpdate): void;
}

interface Stop {
  readonly message: string;
  readonly cause?: unknown;
}

interface Reply {
  readonly startedId?: string | undefined;
  readonly commandId?: string | undefined;
  readonly clientAction?: ClientAction | undefined;
}

interface Prompt {
  readonly ended: PromiseWithResolvers<PromptResult>;
  readonly cancelledIds: Set<string>;
  routedBefore: readonly string[];
  isSent: boolean;
  isRemoving: boolean;
  isRemoved: boolean;
  reply: Reply | undefined;
  stop: Stop | undefined;
  tooLateToRemoveIn: RpcState | undefined;
}

const OUTCOME_OF: Readonly<Record<CodingAgentErrorCode, PromptOutcome>> = {
  refused: "refused",
  invalid: "refused",
  failed: "failed",
  ended: "failed",
  cancelled: "cancelled",
};

const CANCELLED = "The prompt was cancelled.";
const CLOSED = "The Session was closed.";
const TAKEN_OUT = "The prompt was taken out of the Prompt Queue.";
const NOT_ANSWERED = "The prompt was cancelled, because the program failed to answer a question.";
const NOT_STARTED =
  "The prompt did not start, because the run before it did not succeed or its own start was refused.";

const notStarted = () => new CodingAgentError("refused", NOT_STARTED);
const isActive = ({ active }: Work): boolean => active;
const ignore = () => undefined;

async function unlessRefused(call: Promise<unknown>): Promise<boolean> {
  try {
    await call;
    return true;
  } catch (error) {
    if (error instanceof CodingAgentError && error.code === "refused") return false;
    throw error;
  }
}

function replyOf(outcome: SubmitOutcome, newCompactionId: string | undefined): Reply {
  if ("runId" in outcome) return { startedId: outcome.runId };
  if ("itemId" in outcome) return { startedId: outcome.itemId };
  const { commandId, clientAction } = outcome;
  return { startedId: newCompactionId, commandId, clientAction };
}

const usageOf = (requests: readonly RpcLogEntry[]) =>
  sessionUsageOf(requests as readonly SessionLogEntry[]) ?? {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };

function resultOf(
  outcome: PromptOutcome,
  work: readonly Work[],
  requests: readonly RpcLogEntry[],
  rest: Pick<PromptResult, "error" | "clientAction">,
): PromptResult {
  return {
    outcome,
    text: work.findLast(({ kind }) => kind === "run")?.text ?? "",
    deniedCalls: work.flatMap(({ deniedCalls }) => deniedCalls),
    usage: usageOf([...requests, ...work.flatMap((each) => each.requests)]),
    ...rest,
  };
}

export function createPrompts(agent: AgentProcess, state: () => RpcState): Prompts {
  const work = createSessionWork();
  const live = new Set<Prompt>();
  const sequence = createSequence();
  let nextState = Promise.withResolvers<void>();

  const isQuiet = (): boolean => state().idle && !work.all().some(isActive);

  function startedIdsOf({ reply }: Prompt): readonly string[] {
    if (reply?.commandId !== undefined) return work.command(reply.commandId).startedIds;
    return reply?.startedId === undefined ? [] : [reply.startedId];
  }

  const workOf = (prompt: Prompt): readonly Work[] => work.startedAs(startedIdsOf(prompt));

  function queuedIdsOf(prompt: Prompt): readonly string[] {
    const startedIds = startedIdsOf(prompt);
    return state().queue.items.flatMap(({ id }) => (startedIds.includes(id) ? [id] : []));
  }

  // The agent ends the routing of a prompt before it refuses that prompt.
  function takeRoutingCallsOf(prompt: Prompt, code: CodingAgentErrorCode): readonly RpcLogEntry[] {
    const routedNow = code === "ended" ? undefined : state().routing?.submissionId;
    return work
      .routedWithoutRun()
      .filter((id) => id !== routedNow && !prompt.routedBefore.includes(id))
      .flatMap(work.takeRoutingCalls);
  }

  // A prompt that was stopped throws `cancelled`, whatever came of it.
  function fail(
    prompt: Prompt,
    code: CodingAgentErrorCode,
    message: string,
    details: CodingAgentErrorDetails & { readonly error?: PromptFailure } = {},
  ): void {
    live.delete(prompt);
    const own = workOf(prompt);
    const routing = prompt.isSent && own.length === 0 ? takeRoutingCallsOf(prompt, code) : [];
    const { stop } = prompt;
    if (stop !== undefined) {
      const error = { code: "cancelled", message: stop.message };
      const result = resultOf("cancelled", own, routing, { error });
      prompt.ended.reject(
        new CodingAgentError("cancelled", stop.message, { cause: stop.cause, result }),
      );
      return;
    }
    const { cause, reason, exitCode, stderr } = details;
    const error = details.error ?? { code: reason?.code ?? code, message };
    const result = resultOf(OUTCOME_OF[code], own, routing, { error });
    prompt.ended.reject(
      new CodingAgentError(code, message, { cause, reason, exitCode, stderr, result }),
    );
  }

  async function removeQueued(prompt: Prompt, itemIds: readonly string[]): Promise<void> {
    prompt.isRemoving = true;
    const removals = itemIds.map((itemId) =>
      unlessRefused(agent.request("queue.delete", { itemId })),
    );
    const areRemoved = await Promise.all(removals).then(
      (removed) => removed.every(Boolean),
      () => false,
    );
    prompt.isRemoving = false;
    if (areRemoved) prompt.isRemoved = true;
    else prompt.tooLateToRemoveIn = state();
    if (live.has(prompt)) advance(prompt);
  }

  function cancelWork(prompt: Prompt, { id, kind }: Work): void {
    const isShared = [...live].some(
      (other) => other.stop === undefined && workOf(other).some((each) => each.id === id),
    );
    if (isShared) {
      fail(prompt, "cancelled", CANCELLED);
    } else if (!prompt.cancelledIds.has(id)) {
      prompt.cancelledIds.add(id);
      const cancelled =
        kind === "run"
          ? agent.request("run.cancel", { runId: id })
          : agent.request("compaction.cancel", { compactionId: id });
      cancelled.catch(ignore);
    }
  }

  function cancelCommand(prompt: Prompt, commandId: string): void {
    if (prompt.cancelledIds.has(commandId)) return;
    prompt.cancelledIds.add(commandId);
    agent.request("run.cancel", { commandId }).catch(ignore);
  }

  function advance(prompt: Prompt): void {
    const { reply, stop } = prompt;
    if (reply === undefined || prompt.isRemoving) return;
    const isCommandRunning =
      reply.commandId !== undefined && work.command(reply.commandId).isRunning;
    if (stop !== undefined && isCommandRunning) cancelCommand(prompt, reply.commandId);

    const own = workOf(prompt);
    const active = own.find(isActive);
    if (active !== undefined) {
      if (stop !== undefined) cancelWork(prompt, active);
      return;
    }
    const queuedIds = queuedIdsOf(prompt);
    if (queuedIds.length > 0) {
      const willNotStart = stop !== undefined || state().queue.waiting !== undefined;
      if (willNotStart && prompt.tooLateToRemoveIn !== state())
        void removeQueued(prompt, queuedIds);
      return;
    }
    if (isCommandRunning) return;
    // A Follow-up has left the Prompt Queue a moment before its run is there.
    const isMissing = startedIdsOf(prompt).some((id) => work.startedAs([id]).length === 0);
    if (isMissing && !prompt.isRemoved) {
      if (!state().idle) return;
      if (own.every(({ end }) => end?.outcome === "succeeded")) {
        fail(prompt, "cancelled", TAKEN_OUT);
        return;
      }
    }
    conclude(prompt, reply, own);
  }

  function conclude(
    prompt: Prompt,
    { commandId, clientAction }: Reply,
    own: readonly Work[],
  ): void {
    const command = commandId === undefined ? undefined : work.command(commandId);
    const run = own.findLast(({ kind }) => kind === "run");
    const last = run ?? own.at(-1);
    if (last !== undefined && last.end?.outcome !== "succeeded") sequence.refuseWaiting();

    if (prompt.stop !== undefined || command?.isCancelled || last?.end?.outcome === "cancelled") {
      fail(prompt, "cancelled", CANCELLED);
    } else if (last !== undefined && last.end === undefined) {
      fail(prompt, "failed", "Coding Agent lost track of the run.");
    } else if (last?.end?.outcome === "failed") {
      fail(prompt, "failed", last.end.error.message, { error: last.end.error });
    } else if (prompt.isRemoved) {
      fail(prompt, "refused", NOT_STARTED);
    } else if (run === undefined && command?.failure !== undefined) {
      fail(prompt, "failed", command.failure);
    } else {
      live.delete(prompt);
      const outcome = run === undefined ? "handled" : "succeeded";
      const rest = clientAction === undefined ? {} : { clientAction };
      prompt.ended.resolve(resultOf(outcome, own, [], rest));
    }
  }

  const advanceAll = (): void => {
    for (const prompt of [...live]) advance(prompt);
  };

  async function submitNow(params: SubmitParams): Promise<SubmitOutcome> {
    const outcome = await agent.request("session.submit", params);
    if ("runId" in outcome) work.expectRun(outcome.runId);
    return outcome;
  }

  async function send(prompt: Prompt, params: SubmitParams): Promise<void> {
    const sendNow = async (): Promise<void> => {
      if (!live.has(prompt)) return;
      prompt.isSent = true;
      prompt.routedBefore = work.routedWithoutRun();
      const compactionBefore = state().compaction?.id;
      const outcome = await submitNow(params);
      const compactionId = state().compaction?.id;
      prompt.reply = replyOf(outcome, compactionId === compactionBefore ? undefined : compactionId);
      if (live.has(prompt)) advance(prompt);
    };
    try {
      await sequence.runUnlessRefused(sendNow, notStarted);
    } catch (error) {
      const { code, message } = error as CodingAgentError;
      if (live.has(prompt)) fail(prompt, code, message, error as CodingAgentError);
    }
  }

  // A prompt behind the run under way is not stopped with it. It is then refused, as nothing ran.
  function isBehindARun(prompt: Prompt): boolean {
    if (prompt.reply === undefined) return work.all().some(isActive);
    return prompt.reply.commandId === undefined && queuedIdsOf(prompt).length > 0;
  }

  const cancelEverything = () => unlessRefused(agent.request("run.cancel", {}));

  function stopRunning(stop: Stop): readonly Prompt[] {
    sequence.refuseWaiting();
    const running = [...live].filter((prompt) => prompt.isSent && !isBehindARun(prompt));
    for (const prompt of running) prompt.stop ??= stop;
    return running;
  }

  function stopOne(prompt: Prompt, stop: Stop): void {
    prompt.stop = stop;
    const isAlone =
      !work.all().some(isActive) && [...live].every((other) => other === prompt || !other.isSent);
    if (!prompt.isSent) fail(prompt, "cancelled", CANCELLED);
    else if (prompt.reply !== undefined) advance(prompt);
    // Its start can take long, and there is no id to name before the reply.
    else if (isAlone) cancelEverything().catch(ignore);
  }

  const lost = agent.ended.then((end) => {
    const error = endedError(end);
    for (const prompt of [...live]) fail(prompt, "ended", error.message, end);
    throw error;
  });
  lost.catch(ignore);

  return {
    async prompt(text, { kind = "followUp", signal } = {}) {
      const prompt: Prompt = {
        ended: Promise.withResolvers(),
        cancelledIds: new Set(),
        routedBefore: [],
        isSent: false,
        isRemoving: false,
        isRemoved: false,
        reply: undefined,
        stop: undefined,
        tooLateToRemoveIn: undefined,
      };
      const abort = () => stopOne(prompt, { message: CANCELLED, cause: signal?.reason });
      live.add(prompt);
      if (signal?.aborted) abort();
      else void send(prompt, { text, kind });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        return await agent.keepRunningFor(prompt.ended.promise);
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },

    submit: (params) => sequence.run(() => submitNow(params)),

    async cancel() {
      const earlier = [...live].map(({ ended }) => ended.promise);
      stopRunning({ message: CANCELLED });
      const cancelled = cancelEverything();
      advanceAll();
      const quiet = sequence.run(async () => {
        await cancelled;
        // What `request` sent just before may have started since.
        if (!isQuiet()) await cancelEverything();
        await Promise.allSettled(earlier);
        while (!isQuiet()) await Promise.race([nextState.promise, lost]);
        if (state().queue.items.length > 0) {
          await unlessRefused(agent.request("queue.dequeue", undefined));
        }
      });
      await agent.keepRunningFor(Promise.all([cancelled, quiet]));
    },

    async close() {
      for (const prompt of live) prompt.stop ??= { message: CLOSED };
      await agent.close();
    },

    async giveUp(cause) {
      const stopped = stopRunning({ message: NOT_ANSWERED, cause });
      if (stopped.length === 0) void Promise.reject(cause);
      await cancelEverything().catch(ignore);
    },

    take(update) {
      if (update.type === "appended") work.takeEntry(update.entry);
      if (update.type !== "state") return;
      work.takeState(update.state);
      advanceAll();
      nextState.resolve();
      nextState = Promise.withResolvers();
      if (live.size === 0 && isQuiet()) work.forgetEnded();
    },
  };
}
