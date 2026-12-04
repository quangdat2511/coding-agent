// Run by diff.test.ts in a child process with FORCE_COLOR=1, for the reason color-probe.ts gives.
// It draws one edit diff under each environment the styling gate reads and prints the palette color
// of the gutter, the removed and the added row, a context row, the header, a notice, the run state
// and the Queue strip's badges as JSON, per
// environment.
import { writeSync } from "node:fs";
import { createTestTerminal, type TestTerminal } from "./terminal.ts";
import { mountOn, recordingHandlers, unmountTui } from "./tui.ts";

const ENVIRONMENTS: Record<string, NodeJS.ProcessEnv> = {
  terminal: {},
  noColor: { NO_COLOR: "1" },
  emptyNoColor: { NO_COLOR: "" },
  dumb: { TERM: "dumb" },
  ci: { CI: "true" },
  ciNotSet: { CI: "false" },
  // FORCE_COLOR reaches chalk in this process, and the gate still has the last word.
  forcedInCi: { CI: "true", FORCE_COLOR: "1" },
};

// The palette color of the first cell of `text` on the screen, or null for the default color.
function colorOf(terminal: TestTerminal, text: string): number | null {
  const screen = terminal.screen();
  const row = screen.findIndex((line) => line.includes(text));
  if (row < 0) {
    throw new Error(`${JSON.stringify(text)} is not on the screen`);
  }
  const column = screen[row]?.indexOf(text) ?? 0;
  const buffer = terminal.terminal.buffer.active;
  const cell = buffer.getLine(buffer.viewportY + row)?.getCell(column);
  return cell?.isFgPalette() ? cell.getFgColor() : null;
}

const result: Record<string, Record<string, number | null>> = {};
for (const [name, env] of Object.entries(ENVIRONMENTS)) {
  const terminal = createTestTerminal(60, 16);
  const tui = mountOn(
    terminal,
    {
      sessionView: [
        {
          kind: "tool_call",
          id: "edit-1",
          toolName: "edit",
          summary: "src/app.ts",
          status: "succeeded",
          result: {
            content: "Edited src/app.ts",
            isError: false,
            details: {
              kind: "edit_diff",
              rows: [
                { kind: "context", lineNumber: 11, text: "keep line" },
                { kind: "removal", lineNumber: 12, text: "old line" },
                { kind: "addition", lineNumber: 12, text: "new line" },
                { kind: "gap" },
              ],
            },
          },
        },
        { kind: "notice", id: "notice-1", text: "Stopped at the limit" },
      ],
      // A run and two queued items, so the top border and the Queue strip draw their colors too.
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: {
        items: [
          { id: "queued-1", kind: "steer", text: "use redis" },
          { id: "queued-2", kind: "followUp", text: "add tests" },
        ],
      },
    },
    recordingHandlers().handlers,
    {},
    { env },
  );
  await tui.flush();
  result[name] = {
    header: colorOf(terminal, "edit src/app.ts"),
    gutter: colorOf(terminal, "11"),
    context: colorOf(terminal, "keep line"),
    removedMarker: colorOf(terminal, "- old line"),
    removedText: colorOf(terminal, "old line"),
    addedMarker: colorOf(terminal, "+ new line"),
    gap: colorOf(terminal, "…"),
    notice: colorOf(terminal, "Stopped at the limit"),
    running: colorOf(terminal, "running"),
    steer: colorOf(terminal, "STEER"),
    next: colorOf(terminal, "NEXT"),
  };
  await unmountTui();
}
writeSync(1, `${JSON.stringify(result)}\n`);
