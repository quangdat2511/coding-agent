import { afterEach, expect, it } from "bun:test";
import type { TuiActions } from "../src/types.ts";
import { createTestTerminal, KEYS, type TestTerminal } from "./support/terminal.ts";
import {
  hint,
  mountOn,
  prompt,
  recordingHandlers,
  SESSION,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const CTRL_T = "\x14";
const SHIFT_TAB = "\x1b[Z";

afterEach(unmountTui);

const menuRows = (terminal: TestTerminal) => viewport(terminal).map((row) => row.trimStart());

it("asks for a retry when Shift+Tab is refused in the Prompt", async () => {
  const terminal = createTestTerminal(84, 18);
  const { handlers } = recordingHandlers({
    "thinking.set": async () => ({ ok: false, reason: { code: "stale" } }),
  });
  const tui = mountOn(
    terminal,
    { sessionView: [], session: { ...SESSION, thinkingLevels: ["low"] } },
    handlers,
  );

  await terminal.press(SHIFT_TAB);
  await tui.flush();
  expect(hint(terminal)).toContain("The selection changed or is busy. Try again.");
  expect(menuRows(terminal)).not.toContain("Thinking Level");
});

it("offers default and declared levels and keeps the draft and cursor on refusal", async () => {
  const terminal = createTestTerminal(72, 18);
  const { handlers, calls } = recordingHandlers({
    "thinking.set": async () => ({ ok: false, reason: { code: "stale" } }),
  });
  const tui = mountOn(
    terminal,
    {
      sessionView: [],
      session: { ...SESSION, thinkingLevel: "off", thinkingLevels: ["off", "low", "max"] },
      queue: { items: [{ id: "next", kind: "followUp", text: "queued follow-up" }] },
    },
    handlers,
  );
  await terminal.press("keep this draft", CTRL_T);
  await tui.flush();
  const rows = menuRows(terminal);
  expect(rows.slice(0, 7)).toEqual([
    "Thinking Level",
    "✓ Set for the next Agent Run",
    "",
    "default  Omit level · provider decides",
    "› ✓ off      Request reasoning off",
    "low      Light reasoning",
    "max      Highest declared level",
  ]);
  expect(rows.join("\n")).not.toContain("medium");
  expect(rows.join("\n")).not.toContain("queued follow-up");
  expect(prompt(terminal)).toContain("keep this draft");

  await terminal.press(KEYS.enter);
  await tui.flush();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ id: "thinking.set", args: { level: "off" } });
  expect(hint(terminal)).toContain("Reopen Thinking Level mode.");
  expect(menuRows(terminal)).toContain("Thinking Level");
  await terminal.press(KEYS.enter, KEYS.escape);
  await tui.flush();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ id: "thinking.set", args: { level: "off" } });
  expect(menuRows(terminal)).not.toContain("Thinking Level");
  expect(prompt(terminal)).toContain("keep this draft");
});

it.each(["standard", "windows"] as const)(
  "steps past off and wraps with %s keys",
  async (keySet) => {
    const terminal = createTestTerminal(84, 18);
    const session = { ...SESSION, thinkingLevels: ["off", "low", "max"] as const };
    const run = {
      id: "active",
      modelTurn: 1,
      maxModelTurns: 4,
      selection: { model: session.model, thinkingLevel: "off" as const },
    };
    const { handlers, calls } = recordingHandlers({
      "thinking.set": async ({ level }) => {
        tui.update({
          sessionView: [],
          queue: { items: [] },
          run,
          session: { ...session, thinkingLevel: level },
        });
        return { ok: true };
      },
    });
    const tui = mountOn(
      terminal,
      { sessionView: [], session: { ...session, thinkingLevel: "off" }, run },
      handlers,
      {},
      {},
      { keySet },
    );
    await terminal.press("keep this draft", KEYS.tab);
    await tui.flush();
    expect(calls).toHaveLength(0);
    expect(terminal.screen().join("\n")).not.toContain("Next:");
    await terminal.press(SHIFT_TAB);
    await tui.flush();
    expect(terminal.screen().join("\n")).toMatch(/Now: +google\/gemini-test +Thinking off/u);
    expect(terminal.screen().join("\n")).toMatch(/Next: google\/gemini-test +Thinking default/u);

    await terminal.press(SHIFT_TAB, SHIFT_TAB, SHIFT_TAB);
    await tui.flush();
    expect(calls.map(({ args }) => args)).toEqual(
      [null, "low", "max", null].map((level) => expect.objectContaining({ level })),
    );
    expect(prompt(terminal)).toContain("keep this draft");
    expect(terminal.screen().join("\n")).toContain("[Ctrl+T]");
    await terminal.press(CTRL_T, SHIFT_TAB, CTRL_T);
    await tui.flush();
    expect(calls).toHaveLength(4);
    expect(menuRows(terminal)).toContain("Thinking Level");
    expect(terminal.screen().join("\n")).not.toContain("[Ctrl+T]");
  },
);

it("shows only default on a model without declared levels and explains why stepping does nothing", async () => {
  const terminal = createTestTerminal(84, 18);
  const { handlers, calls } = recordingHandlers({
    "thinking.set": async () => ({ ok: true }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(SHIFT_TAB);
  await tui.flush();
  expect(hint(terminal)).toContain("This model declares no Thinking Levels");
  expect(calls).toHaveLength(0);
  await terminal.press(CTRL_T);
  await tui.flush();
  expect(menuRows(terminal)).toContain("No levels declared for this model.");
  expect(viewport(terminal).join("\n")).not.toContain("reasoning off");
  await terminal.press(KEYS.down, KEYS.enter);
  await tui.flush();
  expect(calls[0]).toMatchObject({ id: "thinking.set", args: { level: null } });
  expect(menuRows(terminal)).not.toContain("Thinking Level");
});

it("yields to an Approval and cancels the active Agent Run from the mode", async () => {
  const terminal = createTestTerminal(84, 18);
  const { handlers, calls } = recordingHandlers();
  const view = {
    sessionView: [],
    session: { ...SESSION, thinkingLevels: ["low", "max"] as const },
    run: { id: "active", modelTurn: 1, maxModelTurns: 4 },
  };
  const pendingApproval = { approvalId: "approval", toolName: "bash", summary: "Write a file" };
  const tui = mountOn(terminal, view, handlers);
  await terminal.press("keep this draft", CTRL_T);
  await tui.flush();
  expect(menuRows(terminal)).toContain("Thinking Level");

  tui.update({ ...view, pendingApproval });
  await terminal.press(CTRL_T, SHIFT_TAB);
  await tui.flush();
  expect(menuRows(terminal)).not.toContain("Thinking Level");
  expect(calls).toEqual([]);

  tui.update(view);
  await terminal.press(KEYS.ctrlC);
  await tui.flush();
  expect(calls).toEqual([{ id: "run.cancel", args: { runId: "active" } }]);
  expect(menuRows(terminal)).toContain("Thinking Level");
  expect(prompt(terminal)).toContain("keep this draft");
});

it("reveals Thinking Level mode after an Approval arrives during /thinking", async () => {
  const terminal = createTestTerminal(84, 18);
  const submission = Promise.withResolvers<Awaited<TuiActions["session.submit"]["reply"]>>();
  const { handlers, calls } = recordingHandlers({ "session.submit": () => submission.promise });
  const view = {
    sessionView: [],
    session: { ...SESSION, thinkingLevels: ["low"] as const },
    run: { id: "active", modelTurn: 1, maxModelTurns: 4 },
  };
  const tui = mountOn(terminal, view, handlers);

  await terminal.press("/thinking", KEYS.enter);
  expect(calls).toEqual([{ id: "session.submit", args: { text: "/thinking", kind: "steer" } }]);
  tui.update({
    ...view,
    pendingApproval: { approvalId: "approval", toolName: "bash", summary: "Write a file" },
  });
  submission.resolve({ ok: true, handled: true, clientAction: { type: "open_thinking_level" } });
  await tui.flush();
  expect(menuRows(terminal)).not.toContain("Thinking Level");

  tui.update(view);
  await tui.flush();
  expect(menuRows(terminal)).toContain("Thinking Level");
});

it("keeps the applied level separate from focus and scrolls the focused row on resize", async () => {
  const terminal = createTestTerminal(72, 18);
  const { handlers, calls } = recordingHandlers({
    "thinking.set": async () => ({ ok: true }),
  });
  const session = {
    ...SESSION,
    modelSelectionRevision: 1,
    thinkingLevels: ["off", "low", "medium", "high", "max"] as const,
  };
  const tui = mountOn(
    terminal,
    { sessionView: [], session: { ...session, thinkingLevel: "low" } },
    handlers,
  );
  await terminal.press(CTRL_T, KEYS.down);
  await tui.flush();
  let screen = terminal.screen().join("\n");
  expect(screen).toContain("✓ low");
  expect(screen).toContain("›   medium");
  expect(screen).not.toContain("› ✓ medium");
  expect(calls).toEqual([]);

  tui.update({ sessionView: [], session: { ...session, thinkingLevel: "high" } });
  await tui.flush();
  screen = terminal.screen().join("\n");
  expect(screen).toContain("✓ high");
  expect(screen).toContain("›   medium");
  expect(screen).not.toContain("✓ low");

  terminal.resize(34, 8);
  await terminal.press(KEYS.down, KEYS.down, KEYS.down);
  await tui.flush();
  screen = terminal.screen().join("\n");
  expect(screen).toContain("›   max");
  expect(terminal.screen()).toHaveLength(8);

  await terminal.press(KEYS.enter);
  await tui.flush();
  expect(calls[0]).toMatchObject({ id: "thinking.set", args: { level: "max" } });
});

it("preserves the default and off descriptions when a narrow terminal grows", async () => {
  const terminal = createTestTerminal(23, 18);
  const tui = mountOn(terminal, {
    sessionView: [],
    session: { ...SESSION, thinkingLevels: ["off", "max"] },
  });
  await terminal.press(CTRL_T);
  for (const columns of [23, 27, 28, 29, 30]) {
    if (columns !== 23) terminal.resize(columns, 18);
    await tui.flush();
    const rows = menuRows(terminal).join("\n");
    expect(rows).toContain("No value");
    expect(rows).toContain("Send off");
  }
});
