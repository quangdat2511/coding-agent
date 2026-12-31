import { afterEach, describe, expect, it } from "bun:test";
import { commandStillRunning, describeSubmitRefusal } from "../src/replies.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  hint,
  mountOn,
  recordingHandlers,
  type TestModel,
  topBorder,
  unmountTui,
} from "./support/tui.ts";

const ROUTING: TestModel = { sessionView: [], routing: { submissionId: "submission-1" } };
const CANCEL_CALL = { id: "run.cancel", args: {} } as const;

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(replies: Replies = {}) {
  const terminal = createTestTerminal(120, 16);
  const { handlers, calls } = recordingHandlers(replies);
  return { tui: mountOn(terminal, ROUTING, handlers), terminal, calls };
}

afterEach(unmountTui);

describe("the TUI while a Virtual Model picks a model", () => {
  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])("cancels the routing on %s, with no Quit press", async (_name, key) => {
    const { tui, terminal, calls } = mount();
    await tui.flush();
    expect(topBorder(terminal).right).toMatch(/^\S picking a model$/u);
    expect(hint(terminal)).toBe("Esc cancel");

    await terminal.press(key);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL]);

    tui.update({ sessionView: [] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("● idle");
  });

  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])("quits on %s after /quit asked, with the count it gave", async (_name, key) => {
    const { tui, terminal, calls } = mount({
      "session.submit": () =>
        Promise.resolve({
          ok: true as const,
          handled: true as const,
          clientAction: { type: "confirm_quit" as const, count: 1 },
        }),
    });
    for (const letter of "/quit") await terminal.press(letter);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("Quit discards 1 waiting Follow-up. Press again to quit.");
    await terminal.press(key);
    await tui.flush();
    expect(calls.filter(({ id }) => id !== "session.submit")).toEqual([
      { id: "app.quit", args: { discard: 1 } },
    ]);
  });

  // One `run.cancel` without a run id stops both, so a command that ignores it costs no extra press.
  it("cancels the routing and a running Extension Command with one press, then asks to quit", async () => {
    const extensionCommands = [{ id: "command-1", extensionId: "waiter", command: "wait" }];
    const { tui, terminal, calls } = mount();
    tui.update({ ...ROUTING, extensionCommands });
    await tui.flush();
    expect(hint(terminal)).toBe("Esc cancel");
    expect(topBorder(terminal).right).toMatch(/^\S picking a model$/u);
    await terminal.press(KEYS.escape);
    tui.update({ sessionView: [], extensionCommands });
    await tui.flush();
    expect(topBorder(terminal).right).toMatch(/^\S \/wait$/u);
    expect(calls).toEqual([CANCEL_CALL]);
    expect(hint(terminal)).toContain("Esc cancel command");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL]);
    expect(hint(terminal)).toBe(commandStillRunning(0));
  });

  it("cancels a routing that started after a first Quit press", async () => {
    const { tui, terminal, calls } = mount();
    tui.update({ sessionView: [] });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toBe("Press again to quit.");
    tui.update(ROUTING);
    await tui.flush();
    expect(hint(terminal)).toBe("Esc cancel");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL]);
  });

  // The Follow-up being routed has left the queue, so only the controller knows its count.
  it("starts a new Session on the second Ctrl+N when only the routed Follow-up waits", async () => {
    const { tui, terminal, calls } = mount({
      "session.new": ({ discard }) =>
        Promise.resolve(
          discard === 1
            ? { ok: true as const, sessionId: "new-1", previousSaved: true }
            : { ok: false as const, reason: { code: "follow_ups_waiting" as const, count: 1 } },
        ),
    });
    await terminal.press("\u000e");
    await tui.flush();
    await terminal.press("\u000e");
    await tui.flush();
    expect(calls).toEqual([
      { id: "session.new", args: { discard: 0 } },
      { id: "session.new", args: { discard: 1 } },
    ]);
  });

  it("resumes on the second Enter when only the routed Follow-up waits", async () => {
    const { tui, terminal, calls } = mount({
      "session.list": () =>
        Promise.resolve({
          ok: true as const,
          root: "/repo",
          sessions: [
            { id: "s-2", name: "other", lastActivity: 0, status: { kind: "free" as const } },
          ],
        }),
      "session.resume": ({ discard }) =>
        Promise.resolve(
          discard === 1
            ? { ok: true as const }
            : { ok: false as const, reason: { code: "follow_ups_waiting" as const, count: 1 } },
        ),
    });
    await terminal.press("\u0012");
    await tui.flush();
    await terminal.press(KEYS.enter);
    await tui.flush();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls.filter(({ id }) => id === "session.resume")).toEqual([
      { id: "session.resume", args: { sessionId: "s-2", discard: 0 } },
      { id: "session.resume", args: { sessionId: "s-2", discard: 1 } },
    ]);
  });

  it("says why a cancel was refused", async () => {
    const { tui, terminal } = mount({
      "run.cancel": () =>
        Promise.resolve({ ok: false as const, reason: { code: "settled" as const } }),
    });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toBe("That Coding Task had already ended.");
  });

  it("words the refusal of a reload", () => {
    expect(describeSubmitRefusal({ code: "routing_active" })).toBe(
      "A Virtual Model is picking a model; cancel it or try again once it ends.",
    );
  });
});
