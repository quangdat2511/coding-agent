// Reading what a git command printed, for the Worktree modules.

// The lines that are not blank, trimmed.
export const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export const firstLineOf = (text: string): string => lines(text)[0] ?? "";
