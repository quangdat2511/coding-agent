import { afterEach, describe, expect, it } from "bun:test";
import stringWidth from "string-width";
import * as publicApi from "../src/index.ts";
import { PROGRESS_ROWS } from "../src/rows.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal } from "./support/terminal.ts";
import {
  FOOTER_HEIGHT,
  FRAME_COLUMNS,
  HEADER_HEIGHT,
  mountOn,
  prompt,
  SESSION,
  unmountTui,
  usageRow,
  viewport,
} from "./support/tui.ts";

// The width inside the frame, and the width and height of the terminal.
const COLUMNS = 80;
const WIDTH = COLUMNS + FRAME_COLUMNS;
const ROWS = 24;

const TASK = "Sửa test đang lỗi trong src/math.ts";

// These tests press no keys, so the TUI never calls a handler.
function mount(
  sessionView: readonly SessionViewEntry[],
  terminal = createTestTerminal(WIDTH, ROWS),
) {
  return { tui: mountOn(terminal, { sessionView }), terminal };
}

// A border row with its left and right text, as the frame draws it at WIDTH columns.
function border(corners: string, left: string, right = ""): string {
  const rightText = right === "" ? "" : ` ${right} `;
  const dashes = WIDTH - 4 - stringWidth(left) - 2 - stringWidth(rightText);
  return `${corners[0]}─ ${left} ${"─".repeat(dashes)}${rightText}─${corners[1]}`;
}

// A row inside the side borders.
function framed(text: string): string {
  return `│ ${text}${" ".repeat(COLUMNS - stringWidth(text))} │`;
}

// The whole visible screen while the TUI runs with no run shown: the top border, the given Session
// view rows and empty rows down to the separator, then the empty Prompt, Session Usage and the
// bottom border with the key hints.
function screenOf(...rows: string[]): string[] {
  return screenOfRows(ROWS, ...rows);
}

function screenOfRows(screenRows: number, ...rows: string[]): string[] {
  const sessionView = shellScreenRows(screenRows, ...rows).slice(
    0,
    screenRows - HEADER_HEIGHT - FOOTER_HEIGHT,
  );
  return [
    border("╭╮", "/repo · google/gemini-test", "● idle"),
    ...sessionView.map(framed),
    `├${"─".repeat(WIDTH - 2)}┤`,
    framed("›"),
    framed("↑0 ↓0"),
    border("╰╯", "Enter run · Ctrl+R resume · Ctrl+N new · Esc Esc quit"),
  ];
}

// The whole visible screen without the TUI: the given rows, then empty rows to the bottom.
function shellScreen(...rows: string[]): string[] {
  return shellScreenRows(ROWS, ...rows);
}

function shellScreenRows(screenRows: number, ...rows: string[]): string[] {
  return [...rows, ...Array.from({ length: screenRows - rows.length }, () => "")];
}

afterEach(unmountTui);

describe("renderTui", () => {
  it("draws user messages, assistant text, Tool Calls and Tool Results", async () => {
    const { tui, terminal } = mount([
      { kind: "user", id: "task", text: TASK },
      {
        kind: "assistant",
        id: "message-1",
        text: "I'll read the file first.",
        status: "completed",
      },
      {
        kind: "tool_call",
        id: "call-1",
        toolName: "read",
        summary: "src/math.ts",
        status: "succeeded",
        result: {
          content: "1 | export const add = (a: number, b: number) => a - b;",
          isError: false,
        },
      },
      { kind: "tool_call", id: "call-2", toolName: "bash", summary: "bun test", status: "queued" },
    ]);
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOf(
        `› ${TASK}`,
        "",
        "assistant [completed]",
        "I'll read the file first.",
        "",
        "read src/math.ts [succeeded]",
        "  1 | export const add = (a: number, b: number) => a - b;",
        "",
        "bash bun test [queued]",
      ),
    );
  });

  it("shows every status, Tool Result, error code and truncation as text", async () => {
    const terminal = createTestTerminal(WIDTH, ROWS + 1);
    const { tui } = mount(
      [
        { kind: "assistant", id: "a-1", text: "Reading", status: "streaming" },
        { kind: "assistant", id: "a-2", text: "Stopped", status: "cancelled" },
        { kind: "assistant", id: "a-3", text: "Provider error", status: "failed" },
        {
          kind: "tool_call",
          id: "t-1",
          toolName: "bash",
          summary: "bun test",
          status: "executing",
        },
        {
          kind: "tool_call",
          id: "t-2",
          toolName: "bash",
          summary: "bun test",
          status: "failed",
          result: {
            content: "1 fail",
            isError: true,
            errorCode: "NON_ZERO_EXIT",
            truncated: true,
          },
        },
        {
          kind: "tool_call",
          id: "t-3",
          toolName: "write",
          summary: "src/math.ts",
          status: "denied",
          result: { content: "Approval denied", isError: true, errorCode: "APPROVAL_DENIED" },
        },
        {
          kind: "tool_call",
          id: "t-4",
          toolName: "edit",
          summary: "src/math.ts",
          status: "skipped",
          skipReason: "CANCELLED",
        },
        {
          kind: "tool_call",
          id: "t-5",
          toolName: "bash",
          summary: "sleep 60",
          status: "cancelled",
        },
      ],
      terminal,
    );
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOfRows(
        ROWS + 1,
        "assistant [streaming]",
        "Reading",
        "",
        "assistant [cancelled]",
        "Stopped",
        "",
        "assistant [failed]",
        "Provider error",
        "",
        "bash bun test [executing]",
        "",
        "bash bun test [failed, NON_ZERO_EXIT, truncated]",
        "  1 fail",
        "",
        "write src/math.ts [denied, APPROVAL_DENIED]",
        "  Approval denied",
        "",
        "edit src/math.ts [skipped, CANCELLED]",
        "",
        "bash sleep 60 [cancelled]",
      ),
    );
  });

  it("shows the Closing Tool Result of a skipped or a stopped call on its row", async () => {
    const { tui, terminal } = mount([
      {
        kind: "tool_call",
        id: "t-1",
        toolName: "edit",
        summary: "src/math.ts",
        status: "skipped",
        skipReason: "CANCELLED",
        result: { content: "Not run: the Coding Task was cancelled first.", isError: true },
      },
      {
        kind: "tool_call",
        id: "t-2",
        toolName: "bash",
        summary: "sleep 60",
        status: "cancelled",
        result: { content: "Stopped: the call returned no result.", isError: true },
      },
    ]);
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOf(
        "edit src/math.ts [skipped, CANCELLED]",
        "  Not run: the Coding Task was cancelled first.",
        "",
        "bash sleep 60 [cancelled]",
        "  Stopped: the call returned no result.",
      ),
    );
  });

  it("shows reasoning before the text, indented under the header", async () => {
    const { tui, terminal } = mount([
      {
        kind: "assistant",
        id: "a-1",
        reasoning: "The test expects a sum.",
        text: "I'll fix add.",
        status: "streaming",
      },
    ]);
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOf("assistant [streaming]", "  The test expects a sum.", "I'll fix add."),
    );
  });

  it("shows the last rows of an executing call's progress, and its result once it completes", async () => {
    const progress = `${Array.from({ length: 8 }, (_, line) => `line ${line + 1}`).join("\n")}\n`;
    const running: SessionViewEntry = {
      kind: "tool_call",
      id: "t-1",
      toolName: "bash",
      summary: "bun test",
      status: "executing",
      progress,
    };
    const { tui, terminal } = mount([running]);
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOf(
        "bash bun test [executing]",
        ...Array.from({ length: PROGRESS_ROWS }, (_, row) => `  line ${row + 4}`),
      ),
    );

    tui.update({
      sessionView: [
        {
          kind: "tool_call",
          id: "t-1",
          toolName: "bash",
          summary: "bun test",
          status: "succeeded",
          result: { content: "8 pass", isError: false },
        },
      ],
    });
    await tui.flush();

    expect(terminal.screen()).toEqual(screenOf("bash bun test [succeeded]", "  8 pass"));
  });

  it.each([
    { workspaceChanged: true, workspace: "  workspace changed, partial changes possible" },
    { workspaceChanged: false, workspace: "  partial changes possible" },
  ])(
    "never calls the workspace of an interrupted Agent Run unchanged (changed: $workspaceChanged)",
    async ({ workspaceChanged, workspace }) => {
      const { tui, terminal } = mount([
        {
          kind: "outcome",
          id: "o-1",
          status: "interrupted",
          workspaceChanged,
          partialChangesPossible: true,
        },
      ]);
      await tui.flush();

      expect(terminal.screen()).toEqual(screenOf("run [interrupted]", workspace));
    },
  );

  it("shows Verification, notices and the settled outcome of an Agent Run", async () => {
    const { tui, terminal } = mount([
      { kind: "verification", id: "v-1", status: "running" },
      {
        kind: "verification",
        id: "v-2",
        status: "continue",
        evidence: ["bun test exited 1"],
      },
      { kind: "notice", id: "n-1", text: "limit reached: maxToolCalls (observed 101, limit 100)" },
      {
        kind: "outcome",
        id: "o-1",
        status: "failed",
        failure: { code: "LIMIT_EXCEEDED", message: "Tool Call limit exceeded" },
        workspaceChanged: true,
        partialChangesPossible: true,
      },
      {
        kind: "outcome",
        id: "o-2",
        status: "succeeded",
        workspaceChanged: false,
        partialChangesPossible: false,
      },
    ]);
    await tui.flush();

    expect(terminal.screen()).toEqual(
      screenOf(
        "verification [running]",
        "",
        "verification [continue]",
        "  bun test exited 1",
        "",
        "limit reached: maxToolCalls (observed 101, limit 100)",
        "",
        "run [failed, LIMIT_EXCEEDED]",
        "  Tool Call limit exceeded",
        "  workspace changed, partial changes possible",
        "",
        "run [succeeded]",
        "  workspace unchanged",
      ),
    );
  });

  it("redraws in place on every update without duplicating content", async () => {
    const task: SessionViewEntry = { kind: "user", id: "task", text: TASK };
    const { tui, terminal } = mount([task]);
    await tui.flush();
    expect(terminal.screen()).toEqual(screenOf(`› ${TASK}`));

    // Updates between two frames collapse into one frame showing the latest model.
    for (const text of ["I'll", "I'll read", "I'll read the file first."]) {
      tui.update({
        sessionView: [task, { kind: "assistant", id: "m-1", text, status: "streaming" }],
      });
    }
    await tui.flush();
    expect(terminal.screen()).toEqual(
      screenOf(`› ${TASK}`, "", "assistant [streaming]", "I'll read the file first."),
    );

    const message: Extract<SessionViewEntry, { kind: "assistant" }> = {
      kind: "assistant",
      id: "m-1",
      text: "I'll read the file first.",
      status: "completed",
    };
    const read = {
      kind: "tool_call",
      id: "c-1",
      toolName: "read",
      summary: "src/math.ts",
    } as const;
    const steps: { sessionView: SessionViewEntry[]; screen: string[] }[] = [
      {
        sessionView: [task, message, { ...read, status: "queued" }],
        screen: screenOf(
          `› ${TASK}`,
          "",
          "assistant [completed]",
          "I'll read the file first.",
          "",
          "read src/math.ts [queued]",
        ),
      },
      {
        sessionView: [task, message, { ...read, status: "executing" }],
        screen: screenOf(
          `› ${TASK}`,
          "",
          "assistant [completed]",
          "I'll read the file first.",
          "",
          "read src/math.ts [executing]",
        ),
      },
      {
        sessionView: [
          task,
          message,
          {
            ...read,
            status: "succeeded",
            result: { content: "1 | export const add = (a, b) => a - b;", isError: false },
          },
        ],
        screen: screenOf(
          `› ${TASK}`,
          "",
          "assistant [completed]",
          "I'll read the file first.",
          "",
          "read src/math.ts [succeeded]",
          "  1 | export const add = (a, b) => a - b;",
        ),
      },
      {
        // Shorter lines and fewer rows must not leave characters from the previous frame behind.
        sessionView: [task, { ...message, text: "Done.", status: "failed" }],
        screen: screenOf(`› ${TASK}`, "", "assistant [failed]", "Done."),
      },
    ];
    for (const step of steps) {
      tui.update({ sessionView: step.sessionView });
      await tui.flush();
      expect(terminal.screen()).toEqual(step.screen);
    }

    expect(terminal.terminal.buffer.active.type).toBe("alternate");
    expect(terminal.terminal.buffer.active.baseY).toBe(0);
  });

  it("restores the main screen, cursor, and mouse mode after unmount", async () => {
    const terminal = createTestTerminal(WIDTH, ROWS);
    await terminal.print("$ coding-agent\n");
    const crashMonitors = process.listenerCount("uncaughtExceptionMonitor");
    const { stdout } = terminal.streams;
    const write = stdout.write;
    const mouseResetsWhileRaw: boolean[] = [];
    stdout.write = (chunk: unknown, ...options: unknown[]) => {
      for (const mode of [1000, 1006]) {
        if (String(chunk).includes(`\u001b[?${mode}l`)) {
          mouseResetsWhileRaw.push(terminal.isRawMode());
        }
      }
      return Reflect.apply(write, stdout, [chunk, ...options]);
    };
    const { tui } = mount([{ kind: "user", id: "task", text: TASK }], terminal);
    await tui.flush();
    expect(terminal.terminal.buffer.active.type).toBe("alternate");
    expect(terminal.terminal.modes.mouseTrackingMode).toBe("vt200");
    expect(await terminal.isDecModeSet(1006)).toBe(true);
    // While the TUI draws, the cursor sits in the empty Prompt, after its marker.
    expect(await terminal.cursorAt()).toEqual([ROWS - 3, 4]);

    await tui.unmount();

    expect(terminal.terminal.buffer.active.type).toBe("normal");
    expect(terminal.terminal.modes.mouseTrackingMode).toBe("none");
    expect(await terminal.isDecModeSet(1006)).toBe(false);
    expect(mouseResetsWhileRaw).toEqual([true, true]);
    expect(terminal.isRawMode()).toBe(false);
    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(crashMonitors);
    expect(await terminal.isCursorVisible()).toBe(true);
    expect(terminal.screen()).toEqual(shellScreen("$ coding-agent"));
    expect(terminal.terminal.buffer.active.cursorY).toBe(1);
  });

  it.each(["exit", "crash"])("resets mouse modes before raw mode on process %s", async (ending) => {
    const script = String.raw`
      import { writeSync } from "node:fs";
      import { mountTui } from ${JSON.stringify(import.meta.resolve("../src/render.tsx"))};
      import { createTestTerminal } from ${JSON.stringify(import.meta.resolve("./support/terminal.ts"))};
      const terminal = createTestTerminal(40, 10);
      const { stdout } = terminal.streams;
      const write = stdout.write;
      stdout.write = (chunk, ...options) => {
        for (const mode of [1000, 1006]) {
          if (String(chunk).includes("\u001b[?" + mode + "l")) {
            writeSync(1, mode + ":" + terminal.isRawMode() + "\n");
          }
        }
        return Reflect.apply(write, stdout, [chunk, ...options]);
      };
      const tui = mountTui({
        model: { sessionView: [], session: { id: "s", name: "", root: "/repo", model: { provider: "p", id: "m" } }, queue: { items: [] } },
        handlers: { onAction: async () => ({ ok: true }) },
        keySet: "standard",
        hints: "words",
      }, terminal.streams);
      await tui.flush();
      if (${JSON.stringify(ending)} === "exit") process.exit(0);
      setTimeout(() => { throw new Error("synthetic terminal crash"); }, 0);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [output, diagnostic, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(ending === "exit" ? 0 : 1);
    if (ending === "crash") expect(diagnostic).toContain("error: synthetic terminal crash");
    expect(output.match(/100[06]:(?:true|false)/g)).toEqual(["1000:true", "1006:true"]);
  });

  it("starts the Session view on the first row when the shell left the cursor lower", async () => {
    const terminal = createTestTerminal(WIDTH, ROWS);
    const shellOutput = Array.from({ length: 10 }, (_, index) => `shell line ${index + 1}`);
    await terminal.print(`${shellOutput.join("\n")}\n`);
    expect(terminal.terminal.buffer.active.cursorY).toBe(10);

    const { tui } = mount([{ kind: "user", id: "task", text: TASK }], terminal);
    await tui.flush();

    expect(terminal.terminal.buffer.active.type).toBe("alternate");
    expect(terminal.screen()).toEqual(screenOf(`› ${TASK}`));

    await tui.unmount();
    expect(terminal.screen()).toEqual(shellScreen(...shellOutput));
    expect(terminal.terminal.buffer.active.cursorY).toBe(10);
  });

  it("draws Vietnamese text on the expected row and columns", async () => {
    // Precomposed characters, one cell each.
    expect(TASK.normalize("NFC")).toBe(TASK);
    const result = "Đã sửa: hàm add() trả về a + b";
    const { tui, terminal } = mount([
      { kind: "user", id: "task", text: TASK },
      {
        kind: "tool_call",
        id: "c-1",
        toolName: "edit",
        summary: "src/math.ts",
        status: "succeeded",
        result: { content: result, isError: false },
      },
    ]);
    await tui.flush();

    expect(viewport(terminal)[0]).toBe(`› ${TASK}`);
    expect(terminal.cell(1, 4)).toBe("S");
    expect(terminal.cell(1, 5)).toBe("ử");
    expect(terminal.cell(1, 4 + TASK.length - 1)).toBe("s");
    expect(terminal.cell(1, 4 + TASK.length)).toBe(" ");

    expect(viewport(terminal)[3]).toBe(`  ${result}`);
    expect(terminal.cell(4, 4)).toBe("Đ");
    expect(terminal.cell(4, 5)).toBe("ã");
    expect(terminal.cell(4, 4 + result.length - 1)).toBe("b");
  });

  it("replaces control characters that would move the cursor", async () => {
    const call = {
      kind: "tool_call",
      id: "c-1",
      toolName: "bash",
      summary: "cat notes.txt",
      status: "succeeded",
      result: { content: "name\tvalue\r\nbell\u0007 and back\bspace", isError: false },
    } as const;
    const { tui, terminal } = mount([call]);
    await tui.flush();
    const expected = ["bash cat notes.txt [succeeded]", "  name    value", "  bell and backspace"];
    expect(terminal.screen()).toEqual(screenOf(...expected));

    tui.update({ sessionView: [call, { kind: "user", id: "next", text: "Thanks" }] });
    await tui.flush();
    expect(terminal.screen()).toEqual(screenOf(...expected, "", "› Thanks"));
  });

  it("ignores updates after unmount and unmounts once", async () => {
    const { tui, terminal } = mount([{ kind: "user", id: "task", text: TASK }]);
    await tui.flush();

    const unmounted = tui.unmount();
    expect(tui.unmount()).toBe(unmounted);
    await unmounted;
    tui.update({ sessionView: [{ kind: "user", id: "late", text: "Too late" }] });
    await tui.flush();

    expect(terminal.terminal.buffer.active.type).toBe("normal");
    expect(terminal.screen()).toEqual(shellScreen());
  });

  it("leaves no beforeExit listener behind", async () => {
    const listeners = process.listenerCount("beforeExit");
    const { tui } = mount([{ kind: "user", id: "task", text: TASK }]);
    await tui.unmount();
    expect(process.listenerCount("beforeExit")).toBe(listeners);
  });

  it("exports only renderTui and the usage formatters at runtime", () => {
    expect(Object.keys(publicApi)).toEqual(["formatCost", "formatTokens", "renderTui"]);
  });

  describe("Session Usage row", () => {
    const FULL_USAGE = {
      inputTokens: 12_345,
      outputTokens: 4_600,
      cacheReadTokens: 98_000,
      cacheWriteTokens: 2_100,
      costUsd: 0.012,
    };

    it("shows ↑0 ↓0 in the empty state and updates live when session.usage changes in a 24-row frame", async () => {
      const { tui, terminal } = mount([
        {
          kind: "notice",
          id: "n-1",
          text: Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"),
        },
      ]);
      await tui.flush();

      const screen = terminal.screen();
      expect(screen).toHaveLength(24);
      // 24 rows = top(1) + sessionView(19) + separator(1) + prompt(1) + usage(1) + bottom(1).
      expect(viewport(terminal)).toHaveLength(19);
      expect(viewport(terminal)[0]).toBe("line 2");
      expect(usageRow(terminal)).toBe("↑0 ↓0");
      expect(screen[22]).toBe(framed("↑0 ↓0"));

      tui.update({ sessionView: [], session: { ...SESSION, usage: FULL_USAGE } });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");
    });

    it("hides R and W when 0 and hides $ when costUsd is absent", async () => {
      const terminal = createTestTerminal(80, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          usage: {
            inputTokens: 999,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑999 ↓50");
    });

    it("ends with the context part of session.context, which narrows with the terminal", async () => {
      const terminal = createTestTerminal(80, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          usage: FULL_USAGE,
          context: { tokens: 171_000, window: 200_000, estimated: false },
        },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012 · context 171k of 200k (86%)");

      terminal.resize(48, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012 · context 86%");
    });

    it("narrows in order W → R → ↑↓ → … across widths 120 down to 28 and below", async () => {
      const terminal = createTestTerminal(120, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: { ...SESSION, usage: FULL_USAGE },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");

      // inner = 28: exact fit for full row (28 cells).
      terminal.resize(32, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");

      // Width 28 (inner = 24): drops W first.
      terminal.resize(28, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k $0.012");

      // inner = 20: drops R next.
      terminal.resize(24, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k $0.012");

      // inner = 14: drops ↑↓, keeping $ while cost is known.
      terminal.resize(18, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("$0.012");

      // inner = 5: truncates $ with … when even $ no longer fits.
      terminal.resize(9, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("$0.0…");
    });

    it("drops R when W was never reported, and W when R was never reported", async () => {
      const terminal = createTestTerminal(120, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          usage: {
            inputTokens: 12_345,
            outputTokens: 4_600,
            cacheReadTokens: 98_000,
            costUsd: 0.012,
          },
        },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k $0.012");

      terminal.resize(24, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k $0.012");

      terminal.resize(120, ROWS);
      tui.update({
        sessionView: [],
        session: {
          ...SESSION,
          usage: {
            inputTokens: 12_345,
            outputTokens: 4_600,
            cacheWriteTokens: 2_100,
            costUsd: 0.012,
          },
        },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k W2.1k $0.012");

      terminal.resize(24, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k $0.012");
    });

    it("keeps ↑↓ as the last fields to truncate with … when costUsd is absent", async () => {
      const terminal = createTestTerminal(40, ROWS);
      const { costUsd: _unknown, ...unknownCostUsage } = FULL_USAGE;
      const tui = mountOn(terminal, {
        sessionView: [],
        session: { ...SESSION, usage: unknownCostUsage },
      });
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k");

      // Width 28 (inner = 24): still fits without $.
      terminal.resize(28, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k");

      // inner = 18: drops W.
      terminal.resize(22, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k");

      // inner = 12: drops R.
      terminal.resize(16, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k");

      // inner = 8: truncates ↑↓ with … rather than dropping them.
      terminal.resize(12, ROWS);
      await tui.flush();
      expect(usageRow(terminal)).toBe("↑12k ↓4…");
    });

    it("shows $0.00 when costUsd is known zero and stays directly under a multi-line Prompt", async () => {
      const terminal = createTestTerminal(40, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          usage: { inputTokens: 200, outputTokens: 50, costUsd: 0 },
        },
      });
      await terminal.press("line 1\nline 2");
      await tui.flush();

      const screen = terminal.screen();
      expect(screen.at(-4)).toBe(`│ › line 1${" ".repeat(28)} │`);
      expect(screen.at(-3)).toBe(`│   line 2${" ".repeat(28)} │`);
      expect(usageRow(terminal)).toBe("↑200 ↓50 $0.00");
    });

    it("keeps Session Usage directly under Prompt in a 24-row frame with a Queue strip", async () => {
      const terminal = createTestTerminal(WIDTH, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [{ kind: "user", id: "task", text: TASK }],
        session: { ...SESSION, usage: FULL_USAGE },
        queue: { items: [{ id: "q-1", kind: "steer", text: "queued steer" }] },
      });
      await tui.flush();

      const screen = terminal.screen();
      expect(screen).toHaveLength(ROWS);
      expect(viewport(terminal)).toHaveLength(17);
      expect(screen.at(-5)).toContain("STEER queued steer");
      expect(screen.at(-4)).toBe(`├${"─".repeat(WIDTH - 2)}┤`);
      expect(prompt(terminal)).toBe("›");
      expect(usageRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");
      expect(screen.at(-1)).toContain("1 steer");
    });
  });
});
