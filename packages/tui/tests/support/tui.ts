import { FOOTER_HEIGHT } from "../../src/frame.tsx";
import { type MountedTui, mountTui, type TuiOptions, type TuiStreams } from "../../src/render.tsx";
import type { TuiActions, TuiHandlers, TuiModel } from "../../src/types.ts";
import type { TestTerminal } from "./terminal.ts";

// A handler that the keys a test presses never reach.
export function unexpectedHandlerCall(): never {
  throw new Error("The TUI called a handler this test does not expect");
}

const UNEXPECTED_HANDLERS: TuiHandlers = { onAction: unexpectedHandlerCall };

// The Session every test model belongs to.
export const SESSION: TuiModel["session"] = {
  id: "session-1",
  name: "",
  root: "/repo",
  model: { provider: "google", id: "gemini-test" },
};

// A model as a test writes it: the Session is SESSION unless the test gives one.
export type TestModel = Omit<TuiModel, "session"> & Partial<Pick<TuiModel, "session">>;

export function modelOf(fields: TestModel): TuiModel {
  return { session: SESSION, ...fields };
}

// The mounted TUI, whose update takes a model as a test writes it.
export type TestTui = Omit<MountedTui, "update"> & { update(model: TestModel): void };

export type ActionCall = {
  [K in keyof TuiActions]: { readonly id: K; readonly args: TuiActions[K]["args"] };
}[keyof TuiActions];

// Records every Action the TUI asks for, in order, and answers each with what `replies` gives for
// its id, or with ok when it gives nothing. A test refuses an Action by giving its reply.
export function recordingHandlers(
  replies: {
    [K in keyof TuiActions]?: (args: TuiActions[K]["args"]) => TuiActions[K]["reply"];
  } = {},
): { handlers: TuiHandlers; calls: ActionCall[] } {
  const calls: ActionCall[] = [];
  const onAction = <K extends keyof TuiActions>(
    id: K,
    args: TuiActions[K]["args"],
  ): TuiActions[K]["reply"] => {
    calls.push({ id, args } as ActionCall);
    const reply = replies[id] as
      | ((args: TuiActions[K]["args"]) => TuiActions[K]["reply"])
      | undefined;
    if (reply !== undefined) return reply(args);
    const ok = { ok: true, runId: "run-1" } as const;
    return (id === "app.quit" ? ok : Promise.resolve(ok)) as TuiActions[K]["reply"];
  };
  return { handlers: { onAction }, calls };
}

const mounted: { tui: MountedTui; terminal: TestTerminal }[] = [];

// Mounts the TUI on `terminal`. `streams` stands in for its stdin or stdout, as when input or
// output is piped. A test mounts one TUI: each Ink instance patches console, and patch-console
// saves the methods it replaces in one place for every instance, so with two TUIs mounted at once
// console is left without its methods after both unmount, which breaks the test files after it.
export function mountOn(
  terminal: TestTerminal,
  model: TestModel,
  handlers: TuiHandlers = UNEXPECTED_HANDLERS,
  streams: Partial<TuiStreams> = {},
  options: TuiOptions = {},
): TestTui {
  if (mounted.length > 0) {
    throw new Error("A TUI is already mounted in this test");
  }
  const tui = mountTui(
    { model: modelOf(model), handlers },
    { ...terminal.streams, ...streams },
    options,
  );
  mounted.push({ tui, terminal });
  return { ...tui, update: (next) => tui.update(modelOf(next)) };
}

// Unmounts the TUI a test mounted and disposes of its terminal. Each test file runs it after each
// test.
export async function unmountTui(): Promise<void> {
  for (const { tui, terminal } of mounted.splice(0)) {
    await tui.unmount();
    terminal.dispose();
  }
}

// A clock the test moves by hand, so a key comes after a pause only when the test says so.
export function manualClock(): { now(): number; advance(ms: number): void } {
  let time = 0;
  return {
    now: () => time,
    advance(ms) {
      time += ms;
    },
  };
}

// The Prompt's row, the first of the rows under the Session view, while the Prompt has one row.
export function prompt(terminal: TestTerminal): string | undefined {
  return terminal.screen().at(-FOOTER_HEIGHT);
}

// The rows of the viewport, above the Prompt and the key hint, while the Prompt has one row.
export function viewport(terminal: TestTerminal): string[] {
  return terminal.screen().slice(0, -FOOTER_HEIGHT);
}
