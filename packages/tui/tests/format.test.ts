import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import * as format from "../src/format.ts";
import * as main from "../src/index.ts";

const packageRoot = join(import.meta.dir, "..");

// Coding Agent's headless path imports the formatters through this subpath (ADR 0004 §10).
describe("the @coding-agent/tui/format entry", () => {
  it("resolves to the Ink-free formatter module from a dependent package", () => {
    const dependent = join(packageRoot, "..", "coding-agent");

    expect(Bun.resolveSync("@coding-agent/tui/format", dependent)).toBe(
      join(packageRoot, "src", "format.ts"),
    );
  });

  it("exports the same formatters as the main entry", () => {
    expect(main.formatTokens).toBe(format.formatTokens);
    expect(main.formatCost).toBe(format.formatCost);
  });
});

describe("formatTokens", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1_000, "1.0k"],
    [9_949, "9.9k"],
    [9_950, "10k"],
    [12_345, "12k"],
    [999_499, "999k"],
    [999_500, "1.0M"],
    [1_234_567, "1.2M"],
    [9_949_999, "9.9M"],
    [9_950_000, "10M"],
    [123_456_789, "123M"],
  ])("formats %p tokens as %p", (count, text) => {
    expect(format.formatTokens(count)).toBe(text);
  });
});

describe("formatCost", () => {
  it.each([
    [0, "$0.00"],
    [0.00009, "<$0.0001"],
    [0.0001, "$0.0001"],
    [0.0042, "$0.0042"],
    [0.0099, "$0.0099"],
    [0.01, "$0.010"],
    [0.042, "$0.042"],
    [0.999, "$0.999"],
    [1, "$1.00"],
    [4.2, "$4.20"],
    [99.99, "$99.99"],
    [100, "$100"],
    [142.4, "$142"],
  ])("formats $%p as %p", (usd, text) => {
    expect(format.formatCost(usd)).toBe(text);
  });
});

describe("formatAge", () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const NOW = 1_000_000_000_000;

  it.each([
    [0, "now"],
    [59_999, "now"],
    [MINUTE, "1m ago"],
    [59 * MINUTE, "59m ago"],
    [2 * HOUR, "2h ago"],
    [DAY, "1d ago"],
    [6 * DAY, "6d ago"],
    [14 * DAY, "2w ago"],
    [60 * DAY, "2mo ago"],
    [400 * DAY, "1y ago"],
  ])("writes an activity %p ms ago as %p", (elapsed, text) => {
    expect(format.formatAge(NOW - elapsed, NOW)).toBe(text);
  });

  it("reads a time after now as now", () => {
    expect(format.formatAge(NOW + HOUR, NOW)).toBe("now");
  });
});
