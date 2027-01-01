import { describe, expect, expectTypeOf, it } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentResult,
  type ExecutableTool,
  type ModelPort,
  openAgentRun,
  type RepoPath,
  type RunEvent,
  type ToolRegistry,
} from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  ModelStream,
  ModelStreamEvent,
  ToolCallBlock,
} from "@coding-agent/ai";
import { BashParams, createWorkspaceResolver, editTool } from "@coding-agent/tools";
import type { TuiModel } from "@coding-agent/tui";
import { projectSessionLogEntry, type SessionLogEntry } from "../src/index.ts";
import {
  MAX_RENDER_RESULT_LINES,
  type ProjectionDiagnostic,
  projectTuiSessionLogEntry,
} from "../src/projection.ts";
import { transcriptWording } from "../src/transcript-wording.ts";
import type { SessionUsage } from "../src/turn-cost.ts";

type EventType = RunEvent["type"];
type DataOf<Type extends EventType> = Extract<RunEvent, { type: Type }>["data"];

const SESSION: TuiModel["session"] = {
  id: "session-1",
  name: "",
  root: "/repo",
  gitBranch: null,
  model: { provider: "google", id: "gemini-test" },
};
const EMPTY: TuiModel = { sessionView: [], session: SESSION, queue: { items: [] } };
const usage = { inputTokens: 1, outputTokens: 1 };

// Builds Run Events of one Agent Run with consecutive sequence numbers.
function runEvents(runId = "s1") {
  let sequence = 0;
  return <Type extends EventType>(type: Type, data: DataOf<Type>): RunEvent =>
    ({
      runId,
      sequence: ++sequence,
      occurredAt: "2026-11-18T00:00:00.000Z",
      type,
      data,
    }) as RunEvent;
}

function project(events: readonly RunEvent[], initial: TuiModel = EMPTY): TuiModel {
  return events.reduce((model, event) => projectSessionLogEntry(event, model), initial);
}

function projectEntries(
  entries: readonly SessionLogEntry[],
  initial: TuiModel = EMPTY,
  options?: Parameters<typeof projectTuiSessionLogEntry>[2],
): TuiModel {
  let state: Parameters<typeof projectTuiSessionLogEntry>[3];
  return entries.reduce((model, entry) => {
    const projected = projectTuiSessionLogEntry(entry, model, options, state);
    state = projected.cacheWarmNotice;
    return projected.model;
  }, initial);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function message(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: text === "" ? [] : [{ type: "text", text }],
    model: "scripted",
    finishReason: { reason: "end_turn", rawReason: "stop" },
    usage,
  };
}

function settled(result: Partial<AgentResult> & Pick<AgentResult, "outcome">): AgentResult {
  return {
    usage,
    workspaceChanged: false,
    partialChangesPossible: false,
    lastSequence: 1,
    ...result,
  } as AgentResult;
}

const event = runEvents();
const started = event("run_started", {
  task: { objective: "Fix the failing test" },
  carriedMessages: 0,
});
const messageStarted = event("assistant_message_started", { modelTurnId: "t1", messageId: "m1" });
const bashQueued = event("tool_call_queued", {
  modelTurnId: "t1",
  queueIndex: 0,
  toolCall: { id: "c1", name: "bash", arguments: JSON.stringify({ command: "bun test" }) },
});
const bashStarted = event("tool_execution_started", { toolCallId: "c1", mutation: "mutating" });

function progress(output: string, toolCallId = "c1"): RunEvent {
  return event("tool_execution_progress", { toolCallId, update: { output } });
}

describe("projectSessionLogEntry", () => {
  it("is pure: it never mutates the previous model and returns a new one for a change", () => {
    const prev = deepFreeze(project([started, messageStarted, bashQueued, bashStarted]));
    const snapshot = structuredClone(prev);

    const next = project(
      [
        progress("1 pass\n"),
        event("tool_call_completed", {
          toolCallId: "c1",
          outcome: "succeeded",
          result: { toolCallId: "c1", toolName: "bash", content: "1 pass", isError: false },
        }),
        event("run_settled", { result: settled({ outcome: "cancelled", cancellation: {} }) }),
      ],
      prev,
    );

    expect(prev).toEqual(snapshot);
    expect(next).not.toBe(prev);
    expect(next.sessionView).toHaveLength(prev.sessionView.length + 1);
  });

  it("leaves usage entries as no-ops", () => {
    const prev = deepFreeze(project([started, messageStarted]));
    const next = projectSessionLogEntry(
      {
        type: "usage",
        occurredAt: "2026-12-02T10:45:00.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5",
        usage: { inputTokens: 0, outputTokens: 1, cachedInputTokens: 400_000 },
      },
      prev,
    );

    expect(next).toBe(prev);
  });

  it("adds the Coding Task when an Agent Run starts and keeps the Agent Runs before it", () => {
    const second = runEvents("s2");
    const model = project([
      started,
      event("run_settled", { result: settled({ outcome: "succeeded" }) }),
      second("run_started", { task: { objective: "Now add a test" }, carriedMessages: 0 }),
    ]);

    expect(model.sessionView.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "user", id: "s1/task" },
      { kind: "outcome", id: "s1/outcome" },
      { kind: "user", id: "s2/task" },
    ]);
    expect(model.sessionView[2]).toEqual({ kind: "user", id: "s2/task", text: "Now add a test" });
  });

  it("adds a taken Steer's text where the run took it", () => {
    const model = project([
      started,
      messageStarted,
      event("steer_taken", {
        steerId: "queued-1",
        message: { role: "user", content: "Run bun test before you finish" },
      }),
    ]);

    expect(model.sessionView.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "user", id: "s1/task" },
      { kind: "assistant", id: "s1/message/m1" },
      { kind: "user", id: "s1/steer/queued-1" },
    ]);
    expect(model.sessionView[2]).toEqual({
      kind: "user",
      id: "s1/steer/queued-1",
      text: "Run bun test before you finish",
    });
  });

  describe("Assistant Messages", () => {
    it("get their stored reasoning back on the message it belongs to", () => {
      const completed = event("assistant_message_completed", {
        messageId: "m1",
        outcome: "completed",
        message: message("Done."),
      });
      const reasoning = {
        type: "reasoning",
        runId: "s1",
        assistantMessageId: "m1",
        text: "Read the test first.",
      } as const;
      const entries: readonly SessionLogEntry[] = [messageStarted, reasoning, completed];

      const model = entries.reduce((prev, entry) => projectSessionLogEntry(entry, prev), EMPTY);

      expect(model.sessionView).toEqual([
        {
          kind: "assistant",
          id: "s1/message/m1",
          text: "Done.",
          reasoning: "Read the test first.",
          status: "completed",
        },
      ]);
      const elsewhere = { ...reasoning, runId: "s2" };
      expect(projectSessionLogEntry(elsewhere, model)).toBe(model);
    });

    it("stream text and displayable reasoning as they arrive", () => {
      const model = project([
        started,
        messageStarted,
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 0,
          kind: "reasoning",
          delta: "The test ",
        }),
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 0,
          kind: "reasoning",
          delta: "expects a sum.",
        }),
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 1,
          kind: "text",
          delta: "I'll fix ",
        }),
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 1,
          kind: "text",
          delta: "add.",
        }),
      ]);

      expect(model.sessionView.at(-1)).toEqual({
        kind: "assistant",
        id: "s1/message/m1",
        text: "I'll fix add.",
        reasoning: "The test expects a sum.",
        reasoningBlockIndex: 0,
        status: "streaming",
      });
    });

    it("join their reasoning blocks with a blank line, as the stored reasoning does", () => {
      const reasoningDelta = (blockIndex: number, delta: string) =>
        event("assistant_content_delta", { messageId: "m1", blockIndex, kind: "reasoning", delta });
      const streaming = project([
        started,
        messageStarted,
        reasoningDelta(0, "Read the "),
        reasoningDelta(0, "test first."),
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 1,
          kind: "text",
          delta: "Done.",
        }),
        reasoningDelta(2, "Check "),
        reasoningDelta(2, "once more."),
      ]);

      expect(streaming.sessionView.at(-1)).toMatchObject({
        text: "Done.",
        reasoning: "Read the test first.\n\nCheck once more.",
      });

      const completed = event("assistant_message_completed", {
        messageId: "m1",
        outcome: "completed",
        message: message("Done."),
      });
      expect(projectSessionLogEntry(completed, streaming).sessionView.at(-1)).toEqual({
        kind: "assistant",
        id: "s1/message/m1",
        text: "Done.",
        reasoning: "Read the test first.\n\nCheck once more.",
        status: "completed",
      });
    });

    it("take the completed message's text", () => {
      const model = project([
        started,
        messageStarted,
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 0,
          kind: "text",
          delta: "Do",
        }),
        event("assistant_message_completed", {
          messageId: "m1",
          outcome: "completed",
          message: message("Done."),
        }),
      ]);

      expect(model.sessionView.at(-1)).toEqual({
        kind: "assistant",
        id: "s1/message/m1",
        text: "Done.",
        status: "completed",
      });
    });

    it.each(["failed", "cancelled"] as const)("show an interrupted message as %s", (outcome) => {
      const model = project([
        started,
        messageStarted,
        event("assistant_content_delta", {
          messageId: "m1",
          blockIndex: 0,
          kind: "text",
          delta: "Partial",
        }),
        event("assistant_message_completed", { messageId: "m1", outcome, message: message("") }),
      ]);

      expect(model.sessionView.at(-1)).toEqual({
        kind: "assistant",
        id: "s1/message/m1",
        text: "Partial",
        status: outcome,
      });
    });
  });

  describe("edit diff details", () => {
    const editQueued = event("tool_call_queued", {
      modelTurnId: "t1",
      queueIndex: 0,
      toolCall: { id: "e1", name: "edit", arguments: JSON.stringify({ path: "src/math.ts" }) },
    });
    const editStarted = event("tool_execution_started", {
      toolCallId: "e1",
      mutation: "mutating",
    });
    const content = "Edited src/math.ts (1 change)";
    const rows = [
      { kind: "context", lineNumber: 1, text: "const a = 1;" },
      { kind: "removal", lineNumber: 2, text: "const b = 2;" },
      { kind: "addition", lineNumber: 2, text: "const b = 3;", clipped: true },
      { kind: "gap" },
      { kind: "context", lineNumber: 40, text: "export {};" },
    ] as const;

    // Queues and completes a call of the named tool with the given outcome and result fields, then
    // returns its entry.
    function completedToolCall(
      outcome: "succeeded" | "failed" | "denied",
      fields: Record<string, unknown>,
      toolName = "edit",
    ) {
      const result = { toolCallId: "e1", toolName, content, isError: false, ...fields };
      const queued = event("tool_call_queued", {
        modelTurnId: "t1",
        queueIndex: 0,
        toolCall: { id: "e1", name: toolName, arguments: JSON.stringify({ path: "src/math.ts" }) },
      });
      const model = project([
        started,
        queued,
        ...(outcome === "denied" ? [] : [editStarted]),
        event("tool_call_completed", {
          toolCallId: "e1",
          outcome,
          result,
        } as DataOf<"tool_call_completed">),
      ]);
      const entry = model.sessionView.at(-1);
      if (entry?.kind !== "tool_call") throw new Error("expected a tool call entry");
      return entry;
    }

    it("projects a valid diff and keeps the result content", () => {
      const entry = completedToolCall("succeeded", { details: { diff: rows } });

      expect(entry.result).toEqual({
        content,
        isError: false,
        details: { kind: "edit_diff", rows },
      });
    });

    it("accepts truncated rows first, last and up to three in any position", () => {
      const diff = [
        { kind: "truncated" },
        { kind: "removal", lineNumber: 7, text: "old" },
        { kind: "truncated" },
        { kind: "addition", lineNumber: 7, text: "new" },
        { kind: "truncated" },
      ] as const;
      const entry = completedToolCall("succeeded", { details: { diff } });

      expect(entry.result?.details).toEqual({ kind: "edit_diff", rows: diff });
    });

    it("projects a diff of only a truncated row", () => {
      const entry = completedToolCall("succeeded", { details: { diff: [{ kind: "truncated" }] } });

      expect(entry.result?.details).toEqual({ kind: "edit_diff", rows: [{ kind: "truncated" }] });
    });

    it("is immutable and shares nothing with the Run Event", () => {
      const diff = structuredClone(rows) as unknown as { text: string }[];
      const entry = completedToolCall("succeeded", { details: { diff } });
      const projected = entry.result?.details;

      expect(projected?.kind).toBe("edit_diff");
      if (projected?.kind !== "edit_diff") throw new Error("expected edit_diff");
      expect(Object.isFrozen(projected)).toBe(true);
      expect(Object.isFrozen(projected.rows)).toBe(true);
      expect(projected.rows.every((row) => Object.isFrozen(row))).toBe(true);
      expect(projected.rows).not.toBe(diff);
      (diff[0] as { text: string }).text = "changed";
      expect(projected.rows[0]).toEqual({ kind: "context", lineNumber: 1, text: "const a = 1;" });
    });

    it("projects the details the real edit tool produces", async () => {
      // The producer and the projection each declare the row shape, so this keeps them in step.
      const repo = await realpath(await mkdtemp(join(tmpdir(), "projection-edit-")));
      try {
        await writeFile(join(repo, "config.ts"), "a\nb\nport: 3000\nc\nd\n");
        const created = await createWorkspaceResolver(repo);
        if (!created.ok) throw new Error(`expected a resolver, got: ${created.message}`);
        const tool = editTool();
        const context = {
          workspace: created.workspace,
          signal: new AbortController().signal,
          onProgress: () => undefined,
        };
        const prepared = await tool.prepare(
          { path: "config.ts", edits: [{ oldText: "3000", newText: "8080" }] },
          context,
        );
        if (!prepared.ok) throw new Error(prepared.message);
        const outcome = await tool.execute(prepared.prepared, context);
        if (outcome.isError) throw new Error(outcome.content);
        expect(outcome.details).toBeDefined();

        const entry = completedToolCall("succeeded", {
          content: outcome.content,
          details: outcome.details,
        });

        expect(entry.result?.details).toEqual({
          kind: "edit_diff",
          rows: [
            { kind: "context", lineNumber: 1, text: "a" },
            { kind: "context", lineNumber: 2, text: "b" },
            { kind: "removal", lineNumber: 3, text: "port: 3000" },
            { kind: "addition", lineNumber: 3, text: "port: 8080" },
            { kind: "context", lineNumber: 4, text: "c" },
            { kind: "context", lineNumber: 5, text: "d" },
          ],
        });
        expect(entry.result?.content).toBe(outcome.content);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });

    it("replaces only the edit entry and leaves the previous model unchanged", () => {
      const prev = deepFreeze(project([started, bashQueued, bashStarted, editQueued, editStarted]));
      const snapshot = structuredClone(prev);
      const next = projectSessionLogEntry(
        event("tool_call_completed", {
          toolCallId: "e1",
          outcome: "succeeded",
          result: {
            toolCallId: "e1",
            toolName: "edit",
            content,
            isError: false,
            details: { diff: rows as never },
          },
        }),
        prev,
      );

      expect(prev).toEqual(snapshot);
      expect(next.sessionView.slice(0, -1)).toEqual(prev.sessionView.slice(0, -1));
      for (const [index, entry] of next.sessionView.slice(0, -1).entries()) {
        expect(entry === prev.sessionView[index]).toBe(true);
      }
      expect(next.sessionView.at(-1)).not.toBe(prev.sessionView.at(-1) as unknown);
    });

    it.each([
      ["no details", undefined],
      ["details without a diff", { other: 1 }],
      ["an empty diff", { diff: [] }],
      ["a diff that is not an array", { diff: "rows" }],
      ["a diff that is an object", { diff: { kind: "addition" } }],
      ["a row that is not an object", { diff: [{ kind: "gap" }, "row"] }],
      ["a row that is null", { diff: [null] }],
      ["a row that is an array", { diff: [[]] }],
      ["a row of an unknown kind", { diff: [{ kind: "moved", lineNumber: 1, text: "x" }] }],
      ["a row without a kind", { diff: [{ lineNumber: 1, text: "x" }] }],
      ["a line number of 0", { diff: [{ kind: "addition", lineNumber: 0, text: "x" }] }],
      ["a negative line number", { diff: [{ kind: "removal", lineNumber: -1, text: "x" }] }],
      ["a fractional line number", { diff: [{ kind: "context", lineNumber: 1.5, text: "x" }] }],
      [
        "a line number that is a string",
        { diff: [{ kind: "addition", lineNumber: "1", text: "x" }] },
      ],
      ["a line row without a line number", { diff: [{ kind: "addition", text: "x" }] }],
      ["a line row without text", { diff: [{ kind: "addition", lineNumber: 1 }] }],
      ["text that is not a string", { diff: [{ kind: "addition", lineNumber: 1, text: 5 }] }],
      [
        "clipped: false",
        { diff: [{ kind: "addition", lineNumber: 1, text: "x", clipped: false }] },
      ],
      ["a gap row with extra fields", { diff: [{ kind: "gap", lineNumber: 1 }] }],
      ["a truncated row with extra fields", { diff: [{ kind: "truncated", text: "x" }] }],
      ["one bad row among valid ones", { diff: [...rows, { kind: "addition", lineNumber: 0 }] }],
    ])("keeps the plain result for %s", (_name, details) => {
      const entry = completedToolCall("succeeded", details === undefined ? {} : { details });

      expect(entry.result).toEqual({ content, isError: false });
    });

    it.each(["failed", "denied"] as const)(
      "keeps the plain result for a %s edit, even if details are present",
      (outcome) => {
        const entry = completedToolCall(outcome, {
          isError: true,
          error: { code: "NO_MATCH", message: "no match" },
          details: { diff: rows },
        });

        expect(entry.status).toBe(outcome);
        expect(entry.result).toEqual({ content, isError: true, errorCode: "NO_MATCH" });
      },
    );

    it.each(["read", "bash", "write", "grep"])("ignores the details of %s", (toolName) => {
      const entry = completedToolCall("succeeded", { details: { diff: rows } }, toolName);

      expect(entry.result).toEqual({ content, isError: false });
    });
  });

  describe("Tool Calls", () => {
    it("appear queued, then running, then completed with their result", () => {
      const queued = project([started, bashQueued]);
      const running = projectSessionLogEntry(bashStarted, queued);
      const completed = projectSessionLogEntry(
        event("tool_call_completed", {
          toolCallId: "c1",
          outcome: "failed",
          result: {
            toolCallId: "c1",
            toolName: "bash",
            content: "1 fail",
            isError: true,
            error: { code: "NON_ZERO_EXIT", message: "exit 1" },
            metadata: { durationMs: 5, truncated: true },
          },
        }),
        running,
      );

      expect(queued.sessionView.at(-1)).toEqual({
        kind: "tool_call",
        id: "s1/tool_call/c1",
        toolName: "bash",
        summary: "bun test",
        status: "queued",
      });
      expect(running.sessionView.at(-1)).toMatchObject({ status: "executing" });
      expect(completed.sessionView.at(-1)).toEqual({
        kind: "tool_call",
        id: "s1/tool_call/c1",
        toolName: "bash",
        summary: "bun test",
        status: "failed",
        result: { content: "1 fail", isError: true, errorCode: "NON_ZERO_EXIT", truncated: true },
      });
    });

    it("projects a Tool Result carrying details cleanly to the plain result", () => {
      const completed = project([
        started,
        bashQueued,
        bashStarted,
        event("tool_call_completed", {
          toolCallId: "c1",
          outcome: "succeeded",
          result: {
            toolCallId: "c1",
            toolName: "bash",
            content: "1 pass",
            isError: false,
            details: { matchLimitReached: 100 },
            metadata: { durationMs: 5 },
          },
        }),
      ]);

      expect(completed.sessionView.at(-1)).toEqual({
        kind: "tool_call",
        id: "s1/tool_call/c1",
        toolName: "bash",
        summary: "bun test",
        status: "succeeded",
        result: { content: "1 pass", isError: false },
      });
    });

    it("show a Skipped Tool Call with its reason and its Closing Tool Result", () => {
      const notRun = "Not run: the person cancelled the Coding Task before this call started.";
      const model = project([
        started,
        bashQueued,
        event("tool_call_completed", {
          toolCallId: "c1",
          outcome: "skipped",
          reason: "CANCELLED",
          result: { toolCallId: "c1", toolName: "bash", content: notRun, isError: true },
        }),
      ]);

      expect(model.sessionView.at(-1)).toEqual({
        kind: "tool_call",
        id: "s1/tool_call/c1",
        toolName: "bash",
        summary: "bun test",
        status: "skipped",
        skipReason: "CANCELLED",
        result: { content: notRun, isError: true },
      });
    });

    it("show a call stopped while running with its Closing Tool Result", () => {
      const stopped =
        "Stopped: the Coding Task ended while this call was running, and the call returned no " +
        "result. It may have changed the repository partly.";
      const model = project([
        started,
        bashQueued,
        bashStarted,
        event("tool_call_completed", {
          toolCallId: "c1",
          outcome: "cancelled",
          result: { toolCallId: "c1", toolName: "bash", content: stopped, isError: true },
        }),
      ]);

      expect(model.sessionView.at(-1)).toEqual({
        kind: "tool_call",
        id: "s1/tool_call/c1",
        toolName: "bash",
        summary: "bun test",
        status: "cancelled",
        result: { content: stopped, isError: true },
      });
    });

    it.each([
      ["read", { path: "src/math.ts", offset: 10 }, "src/math.ts"],
      ["bash", { command: "bun   test\n  --watch" }, "bun test --watch"],
      [
        "powershell",
        { command: "Get-Content   src/math.ts\n  Get-Location", cwd: "src", timeoutMs: 1000 },
        "Get-Content src/math.ts Get-Location",
      ],
      ["grep", { pattern: "add", path: "src", limit: 3 }, "add"],
      ["find", { pattern: "**/*.ts", path: "src" }, "**/*.ts"],
      ["ls", { path: "src", limit: 3 }, "src"],
      ["web_search", { query: "add", limit: 3 }, "query=add limit=3"],
    ])("summarize %s arguments on one line", (name, args, summary) => {
      const model = project([
        started,
        event("tool_call_queued", {
          modelTurnId: "t1",
          queueIndex: 0,
          toolCall: { id: "c2", name, arguments: JSON.stringify(args) },
        }),
      ]);

      expect(model.sessionView.at(-1)).toMatchObject({
        kind: "tool_call",
        toolName: name,
        summary,
      });
    });

    it("show malformed arguments as they came, cut to one short line", () => {
      const long = `{"path": "${"a".repeat(200)}`;
      const model = project([
        started,
        event("tool_call_queued", {
          modelTurnId: "t1",
          queueIndex: 0,
          toolCall: { id: "c2", name: "read", arguments: long },
        }),
      ]);
      const entry = model.sessionView.at(-1);
      const summary = entry?.kind === "tool_call" ? entry.summary : "";

      expect(Array.from(summary)).toHaveLength(120);
      expect(summary.startsWith('{"path": "aaa')).toBe(true);
      expect(summary.endsWith("…")).toBe(true);
    });
  });

  describe("Tool Progress", () => {
    const running = project([started, bashQueued, bashStarted]);

    it("shows the latest output of an executing Tool Call, each update replacing the last", () => {
      const first = projectSessionLogEntry(progress("line 1\n"), running);
      const second = projectSessionLogEntry(progress("line 1\nline 2\n"), first);

      expect(first.sessionView.at(-1)).toMatchObject({ status: "executing", progress: "line 1\n" });
      expect(second.sessionView.at(-1)).toMatchObject({ progress: "line 1\nline 2\n" });
    });

    it("is cleared when the Tool Call completes", () => {
      const model = project(
        [
          progress("line 1\n"),
          event("tool_call_completed", {
            toolCallId: "c1",
            outcome: "succeeded",
            result: { toolCallId: "c1", toolName: "bash", content: "done", isError: false },
          }),
        ],
        running,
      );

      expect(model.sessionView.at(-1)).not.toHaveProperty("progress");
      expect(model.sessionView.at(-1)).toMatchObject({ status: "succeeded" });
    });

    it("leaves the model unchanged for a call that is not executing", () => {
      const queued = project([started, bashQueued]);
      const completed = project(
        [
          event("tool_call_completed", {
            toolCallId: "c1",
            outcome: "cancelled",
            result: { toolCallId: "c1", toolName: "bash", content: "Stopped", isError: true },
          }),
        ],
        running,
      );
      const withOutput = projectSessionLogEntry(progress("same\n"), running);

      expect(projectSessionLogEntry(progress("early\n"), queued)).toBe(queued);
      expect(projectSessionLogEntry(progress("late\n"), completed)).toBe(completed);
      expect(projectSessionLogEntry(progress("other\n", "unknown"), running)).toBe(running);
      expect(projectSessionLogEntry(progress("same\n"), withOutput)).toBe(withOutput);
    });
  });

  describe("Approvals", () => {
    const writeQueued = event("tool_call_queued", {
      modelTurnId: "t1",
      queueIndex: 0,
      toolCall: {
        id: "c3",
        name: "write",
        arguments: JSON.stringify({ path: "a.ts", content: "x" }),
      },
    });
    const requested = event("approval_requested", {
      approvalId: "ap1",
      toolCallId: "c3",
      summary: "Write 1 line to a.ts",
      policy: "ask",
    });
    const pending = project([started, writeQueued, requested]);

    it("open with the tool and its mutation summary while the call awaits approval", () => {
      expect(pending.pendingApproval).toEqual({
        approvalId: "ap1",
        toolName: "write",
        summary: "Write 1 line to a.ts",
      });
      expect(pending.sessionView.at(-1)).toMatchObject({ status: "awaiting_approval" });
    });

    it("close when allowed, and the call waits to execute", () => {
      const model = projectSessionLogEntry(
        event("approval_resolved", {
          approvalId: "ap1",
          toolCallId: "c3",
          status: "allowed",
          decidedBy: "user",
        }),
        pending,
      );

      expect(model).not.toHaveProperty("pendingApproval");
      expect(model.sessionView.at(-1)).toMatchObject({ status: "queued" });
    });

    it("close when denied, and the call completes as denied with the reason", () => {
      const model = project(
        [
          event("approval_resolved", {
            approvalId: "ap1",
            toolCallId: "c3",
            status: "denied",
            decidedBy: "user",
            reason: "wrong file",
          }),
          event("tool_call_completed", {
            toolCallId: "c3",
            outcome: "denied",
            result: {
              toolCallId: "c3",
              toolName: "write",
              content: "Denied: wrong file",
              isError: true,
              error: { code: "APPROVAL_DENIED", message: "Denied: wrong file" },
            },
          }),
        ],
        pending,
      );

      expect(model).not.toHaveProperty("pendingApproval");
      expect(model.sessionView.at(-1)).toMatchObject({
        status: "denied",
        result: { content: "Denied: wrong file", isError: true, errorCode: "APPROVAL_DENIED" },
      });
    });

    it("never open under auto-approve", () => {
      const queued = project([started, writeQueued]);
      const autoRequested = event("approval_requested", {
        approvalId: "ap2",
        toolCallId: "c3",
        summary: "Write 1 line to a.ts",
        policy: "auto-approve",
      });

      expect(projectSessionLogEntry(autoRequested, queued)).toBe(queued);
    });

    it("close when the Agent Run settles while one is pending", () => {
      const model = projectSessionLogEntry(
        event("run_settled", { result: settled({ outcome: "cancelled", cancellation: {} }) }),
        pending,
      );

      expect(model).not.toHaveProperty("pendingApproval");
    });
  });

  describe("Verification", () => {
    const verifying = project([
      started,
      event("verification_started", {
        verificationId: "v1",
        candidate: { modelTurnId: "t1", messageId: "m1" },
      }),
    ]);

    it("shows its start and its outcome with the evidence", () => {
      const model = projectSessionLogEntry(
        event("verification_completed", {
          verificationId: "v1",
          outcome: "continue",
          evidence: [
            {
              type: "command_execution",
              command: "bun test",
              exitCode: 1,
              stdout: "",
              stderr: "",
              durationMs: 5,
            },
            {
              type: "command_system_failure",
              command: "make check",
              failureKind: "timed_out",
              message: "timed out",
              durationMs: 5,
            },
            { type: "no_command_configured", workspaceChanged: true },
          ],
        }),
        verifying,
      );

      expect(verifying.sessionView.at(-1)).toEqual({
        kind: "verification",
        id: "s1/verification/v1",
        status: "running",
      });
      expect(model.sessionView.at(-1)).toEqual({
        kind: "verification",
        id: "s1/verification/v1",
        status: "continue",
        evidence: [
          "bun test exited 1",
          "make check timed out",
          "no verification command configured",
        ],
      });
    });

    it("handles verification_progress, which the MVP never emits, without a change", () => {
      expect(
        projectSessionLogEntry(
          event("verification_progress", { verificationId: "v1", update: { message: "1/3" } }),
          verifying,
        ),
      ).toBe(verifying);
    });
  });

  describe("the end of an Agent Run", () => {
    it("shows the limit that ended it and the failure it settled with", () => {
      const limited = runEvents();
      const model = project([
        limited("run_started", { task: { objective: "Fix the failing test" }, carriedMessages: 0 }),
        limited("runtime_limit_reached", { kind: "maxToolCalls", limit: 100, observed: 101 }),
        limited("run_settled", {
          result: settled({
            outcome: "failed",
            failure: { code: "LIMIT_EXCEEDED", message: "Tool Call limit exceeded" },
            workspaceChanged: true,
            partialChangesPossible: true,
          }),
        }),
      ]);

      expect(model.sessionView.slice(1)).toEqual([
        {
          kind: "notice",
          id: "s1/notice/2",
          text: "limit reached: maxToolCalls (observed 101, limit 100)",
        },
        {
          kind: "outcome",
          id: "s1/outcome",
          status: "failed",
          failure: { code: "LIMIT_EXCEEDED", message: "Tool Call limit exceeded" },
          workspaceChanged: true,
          partialChangesPossible: true,
        },
      ]);
    });

    it("shows a requested cancellation and whether the workspace changed", () => {
      const cancel = runEvents("s3");
      const model = project([
        cancel("run_started", { task: { objective: "Refactor" }, carriedMessages: 0 }),
        cancel("cancellation_requested", { reason: "user", requestedFrom: "streaming_model" }),
        cancel("run_settled", {
          result: settled({
            outcome: "cancelled",
            cancellation: { reason: "user" },
            workspaceChanged: true,
          }),
        }),
      ]);

      expect(model.sessionView.slice(1)).toEqual([
        { kind: "notice", id: "s3/notice/2", text: "cancellation requested: user" },
        {
          kind: "outcome",
          id: "s3/outcome",
          status: "cancelled",
          workspaceChanged: true,
          partialChangesPossible: false,
        },
      ]);
    });

    it("leaves Model Turn bookkeeping out of the model", () => {
      const model = project([started]);

      for (const unchanged of [
        event("model_turn_started", {
          modelTurnId: "t1",
          index: 0,
          model: { id: "m", name: "M", provider: "p" } as never,
        }),
        event("candidate_completion_detected", { modelTurnId: "t1", messageId: "m1" }),
        event("model_turn_completed", { modelTurnId: "t1", outcome: "completed", usage }),
      ]) {
        expect(projectSessionLogEntry(unchanged, model)).toBe(model);
      }
    });
  });
});

describe("compaction rows", () => {
  const priced = {
    inputTokens: 1_000,
    outputTokens: 200,
    cost: { input: 0.03, output: 0.011, cacheRead: 0, cacheWrite: 0, total: 0.041 },
  };
  const details = {
    notes: "Goal\nNext steps",
    readFiles: ["src/a.ts"],
    modifiedFiles: ["src/b.ts", "src/c.ts"],
    contextTokensBefore: 171_000,
    contextTokensAfter: 22_000,
  };
  const summary = {
    role: "user",
    content: "<compaction_summary>notes</compaction_summary>",
  } as const;
  const running = project([
    started,
    event("compaction_started", { compactionId: "k1", reason: "threshold" }),
  ]);

  it("shows a running compaction where it started", () => {
    expect(running.sessionView.at(-1)).toEqual({
      kind: "compaction",
      id: "s1/compaction/k1",
      reason: "threshold",
      status: "running",
    });
  });

  it("sets the outcome, the cost and the details of a completed compaction", () => {
    const model = projectSessionLogEntry(
      event("compaction_completed", {
        compactionId: "k1",
        outcome: "completed",
        summary,
        cutPoint: 4,
        usage: priced,
        details,
      }),
      running,
    );

    expect(model.sessionView.at(-1)).toEqual({
      kind: "compaction",
      id: "s1/compaction/k1",
      reason: "threshold",
      status: "completed",
      costUsd: 0.041,
      ...details,
    });
  });

  it("sets the status and the counts of a prune, with no cost and no notes", () => {
    const model = projectSessionLogEntry(
      event("compaction_completed", {
        compactionId: "k1",
        outcome: "pruned",
        prunedToolResults: [{ index: 2, providerToolCallId: "call-1", content: "[pruned]" }],
        details: {
          prunedFailed: 3,
          prunedLong: "2",
          contextTokensBefore: 152_300,
          contextTokensAfter: 111_200,
          notes: "not a prune's",
        },
      }),
      running,
    );

    expect(model.sessionView.at(-1)).toEqual({
      kind: "compaction",
      id: "s1/compaction/k1",
      reason: "threshold",
      status: "pruned",
      prunedFailed: 3,
      contextTokensBefore: 152_300,
      contextTokensAfter: 111_200,
    });
    // Every Tool Call row keeps its original output: a prune changes only what the model sees.
    expect(model.sessionView.slice(0, -1)).toEqual(running.sessionView.slice(0, -1));
  });

  it("sets the failure of a failed compaction, and no cost when it is not known", () => {
    const overflow = runEvents("s2");
    const model = project([
      overflow("run_started", { task: { objective: "Fix" }, carriedMessages: 0 }),
      overflow("compaction_started", { compactionId: "k2", reason: "overflow" }),
      overflow("compaction_completed", {
        compactionId: "k2",
        outcome: "failed",
        failure: { message: "529 overloaded_error" },
        usage: { inputTokens: 10, outputTokens: 0 },
      }),
    ]);

    expect(model.sessionView.at(-1)).toEqual({
      kind: "compaction",
      id: "s2/compaction/k2",
      reason: "overflow",
      status: "failed",
      failure: { message: "529 overloaded_error" },
    });
  });

  it("reads each details field only when it has the right type", () => {
    const model = projectSessionLogEntry(
      event("compaction_completed", {
        compactionId: "k1",
        outcome: "completed",
        summary,
        cutPoint: 4,
        details: {
          notes: 7,
          readFiles: ["src/a.ts", 3],
          modifiedFiles: ["src/b.ts"],
          contextTokensBefore: "171k",
          contextTokensAfter: 22_000,
        },
      }),
      running,
    );

    expect(model.sessionView.at(-1)).toEqual({
      kind: "compaction",
      id: "s1/compaction/k1",
      reason: "threshold",
      status: "completed",
      modifiedFiles: ["src/b.ts"],
      contextTokensAfter: 22_000,
    });
  });

  it("makes one manual row from the compaction entry of a Manual Compaction", () => {
    const entry: SessionLogEntry = {
      type: "compaction",
      occurredAt: "2026-12-08T00:00:00.000Z",
      compactionId: "compaction-1",
      outcome: "completed",
      summary,
      cutPoint: 6,
      usage: priced,
      details,
    };
    const model = projectSessionLogEntry(entry, EMPTY);

    expect(model.sessionView).toEqual([
      {
        kind: "compaction",
        id: "compaction-1",
        reason: "manual",
        status: "completed",
        costUsd: 0.041,
        ...details,
      },
    ]);
    expect(
      projectSessionLogEntry(
        {
          type: "compaction",
          occurredAt: "2026-12-08T00:00:00.000Z",
          compactionId: "compaction-2",
          outcome: "cancelled",
          usage: priced,
        },
        EMPTY,
      ).sessionView,
    ).toEqual([
      {
        kind: "compaction",
        id: "compaction-2",
        reason: "manual",
        status: "cancelled",
        costUsd: 0.041,
      },
    ]);
  });

  it("redraws a compaction that a crash cut off as cancelled", () => {
    const model = projectSessionLogEntry(
      {
        type: "interrupted",
        runId: "s1",
        toolResults: [],
        outcomeNote: { role: "user", content: "The run was interrupted." },
        workspaceChanged: false,
      },
      running,
    );

    expect(model.sessionView.find((entry) => entry.kind === "compaction")).toEqual({
      kind: "compaction",
      id: "s1/compaction/k1",
      reason: "threshold",
      status: "cancelled",
    });
  });
});

// A recorded Agent Run: a real Agent Run driven by a scripted model and a fake bash tool, under
// the ask Approval Policy, whose whole event sequence is projected.
describe("a Session notice", () => {
  it("adds a notice row with the controller's id and words, after the rows already there", () => {
    const step = runEvents("run-1");
    const started = project([
      step("run_started", { task: { objective: "Fix it" }, carriedMessages: 0 }),
    ]);
    const model = projectSessionLogEntry(
      { type: "session_notice", id: "coding-agent/notice-1", text: "A tool did not stop." },
      deepFreeze(started),
    );
    expect(model.sessionView.map(({ kind }) => kind)).toEqual(["user", "notice"]);
    expect(model.sessionView.at(-1)).toEqual({
      kind: "notice",
      id: "coding-agent/notice-1",
      text: "A tool did not stop.",
    });
  });
});

describe("a recorded event sequence", () => {
  function streamOf(events: readonly ModelStreamEvent[], result: AssistantMessage): ModelStream {
    return {
      async *[Symbol.asyncIterator]() {
        yield* events;
      },
      result: async () => result,
    };
  }

  function scriptedModel(): ModelPort {
    const call: ToolCallBlock = {
      type: "tool_call",
      toolCallId: "provider-call",
      name: "bash",
      arguments: JSON.stringify({ command: "bun test" }),
    };
    const first: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Running the tests." }, call],
      model: "scripted",
      finishReason: { reason: "tool_call", rawReason: "tool_use" },
      usage,
    };
    const last = message("All tests pass.");
    const turns = [
      streamOf(
        [
          { type: "stream_start" },
          { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Running the tests." },
          },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, block: call },
          { type: "content_block_stop", index: 1 },
          { type: "turn_end", message: first },
        ],
        first,
      ),
      streamOf(
        [
          { type: "stream_start" },
          { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "All tests pass." },
          },
          { type: "content_block_stop", index: 0 },
          { type: "turn_end", message: last },
        ],
        last,
      ),
    ];
    return {
      identity: { id: "scripted", name: "Scripted", provider: "scripted" },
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

  // Reports one progress update, then succeeds, without starting a process.
  const fakeBash: ExecutableTool<typeof BashParams> = {
    name: "bash",
    description: "Runs a command.",
    parameters: BashParams,
    mutation: "mutating",
    prepare: async (input) => ({
      ok: true,
      prepared: { input, paths: [], summary: `Run ${input.command}` },
    }),
    execute: async (_prepared, ctx) => {
      ctx.onProgress({ output: "1 pass\n" });
      return { isError: false, content: "1 pass" };
    },
  };

  it("projects into the expected model", async () => {
    const tools: ToolRegistry = {
      get: (name) => (name === "bash" ? (fakeBash as ExecutableTool) : undefined),
      list: () => [fakeBash as ExecutableTool],
    };
    const repoRoot = "/repo" as RepoPath;
    let id = 0;
    const opened = openAgentRun({
      model: scriptedModel(),
      systemPrompt: "Test.",
      tools,
      workspace: {
        repoRoot,
        resolveExisting: async () => ({ ok: true, path: repoRoot }),
        resolveForCreate: async () => ({ ok: true, path: repoRoot }),
      },
      approvalPolicy: "ask",
      verification: {
        verify: async () => ({
          outcome: "succeeded",
          evidence: [
            {
              type: "command_execution",
              command: "bun test",
              exitCode: 0,
              stdout: "1 pass",
              stderr: "",
              durationMs: 1,
            },
          ],
        }),
      },
      limits: {
        maxModelTurns: 5,
        maxToolCalls: 5,
        maxDurationMs: 60_000,
        maxConsecutiveRecoverableFailures: 3,
        cancellationGraceMs: 5_000,
      },
      clock: {
        now: () => "2026-11-18T00:00:00.000Z",
        monotonicMs: () => 0,
        setTimer: (delayMs, callback) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      },
      ids: { next: (kind) => `${kind}-${++id}` },
      wording: transcriptWording,
    });
    if (!opened.ok) throw new Error(opened.message);
    const { run } = opened;

    const models: TuiModel[] = [];
    let model = EMPTY;
    const observed = (async () => {
      for await (const next of run.events()) {
        model = projectSessionLogEntry(next, model);
        models.push(model);
        if (next.type === "approval_requested") {
          void run.dispatch({
            type: "resolve_approval",
            approvalId: next.data.approvalId,
            decision: "allow",
          });
        }
      }
    })();
    await run.dispatch({ type: "start", task: { objective: "Make the tests pass" } });
    const result = await run.result();
    await observed;

    expect(result.outcome).toBe("succeeded");
    // The overlay was open while the call awaited its Approval.
    expect(models.some((each) => each.pendingApproval?.summary === "Run bun test")).toBe(true);
    // The latest output showed under the call while it executed.
    expect(
      models.some((each) =>
        each.sessionView.some(
          (entry) => entry.kind === "tool_call" && entry.progress === "1 pass\n",
        ),
      ),
    ).toBe(true);
    expect(model).toEqual({
      session: SESSION,
      queue: { items: [] },
      sessionView: [
        { kind: "user", id: "run-1/task", text: "Make the tests pass" },
        {
          kind: "assistant",
          id: "run-1/message/assistant_message-3",
          text: "Running the tests.",
          status: "completed",
        },
        {
          kind: "tool_call",
          id: "run-1/tool_call/tool_call-4",
          toolName: "bash",
          summary: "bun test",
          status: "succeeded",
          result: { content: "1 pass", isError: false },
        },
        {
          kind: "assistant",
          id: "run-1/message/assistant_message-7",
          text: "All tests pass.",
          status: "completed",
        },
        {
          kind: "verification",
          id: "run-1/verification/verification-8",
          status: "succeeded",
          evidence: ["bun test exited 0"],
        },
        {
          kind: "outcome",
          id: "run-1/outcome",
          status: "succeeded",
          workspaceChanged: true,
          partialChangesPossible: false,
        },
      ],
    });
  });

  it("leaves TuiModel.session.usage unchanged on model_turn_completed", () => {
    const initial: TuiModel = deepFreeze({
      sessionView: [],
      session: {
        ...SESSION,
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.002 },
      },
      queue: { items: [] },
    });
    const turnCompleted = event("model_turn_completed", {
      modelTurnId: "t1",
      outcome: "completed",
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        cachedInputTokens: 30,
        cacheWriteTokens: 10,
        cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
      },
    });

    expect(projectSessionLogEntry(turnCompleted, EMPTY)).toBe(EMPTY);
    expect(projectSessionLogEntry(turnCompleted, initial)).toBe(initial);
  });
});

describe("Session Usage types", () => {
  it("keeps SessionUsage and TuiModel's session usage the same type", () => {
    expectTypeOf<SessionUsage>().toEqualTypeOf<NonNullable<TuiModel["session"]["usage"]>>();
  });
});

describe("own-tool renderers (renderCall / renderResult) and notice tones", () => {
  it("runs renderCall and renderResult, enforces the 200-line cap with one meta truncation line, and redacts output", () => {
    const secret = "sk-top-secret";
    const diagnostics: ProjectionDiagnostic[] = [];
    const options = {
      redact: (text: string) => text.replaceAll(secret, "[redacted]"),
      onDiagnostic: (diag: ProjectionDiagnostic) => diagnostics.push(diag),
      renderersOf: (toolName: string) =>
        toolName === "ext_tool"
          ? {
              renderCall: {
                extensionId: "my-ext",
                render: (args: unknown) =>
                  `query=${String((args as { q?: string }).q ?? "")} key=${secret}`,
              },
              renderResult: {
                extensionId: "my-ext",
                render: (
                  details: Readonly<Record<string, unknown>> | undefined,
                  { isError }: { readonly isError: boolean },
                ) => {
                  const count = Number(details?.count ?? 0);
                  return Array.from({ length: count }, (_, i) => [
                    {
                      text: `row ${i + 1} err=${String(isError)} ${secret}`,
                      tone: i === 0 ? ("accent" as const) : undefined,
                    },
                  ]);
                },
              },
            }
          : undefined,
    };

    const queued = event("tool_call_queued", {
      modelTurnId: "t1",
      queueIndex: 0,
      toolCall: {
        id: "c1",
        providerId: "p1",
        name: "ext_tool",
        arguments: JSON.stringify({ q: "hello" }),
      },
    });
    const completed = event("tool_call_completed", {
      toolCallId: "c1",
      outcome: "succeeded",
      result: {
        toolCallId: "c1",
        toolName: "ext_tool",
        content: "plain fallback content",
        isError: false,
        details: { count: 205 },
      },
    });

    let model = projectSessionLogEntry(queued, EMPTY, options);
    model = projectSessionLogEntry(completed, model, options);

    expect(diagnostics).toEqual([]);
    const entry = model.sessionView[0];
    expect(entry?.kind).toBe("tool_call");
    if (entry?.kind !== "tool_call") throw new Error("expected tool_call");
    expect(entry.summary).toBe("query=hello key=[redacted]");
    expect(entry.result?.details?.kind).toBe("extension_lines");
    if (entry.result?.details?.kind !== "extension_lines")
      throw new Error("expected extension_lines");
    // 200 content lines + 1 meta truncation line = 201
    expect(entry.result.details.lines).toHaveLength(MAX_RENDER_RESULT_LINES + 1);
    expect(entry.result.details.lines[0]).toEqual([
      { text: "row 1 err=false [redacted]", tone: "accent" },
    ]);
    expect(entry.result.details.lines[200]).toEqual([{ text: "… 5 more lines", tone: "meta" }]);
  });

  it("falls back to default summary / result.content and records a diagnostic when renderCall or renderResult throws or returns malformed data", () => {
    const diagnostics: ProjectionDiagnostic[] = [];
    const options = {
      onDiagnostic: (diag: ProjectionDiagnostic) => diagnostics.push(diag),
      renderersOf: (toolName: string) => {
        if (toolName === "throwing_tool") {
          return {
            renderCall: {
              extensionId: "outer-ext",
              render: () => {
                throw new Error("boom call");
              },
            },
            renderResult: {
              extensionId: "inner-ext",
              render: () => {
                throw new Error("boom result");
              },
            },
          };
        }
        if (toolName === "malformed_tool") {
          return {
            renderCall: {
              extensionId: "bad-ext",
              render: () => 42 as unknown as string,
            },
            renderResult: {
              extensionId: "bad-ext",
              render: () => [[{ text: "ok", tone: "not-a-tone" }]] as unknown as never,
            },
          };
        }
        return undefined;
      },
    };

    for (const toolName of ["throwing_tool", "malformed_tool"]) {
      const queued = event("tool_call_queued", {
        modelTurnId: "t1",
        queueIndex: 0,
        toolCall: {
          id: `${toolName}-1`,
          providerId: `p-${toolName}-1`,
          name: toolName,
          arguments: JSON.stringify({ x: 1 }),
        },
      });
      const completed = event("tool_call_completed", {
        toolCallId: `${toolName}-1`,
        outcome: "succeeded",
        result: {
          toolCallId: `${toolName}-1`,
          toolName,
          content: "fallback text",
          isError: false,
          details: { ok: true },
        },
      });
      let model = projectSessionLogEntry(queued, EMPTY, options);
      model = projectSessionLogEntry(completed, model, options);
      const entry = model.sessionView[0];
      if (entry?.kind !== "tool_call") throw new Error("expected tool_call");
      expect(entry.summary).toBe("x=1");
      expect(entry.result?.details).toBeUndefined();
      expect(entry.result?.content).toBe("fallback text");
    }

    expect(diagnostics).toHaveLength(4);
    expect(diagnostics[0]).toMatchObject({ extensionId: "outer-ext" });
    expect(diagnostics[0]?.message).toContain("boom call");
    expect(diagnostics[1]).toMatchObject({ extensionId: "inner-ext" });
    expect(diagnostics[1]?.message).toContain("boom result");
    expect(diagnostics[2]?.message).toContain("malformed");
    expect(diagnostics[3]?.message).toContain("malformed");
  });

  it("re-runs renderResult on Resume against stored details when loaded, and falls back to result.content when unloaded", () => {
    const queued = event("tool_call_queued", {
      modelTurnId: "t1",
      queueIndex: 0,
      toolCall: {
        id: "r1",
        providerId: "pr1",
        name: "my_tool",
        arguments: JSON.stringify({ id: 7 }),
      },
    });
    const completed = event("tool_call_completed", {
      toolCallId: "r1",
      outcome: "succeeded",
      result: {
        toolCallId: "r1",
        toolName: "my_tool",
        content: "stored plain content",
        isError: false,
        details: { badge: "resumed-ok" },
      },
    });

    // Resume with extension loaded: renderCall + renderResult re-run against stored details.
    const loadedOptions = {
      renderersOf: (name: string) =>
        name === "my_tool"
          ? {
              renderCall: {
                extensionId: "my-ext",
                render: (args: unknown) => `item #${String((args as { id: number }).id)}`,
              },
              renderResult: {
                extensionId: "my-ext",
                render: (details: Readonly<Record<string, unknown>> | undefined) => [
                  [{ text: String(details?.badge ?? ""), tone: "added" as const }],
                ],
              },
            }
          : undefined,
    };
    const resumedLoaded = projectEntries([queued, completed], EMPTY, loadedOptions);
    const loadedEntry = resumedLoaded.sessionView[0];
    if (loadedEntry?.kind !== "tool_call") throw new Error("expected tool_call");
    expect(loadedEntry.summary).toBe("item #7");
    expect(loadedEntry.result?.details).toEqual({
      kind: "extension_lines",
      lines: [[{ text: "resumed-ok", tone: "added" }]],
    });

    // Resume with extension unloaded: falls back to default summary and result.content.
    const resumedUnloaded = projectEntries([queued, completed], EMPTY, {
      renderersOf: () => undefined,
    });
    const unloadedEntry = resumedUnloaded.sessionView[0];
    if (unloadedEntry?.kind !== "tool_call") throw new Error("expected tool_call");
    expect(unloadedEntry.summary).toBe("id=7");
    expect(unloadedEntry.result?.details).toBeUndefined();
    expect(unloadedEntry.result?.content).toBe("stored plain content");
  });

  describe("Cache Warming notices", () => {
    const options = { cacheWarmingNotices: () => true };

    function warm(
      cost?: number,
      note?: "extension override",
      occurredAt = "2026-12-10T10:00:00.000Z",
    ): SessionLogEntry {
      return {
        type: "usage",
        kind: "cache_warm",
        occurredAt,
        provider: "anthropic",
        model: "claude-haiku-4-5",
        usage: {
          ...usage,
          ...(cost === undefined
            ? {}
            : { cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost } }),
        },
        ...(note === undefined ? {} : { note }),
      };
    }

    it("leaves the model untouched when the setting is off or absent", () => {
      expect(projectSessionLogEntry(warm(0.001), EMPTY)).toBe(EMPTY);
      expect(
        projectTuiSessionLogEntry(warm(0.001), EMPTY, { cacheWarmingNotices: () => false }).model,
      ).toBe(EMPTY);
    });

    it("starts a new streak after a warm while notices are disabled", () => {
      let enabled = true;
      const options = { cacheWarmingNotices: () => enabled };
      const first = projectTuiSessionLogEntry(warm(0.001), EMPTY, options);

      enabled = false;
      const off = projectTuiSessionLogEntry(
        warm(0.004),
        first.model,
        options,
        first.cacheWarmNotice,
      );
      expect(off.model).toBe(first.model);

      enabled = true;
      const on = projectTuiSessionLogEntry(warm(0.002), off.model, options, off.cacheWarmNotice);
      expect(on.model.sessionView).toMatchObject([
        { id: "coding-agent/cache-warm-0", text: "Cache warmed: $0.001" },
        { id: "coding-agent/cache-warm-1", text: "Cache warmed: $0.002" },
      ]);
    });

    it("coalesces matching notes with a stable id and formats the unrounded sum", () => {
      const first = deepFreeze(projectTuiSessionLogEntry(warm(0.001), EMPTY, options));
      const initialNotice = first.model.sessionView[0];
      if (initialNotice?.kind !== "notice") throw new Error("expected notice");
      expect(initialNotice).toMatchObject({
        kind: "notice",
        tone: "meta",
        text: "Cache warmed: $0.001",
      });
      const second = projectTuiSessionLogEntry(
        warm(0.0000004),
        first.model,
        options,
        first.cacheWarmNotice,
      );
      const third = projectTuiSessionLogEntry(
        warm(0.0000004),
        second.model,
        options,
        second.cacheWarmNotice,
      );
      expect(third.model.sessionView).toEqual([
        { ...initialNotice, text: "Cache warmed: $0.001001" },
      ]);

      const replayed = projectEntries(
        [warm(0.001), warm(0.0000004), warm(0.0000004), warm(0.00234, "extension override")],
        EMPTY,
        options,
      );
      expect(replayed.sessionView).toEqual([
        { ...initialNotice, id: "coding-agent/cache-warm-0", text: "Cache warmed: $0.001001" },
        {
          kind: "notice",
          id: "coding-agent/cache-warm-1",
          tone: "meta",
          text: "Cache warmed (extension override): $0.00234",
        },
      ]);
    });

    it("keeps unknown cost within its streak and starts over after a hidden log entry", () => {
      const turn = runEvents()("model_turn_started", {
        modelTurnId: "t1",
        index: 0,
        model: { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" } as never,
      });
      const replayed = projectEntries(
        [
          warm(0.001),
          warm(),
          warm(0.002),
          turn,
          warm(0.002),
          warm(undefined, "extension override"),
        ],
        EMPTY,
        options,
      );
      expect(
        replayed.sessionView.map((entry) => (entry.kind === "notice" ? entry.text : entry.kind)),
      ).toEqual([
        "Cache warmed: cost unknown",
        "Cache warmed: $0.002",
        "Cache warmed (extension override): cost unknown",
      ]);
    });

    it("formats 3-6 decimal places (pads to 3) and keeps very small values", () => {
      expect(projectEntries([warm(0.1)], EMPTY, options).sessionView[0]).toMatchObject({
        text: "Cache warmed: $0.100",
      });
      // Values that round to 0 at 6dp stay at 3dp minimum per ADR §8.
      expect(projectEntries([warm(0.0000001)], EMPTY, options).sessionView[0]).toMatchObject({
        text: "Cache warmed: $0.000",
      });
      expect(projectEntries([warm(0.00123456)], EMPTY, options).sessionView[0]).toMatchObject({
        text: "Cache warmed: $0.001235",
      });
    });

    it("splits the streak when a session_notice is between two warms (live) but coalesces on Resume", () => {
      const notice: SessionLogEntry = {
        type: "session_notice",
        id: "n1",
        text: "binary downloaded",
        tone: "warning",
      };
      const live = projectEntries([warm(0.001), notice, warm(0.002)], EMPTY, options);
      expect(live.sessionView.map((e) => (e.kind === "notice" ? e.text : e.kind))).toEqual([
        "Cache warmed: $0.001",
        "binary downloaded",
        "Cache warmed: $0.002",
      ]);

      expect(new Set(live.sessionView.map((entry) => entry.id)).size).toBe(3);

      // Resume replays only saved log entries; session_notice is not saved.
      const resumed = projectEntries([warm(0.001), warm(0.002)], EMPTY, options);
      expect(resumed.sessionView.map((e) => (e.kind === "notice" ? e.text : e.kind))).toEqual([
        "Cache warmed: $0.003",
      ]);
    });
  });

  it("preserves optional tone on session_notice entries", () => {
    const model = projectSessionLogEntry(
      { type: "session_notice", id: "n1", text: "[ext] alert", tone: "error" },
      EMPTY,
    );
    expect(model.sessionView[0]).toEqual({
      kind: "notice",
      id: "n1",
      text: "[ext] alert",
      tone: "error",
    });
  });

  it("omits extension_message when display is false and emits a plain-text entry when display is true", () => {
    const hidden = projectSessionLogEntry(
      {
        type: "extension_message",
        id: "extension-message-1",
        occurredAt: "2026-12-10T10:00:00.000Z",
        extension: "review-ext",
        customType: "seed",
        content: "Hidden context",
        display: false,
        details: { hidden: true },
      },
      EMPTY,
    );
    expect(hidden).toBe(EMPTY);

    const shown = projectSessionLogEntry(
      {
        type: "extension_message",
        id: "extension-message-2",
        occurredAt: "2026-12-10T10:00:01.000Z",
        extension: "review-ext",
        customType: "summary",
        content: "Review passed",
        display: true,
        details: { checks: 3 },
      },
      EMPTY,
    );
    expect(shown.sessionView).toEqual([
      {
        kind: "extension_message",
        id: "extension-message-2",
        extensionId: "review-ext",
        text: "Review passed",
      },
    ]);
  });
});
