import { mkdir, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { RunEventType } from "@coding-agent/agent-core";
import type { ReasoningBlock } from "@coding-agent/ai";
import type { SessionFileOptions } from "../../src/session-file.ts";
import { type LockRecord, nodeHostProbes } from "../../src/session-lock.ts";
import { sessionFileName } from "../../src/sessions-folder.ts";

export const SAVED_SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
const CREATED_AT = "2026-12-02T10:43:07.910Z";

export const sessionFileOptions = (
  folder: string,
  overrides: Partial<SessionFileOptions> = {},
): SessionFileOptions => ({
  folder,
  sessionId: SAVED_SESSION_ID,
  createdAt: CREATED_AT,
  repoRoot: "/repo",
  systemPrompt: "Test.",
  toolNames: ["read", "bash"],
  codingAgent: { version: "0.3.0", commit: "abc1234" },
  redact: (text) => text,
  ...overrides,
});

export interface SavedLine {
  readonly schemaVersion: number;
  readonly record: string;
  readonly [field: string]: unknown;
}

export async function sessionFileNames(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
}

export async function savedLines(folder: string, sessionId?: string): Promise<SavedLine[]> {
  const files = await sessionFileNames(folder);
  const [name, ...others] =
    sessionId === undefined ? files : files.filter((file) => file.endsWith(`_${sessionId}.jsonl`));
  if (name === undefined || others.length > 0) {
    throw new Error(`expected one Session file, found ${[name, ...others].join(", ")}`);
  }
  const text = await Bun.file(join(folder, name)).text();
  if (!text.endsWith("\n")) throw new Error(`the last line of ${name} is cut`);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line));
}

export const recordLine = (record: string, fields: object): string =>
  JSON.stringify({ schemaVersion: 1, record, ...fields });

export const compactionLine = (fields: object): string =>
  JSON.stringify({ schemaVersion: 2, record: "compaction", ...fields });

// The usage of the summary request of a compaction (ADR 0013).
export const compactionUsage = { inputTokens: 900, outputTokens: 120 };

// The fields of a compaction that completed with these notes, for a `compaction_completed` Run
// Event or a compaction line. A file name with `<` and `>` shows that the page escapes it.
export const completedCompaction = (notes: string) => ({
  outcome: "completed",
  summary: { role: "user", content: "<compaction_summary>notes</compaction_summary>" },
  cutPoint: 1,
  usage: compactionUsage,
  details: {
    notes,
    readFiles: ["src/login.ts", "docs/<design>.md"],
    modifiedFiles: ["src/redirect.ts"],
    contextTokensBefore: 180_000,
    contextTokensAfter: 24_000,
  },
});

export const headerLine = (sessionId: string, repoRoot: string): string =>
  recordLine("header", { sessionId, createdAt: CREATED_AT, repoRoot });

export const promptLine = (fields: object = {}): string =>
  recordLine("system_prompt", {
    occurredAt: CREATED_AT,
    text: "Test.",
    codingAgent: { version: "0.3.0", commit: "abc1234" },
    tools: ["bash", "read"],
    ...fields,
  });

export const eventLine = (
  runId: string,
  sequence: number,
  time: string,
  type: RunEventType,
  data: object,
): string =>
  recordLine("event", { runId, sequence, occurredAt: `2026-12-02T${time}.000Z`, type, data });

// A Coding Task that one Model Turn answers with "Done.", from `<minute>:00` to `<minute>:09`.
export function runLines(
  runId: string,
  objective: string,
  minute: string,
  {
    model = { id: "scripted-1", name: "Scripted", provider: "scripted" },
    reasoning = [] as readonly ReasoningBlock[],
  } = {},
): string[] {
  const modelTurnId = "turn-1";
  const messageId = "message-1";
  const usage = { inputTokens: 1, outputTokens: 1 };
  const message = {
    role: "assistant",
    content: [...reasoning, { type: "text", text: "Done." }],
    model: model.id,
    finishReason: { reason: "end_turn", rawReason: "end_turn" },
    usage,
  };
  const event = (sequence: number, type: RunEventType, data: object) =>
    eventLine(runId, sequence, `${minute}:0${sequence}`, type, data);
  return [
    event(1, "run_started", { task: { objective }, carriedMessages: 0 }),
    event(2, "model_turn_started", { modelTurnId, index: 0, model }),
    event(3, "assistant_message_started", { modelTurnId, messageId }),
    event(5, "assistant_message_completed", { messageId, outcome: "completed", message }),
    event(6, "candidate_completion_detected", { modelTurnId, messageId }),
    event(7, "model_turn_completed", { modelTurnId, outcome: "completed", usage }),
    event(9, "run_settled", {
      result: {
        outcome: "succeeded",
        usage,
        workspaceChanged: false,
        partialChangesPossible: false,
        lastSequence: 9,
      },
    }),
  ];
}

export function cutOffRunLines(
  runId: string,
  objective: string,
  minute: string,
  providerIds: readonly string[],
): string[] {
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "Running the tests." },
      ...providerIds.map((toolCallId) => ({
        type: "tool_call",
        toolCallId,
        name: "bash",
        arguments: '{"command":"bun test"}',
      })),
    ],
    model: "scripted-1",
    finishReason: { reason: "tool_call", rawReason: "tool_use" },
    usage: { inputTokens: 1, outputTokens: 1 },
  };
  return [
    ...runLines(runId, objective, minute).slice(0, 3),
    eventLine(runId, 5, `${minute}:05`, "assistant_message_completed", {
      messageId: "message-1",
      outcome: "completed",
      message,
    }),
  ];
}

export const queuedLine = (
  runId: string,
  sequence: number,
  time: string,
  toolCallId: string,
  providerId: string,
): string =>
  eventLine(runId, sequence, time, "tool_call_queued", {
    modelTurnId: "turn-1",
    queueIndex: 0,
    toolCall: {
      id: toolCallId,
      providerId,
      name: "bash",
      arguments: '{"command":"bun test"}',
    },
  });

export async function writeSessionLines(
  folder: string,
  sessionId: string,
  lines: readonly string[],
  end = "\n",
): Promise<string> {
  const path = join(folder, sessionFileName(CREATED_AT, sessionId));
  await mkdir(folder, { recursive: true });
  await writeFile(path, lines.join("\n") + end);
  return path;
}

// The lock of another process: by default a live one on this host, when its `pid` is.
export async function writeLockOf(
  folder: string,
  repoRoot: string,
  sessionId: string,
  owner: Partial<LockRecord>,
): Promise<string> {
  const path = join(folder, `${sessionId}.lock`);
  await mkdir(folder, { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 1,
      instanceId: crypto.randomUUID(),
      pid: process.ppid,
      hostname: hostname(),
      bootTime: nodeHostProbes.bootTime(),
      repoRoot,
      sessionId,
      acquiredAt: Date.now(),
      ...owner,
    }),
  );
  return path;
}

// The writers of the selection and the Coding Tasks, for a SessionFile that saves nothing.
export const noSubmissionRecords = {
  saveSystemPrompt: () => {},
  saveSelection: () => {},
  saveSubmitted: () => {},
  saveNotStarted: () => {},
  saveRoutingCallStarted: () => {},
  saveRoutingCallCompleted: () => {},
};
