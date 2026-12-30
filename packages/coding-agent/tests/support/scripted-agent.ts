// A real Agent Run over a scripted model and a fake mutating tool, so the interactive path is
// tested against the Agent Run it will drive, with a pending Approval and nothing from a provider.
import {
  type AgentRun,
  type ApprovalPolicy,
  type ExecutableTool,
  type ModelPort,
  openAgentRun,
  type ProposedChange,
  type RepoPath,
  type RunCommand,
  type ToolRegistry,
  type TranscriptCompactor,
} from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  ModelStream,
  ModelStreamEvent,
  ToolCallBlock,
  Usage,
} from "@coding-agent/ai";
import { BashParams, type ToolAcquirer } from "@coding-agent/tools";
import type {
  AgentRunRequest,
  AgentRunsConfig,
  OpenAgentRun,
  PreparedAgentRuns,
} from "../../src/agent-run-factory.ts";
import { contextWindowFor } from "../../src/compaction/context-window.ts";
import { createManualCompaction } from "../../src/compaction/manual-compaction.ts";
import type { SessionModelConfig, SessionModelPort } from "../../src/model-port.ts";
import { transcriptWording } from "../../src/transcript-wording.ts";

const DEFAULT_USAGE: Usage = { inputTokens: 1, outputTokens: 1 };

const message = (
  usage: Usage,
  content: AssistantMessage["content"],
  reason: "tool_call" | "end_turn",
) =>
  ({
    role: "assistant",
    content,
    model: "scripted",
    finishReason: { reason, rawReason: reason },
    usage,
  }) satisfies AssistantMessage;

function turn(events: readonly ModelStreamEvent[], result: AssistantMessage): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    result: async () => result,
  };
}

function textTurn(usage: Usage, text: string): ModelStream {
  const result = message(usage, [{ type: "text", text }], "end_turn");
  return turn(
    [
      { type: "stream_start" },
      { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "turn_end", message: result },
    ],
    result,
  );
}

// Turn 1 asks to run each of `commands`, which needs an Approval each; turn 2 answers with
// `answer`.
function scriptedModel(
  answer: string,
  usage: Usage,
  identity: ModelPort["identity"] = { id: "scripted", name: "Scripted", provider: "scripted" },
  commands: readonly string[] = ["bun test"],
): ModelPort {
  const calls = commands.map(
    (command, index): ToolCallBlock => ({
      type: "tool_call",
      toolCallId: index === 0 ? "provider-call" : `provider-call-${index + 1}`,
      name: "bash",
      arguments: JSON.stringify({ command }),
    }),
  );
  const first = message(usage, calls, "tool_call");
  const turns = [
    turn(
      [
        { type: "stream_start" },
        ...calls.flatMap((block, index): ModelStreamEvent[] => [
          { type: "content_block_start", index, block },
          { type: "content_block_stop", index },
        ]),
        { type: "turn_end", message: first },
      ],
      first,
    ),
    textTurn(usage, answer),
  ];
  return {
    identity,
    capabilities: {
      parallelToolCallControl: true,
      cancellation: "client_abort_only",
      toolArgumentDelivery: "whole",
      usageTiming: "final",
      serverSideTools: false,
    },
    stream: () => {
      const next = turns.shift();
      if (!next) throw new Error("the scripted model has no more turns");
      return next;
    },
  };
}

type BashInput = Parameters<ExecutableTool<typeof BashParams>["prepare"]>[0];

const fakeBash: ExecutableTool<typeof BashParams> = {
  name: "bash",
  description: "Runs a command.",
  parameters: BashParams,
  mutation: "mutating",
  prepare: async (input) => ({
    ok: true,
    prepared: { input, paths: [], summary: `Run ${input.command}` },
  }),
  execute: async () => ({ isError: false, content: "1 pass" }),
};

export interface ScriptedAgentOptions {
  // What the second model turn says.
  readonly answer?: string;
  // The usage each scripted Model Turn reports.
  readonly usage?: Usage;
  // Records "events(<after>)" and "dispatch:<type>" (plus ":<reason>" of a cancel) in order.
  readonly calls?: string[];
  // The configuration the host prepared the Session's Agent Runs with.
  readonly configs?: AgentRunsConfig[];
  // The model the host gave the Session, each time it gave one.
  readonly models?: SessionModelConfig[];
  // What each opened Agent Run was asked to start from, in order.
  readonly requests?: AgentRunRequest[];
  // The acquirer the prepared Session hands out. Left out, rg and fd are already there.
  readonly acquirer?: ToolAcquirer;
  // What the model answers the naming request with. Left out, the request fails, so the first
  // line stays the Session name.
  readonly sessionName?: string;
  // Compacts each opened Agent Run's Transcript. Left out, no run compacts.
  readonly compactor?: TranscriptCompactor;
  // Put before every id the Agent Runs issue, so the runs of two agents never share one.
  readonly idPrefix?: string;
  // The text before and after that the fake `bash` proposes with its Approval.
  readonly change?: ProposedChange;
  // The commands that the first Model Turn asks to run, one Tool Call each. Left out, `bun test`.
  readonly commands?: readonly string[];
  // Turns the input that the fake `bash` prepares, as an Extension's tool can. Left out, the
  // validated input.
  readonly preparedInput?: (input: BashInput) => BashInput;
}

// The prepared Session's model, which only the naming request and the summary request of a Manual
// Compaction reach: each Agent Run opens over a scripted model of its own.
function namingModel(sessionName: string | undefined): SessionModelPort {
  return {
    ...scriptedModel("", DEFAULT_USAGE),
    stream: () => {
      if (sessionName !== undefined) return textTurn(DEFAULT_USAGE, sessionName);
      const error = { message: "no naming answer is scripted" };
      return turn([{ type: "error", error }], message(DEFAULT_USAGE, [], "end_turn"));
    },
  };
}

// Both binaries are cache hits, which carry no status, so nothing is added to the Session view.
const installedTools: ToolAcquirer = {
  acquire: async (name) => ({ ok: true, path: `/managed/${name}`, version: "99.0.0" }),
};

export const SCRIPTED_SYSTEM_PROMPT = "Test.";

// A fake Agent Run factory: `open` opens a real Agent Run over the scripted model, from the
// Transcript and the system prompt it is given, and `prepare` stands in for prepareAgentRuns.
export function scriptedAgent({
  answer = "All tests pass.",
  usage = DEFAULT_USAGE,
  calls,
  configs,
  models,
  requests,
  acquirer = installedTools,
  sessionName,
  compactor,
  idPrefix = "",
  change,
  commands,
  preparedInput,
}: ScriptedAgentOptions = {}) {
  let ids = 0;
  // The policy `prepare` was given; `open` alone runs under "ask", as the interactive path does.
  let approvalPolicy: ApprovalPolicy = "ask";
  const repoRoot = "/repo" as RepoPath;
  const bash: ExecutableTool<typeof BashParams> =
    change === undefined && preparedInput === undefined
      ? fakeBash
      : {
          ...fakeBash,
          prepare: async (input) => ({
            ok: true,
            prepared: {
              input: preparedInput === undefined ? input : preparedInput(input),
              paths: [],
              summary: `Run ${input.command}`,
              ...(change === undefined ? {} : { change }),
            },
          }),
        };
  const tools: ToolRegistry = {
    get: (name) => (name === "bash" ? (bash as ExecutableTool) : undefined),
    list: () => [bash as ExecutableTool],
  };
  const open = (
    request: AgentRunRequest,
    identity?: ModelPort["identity"],
  ): ReturnType<OpenAgentRun> => {
    requests?.push(request);
    const opened = openAgentRun({
      model: scriptedModel(answer, usage, identity, commands),
      systemPrompt: request.systemPrompt,
      ...(request.transcript === undefined ? {} : { transcript: request.transcript }),
      ...(request.steers === undefined ? {} : { steers: request.steers }),
      ...(compactor === undefined ? {} : { compactor }),
      tools,
      workspace: {
        repoRoot,
        resolveExisting: async () => ({ ok: true, path: repoRoot }),
        resolveForCreate: async () => ({ ok: true, path: repoRoot }),
      },
      approvalPolicy,
      verification: { verify: async () => ({ outcome: "succeeded", evidence: [] }) },
      limits: { ...request.limits, maxDurationMs: 60_000 },
      clock: {
        now: () => "2026-11-18T00:00:00.000Z",
        monotonicMs: () => 0,
        setTimer: (delayMs, callback) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      },
      ids: { next: (kind) => `${idPrefix}${kind}-${++ids}` },
      wording: transcriptWording,
    });
    if (!opened.ok) return opened;
    const { run } = opened;
    const observed: AgentRun = {
      dispatch: (command: RunCommand) => {
        const reason = command.type === "cancel" && command.reason ? `:${command.reason}` : "";
        calls?.push(`dispatch:${command.type}${reason}`);
        return run.dispatch(command);
      },
      snapshot: () => run.snapshot(),
      events: (after) => {
        calls?.push(`events(${after})`);
        return run.events(after);
      },
      result: () => run.result(),
    };
    return { ok: true, run: observed };
  };
  const prepare = async (config: AgentRunsConfig): Promise<PreparedAgentRuns> => {
    configs?.push(config);
    approvalPolicy = config.approvalPolicy;
    return {
      ok: true,
      systemPrompt: SCRIPTED_SYSTEM_PROMPT,
      toolNames: ["bash"],
      skippedInstructions: [],
      rebuildSystemPrompt: async () => ({
        ok: true,
        systemPrompt: SCRIPTED_SYSTEM_PROMPT,
        instructions: null,
        skipped: [],
      }),
      withModel: (model) => {
        models?.push(model);
        const sessionModel = namingModel(sessionName);
        const contextWindow = () => contextWindowFor(model.model, config.getSettings().compaction);
        const { provider, id, thinkingLevels } = model.model;
        return {
          selection: {
            model: { provider, id, ...(thinkingLevels === undefined ? {} : { reasoning: true }) },
            ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
          },
          open: (request) => {
            const opened = open(request, model.model);
            return opened.ok ? { ...opened, turnOutputCap: null } : opened;
          },
          model: sessionModel,
          contextWindow,
          compact: (request, signal) =>
            createManualCompaction({
              model: sessionModel,
              repoRoot,
              keptMessagesBudget: config.getSettings().compaction.keptMessagesBudget,
              contextWindow: contextWindow(),
              systemPromptAndToolsTokens: () => 0,
            })(request, signal),
        };
      },
      systemPromptAndToolsTokens: () => 0,
      acquirer,
    };
  };
  return { open, prepare };
}
