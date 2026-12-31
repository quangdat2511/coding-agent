import type { HintStyle, KeySet } from "../../src/keys.ts";
import {
  type MountedTui,
  mountTui,
  type TuiOptions,
  type TuiProps,
  type TuiStreams,
} from "../../src/render.tsx";
import type { SessionViewRow } from "../../src/rows.ts";
import type { TuiActions, TuiHandlers, TuiModel } from "../../src/types.ts";
import type { TestTerminal } from "./terminal.ts";

// A handler that the keys a test presses never reach.
export function unexpectedHandlerCall(): never {
  throw new Error("The TUI called a handler this test does not expect");
}

const UNEXPECTED_HANDLERS: TuiHandlers = { onAction: unexpectedHandlerCall };

// The Session every test model belongs to.
export const SESSION = {
  id: "session-1",
  name: "",
  root: "/repo",
  gitBranch: null,
  model: { provider: "google", id: "gemini-test" },
} satisfies TuiModel["session"];

// The Prompt Queue with nothing queued.
export const EMPTY_QUEUE: TuiModel["queue"] = { items: [] };

// A model as a test writes it: the Session is SESSION and the queue is empty unless the test gives
// them.
export type TestModel = Omit<TuiModel, "session" | "queue"> &
  Partial<Pick<TuiModel, "session" | "queue">>;

export function modelOf(fields: TestModel): TuiModel {
  return { session: SESSION, queue: EMPTY_QUEUE, ...fields };
}

// The mounted TUI, whose update takes a model as a test writes it.
export type TestTui = Omit<MountedTui, "update"> & { update(model: TestModel): void };

export type ActionCall = {
  [K in keyof TuiActions]: { readonly id: K; readonly args: TuiActions[K]["args"] };
}[keyof TuiActions];

// The Actions that reply synchronously; the others reply through a Promise.
const SYNC_ACTIONS: ReadonlySet<keyof TuiActions> = new Set<keyof TuiActions>([
  "app.quit",
  "queue.sendNow",
  "queue.edit",
  "queue.editEnd",
  "queue.delete",
  "queue.dequeue",
]);

// Records every Action the TUI asks for, in order, and answers each with what `replies` gives for
// its id, or with ok when it gives nothing: queue.dequeue then returns no texts. A test refuses an
// Action by giving its reply.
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
    const ok = id === "queue.dequeue" ? { ok: true, texts: [] } : { ok: true, runId: "run-1" };
    return (SYNC_ACTIONS.has(id) ? ok : Promise.resolve(ok)) as TuiActions[K]["reply"];
  };
  return { handlers: { onAction }, calls };
}

const mounted: { tui: MountedTui; terminal: TestTerminal }[] = [];

// The home directory the tests give the TUI, so the top border does not depend on the machine.
export const HOME = "/home/dev";

// The keys a test reads and the hints it sees, passed explicitly rather than detected from the
// platform the test runs on. Unless a test says otherwise: the standard set, in words, with the
// Session picker closed at mount.
export interface TestKeys {
  readonly keySet?: KeySet;
  readonly hints?: HintStyle;
  readonly startInPicker?: boolean;
  // What the Coding Agent does with an Extension Shortcut and with the ones that were not bound.
  readonly shortcuts?: Pick<
    TuiProps,
    "onExtensionShortcut" | "onShortcutConflicts" | "onKeyBindingProblems"
  >;
  readonly onRequestArgumentCompletions?: TuiProps["onRequestArgumentCompletions"];
}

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
  keys: TestKeys = {},
): TestTui {
  if (mounted.length > 0) {
    throw new Error("A TUI is already mounted in this test");
  }
  const tui = mountTui(
    {
      model: modelOf(model),
      handlers,
      keySet: keys.keySet ?? "standard",
      hints: keys.hints ?? "words",
      ...(keys.startInPicker === true ? { startInPicker: true } : {}),
      ...keys.shortcuts,
      ...(keys.onRequestArgumentCompletions === undefined
        ? {}
        : { onRequestArgumentCompletions: keys.onRequestArgumentCompletions }),
    },
    { ...terminal.streams, ...streams },
    { home: HOME, env: {}, ...options },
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

// The text of a Session view row.
export const plainText = (row: SessionViewRow) => row.spans.map((span) => span.text).join("");

// The Tool Call outputs start collapsed, so a test that reads them presses Ctrl+O first.
export async function expand(tui: Pick<TestTui, "flush">, terminal: TestTerminal): Promise<void> {
  await terminal.press("\u000f");
  await tui.flush();
}

// The frame columns beside the Session view and the Prompt: each side border and the space inside it.
export const FRAME_COLUMNS = 4;
// The frame rows above the Session view: the top border.
export const HEADER_HEIGHT = 1;
// The frame rows under the Session view while the Prompt has one row: the separator, the Prompt,
// the Footer and the bottom border.
export const FOOTER_HEIGHT = 4;

// A row inside the side borders, without them, the space inside each and trailing spaces.
export function unframe(row: string): string {
  if (!row.startsWith("│") || !row.endsWith("│")) {
    throw new Error(`Not a row inside the frame: ${JSON.stringify(row)}`);
  }
  return row.slice(2, -2).trimEnd();
}

// Prompt rows are followed by the model rows and Footer when they fit.
export function promptRows(terminal: TestTerminal): string[] {
  const screen = terminal.screen();
  const separator = screen.findLastIndex((row) => row.startsWith("├"));
  const rows = screen
    .slice(separator + 1)
    .filter((row) => row.startsWith("│"))
    .map(unframe);
  const end = rows.findIndex((row) => /^(?:Selected:|Now:|Next:|scope |↑)/u.test(row));
  const above = rows.slice(0, end === -1 ? undefined : end);
  const marked = above.findLastIndex((row) => row === "›" || row.startsWith("› "));
  if (marked >= 0) return above.slice(marked);
  // A wrapped draft can scroll its first row and its marker out of the Prompt.
  return separator >= 0 ? above : [];
}

export function prompt(terminal: TestTerminal): string | undefined {
  return promptRows(terminal)[0];
}

// The Footer when no Extension Status row is shown.
export function footerRow(terminal: TestTerminal): string {
  const row = terminal.screen().at(-2);
  return row === undefined ? "" : unframe(row);
}

// The rows of the viewport, between the top border and the first separator, which is above the
// Queue strip when one shows.
export function viewport(terminal: TestTerminal): string[] {
  const screen = terminal.screen();
  const separator = screen.findIndex((row) => row.startsWith("├"));
  return screen.slice(HEADER_HEIGHT, separator).map(unframe);
}

// The text of a border row: the left text and the right one, without the corners and dashes.
export function borderText(row: string | undefined): { left: string; right: string } {
  const match = /^[╭╰]─(?: (.*?) )?─*(?: (.*?) )?─[╮╯]$/.exec(row ?? "");
  if (match === null) {
    throw new Error(`Not a border row: ${JSON.stringify(row)}`);
  }
  return { left: match[1] ?? "", right: match[2] ?? "" };
}

// The key hints, or the notice in their place, in the bottom border.
export function hint(terminal: TestTerminal): string {
  return borderText(terminal.screen().at(-1)).left;
}

// The top border's Session title and run state.
export function topBorder(terminal: TestTerminal): { left: string; right: string } {
  return borderText(terminal.screen()[0]);
}
