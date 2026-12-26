import { afterEach, expect, it } from "bun:test";
import {
  describeCompactRefusal,
  describeSubmitRefusal,
  NO_MODEL_SELECTED,
} from "../src/replies.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { hint, mountOn, prompt, recordingHandlers, SESSION, unmountTui } from "./support/tui.ts";

const CTRL_T = "\x14";
const SHIFT_TAB = "\x1b[Z";
const { model: _model, ...NO_MODEL_SESSION } = SESSION;

afterEach(unmountTui);

it("says how to sign in and choose a model until one is selected", async () => {
  const terminal = createTestTerminal(84, 18);
  const tui = mountOn(terminal, { sessionView: [], session: NO_MODEL_SESSION });
  await tui.flush();
  expect(terminal.screen().at(-3)).toContain(
    "No model selected · /login to sign in, /model to choose",
  );
  expect(terminal.screen().join("\n")).not.toContain("Thinking");

  tui.update({ sessionView: [], session: SESSION });
  await tui.flush();
  const screen = terminal.screen().join("\n");
  expect(screen).toContain("Selected: google/gemini-test");
  expect(screen).not.toContain("No model selected");
});

it("keeps /login in the hint on a narrow terminal", async () => {
  const terminal = createTestTerminal(40, 18);
  const tui = mountOn(terminal, { sessionView: [], session: NO_MODEL_SESSION });
  await tui.flush();
  expect(terminal.screen().at(-3)).toContain("No model selected · /login");
});

it.each([
  ["Ctrl+T", CTRL_T],
  ["Shift+Tab", SHIFT_TAB],
])("explains %s instead of changing the Thinking Level", async (_name, key) => {
  const terminal = createTestTerminal(84, 18);
  const { handlers, calls } = recordingHandlers();
  const tui = mountOn(terminal, { sessionView: [], session: NO_MODEL_SESSION }, handlers);
  await terminal.press(key);
  await tui.flush();
  expect(hint(terminal)).toContain(NO_MODEL_SELECTED);
  expect(calls).toEqual([]);
});

it("puts a refused Coding Task back in the Prompt with the reason", async () => {
  const terminal = createTestTerminal(84, 18);
  const { handlers } = recordingHandlers({
    "session.submit": async () => ({ ok: false, reason: { code: "no_model" } }),
  });
  const tui = mountOn(terminal, { sessionView: [], session: NO_MODEL_SESSION }, handlers);
  await terminal.press("fix the login", KEYS.enter);
  await tui.flush();
  expect(prompt(terminal)).toContain("fix the login");
  expect(hint(terminal)).toContain(NO_MODEL_SELECTED);
});

it("words the refusals of a Coding Task and a Manual Compaction alike", () => {
  expect(describeSubmitRefusal({ code: "no_model" })).toBe(NO_MODEL_SELECTED);
  expect(describeCompactRefusal({ code: "no_model" })).toBe(NO_MODEL_SELECTED);
});
