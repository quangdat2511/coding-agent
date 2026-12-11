import type { Message } from "@coding-agent/ai";

// ADR 0013 §9. Bash and test output puts its verdict at the end, so a long text keeps both ends.
const MAX_CHARACTERS = 2_000;
const HEAD_CHARACTERS = 1_500;
const TAIL_CHARACTERS = MAX_CHARACTERS - HEAD_CHARACTERS;

/**
 * The text blocks of a message, one per line, or its string content. Tool Calls and Tool Results
 * are left out.
 */
export function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/**
 * Keeps at most 2,000 characters of a Tool Result or of Tool Call arguments: the first 1,500 and
 * the last 500, with a marker that counts the characters cut. Characters are Unicode code points,
 * so a cut never splits a surrogate pair.
 */
export function cutMiddle(text: string): string {
  // A string of at most 2,000 UTF-16 code units holds at most 2,000 code points.
  if (text.length <= MAX_CHARACTERS) return text;
  const characters = Array.from(text);
  if (characters.length <= MAX_CHARACTERS) return text;
  const cut = characters.length - MAX_CHARACTERS;
  return (
    characters.slice(0, HEAD_CHARACTERS).join("") +
    `\n[... ${cut} characters cut ...]\n` +
    characters.slice(-TAIL_CHARACTERS).join("")
  );
}

/**
 * The replaced messages as labeled text for the summary request (ADR 0013 §9), with a blank line
 * between entries. A user message gives one `[User]` entry for its text and one `[Tool result]` or
 * `[Tool error]` entry for each Tool Result. An Assistant Message gives one `[Assistant]` entry for
 * its text and one `[Assistant tool calls]` entry for all its Tool Calls. Text from the person and
 * from the model is not cut. The caller leaves out a previous Compaction Summary, and escapes the
 * result as the summary request's blocks need.
 */
export function serializeConversation(messages: readonly Message[]): string {
  const entries: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = textOf(message);
      if (text.length > 0) entries.push(`[User]: ${text}`);
      if (typeof message.content === "string") continue;
      for (const block of message.content) {
        if (block.type !== "tool_result") continue;
        const label = block.isError ? "Tool error" : "Tool result";
        entries.push(`[${label}]: ${cutMiddle(block.content)}`);
      }
      continue;
    }
    const text = textOf(message);
    if (text.length > 0) entries.push(`[Assistant]: ${text}`);
    const calls = message.content.flatMap((block) =>
      block.type === "tool_call" ? [`${block.name}(${cutMiddle(block.arguments)})`] : [],
    );
    if (calls.length > 0) entries.push(`[Assistant tool calls]: ${calls.join("; ")}`);
  }
  return entries.join("\n\n");
}
