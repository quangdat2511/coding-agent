import { expect } from "bun:test";

// The last activity of a candidate, such as "3d ago", which depends on the day a test runs.
export const anyAge = expect.stringMatching(/^(?:now|\d+[mhd] ago)$/);

// The candidate rows of a `--session` refusal, each cut into its columns.
export const candidateRowsOf = (shown: string): string[][] =>
  shown
    .split("\n")
    .filter((line) => line.startsWith("  "))
    .map((line) => line.trim().split(/ {2,}/));
