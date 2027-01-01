import type { ApprovalDecider, JsonValue, PrunedToolResult } from "@coding-agent/agent-core";
import type { Message, ToolResultBlock } from "@coding-agent/ai";
import { estimateMessage } from "./context-tokens.ts";
import { findCutPoint } from "./cut-point.ts";

// ADR 0013 §18.4 and §18.5. These are not settings.
const FAILED_MIN_CHARACTERS = 1_000;
const LONG_MIN_CHARACTERS = 4_000;
const LONG_HEAD_CHARACTERS = 1_500;
const LONG_TAIL_CHARACTERS = 500;
const LINE_CHARACTERS = 200;
const PRUNING_GOAL_PERCENT = 80;

// The Tool Results of `read_skill` hold the Skill instructions that the model follows.
const READ_SKILL_TOOL_NAME = "read_skill";

// The start of the content of a Tool Result that Agent Core writes for a denied Approval
// (`denialResult` in agent-core's agent-run.ts), for each one who can decide. A reason that the
// person typed or that a rule gives is never pruned (ADR 0013 §18.3). The Record makes a new
// ApprovalDecider fail the typecheck until it has a prefix here.
export const DENIED_APPROVAL_PREFIXES: Readonly<Record<ApprovalDecider, string>> = {
  user: "approval denied by user",
  policy: "approval denied by policy",
};

const isDeniedApproval = (content: string): boolean =>
  Object.values(DENIED_APPROVAL_PREFIXES).some((prefix) => content.startsWith(prefix));

/** The Pruning Goal (ADR 0013 §18.4): 80% of the Compaction Threshold, rounded down. */
export const pruningGoalOf = (threshold: number): number =>
  Math.floor((threshold * PRUNING_GOAL_PERCENT) / 100);

// Characters are Unicode code points, as the summary request counts them (ADR 0013 §9).
const characters = (text: string): string[] => Array.from(text);

const firstCharacters = (text: string, count: number): string =>
  characters(text).slice(0, count).join("");

/** The text that replaces a failed Tool Result (ADR 0013 §18.5). */
export function failedReplacement(content: string): string {
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== "");
  const header = `[This tool error was pruned to save context. It held ${characters(content).length} characters. Its first and last lines follow.]`;
  const first = lines[0];
  const last = lines.at(-1);
  if (first === undefined || last === undefined) return header;
  const shown = lines.length === 1 ? [first] : [first, last];
  return [header, ...shown.map((line) => firstCharacters(line, LINE_CHARACTERS))].join("\n");
}

/** The text that replaces a long successful Tool Result (ADR 0013 §18.5). */
export function longReplacement(content: string): string {
  const all = characters(content);
  const left = all.length - LONG_HEAD_CHARACTERS - LONG_TAIL_CHARACTERS;
  return (
    all.slice(0, LONG_HEAD_CHARACTERS).join("") +
    `\n[... ${left} characters of this tool output were pruned to save context. ...]\n` +
    all.slice(-LONG_TAIL_CHARACTERS).join("")
  );
}

type PruneClass = "failed" | "long";

interface Candidate {
  readonly index: number;
  readonly providerToolCallId: string;
  readonly kind: PruneClass;
}

/**
 * The Protected Start (ADR 0013 §18.3): the smaller of the Cut Point that a summary compaction
 * would choose and the index of the second-newest Assistant Message, or of the newest one when the
 * Transcript holds only one. Nothing from it on is pruned. With no Assistant Message, or no valid
 * Cut Point, it is 0, so nothing is pruned.
 */
export function protectedStartOf(
  transcript: readonly Message[],
  keptMessagesBudget: number,
): number {
  const assistants = transcript.flatMap(({ role }, index) => (role === "assistant" ? [index] : []));
  const byTurns = assistants.length >= 2 ? assistants.at(-2) : assistants.at(-1);
  const cutPoint = findCutPoint({ transcript, budget: keptMessagesBudget });
  if (byTurns === undefined || cutPoint === undefined) return 0;
  return Math.min(cutPoint, byTurns);
}

// The name of each Tool Call that a user message at `index` answers, read from the Assistant
// Message just before it, never from the result's text.
function toolNamesBefore(transcript: readonly Message[], index: number): Map<string, string> {
  const names = new Map<string, string>();
  for (let at = index - 1; at >= 0; at--) {
    const message = transcript[at];
    if (message?.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "tool_call") names.set(block.toolCallId, block.name);
    }
    break;
  }
  return names;
}

// Whether a content of this class is long enough to prune. The cheap UTF-16 length decides first,
// because it is never smaller than the count of code points.
function exceedsMinimum(content: string, kind: PruneClass): boolean {
  const minimum = kind === "failed" ? FAILED_MIN_CHARACTERS : LONG_MIN_CHARACTERS;
  return content.length > minimum && characters(content).length > minimum;
}

function classOf(block: ToolResultBlock): PruneClass | undefined {
  if (block.isError) {
    if (isDeniedApproval(block.content)) return undefined;
    return exceedsMinimum(block.content, "failed") ? "failed" : undefined;
  }
  return exceedsMinimum(block.content, "long") ? "long" : undefined;
}

// Failed candidates first, then long ones, each oldest first: a lower message index, then an
// earlier block in the message (ADR 0013 §18.4).
function candidatesOf(transcript: readonly Message[], protectedStart: number): Candidate[] {
  const failed: Candidate[] = [];
  const long: Candidate[] = [];
  for (let index = 0; index < protectedStart; index++) {
    const message = transcript[index];
    if (message?.role !== "user" || typeof message.content === "string") continue;
    const names = toolNamesBefore(transcript, index);
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      if (names.get(block.toolCallId) === READ_SKILL_TOOL_NAME) continue;
      const kind = classOf(block);
      if (kind === undefined) continue;
      (kind === "failed" ? failed : long).push({
        index,
        providerToolCallId: block.toolCallId,
        kind,
      });
    }
  }
  return [...failed, ...long];
}

export interface PrunePlanInput {
  readonly transcript: readonly Message[];
  // The Context Tokens before the prune, measured as ADR 0013 §3 says.
  readonly contextTokensBefore: number;
  readonly pruningGoal: number;
  // The budget that keptMessagesBudgetFor gives, for the Cut Point of the Protected Start.
  readonly keptMessagesBudget: number;
  // The Session's redaction. Each replacement is cut from the redacted content, so a cut never
  // leaves a fragment of a credential that the redactor cannot find (ADR 0013 §18.5).
  readonly redact: (text: string) => string;
}

export interface PrunePlan {
  readonly prunedToolResults: readonly PrunedToolResult[];
  readonly details: Readonly<Record<string, JsonValue>>;
}

/**
 * Plans a prune (ADR 0013 §18.4): it walks the candidates in order, subtracts the tokens each one
 * frees, and stops at the first one that brings Context Tokens to the Pruning Goal or below.
 * Undefined when the walk ends above the goal, so the port runs the summary compaction instead.
 */
export function planPrune({
  transcript,
  contextTokensBefore,
  pruningGoal,
  keptMessagesBudget,
  redact,
}: PrunePlanInput): PrunePlan | undefined {
  const protectedStart = protectedStartOf(transcript, keptMessagesBudget);
  const changed = new Map<number, Message>();
  const pruned: PrunedToolResult[] = [];
  let prunedFailed = 0;
  let prunedLong = 0;
  let tokens = contextTokensBefore;
  for (const { index, providerToolCallId, kind } of candidatesOf(transcript, protectedStart)) {
    const before = changed.get(index) ?? transcript[index];
    if (before?.role !== "user" || typeof before.content === "string") continue;
    const block = before.content.find(
      (candidate): candidate is ToolResultBlock =>
        candidate.type === "tool_result" && candidate.toolCallId === providerToolCallId,
    );
    if (block === undefined) continue;
    const redacted = redact(block.content);
    // Redaction can shorten a content below its class's minimum. A long one would then lose
    // characters that its head and tail share, and its marker would count a negative number.
    if (!exceedsMinimum(redacted, kind)) continue;
    const content = kind === "failed" ? failedReplacement(redacted) : longReplacement(redacted);
    // Redaction can shorten a content below its replacement. The prune would then free nothing.
    if (content.length >= block.content.length) continue;
    const after: Message = {
      ...before,
      content: before.content.map((candidate) =>
        candidate === block ? { ...block, content } : candidate,
      ),
    };
    changed.set(index, after);
    tokens -= estimateMessage(before) - estimateMessage(after);
    pruned.push({ index, providerToolCallId, content });
    if (kind === "failed") prunedFailed += 1;
    else prunedLong += 1;
    if (tokens <= pruningGoal) {
      return {
        prunedToolResults: pruned,
        details: {
          prunedFailed,
          prunedLong,
          contextTokensBefore,
          contextTokensAfter: tokens,
        },
      };
    }
  }
  return undefined;
}
