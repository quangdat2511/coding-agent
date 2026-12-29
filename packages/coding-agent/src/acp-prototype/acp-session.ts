import {
  type AgentContext,
  type AvailableCommand,
  type ClientCapabilities,
  type ContentBlock,
  type ElicitationSchema,
  methods,
  type PermissionOption,
  type PromptResponse,
  RequestError,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { AgentResult } from "@coding-agent/agent-core";
import type { ThinkingLevel } from "@coding-agent/ai";
import type { PendingExtensionDialog } from "../extension-ui.ts";
import type { SessionLogEntry } from "../session-log.ts";
import type { SessionModelList } from "../session-model-list.ts";
import type { ProjectTrustChoice } from "../trust/project-trust.ts";
import type { RpcCommand, RpcState, RpcUpdate } from "./rpc-child.ts";
import { ChildEnded, type RpcChild, RpcRefusal } from "./rpc-client.ts";
import {
  appendedPart,
  diffOf,
  fenced,
  kindOf,
  locationsOf,
  parseArguments,
  textContent,
  titleOf,
} from "./tool-view.ts";

type Look = "a" | "b";

const THINK_OPEN = "<<think>>";
const THINK_CLOSE = "<</think>>";
const NO_MODEL = "none";
const NEEDS_OUR_SCREEN = new Set([
  "new",
  "resume",
  "model",
  "thinking",
  "settings",
  "login",
  "logout",
  "trust",
  "hotkeys",
  "help",
  "quit",
]);

const REFUSALS: Readonly<Record<string, string>> = {
  nothing_to_compact: "There is nothing to compact in this Session yet.",
  compacting: "The Session is being compacted. Send this again when it is done.",
  reloading: "Coding Agent is reloading. Send this again when it is done.",
  run_active: "This cannot run while a Coding Task is under way.",
  nothing_to_export: "There is nothing to export in this Session yet.",
  not_saved: "This Session is not saved, so it cannot be exported.",
};

interface Turn {
  readonly settle: (stopReason: StopReason) => void;
  readonly fail: (error: Error) => void;
  runId?: string;
  itemId?: string;
  cancelled: boolean;
  readonly open: AbortController;
}

interface ShownTool {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly title: string;
  readonly terminalId?: string;
  output: string;
  content: ToolCallContent[];
}

export interface AcpSession {
  readonly id: string;
  readonly configOptions: SessionConfigOption[];
  receive(update: RpcUpdate): void;
  opened(): void;
  prompt(blocks: readonly ContentBlock[]): Promise<PromptResponse>;
  cancel(): void;
  setOption(id: string, value: unknown): Promise<SessionConfigOption[]>;
  close(): Promise<void>;
}

const summaryOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as { text?: string }[]).map(({ text }) => text ?? "").join("\n");

export const detailed = (details: string): RequestError => RequestError.internalError({ details });

function promptText(blocks: readonly ContentBlock[], root: string): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text;
        case "resource_link": {
          const path = block.uri.startsWith("file://")
            ? decodeURIComponent(new URL(block.uri).pathname)
            : undefined;
          if (path === undefined) return block.uri;
          return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
        }
        case "resource":
          return "text" in block.resource
            ? `\n${block.resource.uri}\n${fenced(block.resource.text)}\n`
            : block.resource.uri;
        default:
          return `[${block.type} is not supported]`;
      }
    })
    .join("");
}

export function createAcpSession(options: {
  readonly client: AgentContext;
  readonly capabilities: ClientCapabilities;
  readonly state: RpcState;
  readonly commands: readonly RpcCommand[];
  readonly models: SessionModelList;
  readonly child: RpcChild;
  readonly restart: (onUpdate: (update: RpcUpdate) => void) => Promise<RpcChild>;
}): AcpSession {
  const { client, capabilities } = options;
  const sessionId = options.state.session.id;
  const root = options.state.session.root;
  let child = options.child;
  let state = options.state;
  let commands = options.commands;
  let models = options.models;
  let look: Look = "a";
  let live = false;
  let closing = false;
  let ended: ChildEnded | undefined;
  let nextId = 1;
  let shownUsage = "";
  let shownTitle = "";
  let shownOptions = "";
  const turns: Turn[] = [];
  const settledRuns = new Map<string, AgentResult>();
  const tools = new Map<string, ShownTool>();
  const streamed = new Map<string, string>();
  const dialogs = new Map<string, AbortController>();
  const approvals = new Map<string, AbortController>();

  const send = (update: SessionUpdate): void => {
    void client.notify(methods.client.session.update, { sessionId, update }).catch(() => undefined);
  };
  const say = (text: string, messageId = `coding-agent-${nextId++}`): void =>
    send({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  const think = (text: string, messageId: string): void =>
    send({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text } });

  const configOptions = (): SessionConfigOption[] => {
    const { model, thinkingLevel, thinkingLevels } = state.session;
    const current = model === undefined ? NO_MODEL : `${model.provider}/${model.id}`;
    const usable = models.models.filter((entry) => entry.available || entry.current);
    return [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: current,
        options: [
          ...(model === undefined ? [{ value: NO_MODEL, name: "No model selected" }] : []),
          ...usable.map((entry) => ({
            value: `${entry.provider}/${entry.id}`,
            name: entry.name,
            description: entry.provider,
          })),
        ],
      },
      ...(thinkingLevels === undefined || thinkingLevels.length === 0
        ? []
        : [
            {
              type: "select" as const,
              id: "thinking",
              name: "Thinking Level",
              category: "thought_level",
              currentValue: thinkingLevel ?? "default",
              options: [
                { value: "default", name: "Default" },
                ...thinkingLevels.map((level) => ({ value: level, name: level })),
              ],
            },
          ]),
      {
        type: "select",
        id: "look",
        name: "Look",
        description: "Prototype only: switches between two ways to show the same Session",
        currentValue: look,
        options: [
          { value: "a", name: "Look A", description: "Uses everything the editor offers" },
          { value: "b", name: "Look B", description: "Plain text and permission cards" },
        ],
      },
    ];
  };

  const publishOptions = (): void => {
    const latest = configOptions();
    const key = JSON.stringify(latest);
    if (key === shownOptions) return;
    shownOptions = key;
    if (live) send({ sessionUpdate: "config_option_update", configOptions: latest });
  };

  const publishCommands = (): void => {
    const listed: AvailableCommand[] = commands
      .filter(({ name, source }) => source.kind !== "builtin" || !NEEDS_OUR_SCREEN.has(name))
      .map(({ name, description, argumentHint }) => ({
        name,
        description,
        ...(argumentHint === undefined ? {} : { input: { hint: argumentHint } }),
      }));
    listed.push({
      name: "look-crash-agent",
      description: "Prototype: kills the whole ACP process, as a crash would",
    });
    send({ sessionUpdate: "available_commands_update", availableCommands: listed });
  };

  const publishState = (): void => {
    const { name, context, usage } = state.session;
    if (name !== "" && name !== shownTitle) {
      shownTitle = name;
      send({ sessionUpdate: "session_info_update", title: name });
    }
    if (context?.window !== undefined) {
      const cost = usage?.costUsd;
      const update = {
        used: context.tokens,
        size: context.window,
        ...(cost === undefined ? {} : { cost: { amount: cost, currency: "USD" } }),
      };
      const key = JSON.stringify(update);
      if (key !== shownUsage) {
        shownUsage = key;
        send({ sessionUpdate: "usage_update", ...update });
      }
    }
    publishOptions();
  };

  const notice = (text: string, tone?: string): void => {
    if (look === "a" && capabilities.session?.notices != null) {
      const severity = tone === "error" ? "error" : tone === "warning" ? "warning" : "info";
      const [title = text, ...rest] = text.split("\n");
      const description = rest.join("\n").trim();
      send({
        sessionUpdate: "notice",
        severity,
        title,
        ...(description === "" ? {} : { description }),
      });
      return;
    }
    say(`\n\n> ${text.replaceAll("\n", "\n> ")}\n\n`);
  };

  const failureText = (result: AgentResult): string | undefined =>
    result.outcome === "failed" ? result.failure.message : undefined;

  const finish = (turn: Turn, result: AgentResult): unknown => {
    turns.splice(turns.indexOf(turn), 1);
    turn.open.abort();
    if (result.outcome === "cancelled") return turn.settle("cancelled");
    if (result.outcome === "succeeded") return turn.settle("end_turn");
    const { failure } = result;
    if (look === "b") {
      say(`\n\n**The Coding Task failed.** ${failure.message}\n`);
      return turn.settle("end_turn");
    }
    if (failure.code === "LIMIT_EXCEEDED" && failure.details?.kind === "maxModelTurns") {
      return turn.settle("max_turn_requests");
    }
    turn.fail(detailed(failure.message));
  };

  const matchQueuedTurns = (): void => {
    const queued = new Set(state.queue.items.map(({ id }) => id));
    for (const turn of turns) {
      if (turn.itemId === undefined || turn.runId !== undefined) continue;
      if (!queued.has(turn.itemId)) {
        if (state.run !== undefined) turn.runId = state.run.id;
      } else if (state.queue.waiting !== undefined && !turn.cancelled) {
        void child.act("queue.sendNow", { itemId: turn.itemId }).catch(() => undefined);
      }
    }
  };

  const text = (messageId: string, delta: string): unknown => {
    const before = streamed.get(messageId) ?? "";
    const after = before + delta;
    streamed.set(messageId, after);
    if (!after.startsWith(THINK_OPEN.slice(0, after.length))) {
      if (!after.startsWith(THINK_OPEN)) return say(delta, messageId);
    }
    if (after.length <= THINK_OPEN.length) return;
    const close = after.indexOf(THINK_CLOSE);
    if (close === -1) {
      const from = Math.max(before.length, THINK_OPEN.length);
      if (look === "a") think(after.slice(from).replace(/<.*$/s, ""), messageId);
      return;
    }
    const answer = after.slice(Math.max(before.length, close + THINK_CLOSE.length));
    if (answer !== "") say(answer, messageId);
  };

  const showTool = (id: string, name: string, raw: string): void => {
    const input = parseArguments(raw);
    const title = titleOf(name, input, root);
    const withTerminal =
      name === "bash" && look === "a" && capabilities._meta?.terminal_output === true;
    const terminalId = withTerminal ? `terminal-${id}` : undefined;
    const content: ToolCallContent[] =
      terminalId === undefined
        ? diffOf(name, input, root, live && look === "a" ? "whole-file" : "snippets")
        : [{ type: "terminal", terminalId }];
    tools.set(id, {
      name,
      input,
      title,
      output: "",
      content,
      ...(terminalId === undefined ? {} : { terminalId }),
    });
    send({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title,
      name,
      kind: kindOf(name),
      status: "pending",
      rawInput: input,
      locations: locationsOf(name, input, root),
      content,
      ...(terminalId === undefined
        ? {}
        : { _meta: { terminal_info: { terminal_id: terminalId, cwd: root } } }),
    });
  };

  const askApproval = async (runId: string, approvalId: string, toolCallId: string) => {
    const tool = tools.get(toolCallId);
    if (tool === undefined) return;
    const content =
      tool.terminalId === undefined
        ? diffOf(tool.name, tool.input, root, look === "a" ? "whole-file" : "snippets")
        : tool.content;
    tool.content = content;
    const open = new AbortController();
    approvals.set(approvalId, open);
    const answer = await client
      .request(
        methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: {
            toolCallId,
            title: tool.title,
            kind: kindOf(tool.name),
            status: "pending",
            content,
            rawInput: tool.input,
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { cancellationSignal: open.signal },
      )
      .catch(() => undefined);
    if (!approvals.delete(approvalId)) return;
    const allowed = answer?.outcome.outcome === "selected" && answer.outcome.optionId === "allow";
    if (answer?.outcome.outcome !== "selected" && turns[0]?.cancelled) return;
    await child
      .act("run.resolveApproval", { runId, approvalId, decision: allowed ? "allow" : "deny" })
      .catch(() => undefined);
  };

  const progress = (toolCallId: string, output: string): void => {
    const tool = tools.get(toolCallId);
    if (tool === undefined) return;
    if (tool.terminalId === undefined) {
      tool.output = output;
      send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        content: [textContent(fenced(output))],
      });
      return;
    }
    const data = appendedPart(tool.output, output);
    tool.output = output;
    send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      _meta: { terminal_output: { terminal_id: tool.terminalId, data } },
    });
  };

  const completeTool = (
    toolCallId: string,
    outcome: string,
    result: { readonly content: string; readonly isError: boolean },
  ): void => {
    const tool = tools.get(toolCallId);
    const status = outcome === "succeeded" ? "completed" : "failed";
    if (tool === undefined) return;
    const ran = outcome === "succeeded" || outcome === "failed";
    if (tool.terminalId !== undefined && ran) {
      const status_ = /\n?\[([^\]\n]*)\]\s*$/.exec(result.content);
      const exit = /exit code: (\d+)/.exec(status_?.[1] ?? "");
      const output = result.content.slice(0, status_?.index);
      const note = exit === null && status_ !== null ? `\n[${status_[1]}]` : "";
      send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        _meta: {
          terminal_output: {
            terminal_id: tool.terminalId,
            data: `\u001b[2J\u001b[3J\u001b[H${output}${note}`,
          },
        },
      });
      send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
        rawOutput: result.content,
        _meta: {
          terminal_exit: {
            terminal_id: tool.terminalId,
            exit_code: exit === null ? null : Number(exit[1]),
            signal: null,
          },
        },
      });
      return;
    }
    const isDiff = tool.content.some(({ type }) => type === "diff");
    const shown = textContent(fenced(result.content));
    const content =
      isDiff && outcome === "succeeded"
        ? undefined
        : isDiff
          ? [...tool.content, textContent(result.content)]
          : [shown];
    send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      rawOutput: result.content,
      ...(content === undefined ? {} : { content }),
    });
  };

  const compaction = (id: string, status: string, summary?: string, error?: string): void => {
    if (look === "a" && capabilities.session?.compaction != null) {
      send({
        sessionUpdate: "compaction_update",
        compactionId: id,
        status,
        ...(summary === undefined ? {} : { summary: [{ type: "text", text: summary }] }),
        ...(error === undefined ? {} : { error }),
      });
      return;
    }
    if (status === "in_progress") say("\n\n*Compacting the Session...*\n\n");
    else if (status === "completed") say("\n\n*The Session was compacted.*\n\n");
    else say(`\n\n*Compaction ${status}.* ${error ?? ""}\n\n`);
  };

  const append = (entry: SessionLogEntry): unknown => {
    switch (entry.type) {
      case "session_notice":
        return notice(entry.text, entry.tone);
      case "run_started":
        if (live) return;
        return send({
          sessionUpdate: "user_message_chunk",
          messageId: `user-${entry.runId}`,
          content: { type: "text", text: entry.data.task.objective },
        });
      case "reasoning":
        return think(entry.text, entry.assistantMessageId);
      case "assistant_content_delta": {
        const { messageId, kind, delta } = entry.data;
        return kind === "reasoning" ? think(delta, messageId) : text(messageId, delta);
      }
      case "assistant_message_completed": {
        const { messageId, message } = entry.data;
        const wasStreamed = streamed.has(messageId);
        for (const block of message?.content ?? []) {
          if (block.type === "reasoning" && block.text !== "" && look === "b") {
            think(block.text, messageId);
          }
          if (block.type === "text" && !wasStreamed) {
            say(block.text.replace(/^<<think>>.*?<<\/think>>/s, ""), messageId);
          }
        }
        return;
      }
      case "tool_call_queued": {
        const { id, name, arguments: raw } = entry.data.toolCall;
        return showTool(id, name, raw);
      }
      case "approval_requested":
        if (live) {
          const { approvalId, toolCallId } = entry.data;
          void askApproval(entry.runId, approvalId, toolCallId);
        }
        return;
      case "approval_resolved": {
        const open = approvals.get(entry.data.approvalId);
        approvals.delete(entry.data.approvalId);
        return open?.abort();
      }
      case "tool_execution_started":
        return send({
          sessionUpdate: "tool_call_update",
          toolCallId: entry.data.toolCallId,
          status: "in_progress",
        });
      case "tool_execution_progress":
        return progress(entry.data.toolCallId, entry.data.update.output);
      case "tool_call_completed": {
        const { toolCallId, outcome, result } = entry.data;
        return completeTool(toolCallId, outcome, result);
      }
      case "compaction_started":
        return compaction(entry.data.compactionId, "in_progress");
      case "compaction_completed":
      case "compaction": {
        const data = entry.type === "compaction" ? entry : entry.data;
        return data.outcome === "completed"
          ? compaction(data.compactionId, "completed", summaryOf(data.summary.content))
          : compaction(data.compactionId, data.outcome, undefined, undefined);
      }
      case "extension_message":
        return say(`\n\n${entry.content}\n\n`);
      case "interrupted":
        return say("\n\n> Coding Agent stopped unexpectedly here. Its work may be incomplete.\n\n");
      case "run_settled": {
        const { result } = entry.data;
        settledRuns.set(entry.runId, result);
        if (!live) {
          const failure = failureText(result);
          if (failure !== undefined) say(`\n\n**The Coding Task failed.** ${failure}\n`);
          return;
        }
        const turn = turns.find(({ runId }) => runId === entry.runId);
        if (turn !== undefined) finish(turn, result);
        return;
      }
    }
  };

  const formOf = (dialog: PendingExtensionDialog): ElicitationSchema => {
    const answer = (property: object): ElicitationSchema => ({
      type: "object",
      properties: { answer: { title: dialog.title, ...property } as never },
      required: ["answer"],
    });
    switch (dialog.kind) {
      case "select":
        return answer({
          type: "string",
          oneOf: dialog.options.map((option) => ({
            const: option.value,
            title: option.label ?? option.value,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        });
      case "confirm":
        return { type: "object", properties: {} };
      case "input":
        return answer({
          type: "string",
          ...(dialog.placeholder === undefined ? {} : { description: dialog.placeholder }),
        });
      case "editor":
        return answer({ type: "string", default: dialog.prefill ?? "" });
    }
  };

  const askWithForm = async (dialog: PendingExtensionDialog, signal: AbortSignal) => {
    const message =
      dialog.kind === "confirm" && dialog.message !== undefined
        ? `${dialog.title}\n\n${dialog.message}`
        : dialog.title;
    const answer = await client.request(
      methods.client.elicitation.create,
      { mode: "form", sessionId, message, requestedSchema: formOf(dialog) },
      { cancellationSignal: signal },
    );
    if (dialog.kind === "confirm") return answer.action === "accept";
    if (answer.action !== "accept") return null;
    const content = (answer as { content?: Record<string, unknown> | null }).content;
    return typeof content?.answer === "string" ? content.answer : null;
  };

  const askWithCard = async (
    id: string,
    title: string,
    body: string,
    choices: PermissionOption[],
    signal: AbortSignal,
  ): Promise<string | null> => {
    const toolCallId = `${id}-${nextId++}`;
    const content = body === "" ? [] : [textContent(body)];
    send({
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind: "other",
      status: "pending",
      content,
    });
    const answer = await client
      .request(
        methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: { toolCallId, title, kind: "other", status: "pending", content },
          options: choices,
        },
        { cancellationSignal: signal },
      )
      .catch(() => undefined);
    const chosen = answer?.outcome.outcome === "selected" ? answer.outcome.optionId : null;
    const name = choices.find(({ optionId }) => optionId === chosen)?.name;
    send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      ...(name === undefined ? {} : { title: `${title} ${name}` }),
    });
    return chosen;
  };

  const askDialog = async (dialog: PendingExtensionDialog): Promise<void> => {
    const { dialogId, kind, title } = dialog;
    const open = new AbortController();
    dialogs.set(dialogId, open);
    let value: string | boolean | null = null;
    if (look === "a" && capabilities.elicitation?.form != null) {
      value = await askWithForm(dialog, open.signal).catch(() => null);
    } else if (kind === "select") {
      value = await askWithCard(
        dialogId,
        title,
        "",
        dialog.options.map((option) => ({
          optionId: option.value,
          name: option.label ?? option.value,
          kind: "allow_once" as const,
        })),
        open.signal,
      );
    } else if (kind === "confirm") {
      const choices: PermissionOption[] = [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ];
      const chosen = await askWithCard(dialogId, title, dialog.message ?? "", choices, open.signal);
      value = chosen === "yes";
    } else {
      notice(`"${title}" needs text, which this editor cannot ask for. It got no answer.`);
    }
    if (dialogs.has(dialogId)) {
      await child.act("dialog.resolve", { dialogId, value }).catch(() => undefined);
    }
  };

  const syncDialogs = (): void => {
    const pending = state.pendingDialogs ?? [];
    const ids = new Set(pending.map(({ dialogId }) => dialogId));
    for (const [id, open] of dialogs) {
      if (ids.has(id)) continue;
      dialogs.delete(id);
      open.abort();
    }
    for (const dialog of pending) if (!dialogs.has(dialog.dialogId)) void askDialog(dialog);
  };

  const askTrust = async (turn: Turn): Promise<void> => {
    if (state.trust === undefined) return;
    const found = state.trust.resources
      .map(({ label, paths }) => `- **${label}**: ${paths.map((path) => `\`${path}\``).join(", ")}`)
      .join("\n");
    const chosen = await askWithCard(
      "trust",
      "Trust this repository?",
      `Coding Agent found files here that can change what it does or run code:\n\n${found}`,
      [
        { optionId: "trust", name: "Trust", kind: "allow_always" },
        { optionId: "trust_session", name: "Trust for now", kind: "allow_once" },
        { optionId: "distrust", name: "Do not trust", kind: "reject_always" },
        { optionId: "later", name: "Ask later", kind: "reject_once" },
      ],
      turn.open.signal,
    );
    if (turn.cancelled) return;
    const choice = (chosen ?? "later") as ProjectTrustChoice;
    await child.act("trust.decide", { choice }).catch((error: Error) => notice(error.message));
  };

  const refreshModels = async (): Promise<void> => {
    models = await child.act("model.list", {}).catch(() => models);
    publishOptions();
  };

  const watchChild = (): void => {
    const watched = child;
    void watched.exited.then((exit) => {
      if (closing || watched !== child) return;
      ended = new ChildEnded(exit);
      for (const open of [...dialogs.values(), ...approvals.values()]) open.abort();
      dialogs.clear();
      approvals.clear();
      for (const [toolCallId] of tools) {
        send({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      }
      tools.clear();
      const message =
        exit.code === 70 || exit.signal !== null
          ? `Coding Agent stopped unexpectedly in this thread (${exit.signal ?? `exit code ${exit.code}`}). What it saved is kept.`
          : `Coding Agent ended this thread's Session (exit code ${exit.code}).`;
      const waiting = turns.splice(0);
      if (waiting.length === 0) notice(message, "error");
      for (const turn of waiting) turn.fail(detailed(message));
    });
  };

  const receive = (update: RpcUpdate): void => {
    if (update.kind === "appended") {
      append(update.entry);
      if (update.entry.type === "tool_call_completed") tools.delete(update.entry.data.toolCallId);
      return;
    }
    if (update.kind === "commands") {
      commands = update.commands;
      publishCommands();
      void refreshModels();
      return;
    }
    const compacting = state.compaction?.id;
    state = update.state;
    if (state.compaction !== undefined && state.compaction.id !== compacting) {
      compaction(state.compaction.id, "in_progress");
    }
    matchQueuedTurns();
    publishState();
    syncDialogs();
  };

  const submit = async (turn: Turn, prompt: string): Promise<unknown> => {
    if (ended !== undefined) {
      if (look === "a") {
        throw detailed("This thread's Session has ended. Open the thread again to go on.");
      }
      child = await options.restart(receive);
      ended = undefined;
      watchChild();
      notice("Coding Agent was started again for this thread.");
    }
    if (state.idle) await askTrust(turn);
    if (turn.cancelled) return turn.settle("cancelled");
    const reply = await child.act("session.submit", { text: prompt, kind: "followUp" });
    if ("runId" in reply) {
      turn.runId = reply.runId;
      const result = settledRuns.get(reply.runId);
      if (result !== undefined) return finish(turn, result);
      if (turn.cancelled) await child.act("run.cancel", { runId: reply.runId });
      return;
    }
    if ("itemId" in reply) {
      turn.itemId = reply.itemId;
      return matchQueuedTurns();
    }
    if (reply.exportedPath !== undefined) {
      say(`Exported to [${reply.exportedPath}](file://${encodeURI(reply.exportedPath)}).`);
    }
    if (reply.clientAction !== undefined) {
      say("This command opens a screen of Coding Agent that an editor cannot show.");
    }
    while (state.compaction !== undefined && ended === undefined) await Bun.sleep(50);
    turns.splice(turns.indexOf(turn), 1);
    turn.settle(turn.cancelled ? "cancelled" : "end_turn");
  };

  const refusal = (error: unknown): Error => {
    if (error instanceof ChildEnded) return detailed(error.message);
    if (!(error instanceof RpcRefusal)) return error as Error;
    if (error.reason.code !== "no_model") {
      return detailed(REFUSALS[error.reason.code] ?? error.message);
    }
    return models.models.some(({ available }) => available)
      ? detailed("No model is selected. Pick one in the model menu below, then send again.")
      : RequestError.authRequired(undefined, "Sign in to a Model Provider to use Coding Agent.");
  };

  watchChild();

  return {
    id: sessionId,
    get configOptions() {
      const latest = configOptions();
      shownOptions = JSON.stringify(latest);
      return latest;
    },
    receive,
    opened() {
      live = true;
      publishCommands();
      publishState();
      syncDialogs();
    },
    prompt(blocks) {
      const prompt = promptText(blocks, root).trim();
      if (prompt.startsWith("/look-crash-agent")) process.kill(process.pid, "SIGKILL");
      return new Promise<PromptResponse>((resolve, reject) => {
        const turn: Turn = {
          settle: (stopReason) => resolve({ stopReason }),
          fail: reject,
          cancelled: false,
          open: new AbortController(),
        };
        turns.push(turn);
        submit(turn, prompt).catch((error: unknown) => {
          const index = turns.indexOf(turn);
          if (index !== -1) turns.splice(index, 1);
          reject(refusal(error));
        });
      });
    },
    cancel() {
      for (const turn of [...turns]) {
        turn.cancelled = true;
        turn.open.abort();
        if (turn.runId !== undefined) {
          void child.act("run.cancel", { runId: turn.runId }).catch(() => undefined);
        } else if (turn.itemId !== undefined) {
          turns.splice(turns.indexOf(turn), 1);
          void child.act("queue.delete", { itemId: turn.itemId }).catch(() => undefined);
          turn.settle("cancelled");
        }
      }
      if (state.compaction !== undefined) {
        const { id } = state.compaction;
        void child.act("compaction.cancel", { compactionId: id }).catch(() => undefined);
      }
    },
    async setOption(id, value) {
      try {
        if (id === "look") look = value === "b" ? "b" : "a";
        else if (id === "thinking") {
          const level = value === "default" ? null : (value as ThinkingLevel);
          await child.act("thinking.set", { level });
        } else if (id === "model" && value !== NO_MODEL) {
          const [provider = "", ...rest] = String(value).split("/");
          await child.act("model.select", { provider, id: rest.join("/") });
          await refreshModels();
        }
      } catch (error) {
        throw refusal(error);
      }
      const latest = configOptions();
      shownOptions = JSON.stringify(latest);
      return latest;
    },
    async close() {
      closing = true;
      await child.close();
    },
  };
}
