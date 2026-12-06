// Run by frame.test.ts in a child process with FORCE_COLOR=1. Ink colors text through chalk, which
// decides once, when it loads, whether to write colors, and the test runner's own output is no
// terminal. The probe draws the frame and prints the palette color of each probed text as JSON.
import { writeSync } from "node:fs";
import { QUIT_CONFIRMATION } from "../../src/replies.ts";
import { createTestTerminal, KEYS, type TestTerminal } from "./terminal.ts";
import { HOME, mountOn, recordingHandlers, SESSION, unmountTui } from "./tui.ts";

const COLUMNS = 84;
// Tall enough for the picker's heading, the blank row under it and a row of each status.
const ROWS = 14;
const NOTICE = "Sessions are not saved: EACCES";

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

// The palette color of the mark on the picker row that names `name`, and whether its name is dim.
function pickerRowOf(terminal: TestTerminal, name: string) {
  const screen = terminal.screen();
  const row = screen.findIndex((line) => line.includes(name));
  if (row < 0) {
    throw new Error(`${JSON.stringify(name)} is not on the screen`);
  }
  const line = screen[row] ?? "";
  const buffer = terminal.terminal.buffer.active;
  const cells = buffer.getLine(buffer.viewportY + row);
  const mark = cells?.getCell(line.search(/[●✕○]/u));
  const text = cells?.getCell(line.indexOf(name));
  return {
    mark: mark?.isFgPalette() ? mark.getFgColor() : null,
    dim: text?.isDim() !== 0,
  };
}

const PICKER_NAMES = {
  current: "current one",
  openElsewhere: "held one",
  interrupted: "cut one",
  damaged: "broken one",
  free: "free one",
} as const;

const terminal = createTestTerminal(COLUMNS, ROWS);
const tui = mountOn(
  terminal,
  {
    sessionView: [
      { kind: "user", id: "task", text: "Sửa test" },
      { kind: "notice", id: "notice-1", text: NOTICE },
    ],
    session: { ...SESSION, root: `${HOME}/shop` },
  },
  recordingHandlers({
    "session.list": () =>
      Promise.resolve({
        ok: true as const,
        root: `${HOME}/shop`,
        sessions: [
          { id: "s-1", name: PICKER_NAMES.current, lastActivity: 0, status: { kind: "current" } },
          {
            id: "s-2",
            name: PICKER_NAMES.openElsewhere,
            lastActivity: 0,
            status: { kind: "openElsewhere", pid: 4242 },
          },
          {
            id: "s-3",
            name: PICKER_NAMES.interrupted,
            lastActivity: 0,
            status: { kind: "interrupted" },
          },
          { id: "s-4", name: PICKER_NAMES.damaged, lastActivity: 0, status: { kind: "damaged" } },
          { id: "s-5", name: PICKER_NAMES.free, lastActivity: 0, status: { kind: "free" } },
        ],
      }),
  }).handlers,
);
await tui.flush();
const colors: Record<string, number | null> = {
  idle: colorOf(terminal, "● idle"),
  notice: colorOf(terminal, NOTICE),
  task: colorOf(terminal, "Sửa test"),
};
await terminal.press(KEYS.escape);
await tui.flush();
colors.quitConfirmation = colorOf(terminal, QUIT_CONFIRMATION);
// The Queue strip's badges during a run, then the WAIT badge and the waiting state after one.
const session = { ...SESSION, root: `${HOME}/shop` };
tui.update({
  sessionView: [],
  session,
  run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
  queue: {
    items: [
      { id: "queued-1", kind: "steer", text: "use redis" },
      { id: "queued-2", kind: "followUp", text: "add tests" },
    ],
  },
});
await tui.flush();
colors.steer = colorOf(terminal, "STEER");
colors.next = colorOf(terminal, "NEXT");
colors.queuedText = colorOf(terminal, "use redis");
tui.update({
  sessionView: [],
  session,
  queue: { items: [{ id: "queued-2", kind: "followUp", text: "add tests" }], waiting: "failed" },
});
await tui.flush();
colors.wait = colorOf(terminal, "WAIT");
colors.waitingState = colorOf(terminal, "! waiting");
colors.waitingReason = colorOf(terminal, "Follow-ups wait");
// The Session picker's marks, and which rows are dimmed.
tui.update({ sessionView: [], session });
await terminal.press("\u0012");
await Bun.sleep(0);
await tui.flush();
const picker = Object.fromEntries(
  Object.entries(PICKER_NAMES).map(([status, name]) => [status, pickerRowOf(terminal, name)]),
);
await unmountTui();
writeSync(1, `${JSON.stringify({ ...colors, picker })}\n`);
