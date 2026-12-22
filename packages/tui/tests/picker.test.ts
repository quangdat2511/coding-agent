import { afterEach, describe, expect, it } from "bun:test";
import { AMBER, GREEN, RED } from "../src/colors.ts";
import { EMPTY_PICKER, initialSelection, pickerRows } from "../src/picker.ts";
import {
  NEW_SESSION_DURING_RUN,
  newSessionConfirmation,
  newSessionStarted,
  RESUME_DURING_RUN,
  resumeConfirmation,
} from "../src/replies.ts";
import { fit } from "../src/text.ts";
import type { TuiSessionListEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  HOME,
  hint as hintOf,
  manualClock,
  mountOn,
  recordingHandlers,
  SESSION,
  type TestModel,
  unmountTui,
  viewport,
} from "./support/tui.ts";

// Wide enough for the longest notice in the bottom border, and tall enough for every row.
const COLUMNS = 120;
const SCREEN_ROWS = 15;
const HOUR_MS = 3_600_000;
const CTRL_N = "\u000e";
const CTRL_R = "\u0012";
const HEADING = "Resume a Session in ~/shop · newest first";
const RUN = { id: "run-7", modelTurn: 2, maxModelTurns: 30 };

// A listed Session whose last activity is `hours` before the test clock's 0.
function entry(
  id: string,
  name: string | undefined,
  hours: number,
  status: TuiSessionListEntry["status"],
  codingTasks?: number,
): TuiSessionListEntry {
  return {
    id,
    ...(name === undefined ? {} : { name }),
    lastActivity: -hours * HOUR_MS,
    ...(codingTasks === undefined ? {} : { codingTasks }),
    status,
  };
}

// Newest first, as session.list replies: one row of each status.
const SESSIONS: readonly TuiSessionListEntry[] = [
  entry("s-current", "fix login redirect", 0, { kind: "current" }, 4),
  entry("s-held", "add rate limits", 2, { kind: "openElsewhere", pid: 4242 }, 2),
  entry("s-cut", "migrate the db", 5, { kind: "interrupted" }, 3),
  entry("s-free", "write the docs", 26, { kind: "free" }, 1),
  entry("s-broken", "the broken one", 50, { kind: "damaged" }),
  entry("9f8e7d6c-newer", undefined, 24 * 14, { kind: "newer" }),
];

const SHOP = { ...SESSION, name: "fix login redirect", root: `${HOME}/shop` };
const twoFollowUps: TestModel["queue"] = {
  items: [
    { id: "queued-1", kind: "followUp", text: "add tests" },
    { id: "queued-2", kind: "followUp", text: "then lint" },
  ],
};

type Replies = Parameters<typeof recordingHandlers>[0];

const listing = (sessions: readonly TuiSessionListEntry[] = SESSIONS): Replies => ({
  "session.list": () => Promise.resolve({ ok: true, root: `${HOME}/shop`, sessions }),
});

// session.new's reply: the new Session, and whether the previous one has a Session file.
const newSessionReply = (previousSaved: boolean): Replies => ({
  "session.new": () => Promise.resolve({ ok: true, sessionId: "s-new", previousSaved }),
});

// A reply that refuses with `reason`, as the Session Controller does.
const refuse = (reason: unknown): never => (() => Promise.resolve({ ok: false, reason })) as never;

function mount(
  model: TestModel = { sessionView: [], session: SHOP },
  replies: Replies = {},
  startInPicker = false,
) {
  const terminal = createTestTerminal(COLUMNS, SCREEN_ROWS);
  const { handlers, calls } = recordingHandlers({ ...listing(), ...replies });
  const clock = manualClock();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now }, { startInPicker });
  const hint = () => hintOf(terminal);
  return { tui, terminal, calls, hint };
}

// Lets the reply promises the TUI awaits settle, then draws.
async function settled(tui: { flush(): Promise<void> }) {
  await Bun.sleep(0);
  await tui.flush();
}

// The text of a Session row after its mark, at the 120 columns above: a name column of 40.
const rowText = (name: string, age: string, tasks: string, status: string) =>
  [fit(name, 40), fit(age, 8), fit(tasks, 8), status].join("  ").trimEnd();

afterEach(unmountTui);

describe("pickerRows", () => {
  const layout = (selected: string | undefined, height = 20, top = 0) =>
    pickerRows(
      {
        listed: { root: `${HOME}/shop`, sessions: SESSIONS },
        ...(selected === undefined ? {} : { selected }),
        taken: new Map(),
      },
      { shownRoot: "~/shop", columns: COLUMNS, height, now: 0, top },
    );

  it("draws a row of each status with its mark, words and dimming, under the heading", () => {
    const { rows } = layout("s-held");

    expect(rows).toEqual([
      { kind: "heading", text: HEADING },
      { kind: "blank" },
      {
        kind: "session",
        id: "s-current",
        mark: { text: "●", color: GREEN },
        text: rowText("fix login redirect", "now", "4 tasks", "this Session"),
        dimmed: false,
        selected: false,
      },
      {
        kind: "session",
        id: "s-held",
        mark: { text: "●", color: AMBER },
        text: rowText(
          "add rate limits",
          "2h ago",
          "2 tasks",
          "open in another terminal (PID 4242)",
        ),
        dimmed: true,
        selected: true,
      },
      {
        kind: "session",
        id: "s-cut",
        mark: { text: "●", color: RED },
        text: rowText("migrate the db", "5h ago", "3 tasks", "last run cut off"),
        dimmed: false,
        selected: false,
      },
      {
        kind: "session",
        id: "s-free",
        mark: { text: "○" },
        text: rowText("write the docs", "1d ago", "1 task", ""),
        dimmed: false,
        selected: false,
      },
      {
        kind: "session",
        id: "s-broken",
        mark: { text: "✕" },
        text: rowText("the broken one", "2d ago", "-", "damaged, cannot resume"),
        dimmed: true,
        selected: false,
      },
      {
        kind: "session",
        id: "9f8e7d6c-newer",
        mark: { text: "✕" },
        text: rowText("9f8e7d6c", "2w ago", "-", "saved by a newer Coding Agent"),
        dimmed: true,
        selected: false,
      },
    ]);
  });

  it("scrolls as little as keeps the selected row in view", () => {
    const bottom = layout("9f8e7d6c-newer", 4);
    expect(bottom.top).toBe(4);
    expect(bottom.rows.map((row) => (row.kind === "session" ? row.id : row.kind))).toEqual([
      "heading",
      "blank",
      "s-broken",
      "9f8e7d6c-newer",
    ]);
    // Moving up within the rows in view keeps them; above them, the first row follows.
    expect(layout("s-broken", 4, 4).top).toBe(4);
    expect(layout("s-held", 4, 4).top).toBe(1);
  });

  it("shows the heading alone while listing, and a dimmed line when nothing is listed", () => {
    const options = { shownRoot: "~/shop", columns: COLUMNS, height: 10, now: 0, top: 0 };
    expect(pickerRows({ taken: new Map() }, options).rows).toEqual([
      { kind: "heading", text: HEADING },
      { kind: "blank" },
    ]);
    expect(
      pickerRows({ listed: { root: "/r", sessions: [] }, taken: new Map() }, options).rows,
    ).toEqual([
      { kind: "heading", text: HEADING },
      { kind: "blank" },
      { kind: "empty", text: EMPTY_PICKER },
    ]);
  });

  it("opens on the newest Session other than the current one", () => {
    expect(initialSelection(SESSIONS)).toBe("s-held");
    expect(initialSelection(SESSIONS.slice(0, 1))).toBe("s-current");
    expect(initialSelection([])).toBeUndefined();
  });
});

describe("the Session picker", () => {
  it("fills the frame on Ctrl+R in place of the Session view and the Queue strip", async () => {
    const { tui, terminal, calls, hint } = mount({
      sessionView: [{ kind: "user", id: "task", text: "Sửa test" }],
      session: SHOP,
      queue: { items: [{ id: "queued-1", kind: "followUp", text: "queued text" }] },
    });
    await terminal.press(CTRL_R);
    await settled(tui);

    expect(calls).toEqual([{ id: "session.list", args: {} }]);
    expect(viewport(terminal)).toEqual([
      HEADING,
      "",
      `● ${rowText("fix login redirect", "now", "4 tasks", "this Session")}`,
      `● ${rowText("add rate limits", "2h ago", "2 tasks", "open in another terminal (PID 4242)")}`,
      `● ${rowText("migrate the db", "5h ago", "3 tasks", "last run cut off")}`,
      `○ ${rowText("write the docs", "1d ago", "1 task", "")}`,
      `✕ ${rowText("the broken one", "2d ago", "-", "damaged, cannot resume")}`,
      `✕ ${rowText("9f8e7d6c", "2w ago", "-", "saved by a newer Coding Agent")}`,
      "",
    ]);
    expect(terminal.screen().join("\n")).not.toContain("Sửa test");
    expect(terminal.screen().join("\n")).not.toContain("queued text");
    expect(hint()).toBe("Enter open · Up/Down move · Esc close");

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain("Sửa test");
    expect(terminal.screen().join("\n")).not.toContain(HEADING);
  });

  it("resumes the selected Session on Enter, and closes once it is open", async () => {
    const { tui, terminal, calls } = mount();
    await terminal.press(CTRL_R);
    await settled(tui);
    await terminal.press(KEYS.down, KEYS.enter);
    await settled(tui);

    expect(calls).toEqual([
      { id: "session.list", args: {} },
      { id: "session.resume", args: { sessionId: "s-cut", discard: 0 } },
    ]);
    expect(terminal.screen().join("\n")).not.toContain(HEADING);
  });

  it("refuses Enter on this Session, one open elsewhere, a damaged and a newer one, and stays open", async () => {
    const { tui, terminal, calls, hint } = mount();
    await terminal.press(CTRL_R);
    await settled(tui);
    const enterOn = async (...moves: string[]) => {
      await terminal.press(...moves, KEYS.enter);
      await tui.flush();
      return hint();
    };

    expect(await enterOn()).toBe(
      '"add rate limits" is open in another terminal (PID 4242). Quit it there to resume it here.',
    );
    expect(await enterOn(KEYS.up)).toBe("That is this Session.");
    expect(await enterOn(KEYS.down, KEYS.down, KEYS.down, KEYS.down)).toBe(
      '"the broken one" is damaged and cannot be resumed.',
    );
    expect(await enterOn(KEYS.down)).toBe("Session 9f8e7d6c was saved by a newer Coding Agent.");
    expect(calls).toEqual([{ id: "session.list", args: {} }]);
    expect(viewport(terminal)[0]).toBe(HEADING);
  });

  it("dims a row whose lock another terminal took first, and refuses it from then on", async () => {
    const { tui, terminal, calls, hint } = mount(undefined, {
      "session.resume": refuse({ code: "held", pid: 77 }),
    });
    await terminal.press(CTRL_R);
    await settled(tui);
    await terminal.press(KEYS.down, KEYS.enter);
    await settled(tui);

    const justOpened = '"migrate the db" was just opened in another terminal (PID 77).';
    expect(hint()).toBe(justOpened);
    expect(viewport(terminal)).toContain(
      `● ${rowText("migrate the db", "5h ago", "3 tasks", "open in another terminal (PID 77)")}`,
    );
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(hint()).toBe(justOpened);
    expect(calls.filter(({ id }) => id === "session.resume")).toHaveLength(1);
  });

  it("asks first with Follow-ups waiting, and the second Enter sends their count", async () => {
    const { tui, terminal, calls, hint } = mount({
      sessionView: [],
      session: SHOP,
      queue: twoFollowUps,
    });
    await terminal.press(CTRL_R);
    await settled(tui);
    await terminal.press(KEYS.down, KEYS.enter);
    await tui.flush();
    expect(hint()).toBe(resumeConfirmation(2));
    expect(calls).toHaveLength(1);

    await terminal.press(KEYS.enter);
    await settled(tui);
    expect(calls.at(-1)).toEqual({
      id: "session.resume",
      args: { sessionId: "s-cut", discard: 2 },
    });
  });

  it("opens at mount with --resume, empty for a root with no Sessions, and Esc leaves it", async () => {
    const { tui, terminal, hint } = mount(undefined, listing([]), true);
    await settled(tui);

    expect(viewport(terminal).slice(0, 3)).toEqual([HEADING, "", EMPTY_PICKER]);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe(HEADING);

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(viewport(terminal)[0]).not.toBe(HEADING);
    expect(hint()).toBe("Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit");
  });

  it("closes with a notice when the Sessions cannot be listed", async () => {
    const { tui, terminal, hint } = mount(undefined, {
      "session.list": refuse({ code: "failed", message: "EACCES" }),
    });
    await terminal.press(CTRL_R);
    await settled(tui);

    expect(hint()).toBe("The Sessions cannot be listed: EACCES");
    expect(viewport(terminal)[0]).not.toBe(HEADING);
  });
});

describe("Ctrl+N", () => {
  it("starts a new Session at once with nothing waiting, and says where the previous one is", async () => {
    const { tui, terminal, calls, hint } = mount(undefined, newSessionReply(true));
    await terminal.press(CTRL_N);
    await settled(tui);

    expect(calls).toEqual([{ id: "session.new", args: { discard: 0 } }]);
    expect(hint()).toBe(newSessionStarted(true));
    expect(newSessionStarted(true)).toBe(
      "Started a new Session. The previous one is in the Session picker.",
    );
  });

  it("says nothing of the picker when the previous Session has no Session file", async () => {
    // The controller knows, not the name: a named Session whose Sessions are not saved has none.
    const { tui, terminal, hint } = mount(undefined, newSessionReply(false));
    await terminal.press(CTRL_N);
    await settled(tui);

    expect(hint()).toBe("Started a new Session.");
  });

  it("asks first with Follow-ups waiting, and sends the count the controller names next", async () => {
    let refusals = 1;
    const { tui, terminal, calls, hint } = mount(
      { sessionView: [], session: SHOP, queue: twoFollowUps },
      {
        "session.new": () =>
          Promise.resolve(
            refusals-- > 0
              ? { ok: false, reason: { code: "follow_ups_waiting", count: 3 } }
              : { ok: true, sessionId: "s-new", previousSaved: true },
          ),
      },
    );
    await terminal.press(CTRL_N);
    await tui.flush();
    expect(hint()).toBe(newSessionConfirmation(2));
    expect(calls).toEqual([]);

    await terminal.press(CTRL_N);
    await settled(tui);
    expect(calls).toEqual([{ id: "session.new", args: { discard: 2 } }]);
    expect(hint()).toBe(newSessionConfirmation(3));

    await terminal.press(CTRL_N);
    await settled(tui);
    expect(calls.at(-1)).toEqual({ id: "session.new", args: { discard: 3 } });
    expect(hint()).toBe(newSessionStarted(true));
  });
});

describe("switching during a run", () => {
  it("refuses Ctrl+N and Ctrl+R with a notice and asks for nothing", async () => {
    const { tui, terminal, calls, hint } = mount({ sessionView: [], session: SHOP, run: RUN });
    await terminal.press(CTRL_N);
    await tui.flush();
    expect(hint()).toBe(NEW_SESSION_DURING_RUN);

    await terminal.press(CTRL_R);
    await tui.flush();
    expect(hint()).toBe(RESUME_DURING_RUN);
    expect(calls).toEqual([]);
    expect(viewport(terminal)[0]).not.toBe(HEADING);
  });
});
