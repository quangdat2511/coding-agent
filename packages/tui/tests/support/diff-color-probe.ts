// Run by diff.test.ts in a child process with FORCE_COLOR=1, for the reason color-probe.ts gives.
// It draws one edit diff under each environment the styling gate reads and prints the palette color
// of the gutter, the removed and the added row, a context row, the header, a notice, the run state
// and the Queue strip's badges as JSON, per
// environment.
import { writeSync } from "node:fs";
import { colorOf, createTestTerminal } from "./terminal.ts";
import { HOME, mountOn, recordingHandlers, SESSION, unmountTui } from "./tui.ts";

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

const result: Record<string, Record<string, number | null>> = {};
for (const [name, env] of Object.entries(ENVIRONMENTS)) {
  const terminal = createTestTerminal(60, 18);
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
        { kind: "notice", id: "notice-2", text: "Background update", tone: "meta" },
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
    recordingHandlers({
      "session.list": () =>
        Promise.resolve({
          ok: true as const,
          root: `${HOME}/shop`,
          sessions: [
            { id: "s-1", name: "current one", lastActivity: 0, status: { kind: "current" } },
            { id: "s-2", name: "cut one", lastActivity: 0, status: { kind: "interrupted" } },
          ],
        }),
    }).handlers,
    {},
    { env },
  );
  await tui.flush();
  // The diff is the output of a Tool Call, which starts collapsed: Ctrl+O expands it.
  await terminal.press("\u000f");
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
    metaNotice: colorOf(terminal, "Background update"),
    running: colorOf(terminal, "running"),
    steer: colorOf(terminal, "STEER"),
    next: colorOf(terminal, "NEXT"),
  };
  // The Session picker's marks, drawn in place of the Session view once no run is going.
  tui.update({ sessionView: [], session: { ...SESSION, root: `${HOME}/shop` } });
  await terminal.press("\u0012");
  await Bun.sleep(0);
  await tui.flush();
  Object.assign(result[name] ?? {}, {
    pickerCurrent: colorOf(terminal, "● current one"),
    pickerInterrupted: colorOf(terminal, "● cut one"),
  });
  await unmountTui();
}
writeSync(1, `${JSON.stringify(result)}\n`);
