import { describe, expect, it } from "bun:test";
import { cutMiddle, serializeConversation } from "../../src/compaction/serialize.ts";
import { assistant, calls, results, user } from "../support/compaction-messages.ts";

describe("cutMiddle", () => {
  it("keeps a text of at most 2,000 characters", () => {
    const text = "a".repeat(2_000);
    expect(cutMiddle(text)).toBe(text);
  });

  it("keeps the first 1,500 and the last 500 characters of a longer text", () => {
    const text = `${"h".repeat(1_500)}${"m".repeat(1_234)}${"t".repeat(500)}`;
    expect(cutMiddle(text)).toBe(
      `${"h".repeat(1_500)}\n[... 1234 characters cut ...]\n${"t".repeat(500)}`,
    );
  });

  it("counts code points, so a cut never splits a surrogate pair", () => {
    const text = "😀".repeat(2_001);
    const cut = cutMiddle(text);
    expect(cut).toBe(`${"😀".repeat(1_500)}\n[... 1 characters cut ...]\n${"😀".repeat(500)}`);
    expect(cutMiddle("😀".repeat(1_500))).toBe("😀".repeat(1_500));
  });
});

describe("serializeConversation", () => {
  it("labels each entry and puts a blank line between entries", () => {
    const serialized = serializeConversation([
      user("Fix the test."),
      calls(
        { id: "1", name: "read", args: { path: "a.ts" } },
        { id: "2", name: "bash", args: { command: "bun test" } },
      ),
      results({ id: "1", content: "const a = 1;" }, { id: "2", content: "1 fail", isError: true }),
      assistant("Done."),
    ]);
    expect(serialized).toBe(
      [
        "[User]: Fix the test.",
        '[Assistant tool calls]: read({"path":"a.ts"}); bash({"command":"bun test"})',
        "[Tool result]: const a = 1;",
        "[Tool error]: 1 fail",
        "[Assistant]: Done.",
      ].join("\n\n"),
    );
  });

  it("gives an Assistant Message with text and Tool Calls two entries", () => {
    const message = calls({ id: "1", name: "ls", args: {} });
    message.content.unshift({ type: "text", text: "Looking." });
    expect(serializeConversation([message])).toBe(
      "[Assistant]: Looking.\n\n[Assistant tool calls]: ls({})",
    );
  });

  it("cuts Tool Results and Tool Call arguments, but not text from the person or the model", () => {
    const long = "z".repeat(3_000);
    const serialized = serializeConversation([
      user(long),
      calls({ id: "1", name: "write", args: long }),
      results({ id: "1", content: long }),
      assistant(long),
    ]);
    const entries = serialized.split("\n\n");
    expect(entries[0]).toBe(`[User]: ${long}`);
    expect(entries[1]).toBe(`[Assistant tool calls]: write(${cutMiddle(long)})`);
    expect(entries[1]).toContain("[... 1000 characters cut ...]");
    expect(entries[2]).toBe(`[Tool result]: ${cutMiddle(long)}`);
    expect(entries[3]).toBe(`[Assistant]: ${long}`);
  });

  it("leaves out empty text", () => {
    expect(serializeConversation([user(""), assistant("")])).toBe("");
  });
});
