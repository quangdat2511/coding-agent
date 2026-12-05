// Until the naming request lands (ADR 0009 §4.10), the Session name is the first non-empty line of
// its first Coding Task with whitespace collapsed. The TUI cuts it to the row width.
export function provisionalSessionName(task: string): string {
  const line = task.split(/\r\n?|\n/).find((candidate) => candidate.trim() !== "") ?? "";
  return line.replace(/\s+/g, " ").trim();
}

const QUOTED_NAME_LENGTH = 60;

export function quotedSessionName(name: string): string {
  const characters = Array.from(name);
  return characters.length <= QUOTED_NAME_LENGTH
    ? `"${name}"`
    : `"${characters.slice(0, QUOTED_NAME_LENGTH - 1).join("")}…"`;
}
