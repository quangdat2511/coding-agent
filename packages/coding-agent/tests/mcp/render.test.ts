import { describe, expect, it } from "bun:test";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import {
  createMcpProgressTracker,
  mcpResultDetails,
  renderMcpCall,
  renderMcpResult,
} from "../../src/mcp/render.ts";

const SECRET = "tok_0123456789abcdef";
const { redact } = createAddOnlyRedactor([{ reveal: () => SECRET }]);
const LABEL = "mcp:docs/search";

const textOf = (lines: ReturnType<typeof renderMcpResult>) =>
  lines.map((line) => line.map(({ text }) => text).join(""));

describe("renderMcpCall", () => {
  it("shows the label and one line of arguments", () => {
    expect(renderMcpCall(LABEL, { q: "a\nb", n: 1 }, redact)).toBe(
      'mcp:docs/search {"q":"a\\nb","n":1}',
    );
    expect(renderMcpCall(LABEL, {}, redact)).toBe("mcp:docs/search");
  });

  it("redacts before it shortens, so no part of a secret at the cut is left", () => {
    for (let padding = 80; padding < 130; padding += 1) {
      const rendered = renderMcpCall(LABEL, { q: "x".repeat(padding) + SECRET }, redact);
      expect(rendered).not.toContain("tok_");
      expect(rendered.length).toBeLessThanOrEqual(LABEL.length + 1 + 120);
    }
  });
});

describe("renderMcpResult", () => {
  it("shows a status line and the content", () => {
    const lines = renderMcpResult(LABEL, mcpResultDetails("one\ntwo\u001b[31m", redact), {
      isError: false,
    });
    expect(textOf(lines)).toEqual(["mcp:docs/search done", "one", "two[31m"]);
  });

  it("stays within 200 lines and counts what it leaves out", () => {
    const content = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n");
    const lines = renderMcpResult(LABEL, mcpResultDetails(content, redact), { isError: false });
    expect(lines).toHaveLength(200);
    expect(textOf(lines).slice(-2)).toEqual(["line 198", "… 302 more lines"]);
  });

  it("keeps the details of a full 40 KiB result small enough to be saved", () => {
    // Agent Core drops details over 40 KiB.
    for (const content of ["漢".repeat(13_000), "漢\n".repeat(10_000), "\u0001".repeat(40_000)]) {
      expect(Buffer.byteLength(JSON.stringify(mcpResultDetails(content, redact)))).toBeLessThan(
        40_960,
      );
    }
  });

  it("shows a failed call, and details of another shape, by the status line alone", () => {
    expect(renderMcpResult(LABEL, undefined, { isError: true })).toEqual([
      [{ text: "mcp:docs/search failed", tone: "error" }],
    ]);
    expect(
      textOf(renderMcpResult(LABEL, { lines: "no", omittedLines: "no" }, { isError: false })),
    ).toEqual(["mcp:docs/search done"]);
  });
});

describe("createMcpProgressTracker", () => {
  function setup() {
    // Stands for the one working message every Extension writes to.
    const shown: { message: string | undefined } = { message: undefined };
    const tracker = createMcpProgressTracker({
      workingMessage: {
        current: () => shown.message,
        set: (text) => {
          shown.message = text;
        },
      },
      redact,
    });
    return { shown, tracker };
  }

  it("shows one operation and leaves out the fields the server did not send", () => {
    const { shown, tracker } = setup();
    const operation = tracker.begin("docs", "search");
    expect(shown.message).toBeUndefined();
    const cases = [
      [{ message: "Indexing", progress: 2, total: 5 }, "MCP docs/search: Indexing (40%)"],
      [{ message: "Indexing", progress: 2 }, "MCP docs/search: Indexing"],
      [{ progress: 7, total: 5 }, "MCP docs/search (100%)"],
      [{ progress: 1, total: 0 }, "MCP docs/search"],
      [{ message: " \n ", progress: Number.NaN, total: 5 }, "MCP docs/search"],
      [{ message: `a\nb ${SECRET}` }, "MCP docs/search: a b [redacted]"],
      [{ message: "tok_0123\u0007456789abcdef" }, "MCP docs/search: [redacted]"],
    ] as const;
    for (const [progress, expected] of cases) {
      operation.update(progress);
      expect(shown.message).toBe(expected);
    }
    operation.end();
    expect(shown.message).toBeUndefined();
  });

  it("shows the most recently updated operation and counts the others", () => {
    const { shown, tracker } = setup();
    const a = tracker.begin("docs", "search");
    const b = tracker.begin("docs", "search");
    const c = tracker.begin("db", "query");
    a.update({ message: "a1" });
    b.update({ message: "b1" });
    expect(shown.message).toBe("MCP docs/search: b1 (+1 more)");
    c.update({ message: "c1" });
    a.update({ message: "a2" });
    expect(shown.message).toBe("MCP docs/search: a2 (+2 more)");
    a.end();
    expect(shown.message).toBe("MCP db/query: c1 (+1 more)");
    c.end();
    expect(shown.message).toBe("MCP docs/search: b1");
    b.end();
    expect(shown.message).toBeUndefined();
  });

  it("never clears or replaces another Extension's message when an operation ends", () => {
    const { shown, tracker } = setup();
    const a = tracker.begin("docs", "search");
    const b = tracker.begin("db", "query");
    a.update({ message: "a" });
    b.update({ message: "b" });
    shown.message = "Deploying";
    b.end();
    expect(shown.message).toBe("Deploying");
    a.end();
    expect(shown.message).toBe("Deploying");
  });

  it("does not bring back a message that was cleared when the Agent Run ended", () => {
    const { shown, tracker } = setup();
    const a = tracker.begin("docs", "search");
    const b = tracker.begin("db", "query");
    a.update({ message: "a" });
    b.update({ message: "b" });
    shown.message = undefined;
    b.end();
    expect(shown.message).toBeUndefined();
  });

  it("ignores progress that arrives after the operation ended", () => {
    const { shown, tracker } = setup();
    const operation = tracker.begin("docs", "search");
    operation.update({ message: "a" });
    operation.end();
    operation.update({ message: "late" });
    expect(shown.message).toBeUndefined();
    operation.end();
    expect(shown.message).toBeUndefined();
  });

  it("does not let a stale UI fail the tool call", () => {
    const stale = () => {
      throw new Error("Context handle is stale");
    };
    const tracker = createMcpProgressTracker({
      workingMessage: { current: stale, set: stale },
      redact,
    });
    const operation = tracker.begin("docs", "search");
    expect(() => {
      operation.update({ message: "a" });
      operation.end();
    }).not.toThrow();
  });
});
