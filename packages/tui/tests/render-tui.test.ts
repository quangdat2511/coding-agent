import { afterEach, describe, expect, it } from "bun:test";
import stringWidth from "string-width";
import * as publicApi from "../src/index.ts";
import { PROGRESS_ROWS } from "../src/rows.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal } from "./support/terminal.ts";
import {
  expand,
  FOOTER_HEIGHT,
  FRAME_COLUMNS,
  footerRow,
  HEADER_HEIGHT,
  mountOn,
  prompt,
  SESSION,
  unmountTui,
  viewport,
} from "./support/tui.ts";

// The width inside the frame, and the width and height of the terminal.
const COLUMNS = 100;
const WIDTH = COLUMNS + FRAME_COLUMNS;
const ROWS = 24;

const TASK = "Sửa test đang lỗi trong src/math.ts";

// The key hints of the idle Prompt. With a Tool Call in the Session view the bottom border also
// names `details.toggle`, which starts collapsed.
const IDLE_HINTS = "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit";
const COLLAPSED_HINTS = `${IDLE_HINTS} · Ctrl+O details`;
const EXPANDED_HINTS = `${IDLE_HINTS} · Ctrl+O hide details`;

// These tests press no keys but Ctrl+O, which asks no handler for anything.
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
// view rows and empty rows down to the separator, then the empty Prompt, Footer and the
// bottom border with the key hints.
function screenOf(...rows: string[]): string[] {
  return screenOfRows(ROWS, ...rows);
}

function screenOfRows(screenRows: number, ...rows: string[]): string[] {
  return screenWithHints(IDLE_HINTS, screenRows, ...rows);
}

function screenWithHints(hints: string, screenRows: number, ...rows: string[]): string[] {
  const sessionView = shellScreenRows(screenRows, ...rows).slice(
    0,
    screenRows - HEADER_HEIGHT - FOOTER_HEIGHT - 1,
  );
  const model = "Selected: google/gemini-test";
  const thinking = "Thinking default   [Ctrl+T]";
  return [
    border("╭╮", "/repo", "● idle"),
    ...sessionView.map(framed),
    `├${"─".repeat(WIDTH - 2)}┤`,
    framed("›"),
    framed(`${model}${" ".repeat(COLUMNS - model.length - thinking.length)}${thinking}`),
    framed("↑0 ↓0"),
    border("╰╯", hints),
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
    await expand(tui, terminal);

    expect(terminal.screen()).toEqual(
      screenWithHints(
        EXPANDED_HINTS,
        ROWS,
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
    const terminal = createTestTerminal(WIDTH, ROWS + 2);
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
    await expand(tui, terminal);

    expect(terminal.screen()).toEqual(
      screenWithHints(
        EXPANDED_HINTS,
        ROWS + 2,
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
    await expand(tui, terminal);

    expect(terminal.screen()).toEqual(
      screenWithHints(
        EXPANDED_HINTS,
        ROWS,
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
      screenWithHints(
        COLLAPSED_HINTS,
        ROWS,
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

    // A completed call collapses to one summary row, and Ctrl+O shows its output.
    expect(terminal.screen()).toEqual(
      screenWithHints(
        COLLAPSED_HINTS,
        ROWS,
        "bash bun test [succeeded]",
        "  ▸ 1 line of output · Ctrl+O shows them",
      ),
    );
    await expand(tui, terminal);
    expect(terminal.screen()).toEqual(
      screenWithHints(EXPANDED_HINTS, ROWS, "bash bun test [succeeded]", "  8 pass"),
    );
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
        screen: screenWithHints(
          COLLAPSED_HINTS,
          ROWS,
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
        screen: screenWithHints(
          COLLAPSED_HINTS,
          ROWS,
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
        screen: screenWithHints(
          COLLAPSED_HINTS,
          ROWS,
          `› ${TASK}`,
          "",
          "assistant [completed]",
          "I'll read the file first.",
          "",
          "read src/math.ts [succeeded]",
          "  ▸ 1 line of output · Ctrl+O shows them",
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
    expect(await terminal.cursorAt()).toEqual([ROWS - 4, 4]);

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

  it.each(["exit", "crash", "dead"])(
    "restores only live terminals on process %s",
    async (ending) => {
      const script = `
      import { writeSync } from "node:fs";
      import { mountTui } from ${JSON.stringify(import.meta.resolve("../src/render.tsx"))};
      import { createTestTerminal } from ${JSON.stringify(import.meta.resolve("./support/terminal.ts"))};
      const terminal = createTestTerminal(40, 10);
      const { stdout } = terminal.streams;
      let recording = false;
      const write = stdout.write;
      stdout.write = (chunk, ...options) => {
        if (recording) writeSync(1, String(chunk));
        return Reflect.apply(write, stdout, [chunk, ...options]);
      };
      const tui = mountTui({
        model: { sessionView: [], session: ${JSON.stringify(SESSION)}, queue: { items: [] } },
        handlers: { onAction: async () => ({ ok: true }) },
        keySet: "standard",
        hints: "words",
      }, terminal.streams, {kittyKeyboard:true, env:{}});
      await tui.flush();
      const {stdin} = terminal.streams;
      const raw = stdin.setRawMode.bind(stdin);
      stdin.setRawMode = enabled => { writeSync(1, "raw:"+enabled); return raw(enabled); };
      stdin.pause = () => { writeSync(1, "pause"); return stdin; };
      recording = true;
      if (${JSON.stringify(ending)} === "exit") process.exit(0);
      tui.emergencyTeardown({terminalDead: ${JSON.stringify(ending)} === "dead"});
      tui.emergencyTeardown();
      process.exit(70);
    `;
      const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
        env: {},
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output, diagnostic, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(diagnostic).toBe("");
      expect(code).toBe(ending === "exit" ? 0 : 70);
      if (ending === "exit") expect(output).toContain("\x1b[?1000l\x1b[?1006lraw:false");
      if (ending === "dead") expect(output).toBe("");
      if (ending === "crash")
        expect(output).toBe(
          "\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[?1049l\x1b[?25hraw:falsepause",
        );
    },
  );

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
    await expand(tui, terminal);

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
    await expand(tui, terminal);
    const expected = ["bash cat notes.txt [succeeded]", "  name    value", "  bell and backspace"];
    expect(terminal.screen()).toEqual(screenWithHints(EXPANDED_HINTS, ROWS, ...expected));

    tui.update({ sessionView: [call, { kind: "user", id: "next", text: "Thanks" }] });
    await tui.flush();
    expect(terminal.screen()).toEqual(
      screenWithHints(EXPANDED_HINTS, ROWS, ...expected, "", "› Thanks"),
    );
  });

  it("keeps the text behind a link or window title that ends with BEL", async () => {
    const { tui, terminal } = mount([
      {
        kind: "tool_call",
        id: "c-1",
        toolName: "bash",
        summary: "ls",
        status: "succeeded",
        result: {
          content:
            "before \u001b]8;;https://a.dev\u0007label\u001b]8;;\u0007 after\n\u001b]0;title\u0007ready",
          isError: false,
        },
      },
    ]);
    await tui.flush();
    await expand(tui, terminal);

    expect(terminal.screen()).toEqual(
      screenWithHints(
        EXPANDED_HINTS,
        ROWS,
        "bash ls [succeeded]",
        "  before label after",
        "  ready",
      ),
    );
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

  describe("Footer row", () => {
    const FULL_USAGE = {
      inputTokens: 12_345,
      outputTokens: 4_600,
      cacheReadTokens: 98_000,
      cacheWriteTokens: 2_100,
      costUsd: 0.012,
    };

    it("renders cache hits, estimated context in the Footer and Thinking Level in Selected", async () => {
      const terminal = createTestTerminal(120, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          model: { ...SESSION.model, reasoning: true },
          thinkingLevel: "high",
          usage: FULL_USAGE,
          cacheHitRate: 81.25,
          autoCompactEnabled: true,
          context: { tokens: 184_000, window: 200_000, estimated: true },
        },
      });
      await tui.flush();
      expect(prompt(terminal)).toBe("›");
      expect(footerRow(terminal)).toMatch(
        /^↑12k ↓4\.6k R98k W2\.1k CH81\.3% \$0\.012 · ~92%\/200k \(auto\)$/,
      );
      expect(terminal.screen().at(-3)).toMatch(/Selected: google\/gemini-test +Thinking high/u);
    });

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
      // 24 rows = top(1) + sessionView(18) + separator(1) + prompt(1) + model(1) + usage(1) + bottom(1).
      expect(viewport(terminal)).toHaveLength(18);
      expect(viewport(terminal)[0]).toBe("line 3");
      expect(footerRow(terminal)).toBe("↑0 ↓0");
      expect(screen[22]).toBe(framed("↑0 ↓0"));

      tui.update({ sessionView: [], session: { ...SESSION, usage: FULL_USAGE } });
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");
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
          cacheHitRate: 0,
        },
      });
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑999 ↓50");
    });

    it("narrows context and usage before dropping context", async () => {
      const terminal = createTestTerminal(120, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: {
          ...SESSION,
          model: { provider: "google", id: "gemini-test-long-preview", reasoning: true },
          thinkingLevel: "high",
          usage: FULL_USAGE,
          cacheHitRate: 81.25,
          autoCompactEnabled: true,
          context: { tokens: 184_000, window: 200_000, estimated: true },
        },
      });
      const full = "↑12k ↓4.6k R98k W2.1k CH81.3% $0.012";
      const widths = [
        [120, `${full} · ~92%/200k (auto)`],
        [53, `${full} · ~92%/200k`],
        [47, `${full} · ~92%`],
        [39, "↑12k ↓4.6k R98k W2.1k $0.012 · ~92%"],
        [33, "↑12k ↓4.6k R98k $0.012 · ~92%"],
        [30, "↑12k ↓4.6k $0.012 · ~92%"],
        [26, "↑12k ↓4.6k $0.012"],
        [18, "$0.012"],
        [9, "$0.0…"],
      ] as const;
      for (const [width, usage] of widths) {
        terminal.resize(width, ROWS);
        await tui.flush();
        expect(footerRow(terminal)).toBe(usage);
      }
    });

    it("shows cache writes alone, unknown Context Window estimates, with Automatic Compaction", async () => {
      const terminal = createTestTerminal(80, ROWS);
      const session = {
        ...SESSION,
        thinkingLevel: "high",
        usage: { inputTokens: 12_345, outputTokens: 4_600, cacheWriteTokens: 2_100 },
        cacheHitRate: 0,
        autoCompactEnabled: true,
        context: { tokens: 20_000, estimated: true },
      } as const;
      const tui = mountOn(terminal, { sessionView: [], session });
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k W2.1k CH0.0% · ~20k (auto)");
      terminal.resize(50, ROWS);
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k W2.1k CH0.0% · ~20k (auto)");

      terminal.resize(12, ROWS);
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4…");
    });

    it("shows $0.00 when costUsd is known zero and stays under the model row with a multi-line Prompt", async () => {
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
      expect(screen.at(-5)).toBe(`│ › line 1${" ".repeat(28)} │`);
      expect(screen.at(-4)).toBe(`│   line 2${" ".repeat(28)} │`);
      expect(footerRow(terminal)).toBe("↑200 ↓50 $0.00");
    });

    it("keeps Session Usage under the model row in a 24-row frame with a Queue strip", async () => {
      const terminal = createTestTerminal(WIDTH, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [{ kind: "user", id: "task", text: TASK }],
        session: { ...SESSION, usage: FULL_USAGE },
        queue: { items: [{ id: "q-1", kind: "steer", text: "queued steer" }] },
      });
      await tui.flush();

      const screen = terminal.screen();
      expect(screen).toHaveLength(ROWS);
      expect(viewport(terminal)).toHaveLength(16);
      expect(screen.at(-6)).toContain("STEER queued steer");
      expect(screen.at(-5)).toBe(`├${"─".repeat(WIDTH - 2)}┤`);
      expect(prompt(terminal)).toBe("›");
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012");
      expect(screen.at(-1)).toContain("1 steer");
    });

    it("renders (sub) and (part sub) suffixes on known Session Usage cost", async () => {
      const terminal = createTestTerminal(80, ROWS);
      const tui = mountOn(terminal, {
        sessionView: [],
        session: { ...SESSION, usage: FULL_USAGE, subscriptionCost: "sub" },
      });
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012 (sub)");

      tui.update({
        sessionView: [],
        session: { ...SESSION, usage: FULL_USAGE, subscriptionCost: "part sub" },
      });
      await tui.flush();
      expect(footerRow(terminal)).toBe("↑12k ↓4.6k R98k W2.1k $0.012 (part sub)");
    });
  });
});
