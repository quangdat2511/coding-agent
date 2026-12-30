import { afterEach, describe, expect, it } from "bun:test";
import {
  DEFAULT_VIEW,
  type DisplayView,
  hasCompactionNotes,
  sessionViewRows,
} from "../src/rows.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal } from "./support/terminal.ts";
import {
  borderText,
  FOOTER_HEIGHT,
  FRAME_COLUMNS,
  HEADER_HEIGHT,
  mountOn,
  plainText,
  unmountTui,
  viewport,
} from "./support/tui.ts";

type Compaction = Extract<SessionViewEntry, { kind: "compaction" }>;

const AUTOMATIC_OFF =
  "Automatic compaction is off for the rest of this Coding Task; Overflow Recovery still runs.";
const COLLAPSED = "▸ 3 lines of notes, 2 files read, 1 modified · Ctrl+O shows them";
// The view with the default keys named, as the TUI draws it.
const VIEW: DisplayView = { ...DEFAULT_VIEW, detailsKey: "Ctrl+O", thinkingKey: "Alt+T" };
const NOTES = "## Goal\nAdd retry to the client.\n\n## Next steps\n- Fix the fake clock.";

function compaction(fields: Partial<Compaction> = {}): Compaction {
  return { kind: "compaction", id: "c-1", reason: "threshold", status: "running", ...fields };
}

const completed = (fields: Partial<Compaction> = {}): Compaction =>
  compaction({
    status: "completed",
    contextTokensBefore: 171_000,
    contextTokensAfter: 22_000,
    notes: "Goal\nProgress\nNext steps",
    readFiles: ["src/client.ts", "src/retry.ts"],
    modifiedFiles: ["src/client.ts"],
    costUsd: 0.041,
    ...fields,
  });

function layout(
  entry: SessionViewEntry,
  columns = 80,
  details: DisplayView["details"] = "collapsed",
): string[] {
  return sessionViewRows([entry], columns, { ...VIEW, details }).map(plainText);
}

afterEach(unmountTui);

describe("a compaction row", () => {
  it.each([
    ["threshold", "automatic"],
    ["overflow", "overflow recovery"],
    ["manual", "manual"],
  ] as const)("words the %s reason as %s", (reason, words) => {
    expect(layout(compaction({ reason }))).toEqual([`compaction [running, ${words}]`]);
  });

  it("shows the token change and the cost of a completed compaction", () => {
    expect(layout(completed()).at(0)).toBe(
      "compaction [completed, automatic] 171k → 22k tokens · $0.041",
    );
  });

  it.each(["failed", "cancelled"] as const)(
    "shows the cost of a %s one, without tokens",
    (status) => {
      const entry = compaction({
        status,
        reason: "manual",
        contextTokensBefore: 97_000,
        contextTokensAfter: 20_000,
        costUsd: 0.006,
        ...(status === "failed" ? { failure: { message: "529 overloaded_error" } } : {}),
      });
      expect(layout(entry).at(0)).toBe(`compaction [${status}, manual] $0.0060`);
    },
  );

  it("shows no cost when it is not known", () => {
    expect(layout(completed({ costUsd: undefined })).at(0)).toBe(
      "compaction [completed, automatic] 171k → 22k tokens",
    );
    expect(layout(compaction({ status: "cancelled" }))).toEqual([
      "compaction [cancelled, automatic]",
    ]);
  });

  it("has no timer while an Automatic Compaction runs", () => {
    expect(layout(compaction())).toEqual(["compaction [running, automatic]"]);
  });

  it("adds the failure and the amber line about Automatic Compaction to a failed threshold row", () => {
    const rows = sessionViewRows(
      [
        compaction({
          status: "failed",
          failure: { message: "The summary request failed: 529 overloaded_error." },
          costUsd: 0.004,
        }),
      ],
      200,
    );
    expect(rows.map((row) => row.spans)).toEqual([
      [{ text: "compaction [failed, automatic] $0.0040" }],
      [{ text: "  The summary request failed: 529 overloaded_error." }],
      [{ text: `  ${AUTOMATIC_OFF}`, tone: "warning" }],
    ]);
  });

  it("adds only the failure to a failed Overflow Recovery row", () => {
    expect(
      layout(compaction({ status: "failed", reason: "overflow", failure: { message: "boom" } })),
    ).toEqual(["compaction [failed, overflow recovery]", "  boom"]);
  });

  it("collapses the notes of a completed row into one meta line", () => {
    const rows = sessionViewRows([completed()], 80, VIEW);
    expect(rows.map((row) => row.spans)).toEqual([
      [{ text: "compaction [completed, automatic] 171k → 22k tokens · $0.041" }],
      [{ text: `  ${COLLAPSED}`, tone: "meta" }],
    ]);
  });

  it("counts the non-empty lines of the notes, in the singular for one", () => {
    expect(
      layout(completed({ notes: "Goal\n\n  \n", readFiles: ["a.ts"], modifiedFiles: [] })).at(1),
    ).toBe("  ▸ 1 line of notes, 1 file read, 0 modified · Ctrl+O shows them");
  });

  it("has no token change and no collapsed line without details", () => {
    expect(layout(compaction({ status: "completed", costUsd: 0.041 }))).toEqual([
      "compaction [completed, automatic] $0.041",
    ]);
  });

  it("has no collapsed line when the notes are empty", () => {
    expect(layout(completed({ notes: "\n \n" }))).toHaveLength(1);
    expect(hasCompactionNotes(completed({ notes: "\n \n" }))).toBe(false);
  });

  it("shows the notes word for word, then the files, wrapped and in meta, once expanded", () => {
    const entry = completed({
      notes: NOTES,
      readFiles: ["src/payment/client.ts", "src/payment/retry.ts", "tests/client.test.ts"],
      modifiedFiles: ["src/payment/client.ts"],
    });
    const rows = sessionViewRows([entry], 40, { ...VIEW, details: "expanded" });
    expect(rows.map(plainText)).toEqual([
      "compaction [completed, automatic] 171k →",
      " 22k tokens · $0.041",
      "  ## Goal",
      "  Add retry to the client.",
      "",
      "  ## Next steps",
      "  - Fix the fake clock.",
      "  read: src/payment/client.ts, ",
      "  src/payment/retry.ts, ",
      "  tests/client.test.ts",
      "  modified: src/payment/client.ts",
    ]);
    expect(rows.slice(2).every((row) => row.spans.every((span) => span.tone === "meta"))).toBe(
      true,
    );
  });

  it("leaves out an empty file list once expanded", () => {
    expect(layout(completed({ notes: "Goal", modifiedFiles: [] }), 80, "expanded")).toEqual([
      "compaction [completed, automatic] 171k → 22k tokens · $0.041",
      "  Goal",
      "  read: src/client.ts, src/retry.ts",
    ]);
  });

  it("lays the same entry out again when the notes are expanded or collapsed", () => {
    const entry = completed();
    expect(layout(entry)).toHaveLength(2);
    expect(layout(entry, 80, "expanded")).toHaveLength(6);
    expect(layout(entry)).toHaveLength(2);
  });
});

describe("Ctrl+O", () => {
  const COLUMNS = 100;
  const ROWS = 21;
  const HEIGHT = ROWS - HEADER_HEIGHT - FOOTER_HEIGHT - 1;

  function mount(sessionView: readonly SessionViewEntry[], columns = COLUMNS) {
    const terminal = createTestTerminal(columns + FRAME_COLUMNS, ROWS);
    const tui = mountOn(terminal, { sessionView });
    return { tui, terminal };
  }

  const hints = (terminal: ReturnType<typeof createTestTerminal>) =>
    borderText(terminal.screen().at(-1)).left;

  const ctrlO = "\u000f";

  it("expands every compaction row with notes and collapses them again", async () => {
    const { tui, terminal } = mount([
      completed({ id: "c-1", notes: "first notes" }),
      compaction({ id: "c-2", status: "failed", reason: "overflow", failure: { message: "boom" } }),
      completed({ id: "c-3", reason: "manual", notes: "second notes", readFiles: [] }),
    ]);
    await tui.flush();
    expect(hints(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit · Ctrl+O details",
    );

    await terminal.press(ctrlO);
    await tui.flush();
    expect(viewport(terminal).filter((row) => row !== "")).toEqual([
      "compaction [completed, automatic] 171k → 22k tokens · $0.041",
      "  first notes",
      "  read: src/client.ts, src/retry.ts",
      "  modified: src/client.ts",
      "compaction [failed, overflow recovery]",
      "  boom",
      "compaction [completed, manual] 171k → 22k tokens · $0.041",
      "  second notes",
      "  modified: src/client.ts",
    ]);
    expect(hints(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit · Ctrl+O hide details",
    );

    await terminal.press(ctrlO);
    await tui.flush();
    expect(viewport(terminal).filter((row) => row.includes("▸"))).toHaveLength(2);
    expect(hints(terminal)).toEndWith("Ctrl+O details");
  });

  it("keeps the viewport on the same entry", async () => {
    const tasks: SessionViewEntry[] = Array.from({ length: 12 }, (_, index) => ({
      kind: "user",
      id: `task-${index}`,
      text: `task ${index}`,
    }));
    const { tui, terminal } = mount([
      completed({ notes: "one\ntwo\nthree\nfour\nfive" }),
      ...tasks,
    ]);
    await tui.flush();
    tui.scrollBy(-6);
    await tui.flush();
    const top = viewport(terminal)[0];
    expect(top).toStartWith("› task");

    await terminal.press(ctrlO);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe(top);
    expect(viewport(terminal)).toHaveLength(HEIGHT);
  });

  it("stays expanded when the Session view changes, as after a Session switch", async () => {
    const { tui, terminal } = mount([completed({ id: "c-1", notes: "first notes" })]);
    await tui.flush();
    await terminal.press(ctrlO);
    await tui.flush();

    tui.update({ sessionView: [completed({ id: "c-9", notes: "other notes" })] });
    await tui.flush();
    expect(viewport(terminal)).toContain("  other notes");
    expect(hints(terminal)).toEndWith("Ctrl+O hide details");
  });

  it("shows no hint and does nothing without a compaction row with notes", async () => {
    const { tui, terminal } = mount([compaction({ status: "completed" })]);
    await tui.flush();
    expect(hints(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit",
    );

    await terminal.press(ctrlO);
    tui.update({ sessionView: [completed()] });
    await tui.flush();
    expect(hints(terminal)).toEndWith("Ctrl+O details");
    expect(viewport(terminal)).toContain(`  ${COLLAPSED}`);
  });

  it("shows its hint last during a run too, so a narrow terminal cuts it first", async () => {
    const run = { id: "run-1", modelTurn: 2, maxModelTurns: 50 };
    const { tui, terminal } = mount([completed()], 100);
    tui.update({ sessionView: [completed()], run });
    await tui.flush();
    expect(hints(terminal)).toBe(
      "Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line · Ctrl+O details",
    );

    terminal.resize(80 + FRAME_COLUMNS, ROWS);
    await tui.flush();
    expect(hints(terminal)).toBe(
      "Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line · Ctrl…",
    );
  });

  it("keeps the top border's run state while an Automatic Compaction runs", async () => {
    const { tui, terminal } = mount([compaction()]);
    tui.update({
      sessionView: [compaction()],
      run: { id: "run-1", modelTurn: 2, maxModelTurns: 50 },
    });
    await tui.flush();
    expect(borderText(terminal.screen()[0]).right).toEndWith("running · turn 2/50");
    expect(viewport(terminal)).toContain("compaction [running, automatic]");
  });
});

describe("a pruned compaction row", () => {
  const pruned = (fields: Partial<Compaction> = {}): Compaction =>
    compaction({
      status: "pruned",
      contextTokensBefore: 152_300,
      contextTokensAfter: 111_200,
      prunedFailed: 3,
      prunedLong: 2,
      ...fields,
    });

  it("shows the token change and the counts on one row, with no cost and no notes", () => {
    expect(layout(pruned(), 120, "expanded")).toEqual([
      "compaction [pruned, automatic] 152k → 111k tokens · 3 failed and 2 long tool results",
    ]);
    expect(hasCompactionNotes(pruned({ notes: "notes" }))).toBe(false);
  });

  it("leaves out a count of zero", () => {
    expect(layout(pruned({ prunedFailed: 0, prunedLong: 4 }), 120)).toEqual([
      "compaction [pruned, automatic] 152k → 111k tokens · 4 long tool results",
    ]);
    expect(layout(pruned({ prunedFailed: 1, prunedLong: 0 }), 120)).toEqual([
      "compaction [pruned, automatic] 152k → 111k tokens · 1 failed tool result",
    ]);
  });

  it("shows only the header without details", () => {
    expect(layout(compaction({ status: "pruned" }))).toEqual(["compaction [pruned, automatic]"]);
  });
});
