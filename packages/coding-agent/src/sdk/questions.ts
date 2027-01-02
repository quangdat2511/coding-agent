import type { PendingExtensionDialog } from "../extension-ui.ts";
import type { RpcParams, RpcState } from "../rpc/protocol.ts";
import type { OpenApproval } from "../session-controller.ts";
import type { AgentProcess } from "./agent-process.ts";
import { CodingAgentError } from "./coding-agent-error.ts";

type Resolution = RpcParams["run.resolveApproval"];

export type ApprovalAnswer =
  | Resolution["decision"]
  | {
      readonly decision: Resolution["decision"];
      /** Given to the model with a `deny`. */
      readonly reason?: string;
      /** `policy` when a rule of the program decided. Defaults to `user`. */
      readonly decidedBy?: Resolution["decidedBy"];
    };

/** A boolean for `confirm`, a string for the other kinds, and null for no answer. */
export type DialogAnswer = RpcParams["dialog.resolve"]["value"];

export interface QuestionContext {
  /** Aborts when the question closes without an answer, as at a cancel or a timeout. */
  readonly signal: AbortSignal;
}

export interface QuestionOptions {
  /** The names of the tools whose calls need no Approval. It is recorded as a rule. */
  readonly allow?: readonly string[];
  /** Answers the Approvals that `allow` does not. Without it they are denied. */
  readonly onApproval?: (
    approval: OpenApproval,
    context: QuestionContext,
  ) => ApprovalAnswer | Promise<ApprovalAnswer>;
  /** Answers Extension Dialogs. Without it each gets no answer at once. */
  readonly onDialog?: (
    dialog: PendingExtensionDialog,
    context: QuestionContext,
  ) => DialogAnswer | Promise<DialogAnswer>;
}

export interface Questions {
  take(state: RpcState): void;
}

type SendAnswer = () => Promise<void>;

interface Question {
  ask(signal: AbortSignal): Promise<SendAnswer>;
  sayNo(): Promise<unknown>;
}

interface OpenQuestion extends Question {
  readonly closed: AbortController;
  isAsked: boolean;
  isAnswered: boolean;
}

const wrongAnswer = (handler: string, message: string, cause?: unknown): CodingAgentError =>
  new CodingAgentError("invalid", `The answer of \`${handler}\` is wrong: ${message}`, { cause });

// Any other error means that the question closed, or the Session ended, before the answer arrived.
async function checkAnswer(
  handler: string,
  sent: Promise<unknown>,
  isWrong: (error: CodingAgentError) => boolean,
): Promise<void> {
  try {
    await sent;
  } catch (error) {
    if (!(error instanceof CodingAgentError)) throw error;
    if (isWrong(error)) throw wrongAnswer(handler, error.message, error);
  }
}

export function createQuestions(
  agent: AgentProcess,
  { allow = [], onApproval, onDialog }: QuestionOptions,
  onFailure: (error: unknown) => Promise<void>,
): Questions {
  const open = new Map<string, OpenQuestion>();
  let asking: OpenQuestion | undefined;
  let failuresUnderWay = 0;

  function ruleFor(toolName: string): ApprovalAnswer | undefined {
    if (allow.includes(toolName)) return { decision: "allow", decidedBy: "policy" };
    if (onApproval !== undefined) return undefined;
    const reason = `The program does not allow the tool "${toolName}": \`allow\` does not name it, and there is no \`onApproval\`.`;
    return { decision: "deny", decidedBy: "policy", reason };
  }

  function approvalQuestion(runId: string, approval: OpenApproval): Question {
    const { approvalId, toolName } = approval;
    const send = (answer: ApprovalAnswer) => {
      const isObject = typeof answer === "object" && answer !== null;
      const { decision, reason, decidedBy } = isObject ? answer : { decision: answer };
      const params = { runId, approvalId, decision, reason, decidedBy };
      return agent.request("run.resolveApproval", params);
    };
    return {
      async ask(signal) {
        const answer = ruleFor(toolName) ?? (await onApproval?.(approval, { signal }));
        return () =>
          checkAnswer(
            "onApproval",
            send(answer as ApprovalAnswer),
            ({ code }) => code === "invalid",
          );
      },
      sayNo: () => send({ decision: "deny", decidedBy: "policy" }),
    };
  }

  function dialogQuestion(dialog: PendingExtensionDialog): Question {
    const { dialogId } = dialog;
    const send = (value: DialogAnswer) => agent.request("dialog.resolve", { dialogId, value });
    return {
      async ask(signal) {
        const answer = (await onDialog?.(dialog, { signal })) as DialogAnswer;
        if (dialog.kind === "select" && typeof answer === "string") {
          const values = dialog.options.map(({ value }) => value);
          if (!values.includes(answer)) {
            throw wrongAnswer("onDialog", `"${answer}" is not one of ${values.join(", ")}.`);
          }
        }
        return () =>
          checkAnswer(
            "onDialog",
            send(answer),
            ({ code, reason }) => code === "invalid" || reason?.code === "failed",
          );
      },
      sayNo: () => send(null),
    };
  }

  function askedIn({ run, pendingDialogs = [] }: RpcState): Map<string, () => Question> {
    const asked = new Map<string, () => Question>();
    const approval = run?.approval;
    if (run !== undefined && approval !== undefined) {
      asked.set(`${run.id}/${approval.approvalId}`, () => approvalQuestion(run.id, approval));
    }
    if (onDialog === undefined) return asked;
    for (const dialog of pendingDialogs) asked.set(dialog.dialogId, () => dialogQuestion(dialog));
    return asked;
  }

  async function ask(question: OpenQuestion): Promise<void> {
    const { signal } = question.closed;
    question.isAsked = true;
    try {
      // `onUpdate` gets the state with the question first.
      await Promise.resolve();
      if (signal.aborted) return;
      const sendAnswer = await question.ask(signal);
      if (signal.aborted) return;
      question.isAnswered = true;
      await sendAnswer();
    } catch (error) {
      if (signal.aborted) return;
      question.isAnswered = true;
      void question.sayNo().catch(() => undefined);
      failuresUnderWay += 1;
      await onFailure(error);
      failuresUnderWay -= 1;
    } finally {
      if (asking === question) asking = undefined;
      askNext();
    }
  }

  function askNext(): void {
    // The cancel after a failure closes other questions too, and those are not asked.
    if (asking !== undefined || failuresUnderWay > 0) return;
    asking = [...open.values()].find(({ isAsked }) => !isAsked);
    if (asking !== undefined) void ask(asking);
  }

  function update(asked: ReadonlyMap<string, () => Question>): void {
    for (const [key, question] of open) {
      if (asked.has(key)) continue;
      open.delete(key);
      if (asking === question) asking = undefined;
      if (!question.isAnswered) question.closed.abort();
    }
    for (const [key, create] of asked) {
      if (open.has(key)) continue;
      const closed = new AbortController();
      open.set(key, { ...create(), closed, isAsked: false, isAnswered: false });
    }
    askNext();
  }

  void agent.ended.then(() => update(new Map()));

  return { take: (state) => update(askedIn(state)) };
}
