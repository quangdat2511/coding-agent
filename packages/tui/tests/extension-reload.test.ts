import { afterEach, describe, expect, it } from "bun:test";
import { QUIET_MS } from "../src/input.ts";
import type { TuiProjectTrust } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  hint,
  manualClock,
  mountOn,
  recordingHandlers,
  type TestModel,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const RELOADING: TestModel = { sessionView: [], reload: {} };
const INSTALLING: TestModel = {
  sessionView: [],
  reload: { progress: "Installing npm:tools..." },
};
const CANCEL_CALL = { id: "extensions.cancelReload", args: {} } as const;

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(model: TestModel, replies: Replies = {}) {
  const terminal = createTestTerminal(120, 16);
  const { handlers, calls } = recordingHandlers(replies);
  return { tui: mountOn(terminal, model, handlers), terminal, calls };
}

afterEach(unmountTui);

describe("the TUI during an Extension Reload (ADR 0030 §5.2)", () => {
  it("shows the Package progress on the bottom border in place of the hints", async () => {
    const { tui, terminal } = mount(INSTALLING);
    await tui.flush();
    expect(hint(terminal)).toBe("Installing npm:tools...");

    tui.update({ sessionView: [] });
    await tui.flush();
    expect(hint(terminal)).not.toContain("Installing");
  });

  it("names the cancel key while no progress has arrived", async () => {
    const { tui, terminal } = mount(RELOADING);
    await tui.flush();
    expect(hint(terminal)).toBe("Esc cancel reload");
  });

  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])("cancels the reload on %s, and never asks to quit", async (_name, key) => {
    const { tui, terminal, calls } = mount(INSTALLING);
    await tui.flush();

    await terminal.press(key);
    await terminal.press(key);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL, CANCEL_CALL]);
    expect(hint(terminal)).toBe("Installing npm:tools...");
  });

  it("stays quiet when the reload had already ended", async () => {
    const { tui, terminal } = mount(RELOADING, {
      "extensions.cancelReload": () =>
        Promise.resolve({ ok: false as const, reason: { code: "no_reload" as const } }),
    });
    await tui.flush();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toBe("Esc cancel reload");
  });

  it("does not let a Quit asked about before the reload quit during it", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [] });
    await tui.flush();
    await terminal.press(KEYS.ctrlC);
    await tui.flush();

    tui.update(RELOADING);
    await tui.flush();
    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL]);
  });
});

describe("the TUI after the Trust dialog is answered (ADR 0030 §5.2)", () => {
  const UNDECIDED: TuiProjectTrust = {
    repoRoot: "/work/acme-shop",
    state: { decision: "undecided", source: "none" },
    resources: [{ label: "Repository Settings File", paths: [".coding-agent/settings.json"] }],
    ask: true,
  };

  it("closes the dialog at once and shows the install on the bottom border", async () => {
    const terminal = createTestTerminal(120, 24);
    // The reply comes only once the reload ends.
    const { handlers, calls } = recordingHandlers({
      "trust.decide": () => new Promise(() => {}),
    });
    const clock = manualClock();
    const model = { sessionView: [], projectTrust: UNDECIDED };
    const tui = mountOn(terminal, model, handlers, {}, { now: clock.now });
    await tui.flush();

    clock.advance(QUIET_MS);
    await terminal.press(KEYS.up, KEYS.up, KEYS.enter);
    tui.update({ ...model, reload: { progress: "Installing npm:repo-tools..." } });
    await tui.flush();

    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "trust" } }]);
    expect(viewport(terminal).join("\n")).not.toContain("Trust this folder?");
    expect(hint(terminal)).toBe("Installing npm:repo-tools...");
  });
});
