import { afterEach, describe, expect, it } from "bun:test";
import { frameLayout } from "../src/frame.tsx";
import { formatHotkeys } from "../src/hotkeys.ts";
import { resolveKeyBindings } from "../src/keys.ts";
import type {
  TuiActions,
  TuiModelList,
  TuiScopedEntry,
  TuiSelectableModel,
  TuiSession,
} from "../src/types.ts";
import { createTestTerminal, KEYS, type TestTerminal } from "./support/terminal.ts";
import {
  footerRow,
  hint,
  mountOn,
  prompt,
  recordingHandlers,
  SESSION,
  unframe,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const CTRL_L = "\x0c";
const CTRL_P = "\x10";
const ALT_P = "\x1bp";
const ALT_L = "\x1bl";
// Ctrl+Shift+P as the kitty keyboard protocol reports it.
const KITTY_CTRL_SHIFT_P = "\x1b[112;6u";

afterEach(unmountTui);

const model = (
  provider: string,
  id: string,
  fields: Partial<TuiSelectableModel> = {},
): TuiSelectableModel => ({
  provider,
  id,
  kind: "physical",
  name: id,
  available: true,
  blocked: false,
  refusal: null,
  current: false,
  isDefault: false,
  scoped: null,
  contextWindow: null,
  maxOutputTokens: null,
  thinkingLevels: null,
  cost: null,
  ...fields,
});

const NO_CREDENTIAL = "no credential for anthropic/claude: set ANTHROPIC_API_KEY";
const entry = (
  position: number,
  reference: string,
  fields: Partial<TuiScopedEntry> = {},
): TuiScopedEntry => ({
  reference,
  position,
  thinkingLevel: null,
  model: null,
  skipped: null,
  ...fields,
});

const LISTED: TuiModelList = {
  models: [
    model("zeta", "beta", { scoped: 1 }),
    model("anthropic", "claude", { available: false, refusal: NO_CREDENTIAL, scoped: 2 }),
    model("router", "auto", { kind: "virtual", scoped: 5 }),
    model("google", "gemini-test", { current: true, scoped: 6, isDefault: true }),
    model("google", "other"),
  ],
  providers: [
    { provider: "zeta", state: "ready", label: "ZETA_KEY" },
    { provider: "google", state: "ready", label: "GOOGLE_KEY" },
    { provider: "anthropic", state: "missing", label: "no credential: set ANTHROPIC_API_KEY" },
  ],
  problems: [],
  scopedEntries: [
    entry(1, "beta", { thinkingLevel: "high", model: { provider: "zeta", id: "beta" } }),
    entry(2, "anthropic/claude", {
      model: { provider: "anthropic", id: "claude" },
      skipped: { code: "missing", message: NO_CREDENTIAL },
    }),
    entry(3, "lost/retired", { skipped: { code: "unknown", message: "not a known model" } }),
    entry(4, "zeta/beta", {
      model: { provider: "zeta", id: "beta" },
      skipped: { code: "duplicate", message: "repeats entry 1" },
    }),
    entry(5, "router/auto", { model: { provider: "router", id: "auto" } }),
    entry(6, "google/gemini-test", { model: { provider: "google", id: "gemini-test" } }),
  ],
  scopeFile: ".coding-agent/settings.json",
};

const SCOPE = { position: 2, usable: 3, skipped: 1 };
const listing = (listed: TuiModelList = LISTED) =>
  recordingHandlers({ "model.list": async () => ({ ok: true, ...listed }) });
const text = (terminal: TestTerminal) => viewport(terminal).join("\n");
const scopeRow = (terminal: TestTerminal) =>
  terminal
    .screen()
    .filter((row) => row.startsWith("│"))
    .map(unframe)
    .find((row) => row.startsWith("scope "));

describe("cycling Scoped Models", () => {
  it.each([
    ["standard", CTRL_P, "next"],
    ["standard", ALT_P, "previous"],
    ["standard", KITTY_CTRL_SHIFT_P, "previous"],
    ["windows", CTRL_P, "next"],
    ["windows", ALT_P, "previous"],
    ["windows", KITTY_CTRL_SHIFT_P, undefined],
  ] as const)("with %s keys, %j sends %s and keeps the draft", async (keySet, key, direction) => {
    const terminal = createTestTerminal(84, 18);
    const { handlers, calls } = recordingHandlers({ "model.cycle": async () => ({ ok: true }) });
    const tui = mountOn(terminal, { sessionView: [] }, handlers, {}, {}, { keySet });
    await terminal.press("my draft", key);
    await tui.flush();
    expect(calls).toEqual(
      direction === undefined ? [] : [{ id: "model.cycle", args: { direction } }],
    );
    expect(prompt(terminal)).toBe("› my draft");
  });

  it.each([
    [
      { code: "no_scoped_models" },
      "No usable Scoped Models. Edit scopedModels in the Settings File",
    ],
    [{ code: "no_other_scoped_model" }, "Only the current model is usable in Scoped Models."],
    [{ code: "compacting" }, "A Manual Compaction is in progress."],
    [{ code: "failed", message: "Extensions are reloading" }, "Extensions are reloading"],
  ] as const)("shows the refusal %o until the next key", async (reason, words) => {
    const terminal = createTestTerminal(100, 18);
    const { handlers } = recordingHandlers({
      "model.cycle": async (): Promise<Awaited<TuiActions["model.cycle"]["reply"]>> => ({
        ok: false,
        reason,
      }),
    });
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press(CTRL_P);
    await tui.flush();
    expect(hint(terminal)).toContain(words);
    await terminal.press("a");
    await tui.flush();
    expect(hint(terminal)).toContain("Enter run");
  });

  it("does nothing outside the Prompt", async () => {
    const terminal = createTestTerminal(100, 24);
    const { handlers, calls } = listing();
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    for (const open of [CTRL_L, ALT_L]) {
      await terminal.press(open);
      await terminal.press(CTRL_P, ALT_P);
      await terminal.press(KEYS.escape);
    }
    await tui.flush();
    tui.update({
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 5 },
      pendingApproval: { approvalId: "a-1", toolName: "write", summary: "write a.txt" },
    });
    await tui.flush();
    await terminal.press(CTRL_P, ALT_P, ALT_L);
    await tui.flush();
    expect(calls.map(({ id }) => id)).toEqual(["model.list", "model.list"]);
  });
});

describe("the Scoped Models list", () => {
  it.each([72, 100])("shows every entry in file order at %i columns", async (columns) => {
    const terminal = createTestTerminal(columns, 24);
    const { handlers, calls } = listing();
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press("my draft", ALT_L);
    await tui.flush();
    expect(calls).toEqual([{ id: "model.list", args: {} }]);
    expect(prompt(terminal)).toBe("› my draft");
    expect(footerRow(terminal)).toContain("↑0 ↓0");
    expect(hint(terminal)).toBe("Up/Down move · Esc close");
    const rows = viewport(terminal);
    expect(rows[0]).toBe("Scoped Models · .coding-agent/settings.json · read only");
    expect(rows[1]).toBe("File order; Ctrl+P / Alt+P cycle usable entries.");
    expect(rows[2]).toMatch(/^ +MODEL REFERENCE +ENTRY LEVEL +STATE$/u);
    expect(rows.slice(3, 9).map((row) => row.trim().replace(/ {2,}/gu, " | "))).toEqual([
      "› 1 beta | high | available",
      "2 anthropic/claude | carry current | no credential",
      "3 lost/retired | carry current | not a known model",
      "4 zeta/beta | carry current | duplicate; first entry wins",
      "5 router/auto | carry current | virtual · Extension loaded",
      "6 google/gemini-test | carry current | available",
    ]);
    expect(text(terminal)).toContain("Inspect: beta → zeta/beta");
    expect(text(terminal)).toContain("available · entry level high");
    expect(text(terminal)).toContain("3 usable · 3 skipped");
  });

  it("repeats a skipped entry's reason in full, and Enter only explains", async () => {
    const terminal = createTestTerminal(72, 24);
    const { handlers, calls } = listing();
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press(ALT_L, KEYS.down);
    await tui.flush();
    expect(text(terminal).replace(/\s+/gu, " ")).toContain(
      `Inspect: anthropic/claude ${NO_CREDENTIAL} · carries the current level`,
    );
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toContain("Read only: edit scopedModels in .coding-agent/settings.json");
    await terminal.press(KEYS.down, KEYS.down);
    await tui.flush();
    expect(text(terminal)).toContain("duplicate; first entry wins (repeats entry 1)");
    // Clamped at both ends.
    await terminal.press(KEYS.pageDown, KEYS.down, KEYS.down);
    await tui.flush();
    expect(text(terminal)).toContain("Inspect: google/gemini-test");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(text(terminal)).not.toContain("Scoped Models");
    expect(calls.map(({ id }) => id)).toEqual(["model.list"]);
  });

  it("says how to add an entry when there is none, and what went wrong", async () => {
    const terminal = createTestTerminal(100, 18);
    const replies: Awaited<TuiActions["model.list"]["reply"]>[] = [
      { ok: true, ...LISTED, scopedEntries: [], scopeFile: "settings.json" },
      { ok: false, reason: { code: "failed", message: "directory unavailable" } },
    ];
    const { handlers } = recordingHandlers({
      "model.list": async () => replies.shift() ?? { ok: false, reason: { code: "stopping" } },
    });
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press(ALT_L);
    await tui.flush();
    expect(text(terminal)).toContain(
      "No Scoped Models. Edit scopedModels in settings.json, then /reload.",
    );
    await terminal.press(KEYS.escape, ALT_L);
    await tui.flush();
    expect(text(terminal)).toContain("Could not list Scoped Models: directory unavailable");
  });

  it("opens from /scoped-models", async () => {
    const terminal = createTestTerminal(100, 24);
    const { handlers, calls } = recordingHandlers({
      "model.list": async () => ({ ok: true, ...LISTED }),
      "session.submit": async () => ({
        ok: true,
        handled: true,
        clientAction: { type: "open_scoped_models" },
      }),
    });
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press("/scoped-models", KEYS.enter);
    await tui.flush();
    expect(calls.map(({ id }) => id)).toEqual(["session.submit", "model.list"]);
    expect(text(terminal)).toContain("Scoped Models · ");
  });

  it("keeps the selected entry and its reason in view on short and narrow terminals", async () => {
    for (const [columns, rows] of [
      [72, 9],
      [40, 12],
      [30, 14],
    ] as const) {
      const terminal = createTestTerminal(columns, rows);
      const tui = mountOn(terminal, { sessionView: [] }, listing().handlers);
      await terminal.press(ALT_L, KEYS.down, KEYS.down);
      await tui.flush();
      const screen = terminal.screen();
      expect(screen).toHaveLength(rows);
      expect(screen.join("\n")).toContain("› 3 lost/retired");
      expect(screen.join("\n")).toContain("not a known model");
      await unmountTui();
    }
  });
});

describe("a skipped entry's reason on a short terminal", () => {
  const session: TuiSession = {
    ...SESSION,
    model: { provider: "google", id: "gemini-test" },
    scope: SCOPE,
  };

  it.each([7, 8, 9, 10, 11])("can be read to its end at 40x%i", async (rows) => {
    const terminal = createTestTerminal(40, rows);
    const tui = mountOn(terminal, { sessionView: [], session }, listing().handlers);
    await terminal.press(ALT_L, KEYS.down);
    await tui.flush();
    expect(text(terminal)).toContain("› 2 anthropic/claude");
    expect(hint(terminal)).toStartWith("PageUp/PageDown more · Esc close");
    let read = text(terminal);
    for (let page = 0; page < 6; page++) {
      await terminal.press(KEYS.pageDown);
      await tui.flush();
      read += `\n${text(terminal)}`;
    }
    expect(read).toContain("no credential for anthropic/claude:");
    expect(read).toContain("set ANTHROPIC_API_KEY");
    expect(read).toContain("Inspect: anthropic/claude");
    // Up and Down still move between entries, and the next one starts at its first row.
    await terminal.press(KEYS.down);
    await tui.flush();
    expect(text(terminal)).toContain("› 3 lost/retired");
  });

  it("comes before the heading, and Page Up returns to its start", async () => {
    const terminal = createTestTerminal(40, 9);
    const tui = mountOn(terminal, { sessionView: [], session }, listing().handlers);
    await terminal.press(ALT_L, KEYS.down);
    await tui.flush();
    const first = ["› 2 anthropic/claude", "no credential for anthropic/claude:"];
    expect(viewport(terminal).slice(0, 2)).toEqual(first);
    await terminal.press(KEYS.pageDown);
    await tui.flush();
    expect(viewport(terminal)[1]).toStartWith("set ANTHROPIC_API_KEY");
    await terminal.press(KEYS.pageUp, KEYS.pageUp);
    await tui.flush();
    expect(viewport(terminal).slice(0, 2)).toEqual(first);
  });

  it.each([
    ["loading", 100, 7, "Loading Scoped Models…"],
    ["failed", 100, 7, "Could not list Scoped Models: directory unavailable"],
    ["empty", 100, 7, "No Scoped Models. Edit scopedModels in settings.json, then /reload."],
    ["loading", 40, 7, "Loading Scoped Models…"],
    ["failed", 40, 7, "Could not list Scoped Models: directory unavailable"],
    ["empty", 40, 7, "No Scoped Models. Edit scopedModels in settings.json, then /reload."],
  ] as const)("a %s list says so in one row at %ix%i", async (state, columns, rows, words) => {
    const terminal = createTestTerminal(columns, rows);
    const { handlers } = recordingHandlers({
      "model.list": () => {
        if (state === "loading") return new Promise(() => {});
        return Promise.resolve(
          state === "failed"
            ? { ok: false, reason: { code: "failed", message: "directory unavailable" } }
            : { ok: true, ...LISTED, scopedEntries: [], scopeFile: "settings.json" },
        );
      },
    });
    const tui = mountOn(terminal, { sessionView: [], session }, handlers);
    await terminal.press(ALT_L);
    await tui.flush();
    let read = viewport(terminal)[0] ?? "";
    expect(words).toStartWith(read);
    expect(viewport(terminal)).toHaveLength(1);
    for (let page = 0; page < 3 && read !== words; page++) {
      await terminal.press(KEYS.pageDown);
      await tui.flush();
      read += ` ${viewport(terminal)[0]}`;
    }
    expect(read).toBe(words);
  });

  it("pages through the entries when it fits", async () => {
    const terminal = createTestTerminal(72, 24);
    const tui = mountOn(terminal, { sessionView: [], session }, listing().handlers);
    await terminal.press(ALT_L, KEYS.pageDown);
    await tui.flush();
    expect(text(terminal)).not.toContain("› 1 beta");
    expect(hint(terminal)).toBe("Up/Down move · Esc close");
  });
});

describe("the Scoped Models group of the Model selector", () => {
  it.each([
    [40, 18],
    [40, 14],
    [80, 18],
  ])("says why the default model cannot be used at %ix%i", async (columns, rows) => {
    const terminal = createTestTerminal(columns, rows);
    const listed: TuiModelList = {
      ...LISTED,
      models: LISTED.models.map((each) => ({ ...each, isDefault: each.id === "claude" })),
    };
    const tui = mountOn(terminal, { sessionView: [] }, listing(listed).handlers);
    // From the current model under its provider up to the group's second row.
    await terminal.press(CTRL_L, KEYS.up, KEYS.up, KEYS.up);
    await tui.flush();
    const shown = viewport(terminal);
    expect(shown.find((row) => row.startsWith("› "))).toMatch(/anthropic\/.* {2}no cred/u);
    expect(shown.join(" ").replace(/\s+/gu, " ")).toContain(`${NO_CREDENTIAL} · cost unknown`);
  });

  it.each([
    [80, 18],
    [80, 12],
    [40, 12],
  ])("says that no model is available under the group at %ix%i", async (columns, rows) => {
    const terminal = createTestTerminal(columns, rows);
    const listed: TuiModelList = {
      ...LISTED,
      models: LISTED.models.filter(({ id }) => id === "claude"),
    };
    const tui = mountOn(terminal, { sessionView: [] }, listing(listed).handlers);
    await terminal.press(CTRL_L);
    await tui.flush();
    const shown = viewport(terminal);
    const at = shown.findIndex((row) => row.startsWith("› ") && row.includes("anthropic/"));
    expect(at).toBeGreaterThan(0);
    expect(shown[at + 1]).toBe("No available models.");
    if (rows === 18) {
      expect(shown[at + 2]).toBe("Tab lists every model with its credential status.");
      expect(shown.join(" ")).toContain(NO_CREDENTIAL);
    }
    await terminal.press(KEYS.tab);
    await tui.flush();
    expect(text(terminal)).not.toContain("No available models.");
  });

  it("comes first in file order, keeps unusable models, and hides during a search", async () => {
    const terminal = createTestTerminal(100, 26);
    const { handlers, calls } = recordingHandlers({
      "model.list": async () => ({ ok: true, ...LISTED }),
      "model.select": async () => ({ ok: true }),
    });
    const tui = mountOn(terminal, { sessionView: [] }, handlers);
    await terminal.press(CTRL_L);
    await tui.flush();
    const rows = viewport(terminal);
    const start = rows.findIndex((row) => row.startsWith("Scoped models ─"));
    expect(rows[start]).toEndWith(" .coding-agent/settings.json · Ctrl+P cycles");
    expect(rows[start + 1]).toStartWith("    zeta/beta");
    expect(rows[start + 2]).toMatch(/^ {4}anthropic\/claude.*no credential$/u);
    expect(rows[start + 3]).toStartWith("    router/auto");
    expect(rows[start + 4]).toStartWith("  ✓ google/gemini-test");
    expect(rows[start + 5]).toStartWith("google ─");
    // It opens on the current model under its provider, which names its place in the scope.
    expect(rows[start + 6]).toMatch(/^› ✓ gemini-test .*★6 · default$/u);

    // Tab keeps the selected row in its group.
    await terminal.press(KEYS.up, KEYS.up, KEYS.up, KEYS.tab, KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(NO_CREDENTIAL);
    await terminal.press("beta");
    await tui.flush();
    expect(text(terminal)).not.toContain("Scoped models");
    expect(viewport(terminal).filter((row) => /^› /u.test(row))).toHaveLength(1);
    for (let count = 0; count < 4; count++) await terminal.press(KEYS.backspace);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls.at(-1)).toEqual({
      id: "model.select",
      args: { provider: "zeta", id: "beta" },
    });
  });
});

describe("the default Ctrl+Shift+P", () => {
  // Many terminals send it as Ctrl+P, which goes forward.
  it.each([
    [{ "session.new": ["alt+p"] }, false],
    [{ "session.new": ["alt+p"], "model.cycleBackward": ["ctrl+shift+p"] }, true],
  ])("is named only when the person gave it: %j", async (overrides, named) => {
    const terminal = createTestTerminal(100, 24);
    const { bindings } = resolveKeyBindings("standard", overrides);
    const { handlers, calls } = recordingHandlers({
      "model.list": async () => ({ ok: true, ...LISTED }),
      "model.cycle": async () => ({ ok: true }),
    });
    const tui = mountOn(
      terminal,
      { sessionView: [], session: { ...SESSION, scope: SCOPE }, keybindings: overrides },
      handlers,
    );
    await tui.flush();
    const label = "Ctrl+Shift+P";
    expect(scopeRow(terminal)).toContain("Ctrl+P next");
    expect(scopeRow(terminal)?.includes(label)).toBe(named);
    expect(formatHotkeys(bindings, "words").includes(label)).toBe(named);
    await terminal.press(KITTY_CTRL_SHIFT_P, ALT_L);
    await tui.flush();
    expect(text(terminal)).toContain("File order; Ctrl+P");
    expect(text(terminal).includes(label)).toBe(named);
    // The key works either way.
    expect(calls[0]).toEqual({ id: "model.cycle", args: { direction: "previous" } });
  });
});

describe("the scope row", () => {
  it.each([
    [7, false, false],
    [8, true, false],
    [9, true, true],
  ])("gives way to an Approval before the model rows at 85x%i", async (rows, now, scope) => {
    const terminal = createTestTerminal(85, rows);
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        session: { ...SESSION, scope: SCOPE },
        run: {
          id: "run-1",
          modelTurn: 1,
          maxModelTurns: 5,
          selection: { model: { provider: "google", id: "gemini-test" } },
        },
        pendingApproval: { approvalId: "a-1", toolName: "write", summary: "src/app.ts (12 lines)" },
      },
      recordingHandlers({}).handlers,
    );
    await tui.flush();
    const screen = terminal.screen().join("\n");
    expect(screen).toContain("write src/app.ts (12 lines)");
    expect(screen).toContain("y allow · n deny");
    expect(screen.includes("Now: google/gemini-test")).toBe(now);
    expect(scopeRow(terminal) !== undefined).toBe(scope);
  });

  const mountScope = async (scope: TuiSession["scope"], columns: number, rows = 18) => {
    const terminal = createTestTerminal(columns, rows);
    const tui = mountOn(
      terminal,
      { sessionView: [], session: { ...SESSION, ...(scope === undefined ? {} : { scope }) } },
      listing().handlers,
    );
    await tui.flush();
    return { terminal, tui };
  };

  it("gives way to a full-height list that would be too short to work in", async () => {
    const terminal = createTestTerminal(80, 9);
    const { handlers, calls } = recordingHandlers({
      "model.list": async () => ({ ok: true, ...LISTED }),
      "model.select": async () => ({ ok: true }),
    });
    const session = { ...SESSION, scope: SCOPE };
    const tui = mountOn(terminal, { sessionView: [], session }, handlers);
    await tui.flush();
    expect(scopeRow(terminal)).toBeDefined();
    await terminal.press(CTRL_L, "beta");
    await tui.flush();
    expect(scopeRow(terminal)).toBeUndefined();
    expect(terminal.screen().join("\n")).toContain("Selected:");
    expect(text(terminal)).toMatch(/› {3}beta/u);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls.at(-1)).toEqual({
      id: "model.select",
      args: { provider: "zeta", id: "beta" },
    });
    expect(scopeRow(terminal)).toBeDefined();
  });

  it("shows the position and counts above Session Usage, with the keys on the right", async () => {
    const { terminal, tui } = await mountScope(SCOPE, 100);
    expect(unframe(terminal.screen().at(-3) ?? "")).toMatch(
      /^scope 2\/3 \(1 skipped\) +Ctrl\+P next · Alt\+P prev · Alt\+L list$/u,
    );
    expect(terminal.screen().at(-4)).toContain("Selected:");
    // The labels name Prompt keys only.
    await terminal.press(ALT_L);
    await tui.flush();
    expect(scopeRow(terminal)).toBe("scope 2/3 (1 skipped)");
  });

  it("says when the selection is outside, and leaves out what does not apply", async () => {
    const { terminal } = await mountScope({ position: null, usable: 3, skipped: 0 }, 72);
    expect(scopeRow(terminal)).toMatch(/^scope outside +Ctrl/u);
    await unmountTui();
    const none = await mountScope(undefined, 72);
    expect(scopeRow(none.terminal)).toBeUndefined();
  });

  it("drops the key labels, last first, before its own text", async () => {
    const shown: (string | undefined)[] = [];
    for (const columns of [72, 60, 42, 30]) {
      const { terminal } = await mountScope(SCOPE, columns);
      shown.push(scopeRow(terminal)?.replace(/ {2,}/u, " | "));
      await unmountTui();
    }
    expect(shown).toEqual([
      "scope 2/3 (1 skipped) | Ctrl+P next · Alt+P prev · Alt+L list",
      "scope 2/3 (1 skipped) | Ctrl+P next · Alt+P prev",
      "scope 2/3 (1 skipped) | Ctrl+P next",
      "scope 2/3 (1 skipped)",
    ]);
  });

  it("gives way before the model rows and the Extension Status row, and fills no row twice", () => {
    for (let rows = 1; rows <= 24; rows++) {
      const without = frameLayout(rows, 1, 0, 0, 0, true, 1);
      const layout = frameLayout(rows, 1, 0, 0, 0, true, 1, true);
      expect(layout.height).toBe(rows);
      expect(layout.extensionStatus).toBe(without.extensionStatus);
      expect(layout.modelRows).toBe(without.modelRows);
      if (layout.scopeRow) expect(layout.modelRows).toBe(1);
    }
    expect(frameLayout(9, 1, 0, 0, 0, true, 1, true).scopeRow).toBe(true);
    expect(frameLayout(8, 1, 0, 0, 0, true, 1, true)).toMatchObject({
      scopeRow: false,
      extensionStatus: true,
      modelRows: 1,
    });
  });
});
