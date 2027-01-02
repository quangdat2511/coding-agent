import { describe, expect, it } from "bun:test";
import type { RunEvent } from "@coding-agent/agent-core";
import { redactSessionLogEntry } from "../src/stored-events.ts";

describe("redacting a Session log entry", () => {
  it("keeps the field names of a progress update when a secret matches part of them", () => {
    const progress = {
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-12-31T08:00:00.000Z",
      type: "tool_execution_progress",
      data: { toolCallId: "call-1", update: { output: "Bytes sent", outputBytes: 10 } },
    } as unknown as RunEvent;

    const redacted = redactSessionLogEntry(progress, (text) =>
      text.replaceAll("Bytes", "[REDACTED]"),
    );

    expect(redacted).toMatchObject({
      data: { update: { output: "[REDACTED] sent", outputBytes: 10 } },
    });
  });

  it("keeps the field names of a refused start when a secret matches part of them", () => {
    const refusedStart = { itemIds: ["item-1"], message: "No model fits." };
    const notice = {
      type: "session_notice",
      id: "notice-1",
      text: "Refused.",
      refusedStart,
    } as const;

    const redacted = redactSessionLogEntry(notice, (text) =>
      text.replaceAll("Start", "[REDACTED]").replaceAll("item", "[REDACTED]"),
    );

    expect(redacted).toMatchObject({ refusedStart });
  });

  it("keeps the textField name of a Reasoning Block when a secret matches part of it", () => {
    const record = {
      record: "message",
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Think", api: "chat_completions", textField: "reasoning" },
        ],
      },
    } as unknown as RunEvent;

    const redacted = redactSessionLogEntry(record, (text) =>
      text.replaceAll("textF", "[REDACTED]"),
    );

    expect(redacted).toMatchObject({
      message: { content: [{ textField: "reasoning" }] },
    });
  });
});
