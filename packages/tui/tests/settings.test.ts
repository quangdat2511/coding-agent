import { afterEach, describe, expect, it } from "bun:test";
import stringWidth from "string-width";
import { QUIET_MS } from "../src/input.ts";
import { settingsField, settingsLayout } from "../src/settings-layout.ts";
import {
  OPENED_SETTINGS,
  type SettingsAction,
  type SettingsState,
  settingsStep,
} from "../src/settings-state.ts";
import type {
  PendingApproval,
  PendingExtensionDialog,
  SessionViewEntry,
  SettingsGetReply,
  SettingsUpdateReply,
  TuiActions,
} from "../src/types.ts";
import { type FakeSettings, fakeSettings, settingsSnapshot } from "./support/settings.ts";
import { createTestTerminal, KEYS, type TestTerminal, WHEEL } from "./support/terminal.ts";
import {
  FOOTER_HEIGHT,
  FRAME_COLUMNS,
  footerRow,
  HEADER_HEIGHT,
  hint,
  manualClock,
  mountOn,
  prompt,
  recordingHandlers,
  type TestModel,
  topBorder,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const SESSION_VIEW: readonly SessionViewEntry[] = [
  { kind: "assistant", id: "m-1", text: "All tests pass.", status: "completed" },
];

type Replies = Parameters<typeof recordingHandlers>[0];

interface OpenOptions {
  readonly columns?: number;
  readonly rows?: number;
  readonly settings?: FakeSettings;
  readonly model?: Partial<TestModel>;
  readonly replies?: Replies;
}

function mount({ columns = 100, rows = 26, settings, model, replies }: OpenOptions = {}) {
  const terminal = createTestTerminal(columns, rows + 1);
  const { handlers, calls } = recordingHandlers({ ...fakeSettings(settings), ...replies });
  const clock = manualClock();
  const tui = mountOn(
    terminal,
    { sessionView: SESSION_VIEW, ...model },
    handlers,
    {},
    { now: clock.now },
  );
  const settled = async () => {
    await Bun.sleep(0);
    await tui.flush();
  };
  const press = async (...keys: string[]) => {
    await terminal.press(...keys);
    await settled();
  };
  const updates = () => calls.flatMap((call) => (call.id === "settings.update" ? [call.args] : []));
  return { tui, terminal, calls, clock, settled, press, updates };
}

async function open(options?: OpenOptions) {
  const mounted = mount(options);
  await mounted.press("/settings", KEYS.enter);
  return mounted;
}

afterEach(unmountTui);

const LIST_COLUMNS = 43;
const INSPECTOR_COLUMNS = 50;

const sizeForView = (columns: number, height: number) => ({
  columns: columns + FRAME_COLUMNS,
  rows: HEADER_HEIGHT + height + FOOTER_HEIGHT,
});

const header = (terminal: TestTerminal) => viewport(terminal)[0];

const selectedRow = (terminal: TestTerminal) =>
  viewport(terminal)
    .find((row) => row.startsWith("▸"))
    ?.slice(0, LIST_COLUMNS)
    .trimEnd();

const inspector = (terminal: TestTerminal) => {
  const [, rule = "", ...rows] = viewport(terminal);
  return rows.map((row) => row.slice(rule.indexOf("┬") + 2));
};

const UNTRUSTED = { exists: true, trusted: false } as const;

const EVERY_SOURCE: FakeSettings = {
  env: { cacheWarming: "streaming", "compaction.enabled": false },
  repo: { "notices.cacheWarming": true, steeringMode: "all", defaultThinkingLevel: "high" },
  global: {
    cacheWarming: "idle",
    "compaction.outputReserve": 32_768,
    defaultModel: "anthropic/claude-sonnet-4-5",
  },
};

describe("the two panes of /settings", () => {
  const row = (list: string, inspector = "") =>
    `${list.padEnd(LIST_COLUMNS)} │ ${inspector}`.trimEnd();
  const item = (mark: string, name: string, value: string) => `${mark} ${name.padEnd(24)} ${value}`;

  it("list every key by section beside the precedence of the selected one", async () => {
    const { terminal, calls } = await open({ settings: EVERY_SOURCE });

    expect(calls).toEqual([
      { id: "session.submit", args: { text: "/settings", kind: "steer" } },
      { id: "settings.get", args: {} },
    ]);
    expect(viewport(terminal)).toEqual([
      `Global: ok · Repo: trusted${" ".repeat(55)}Scope: [Global]`,
      `${"─".repeat(LIST_COLUMNS + 1)}┬${"─".repeat(INSPECTOR_COLUMNS + 1)}`,
      row("Runtime & Notices", "Cache warming"),
      row(item("▸E", "Cache warming", "streaming"), "cacheWarming · Runtime & Notices"),
      row(item(" R", "Cache warming notices", "true")),
      row("Prompt Queue", "Effective: streaming (env)"),
      row(item(" R", "Steering mode", "all"), "Env var:   CODING_AGENT_CACHE_WARMING = streaming"),
      row(item(" ·", "Follow-up mode", "one-at-a-time"), "Global:    idle"),
      row("Compaction", "Repo:      global-only (spend/security)"),
      row(item(" E", "Automatic Compaction", "false"), "Default:   idle"),
      row(item(" G", "Output reserve", "32768"), "Applies:   immediate"),
      row(item(" ·", "Kept messages budget", "20000")),
      row(
        item(" ·", "Context window", "1000000"),
        "Repeats the last request to keep the prompt cache",
      ),
      row("Transport Retry", "of the provider warm."),
      row(item(" ·", "Transport retries", "true")),
      row(item(" ·", "Max transport retries", "2")),
      row("Models"),
      row(item(" G", "Default model", "anthropic/clau…")),
      row(item(" R", "Default thinking level", "high")),
      row(item(" ·", "Scoped models", "(none)")),
      row(""),
    ]);
  });

  it("leave the Prompt, the Footer and the borders as they were", async () => {
    const { terminal } = await open();

    expect(prompt(terminal)).toBe("›");
    expect(footerRow(terminal)).toBe("↑0 ↓0");
    expect(terminal.screen()).toHaveLength(27);
    expect(terminal.screen()[0]).toStartWith("╭─ /repo ");
    expect(await terminal.isCursorVisible()).toBe(false);
  });
});

const SESSION_ROWS = ["assistant [completed]", "All tests pass."];

function held<Reply>() {
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  return { reply: () => promise, resolve, reject };
}

describe("opening and closing /settings", () => {
  it("says that it is loading until the snapshot arrives", async () => {
    const get = held<SettingsGetReply>();
    const { terminal, settled } = await open({ replies: { "settings.get": get.reply } });
    expect(header(terminal)).toBe("Loading settings…");

    get.resolve({ ok: true, snapshot: settingsSnapshot() });
    await settled();
    expect(header(terminal)).toStartWith("Global: ok · Repo: trusted");
  });

  it("keeps the filter and the scope chosen before the snapshot arrives", async () => {
    const get = held<SettingsGetReply>();
    const { terminal, press, settled, updates } = await open({
      replies: { "settings.get": get.reply },
    });

    await press(KEYS.tab, "/", "warmin");
    get.resolve({ ok: true, snapshot: settingsSnapshot() });
    await settled();
    await press("g");
    expect(header(terminal)).toStartWith("Global: ok · Repo: trusted · Filter: warming ");
    expect(header(terminal)).toEndWith(" Scope: [Repo]");
    expect(updates()).toEqual([]);
  });

  it("goes back to the Session view on Esc, with the keys in the Prompt again", async () => {
    const { terminal, press } = await open();

    await press(KEYS.escape);
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
    await press("fix it");
    expect(prompt(terminal)).toBe("› fix it");
  });

  const refusals = [
    ["compacting", "A compaction is running; open /settings once it ends."],
    ["reloading", "Extensions are reloading; open /settings once reload completes."],
    ["stopping", "Coding Agent is stopping."],
  ] as const;
  for (const [code, words] of refusals) {
    it(`closes with the reason in the bottom border when settings.get refuses: ${code}`, async () => {
      const { terminal } = await open({
        replies: { "settings.get": () => Promise.resolve({ ok: false, reason: { code } }) },
      });

      expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
      expect(hint(terminal)).toBe(words);
    });
  }

  it("closes when the request fails, without quoting an error that may hold a value", async () => {
    const { terminal } = await open({
      replies: { "settings.get": () => Promise.reject(new Error('Unexpected "sk-secret"')) },
    });

    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
    expect(hint(terminal)).toBe("The settings could not be read.");
  });

  it("ignores the snapshot of a view that has closed since", async () => {
    const first = held<SettingsGetReply>();
    const second = held<SettingsGetReply>();
    const replies = [first.reply, second.reply];
    const { terminal, press, settled } = await open({
      replies: { "settings.get": () => replies.shift()?.() ?? Promise.reject() },
    });
    await press(KEYS.escape);
    await press("/settings", KEYS.enter);

    first.resolve({ ok: true, snapshot: settingsSnapshot() });
    await settled();
    expect(header(terminal)).toBe("Loading settings…");
    second.resolve({ ok: false, reason: { code: "reloading" } });
    await settled();
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });
});

describe("moving in /settings", () => {
  const selected = (rows: string[]) =>
    rows
      .find((row) => row.startsWith("▸"))
      ?.slice(3, 27)
      .trim();

  it("moves with the arrows and with j and k over the section headers, stopping at both ends", async () => {
    const { terminal, press } = await open();
    const name = () => selected(viewport(terminal));

    expect(name()).toBe("Cache warming");
    await press(KEYS.up);
    expect(name()).toBe("Cache warming");
    await press(KEYS.down, "j");
    expect(name()).toBe("Steering mode");
    await press("k", KEYS.up);
    expect(name()).toBe("Cache warming");
    await press(...Array.from({ length: 20 }, () => KEYS.down));
    expect(name()).toBe("Scoped models");
  });

  it("shows each key's own precedence in the inspector", async () => {
    const { terminal, press } = await open({
      settings: {
        repo: { defaultThinkingLevel: "high" },
        global: { defaultModel: "anthropic/claude-sonnet-4-5", defaultThinkingLevel: "low" },
      },
    });

    await press("j");
    expect(inspector(terminal).slice(3, 10)).toEqual([
      "Effective: false (default)",
      "Env var:   CODING_AGENT_CACHE_WARMING_NOTICES",
      "           (unset)",
      "Global:    (unset)",
      "Repo:      (unset)",
      "Default:   false",
      "Applies:   immediate",
    ]);
    await press(...Array.from({ length: 4 }, () => "j"));
    expect(inspector(terminal).slice(3, 8)).toEqual([
      "Effective: 16384 (default)",
      "Global:    (unset)",
      "Repo:      global-only (spend/security)",
      "Default:   16384",
      "Applies:   next Agent Run",
    ]);
    await press(...Array.from({ length: 5 }, () => "j"));
    expect(inspector(terminal).slice(3, 8)).toEqual([
      "Effective: anthropic/claude-sonnet-4-5 (global)",
      "Global:    anthropic/claude-sonnet-4-5",
      "Repo:      (unset)",
      "Default:   (unset)",
      "Applies:   next startup",
    ]);
    await press("j");
    expect(inspector(terminal).slice(3, 8)).toEqual([
      "Effective: high (repo)",
      "Global:    low",
      "Repo:      high",
      "Default:   (unset)",
      "Applies:   immediate",
    ]);
  });

  it("scrolls the list only as far as it must, and keeps the header of a first key in view", async () => {
    const { terminal, press } = await open(sizeForView(96, 10));
    const list = () =>
      viewport(terminal)
        .slice(2)
        .map((row) => row.slice(0, 27).trim());

    expect(list()[0]).toBe("Runtime & Notices");
    await press(...Array.from({ length: 6 }, () => "j"));
    expect(list().at(-1)).toBe("▸· Kept messages budget");
    await press("k", "k", "k");
    expect(list().at(-1)).toBe("· Kept messages budget");
    await press("k", "k");
    expect(list()[0]).toBe("▸· Cache warming notices");
    await press("k");
    expect(list().slice(0, 2)).toEqual(["Runtime & Notices", "▸· Cache warming"]);
  });
});

describe("the filter of /settings", () => {
  const listed = (terminal: TestTerminal) =>
    viewport(terminal)
      .slice(2)
      .map((row) => row.slice(0, 27).trim())
      .filter((row) => row !== "");

  const matches = [
    ["a key", "OUTPUTreserve", ["Compaction", "▸· Output reserve"]],
    ["a label", "max transport", ["Transport Retry", "▸· Max transport retries"]],
    ["a section", "prompt queue", ["Prompt Queue", "▸· Steering mode", "· Follow-up mode"]],
    ["a description", " prompt cache ", ["Runtime & Notices", "▸· Cache warming"]],
  ] as const;
  for (const [what, text, rows] of matches) {
    it(`narrows the list to the keys with ${what} that holds the text, ignoring case`, async () => {
      const { terminal, press } = await open();

      await press("/", text);
      expect(header(terminal)).toStartWith(`Global: ok · Repo: trusted · Filter: ${text}`);
      expect(listed(terminal)).toEqual([...rows]);
    });
  }

  it("types the letters that are keys of the list, while the arrows still move", async () => {
    const { terminal, press, updates } = await open();

    await press("/", "r", "e", "t", "r", "y", KEYS.down);
    expect(listed(terminal)).toEqual([
      "Transport Retry",
      "· Transport retries",
      "▸· Max transport retries",
    ]);
    expect(await terminal.cursorAt()).toEqual([
      1,
      2 + "Global: ok · Repo: trusted · Filter: retry".length,
    ]);
    await press(" x", KEYS.backspace, KEYS.backspace);
    expect(listed(terminal)).toHaveLength(3);
    expect(updates()).toEqual([]);
  });

  it("clears on the first Esc and closes on the second, keeping the selected key", async () => {
    const { terminal, press } = await open();

    await press("/", "retry", KEYS.down, KEYS.escape);
    expect(header(terminal)).not.toContain("Filter");
    expect(listed(terminal)).toHaveLength(18);
    expect(listed(terminal)).toContain("▸· Max transport retries");
    expect(await terminal.isCursorVisible()).toBe(false);
    await press(KEYS.escape);
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });

  it("keeps the key the filter found, or the one before it when no key matches", async () => {
    const { terminal, press } = await open();

    await press("/", "max tr", KEYS.enter, KEYS.escape);
    expect(listed(terminal)).toHaveLength(18);
    expect(listed(terminal)).toContain("▸· Max transport retries");
    await press("/", "zzz", KEYS.escape);
    expect(listed(terminal)).toContain("▸· Max transport retries");
  });

  it("gives the keys back to the list on Enter and stays until Esc", async () => {
    const { terminal, press } = await open();

    await press("/", "retry", KEYS.enter, "j");
    expect(header(terminal)).toContain("Filter: retry");
    expect(listed(terminal)).toContain("▸· Max transport retries");
    expect(await terminal.isCursorVisible()).toBe(false);
    await press(KEYS.escape);
    expect(header(terminal)).not.toContain("Filter");
    await press(KEYS.escape);
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });

  it("selects the first key that matches when the selected one does not", async () => {
    const { terminal, press } = await open();

    await press("/", "models");
    expect(listed(terminal)).toEqual([
      "Models",
      "▸· Default model",
      "· Default thinking level",
      "· Scoped models",
    ]);
  });

  it("says when no key matches, and has nothing to move to", async () => {
    const { terminal, press } = await open();

    await press("/", "zzz", KEYS.enter, "j");
    expect(viewport(terminal)[2]).toStartWith("No settings match the filter. ");
    expect(listed(terminal)).toHaveLength(1);
  });

  it("takes pasted text as one row", async () => {
    const { terminal, press } = await open();

    await press("/", "\u001b[200~max\ntransport\u001b[201~");
    expect(listed(terminal)).toEqual(["Transport Retry", "▸· Max transport retries"]);
  });
});

describe("editing a boolean in /settings", () => {
  const key = "notices.cacheWarming";

  it("toggles it at once in the Global Settings File on g, Enter and Space", async () => {
    const { terminal, press, updates } = await open();

    await press("j", "g");
    expect(updates()).toEqual([{ key, scope: "global", value: true }]);
    expect(selectedRow(terminal)).toBe("▸G Cache warming notices    true");
    await press(KEYS.enter);
    await press(" ");
    expect(updates().slice(1)).toEqual([
      { key, scope: "global", value: false },
      { key, scope: "global", value: true },
    ]);
  });

  it("toggles it in the Repository Settings File on r, from the value it inherits", async () => {
    const { terminal, press, updates } = await open({ settings: { global: { [key]: true } } });

    await press("j", "r");
    expect(updates()).toEqual([{ key, scope: "repo", value: false }]);
    expect(selectedRow(terminal)).toBe("▸R Cache warming notices    false");
  });

  it("switches the scope that Enter and Space edit on Tab, while g and r keep theirs", async () => {
    const { terminal, press, updates } = await open();

    expect(header(terminal)).toEndWith("Scope: [Global]");
    await press("j", KEYS.tab);
    expect(header(terminal)).toEndWith("Scope: [Repo]");
    await press(KEYS.enter);
    await press(" ");
    await press("g");
    await press(KEYS.tab);
    expect(header(terminal)).toEndWith("Scope: [Global]");
    await press(KEYS.enter);
    expect(updates()).toEqual([
      { key, scope: "repo", value: true },
      { key, scope: "repo", value: false },
      { key, scope: "global", value: true },
      { key, scope: "global", value: false },
    ]);
  });

  it("toggles the value of the scope and not one that an env var pins", async () => {
    const { terminal, press, updates } = await open({ settings: { env: { [key]: true } } });

    await press("j", "g");
    expect(updates()).toEqual([{ key, scope: "global", value: true }]);
    expect(selectedRow(terminal)).toBe("▸E Cache warming notices    true");
  });

  it("toggles the value last asked for while its save is under way", async () => {
    const { press, updates } = await open({
      replies: { "settings.update": () => new Promise(() => {}) },
    });

    await press("j", "g", "g", "r", "g");
    expect(updates()).toEqual([
      { key, scope: "global", value: true },
      { key, scope: "global", value: false },
      { key, scope: "repo", value: true },
      { key, scope: "global", value: true },
    ]);
  });
});

describe("editing an enum in /settings", () => {
  const values = (updates: readonly { readonly value: unknown }[]) =>
    updates.map((update) => update.value);

  it("takes the next option, from the last one back to the first", async () => {
    const { terminal, press, updates } = await open();

    await press("g");
    expect(updates()).toEqual([{ key: "cacheWarming", scope: "global", value: "off" }]);
    expect(selectedRow(terminal)).toBe("▸G Cache warming            off");
    await press(KEYS.enter);
    await press(" ");
    await press("g");
    expect(values(updates())).toEqual(["off", "streaming", "idle", "off"]);
  });

  it("starts from the value the Repository Settings File inherits", async () => {
    const { press, updates } = await open({ settings: { global: { steeringMode: "all" } } });

    await press("j", "j", "r");
    expect(updates()).toEqual([{ key: "steeringMode", scope: "repo", value: "one-at-a-time" }]);
  });

  it("passes through (unset) for a key that can be cleared", async () => {
    const { terminal, press, updates } = await open({
      settings: { global: { defaultThinkingLevel: "high" } },
    });

    await press("/", "thinking", KEYS.enter, "g", "g");
    expect(values(updates())).toEqual(["max", null]);
    expect(selectedRow(terminal)).toBe("▸· Default thinking level   (unset)");
    await press("g", "r", "r");
    expect(updates().slice(2)).toEqual([
      { key: "defaultThinkingLevel", scope: "global", value: "off" },
      { key: "defaultThinkingLevel", scope: "repo", value: "off" },
      { key: "defaultThinkingLevel", scope: "repo", value: "low" },
    ]);
  });
});

describe("editing an integer in /settings", () => {
  const key = "retry.maxRetries";
  const onMaxRetries = ["/", "max transport", KEYS.enter];

  it("opens a field with the current value and saves what it holds on Enter", async () => {
    const { terminal, press, updates } = await open({ settings: { global: { [key]: 3 } } });

    await press(...onMaxRetries, "g");
    const row = viewport(terminal).findIndex((text) => text.endsWith("│ Edit Global: 3"));
    expect(row).toBeGreaterThan(0);
    expect(await terminal.cursorAt()).toEqual([1 + row, 2 + 46 + "Edit Global: 3".length]);
    expect(updates()).toEqual([]);

    await press(KEYS.backspace, " 7 ", KEYS.enter);
    expect(updates()).toEqual([{ key, scope: "global", value: 7 }]);
    expect(selectedRow(terminal)).toBe("▸G Max transport retries    7");
    expect(inspector(terminal).join("\n")).not.toContain("Edit");
    expect(await terminal.isCursorVisible()).toBe(false);
  });

  it("starts from the default on Enter and Space while nothing is set", async () => {
    const { terminal, press } = await open();

    await press(...onMaxRetries, " ");
    expect(inspector(terminal)).toContain("Edit Global: 2");
    await press(KEYS.escape, KEYS.enter);
    expect(inspector(terminal)).toContain("Edit Global: 2");
  });

  it("drops the change on Esc and gives the keys back to the list", async () => {
    const { terminal, press, updates } = await open();

    await press("/", "transport", KEYS.enter, "j", "g", "9", KEYS.escape);
    expect(inspector(terminal).join("\n")).not.toContain("Edit");
    expect(header(terminal)).toContain("Filter: transport");
    await press("k");
    expect(selectedRow(terminal)).toBe("▸· Transport retries        true");
    expect(updates()).toEqual([]);
  });

  it("types the letters that are keys of the list, and the arrows stay in the field", async () => {
    const { terminal, press } = await open();

    await press(...onMaxRetries, "g", "jkgrx/ ", KEYS.down, KEYS.home, KEYS.delete, KEYS.tab);
    expect(inspector(terminal)).toContain("Edit Global: jkgrx/");
    expect(selectedRow(terminal)).toBe("▸· Max transport retries    2");
  });

  for (const text of ["", "-1", "1.5", "1e1", "lots", "11"]) {
    it(`keeps the field open and says what it takes for ${JSON.stringify(text)}`, async () => {
      const { terminal, press, updates } = await open();

      await press(...onMaxRetries, "g", KEYS.backspace, ...(text === "" ? [] : [text]), KEYS.enter);
      const rows = inspector(terminal);
      const field = rows.indexOf(`Edit Global: ${text}`.trimEnd());
      expect(field).toBeGreaterThan(0);
      expect(rows[field + 1]).toBe("Enter a whole number from 0 to 10.");
      expect(updates()).toEqual([]);
      await press("0");
      expect(inspector(terminal).join("\n")).not.toContain("Enter a whole number");
    });
  }

  it("names only the lower bound of a number with no upper one", async () => {
    const { terminal, press } = await open({
      settings: { global: { "compaction.outputReserve": 1 } },
    });

    await press("/", "output reserve", KEYS.enter, "g", KEYS.backspace, "0", KEYS.enter);
    expect(inspector(terminal)).toContain("Enter a whole number of 1 or more.");
    await press(KEYS.backspace, "99999999999999999999", KEYS.enter);
    expect(inspector(terminal)).toContain("Enter a whole number of 1 or more.");
  });

  it("stays open until the save is answered, and sends it once", async () => {
    const save = held<SettingsUpdateReply>();
    const { terminal, press, updates, settled } = await open({
      replies: { "settings.update": save.reply },
    });

    await press(...onMaxRetries, "g", KEYS.backspace, "5", KEYS.enter, KEYS.enter);
    expect(inspector(terminal)).toContain("Edit Global: 5");
    expect(updates()).toHaveLength(1);
    save.resolve({
      ok: true,
      snapshot: settingsSnapshot({ global: { [key]: 5 } }),
      persisted: true,
    });
    await settled();
    expect(selectedRow(terminal)).toBe("▸G Max transport retries    5");
    expect(inspector(terminal).join("\n")).not.toContain("Edit");
  });

  it("stays open with what was typed after Enter once the save is answered", async () => {
    const save = held<SettingsUpdateReply>();
    const { terminal, press, settled } = await open({
      replies: { "settings.update": save.reply },
    });

    await press(...onMaxRetries, "g", KEYS.backspace, "1", KEYS.enter, "0");
    save.resolve({
      ok: true,
      snapshot: settingsSnapshot({ global: { [key]: 1 } }),
      persisted: true,
    });
    await settled();
    expect(selectedRow(terminal)).toBe("▸G Max transport retries    1");
    expect(inspector(terminal)).toContain("Edit Global: 10");
  });
});

describe("editing a Model Reference in /settings", () => {
  const key = "defaultModel";
  const onDefaultModel = ["/", "default model", KEYS.enter];

  it("saves the reference typed in the scope asked for, without the spaces around it", async () => {
    const { terminal, press, updates } = await open();

    await press(...onDefaultModel, "r");
    expect(inspector(terminal)).toContain("Edit Repo:");
    await press(" anthropic/claude-sonnet-4-5 ", KEYS.enter);
    expect(updates()).toEqual([{ key, scope: "repo", value: "anthropic/claude-sonnet-4-5" }]);
  });

  it("starts from the reference the Repository Settings File inherits", async () => {
    const { terminal, press } = await open({ settings: { global: { [key]: "openai/gpt-5" } } });

    await press(...onDefaultModel, "r");
    expect(inspector(terminal)).toContain("Edit Repo: openai/gpt-5");
  });

  it("unsets the key when the field is left empty", async () => {
    const { press, updates } = await open({ settings: { global: { [key]: "a" } } });

    await press(...onDefaultModel, "g", KEYS.backspace, KEYS.enter);
    expect(updates()).toEqual([{ key, scope: "global", value: null }]);
  });

  it("keeps the field open with what it takes when the reference is refused", async () => {
    const { terminal, press } = await open({
      replies: {
        "settings.update": () => Promise.resolve({ ok: false, reason: { code: "invalid_value" } }),
      },
    });

    await press(...onDefaultModel, "g", "a b", KEYS.enter);
    expect(inspector(terminal)).toContain("Edit Global: a b");
    expect(inspector(terminal)).toContain("Enter a Model Reference, such as");
  });

  it("scrolls a long reference inside the inspector", async () => {
    const { terminal, press } = await open({ columns: 80 });
    const reference = `openrouter/${"long-".repeat(12)}model`;

    await press(...onDefaultModel, "g", reference);
    const field = viewport(terminal).find((row) => row.includes("Edit Global:")) ?? "";
    expect(field).toEndWith("long-long-model");
    expect(field.length).toBeLessThan(76);
  });
});

describe("unsetting in /settings", () => {
  const key = "steeringMode";
  const onSteeringMode = ["/", "steering mode", KEYS.enter];
  const settings: FakeSettings = { repo: { [key]: "all" }, global: { [key]: "all" } };

  for (const [name, unset] of [
    ["x", "x"],
    ["Backspace", KEYS.backspace],
    ["Delete", KEYS.delete],
  ] as const) {
    it(`takes the Repository value away first and then the Global one on ${name}`, async () => {
      const { terminal, press, updates } = await open({ settings });

      await press(...onSteeringMode, unset);
      expect(updates()).toEqual([{ key, scope: "repo", value: null }]);
      expect(selectedRow(terminal)).toBe("▸G Steering mode            all");
      await press(unset);
      expect(updates().slice(1)).toEqual([{ key, scope: "global", value: null }]);
      expect(selectedRow(terminal)).toBe("▸· Steering mode            one-at-a-time");
    });
  }

  it("goes on to the Global value while the Repository one is still being unset", async () => {
    const { press, updates } = await open({
      settings,
      replies: { "settings.update": () => new Promise(() => {}) },
    });

    await press(...onSteeringMode, "x", "x");
    expect(updates().map((update) => update.scope)).toEqual(["repo", "global"]);
  });

  it("unsets the Global value of a key that only it can set, whatever scope Tab chose", async () => {
    const { press, updates } = await open({ settings: { global: { cacheWarming: "off" } } });

    await press(KEYS.tab, "x");
    expect(updates()).toEqual([{ key: "cacheWarming", scope: "global", value: null }]);
  });

  it("unsets the Global value while the Repository Settings File is not trusted", async () => {
    const { press, updates } = await open({ settings: { ...settings, repoFile: UNTRUSTED } });

    await press(...onSteeringMode, "x");
    expect(updates()).toEqual([{ key, scope: "global", value: null }]);
  });
});

describe("what /settings does not edit", () => {
  it("keeps a global-only key out of the Repository Settings File", async () => {
    const { terminal, press, updates } = await open();

    await press("r");
    expect(inspector(terminal)).toContain("Only the Global Settings File can set this.");
    await press("j");
    expect(inspector(terminal).join("\n")).not.toContain("Only the Global Settings File");
    await press("k", KEYS.tab, KEYS.enter);
    expect(inspector(terminal)).toContain("Only the Global Settings File can set this.");
    expect(updates()).toEqual([]);
  });

  it("names the flag that trusts the Repository Settings File", async () => {
    const { terminal, press, updates } = await open({ settings: { repoFile: UNTRUSTED } });

    expect(header(terminal)).toStartWith("Global: ok · Repo: untrusted ");
    await press("j", "r");
    const rows = inspector(terminal);
    expect(rows).toContain("Repo:      untrusted (/trust or --trust-project)");
    expect(rows.join(" ")).toContain(
      "The Repository Settings File is not trusted; run /trust or pass --trust-project to edit it.",
    );
    expect(updates()).toEqual([]);
  });

  it("shows the Scoped Models and where to edit them, and edits none", async () => {
    const { terminal, press, updates } = await open({
      settings: { global: { scopedModels: ["anthropic/*", "openai/gpt-5"] } },
    });

    await press("/", "scopedModels", KEYS.enter);
    expect(selectedRow(terminal)).toBe("▸G Scoped models            2 entries");
    expect(inspector(terminal).slice(3, 16)).toEqual([
      "Effective: 2 entries (global)",
      "Global:    2 entries",
      "Repo:      (unset)",
      "Default:   (none)",
      "Applies:   immediate",
      "",
      "The models one Action switches between.",
      "",
      "Entries:",
      "  anthropic/*",
      "  openai/gpt-5",
      "",
      "Edit scopedModels in settings.json.",
    ]);
    await press("g", "r", KEYS.enter, " ", "x");
    expect(updates()).toEqual([]);
    expect(inspector(terminal)).toContain("Edit scopedModels in settings.json.");
    expect(await terminal.isCursorVisible()).toBe(false);
  });

  it.each([100, 70])(
    "shows the written Default Tools tiers and their composed list at %i columns",
    async (columns) => {
      const snapshot = settingsSnapshot();
      const { terminal, press, updates } = await open({
        columns,
        replies: {
          "settings.get": () =>
            Promise.resolve({
              ok: true,
              snapshot: {
                ...snapshot,
                entries: [
                  {
                    key: "defaultTools",
                    label: "Default Tools",
                    section: "Tools",
                    description: "The --tools option can override them.",
                    kind: "readonly",
                    globalOnly: false,
                    applies: "next_run",
                    showListValues: true,
                    effectiveValue: ["read", "powershell"],
                    effectiveSource: "repo",
                    globalValue: ["read", "read"],
                    repoValue: ["+powershell"],
                    defaultValue: ["read", "grep", "find", "ls", "write", "edit", "bash"],
                    readOnlyReason: "Edit defaultTools in the Settings File.",
                  },
                ],
              },
            }),
        },
      });
      const rows = columns === 100 ? inspector(terminal).join("\n") : viewport(terminal).join("\n");
      expect(rows).toMatch(/Effective:?[ ]+\(repo\):? \[read, powershell\]/);
      expect(rows).toMatch(/Global: +\[read, read\]/);
      expect(rows).toMatch(/Repo: +\[\+powershell\]/);
      expect(rows).toContain("The --tools option can override them.");
      await press("g", "r", KEYS.enter, "x");
      expect(updates()).toEqual([]);
      expect(await terminal.isCursorVisible()).toBe(false);
    },
  );

  it("counts the Scoped Models that do not fit", async () => {
    const models = Array.from({ length: 30 }, (_, index) => `openai/model-${index + 1}`);
    const { terminal, press } = await open({ settings: { global: { scopedModels: models } } });

    await press("/", "scopedModels", KEYS.enter);
    expect(inspector(terminal).slice(11)).toEqual([
      "Entries:",
      "  openai/model-1",
      "  openai/model-2",
      "  openai/model-3",
      "  openai/model-4",
      "  … 26 more",
      "",
      "Edit scopedModels in settings.json.",
    ]);
  });
});

describe("the answer to an edit in /settings", () => {
  const key = "steeringMode";
  const onSteeringMode = ["/", "steering mode", KEYS.enter];
  const feedback = (terminal: TestTerminal) => {
    const rows = inspector(terminal);
    const description = rows.findIndex((row) => row.startsWith("How many waiting"));
    return rows
      .slice(description + 2)
      .join(" ")
      .trim();
  };
  const answer =
    (reply: Partial<Extract<SettingsUpdateReply, { ok: true }>>, settings?: FakeSettings) => () =>
      Promise.resolve({
        ok: true,
        snapshot: settingsSnapshot(settings),
        persisted: true,
        ...reply,
      } as const);

  it("says nothing when the change is saved and in effect", async () => {
    const { terminal, press } = await open();

    await press(...onSteeringMode, "g");
    expect(feedback(terminal)).toBe("");
  });

  it("gives the notice of a change the write guard kept out of the file", async () => {
    const notice = "Changes to settings.json are not saved while it is not valid JSON.";
    const settings = { global: { [key]: "all" }, globalFile: { loadError: "is not valid JSON" } };
    const { terminal, press } = await open({
      settings: { globalFile: settings.globalFile },
      replies: { "settings.update": answer({ persisted: false, notice }, settings) },
    });

    expect(header(terminal)).toStartWith("Global: error · Repo: trusted ");
    await press(...onSteeringMode, "g");
    expect(selectedRow(terminal)).toBe("▸G Steering mode            all");
    expect(feedback(terminal)).toBe(notice);
    await press("j");
    expect(feedback(terminal)).toBe("");
  });

  it("says that a change was not saved when no notice does", async () => {
    const { terminal, press } = await open({
      replies: { "settings.update": answer({ persisted: false }) },
    });

    await press(...onSteeringMode, "g");
    expect(feedback(terminal)).toBe(
      "The change is in effect but was not saved to the Settings File.",
    );
  });

  for (const [what, overridden, value, settings, row, notice] of [
    [
      "the Repository Settings File",
      "steeringMode",
      "all",
      { repo: { steeringMode: "one-at-a-time" } },
      "▸R Steering mode            one-at-a-time",
      "Saved; .coding-agent/settings.json still overrides it until unset there.",
    ],
    [
      "an env var",
      "notices.cacheWarming",
      true,
      { env: { "notices.cacheWarming": false } },
      "▸E Cache warming notices    false",
      "Saved; CODING_AGENT_CACHE_WARMING_NOTICES still pins it until unset.",
    ],
  ] as const) {
    it(`gives the notice of a change that ${what} still overrides`, async () => {
      const { terminal, press } = await open({
        settings,
        replies: {
          "settings.update": answer({ notice }, { ...settings, global: { [overridden]: value } }),
        },
      });

      await press("/", overridden, KEYS.enter, "g");
      expect(selectedRow(terminal)).toBe(row);
      expect(inspector(terminal)).toContain(`Global:    ${value}`);
      expect(inspector(terminal).join(" ")).toContain(notice);
    });
  }

  const refusals = [
    ["unknown_key", "Coding Agent has no such setting."],
    ["read_only", "This setting is read-only here; edit it in settings.json."],
    ["global_only", "Only the Global Settings File can set this."],
    [
      "repo_untrusted",
      "The Repository Settings File is not trusted; run /trust or pass --trust-project to edit it.",
    ],
    ["invalid_value", "This setting does not take that value."],
    ["write_failed", "The Settings File could not be written; the change was not saved."],
    ["compacting", "A compaction is running; change settings once it ends."],
    ["reloading", "Extensions are reloading; change settings once reload completes."],
    ["stopping", "Coding Agent is stopping."],
  ] as const;
  for (const [code, words] of refusals) {
    it(`words the refusal ${code} and keeps the value`, async () => {
      const { terminal, press } = await open({
        replies: { "settings.update": () => Promise.resolve({ ok: false, reason: { code } }) },
      });

      await press(...onSteeringMode, "g");
      expect(feedback(terminal)).toBe(words);
      expect(selectedRow(terminal)).toBe("▸· Steering mode            one-at-a-time");
    });
  }

  it("starts again from the value shown after a refusal", async () => {
    const { press, updates } = await open({
      replies: {
        "settings.update": () => Promise.resolve({ ok: false, reason: { code: "write_failed" } }),
      },
    });

    await press(...onSteeringMode, "g");
    await press("g");
    expect(updates().map((update) => update.value)).toEqual(["all", "all"]);
  });

  it("does not quote the error of a failed request, which may hold a value", async () => {
    const { terminal, press } = await open({
      replies: { "settings.update": () => Promise.reject(new Error('Unexpected "sk-secret"')) },
    });

    await press(...onSteeringMode, "g");
    expect(feedback(terminal)).toBe("The request failed; the setting may not have changed.");
  });

  it("names the setting once another one is selected", async () => {
    const update = held<SettingsUpdateReply>();
    const { terminal, press, settled } = await open({
      replies: { "settings.update": update.reply },
    });

    await press("j", "j", "g", "j");
    update.resolve({ ok: false, reason: { code: "write_failed" } });
    await settled();
    expect(selectedRow(terminal)).toStartWith("▸· Follow-up mode");
    expect(inspector(terminal).join(" ")).toContain(
      "Steering mode: The Settings File could not be written; the change was not saved.",
    );
  });

  for (const [layout, size] of [
    ["two panes", {}],
    ["one column", { columns: 48, rows: 14 }],
  ] as const) {
    it(`still shows in ${layout} while the filter matches no key`, async () => {
      const update = held<SettingsUpdateReply>();
      const { terminal, press, settled } = await open({
        ...size,
        replies: { "settings.update": update.reply },
      });

      await press("j", "j", "g", "/", "zzz");
      update.resolve({ ok: false, reason: { code: "stopping" } });
      await settled();
      expect(viewport(terminal).join(" ")).toContain("Steering mode: Coding Agent is stopping.");
    });
  }

  it("moves to the bottom border once the view has closed", async () => {
    const replies = [
      held<SettingsUpdateReply>(),
      held<SettingsUpdateReply>(),
      held<SettingsUpdateReply>(),
    ];
    const waiting = [...replies];
    const { terminal, press, settled } = await open({
      replies: { "settings.update": () => waiting.shift()?.reply() ?? Promise.reject() },
    });
    await press("j", "j", "g", "g", "g", KEYS.escape);
    const idle = hint(terminal);

    replies[0]?.resolve({ ok: true, snapshot: settingsSnapshot(), persisted: true });
    await settled();
    expect(hint(terminal)).toBe(idle);
    replies[1]?.resolve({
      ok: true,
      snapshot: settingsSnapshot(),
      persisted: false,
      notice: "Not saved.",
    });
    await settled();
    expect(hint(terminal)).toBe("Steering mode: Not saved.");
    replies[2]?.resolve({ ok: false, reason: { code: "stopping" } });
    await settled();
    expect(hint(terminal)).toBe("Steering mode: Coding Agent is stopping.");
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });
});

describe("/settings on a small terminal", () => {
  const item = (mark: string, name: string, value: string, columns: number) => {
    const valueColumns = Math.max(13, Math.floor(columns * 0.35));
    return `${mark} ${name.padEnd(columns - valueColumns - 4)} ${value}`;
  };

  it("lists the keys in one column above the details of the selected one", async () => {
    const { terminal, press } = await open({ columns: 60, rows: 20, settings: EVERY_SOURCE });

    expect(viewport(terminal)).toEqual([
      "Global: ok · Repo: trusted               Scope: [Global]",
      "Runtime & Notices",
      item("▸E", "Cache warming", "streaming", 56),
      item(" R", "Cache warming notices", "true", 56),
      "Prompt Queue",
      item(" R", "Steering mode", "all", 56),
      item(" ·", "Follow-up mode", "one-at-a-time", 56),
      "Compaction",
      item(" E", "Automatic Compaction", "false", 56),
      item(" G", "Output reserve", "32768", 56),
      item(" ·", "Kept messages budget", "20000", 56),
      item(" ·", "Context window", "1000000", 56),
      "─".repeat(56),
      "cacheWarming · Repeats the last request to keep the pro…",
      "Pinned by CODING_AGENT_CACHE_WARMING · Global: idle · R…",
    ]);
    await press("j", "j", KEYS.tab);
    expect(header(terminal)).toEndWith("   Scope: [Repo]");
    expect(viewport(terminal).at(-1)).toBe("Global: (unset) · Repo: all · Applies: immediate");
    await press("j", "j");
    expect(viewport(terminal).at(-1)).toStartWith(
      "Pinned by CODING_AGENT_COMPACTION · Global: (unset)",
    );
    await press("j");
    expect(viewport(terminal).at(-1)).toBe(
      "Global: 32768 · Repo: global-only · Applies: next Agent…",
    );
  });

  it("keeps a space between a status that is cut and the scope", async () => {
    const { terminal } = await open({ columns: 40, rows: 14 });

    expect(header(terminal)).toBe("Global: ok · Repo: … Scope: [Global]");
  });

  it("keeps the list, the rule and two rows of details on 48x14", async () => {
    const { terminal } = await open({
      columns: 48,
      rows: 14,
      settings: { repoFile: UNTRUSTED },
    });

    expect(viewport(terminal)).toEqual([
      "Global: ok · Repo: untrusted Scope: [Global]",
      "Runtime & Notices",
      item("▸·", "Cache warming", "idle", 44),
      item(" ·", "Cache warming notices", "false", 44),
      "Prompt Queue",
      item(" ·", "Steering mode", "one-at-a-time", 44),
      "─".repeat(44),
      "cacheWarming · Repeats the last request to …",
      "Global: (unset) · Repo: global-only · Appli…",
    ]);
  });

  it("drops the rule and then the second row of details as the screen gets shorter", async () => {
    const { terminal, tui } = await open({ columns: 48, rows: 12 });
    const details = "cacheWarming · Repeats the last request to …";

    expect(viewport(terminal).slice(4)).toEqual([
      "Prompt Queue",
      details,
      "Global: (unset) · Repo: global-only · Appli…",
    ]);
    terminal.resize(48, 11);
    await tui.flush();
    expect(viewport(terminal).slice(1)).toEqual([
      "Runtime & Notices",
      item("▸·", "Cache warming", "idle", 44),
      item(" ·", "Cache warming notices", "false", 44),
      details,
    ]);
    terminal.resize(48, 8);
    await tui.flush();
    expect(viewport(terminal)).toEqual([item("▸·", "Cache warming", "idle", 44), details]);
  });

  for (const [columns, height, layout] of [
    [72, 10, "two panes"],
    [71, 10, "one column"],
    [72, 9, "one column"],
  ] as const) {
    it(`takes ${layout} when the frame leaves it ${columns}x${height}`, async () => {
      const { terminal } = await open(sizeForView(columns, height));

      const shown = viewport(terminal);
      expect(shown).toHaveLength(height);
      expect(shown.filter((row) => row.includes("│"))).toHaveLength(
        layout === "two panes" ? height - 2 : 0,
      );
    });
  }

  it("shows the filter in place of the status", async () => {
    const { terminal, press } = await open({ columns: 48, rows: 14 });

    await press("/", "retry");
    expect(viewport(terminal).slice(0, 4)).toEqual([
      "Filter: retry                Scope: [Global]",
      "Transport Retry",
      item("▸·", "Transport retries", "true", 44),
      item(" ·", "Max transport retries", "2", 44),
    ]);
    expect(await terminal.cursorAt()).toEqual([1, 2 + "Filter: retry".length]);
    await press("zzz");
    expect(viewport(terminal)[1]).toBe("No settings match the filter.");
    expect(viewport(terminal).slice(-2)).toEqual(["", ""]);
  });

  it("edits in the details, with the reason a value is refused below the field", async () => {
    const { terminal, press, updates } = await open({ columns: 48, rows: 14 });

    await press("/", "output reserve", KEYS.enter, "g", "x");
    expect(viewport(terminal).slice(-2)).toEqual([
      "Edit Global: 16384x",
      "Global: (unset) · Repo: global-only · Appli…",
    ]);
    expect(await terminal.cursorAt()).toEqual([8, 2 + "Edit Global: 16384x".length]);
    await press(KEYS.enter);
    expect(viewport(terminal).slice(-2)).toEqual([
      "Edit Global: 16384x",
      "Enter a whole number of 1 or more.",
    ]);
    await press(KEYS.backspace, KEYS.enter);
    expect(updates()).toEqual([
      { key: "compaction.outputReserve", scope: "global", value: 16_384 },
    ]);
  });

  it("gives a refusal both rows of the details", async () => {
    const { terminal, press } = await open({
      columns: 48,
      rows: 14,
      settings: { repoFile: UNTRUSTED },
    });

    await press("j", "r");
    expect(viewport(terminal).slice(-2)).toEqual([
      "The Repository Settings File is not trusted;",
      "run /trust or pass --trust-project to edit …",
    ]);
  });

  it("shows the refusal of a value in place of the field when the details have one row", async () => {
    const { terminal, press } = await open({ columns: 48, rows: 10 });

    await press("/", "output reserve", KEYS.enter, "g", "x");
    expect(viewport(terminal).at(-1)).toBe("Edit Global: 16384x");
    await press(KEYS.enter);
    expect(viewport(terminal).at(-1)).toBe("Enter a whole number of 1 or more.");
    await press(KEYS.backspace);
    expect(viewport(terminal).at(-1)).toBe("Edit Global: 16384");
  });

  it("previews the Scoped Models in the details", async () => {
    const { terminal, press } = await open({
      columns: 60,
      rows: 20,
      settings: { global: { scopedModels: ["anthropic/*", "openai/gpt-5"] } },
    });

    await press("/", "scopedModels", KEYS.enter);
    expect(viewport(terminal).slice(-2)).toEqual([
      "scopedModels · anthropic/*, openai/gpt-5",
      "Edit scopedModels in settings.json.",
    ]);
  });

  it("keeps the edit and its text when the terminal changes between the two layouts", async () => {
    const { terminal, tui, press, updates } = await open();

    await press("/", "output reserve", KEYS.enter, "g", "0");
    terminal.resize(60, 21);
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe("Edit Global: 163840");
    await press("0");
    terminal.resize(12, 7);
    await tui.flush();
    expect(await terminal.isCursorVisible()).toBe(false);
    terminal.resize(100, 27);
    await tui.flush();
    expect(inspector(terminal)).toContain("Edit Global: 1638400");
    await press(KEYS.enter);
    expect(updates().map((update) => update.value)).toEqual([1_638_400]);
  });
});

describe("the inspector of /settings on 80x24", () => {
  const size = { columns: 80, rows: 24 };

  it("wraps the facts that do not fit on a row, each value whole", async () => {
    const { terminal } = await open({ ...size, settings: EVERY_SOURCE });

    expect(inspector(terminal).slice(0, 13)).toEqual([
      "Cache warming",
      "cacheWarming · Runtime & Notices",
      "",
      "Effective: streaming (env)",
      "Env var:   CODING_AGENT_CACHE_WARMING =",
      "           streaming",
      "Global:    idle",
      "Repo:      global-only (spend/security)",
      "Default:   idle",
      "Applies:   immediate",
      "",
      "Repeats the last request to keep the",
      "prompt cache of the provider warm.",
    ]);
  });

  it("leaves the facts in place when a refusal takes the rows below them", async () => {
    const { terminal, press } = await open({ ...size, settings: { repoFile: UNTRUSTED } });
    await press("j");
    const before = inspector(terminal);
    expect(before.slice(0, 2)).toEqual([
      "Cache warming notices",
      "notices.cacheWarming · Runtime & Notic…",
    ]);
    expect(before.slice(11)).toEqual([
      "",
      "Shows a notice for each cache warming",
      "request.",
      "",
      "",
      "",
    ]);

    await press("r");
    expect(inspector(terminal)).toEqual([
      ...before.slice(0, 14),
      "The Repository Settings File is not",
      "trusted; run /trust or pass",
      "--trust-project to edit it.",
    ]);
  });

  it("wraps them on a shorter terminal too, for as long as the rows last", async () => {
    const { terminal, tui, press } = await open({
      ...size,
      rows: 20,
      settings: { repoFile: UNTRUSTED },
    });
    await press("j");

    expect(inspector(terminal)).toEqual([
      "Cache warming notices · notices.cacheW…",
      "Effective: false (default)",
      "Env var:   CODING_AGENT_CACHE_WARMING_N",
      "           OTICES (unset)",
      "Global:    (unset)",
      "Repo:      untrusted (/trust or",
      "           --trust-project)",
      "Default:   false",
      "Applies:   immediate",
      "Shows a notice for each cache warming",
      "request.",
      "",
      "",
    ]);
    terminal.resize(80, 17);
    await tui.flush();
    expect(inspector(terminal)).toEqual([
      "Cache warming notices · notices.cacheW…",
      "Effective: false (default)",
      "Env var:   CODING_AGENT_CACHE_WARMING_N",
      "           OTICES (unset)",
      "Global:    (unset)",
      "Repo:      untrusted (/trust or --trus…",
      "Default:   false",
      "Applies:   immediate",
      "Shows a notice for each cache warming …",
    ]);
  });

  it("cuts the description before it moves a fact", async () => {
    const { terminal, press } = await open({
      ...size,
      rows: 20,
      settings: { repoFile: UNTRUSTED },
    });
    await press("j", "j");
    const before = inspector(terminal);
    expect(before.slice(9, 11)).toEqual(["", "How many waiting Steers the next Model"]);

    await press("r");
    expect(inspector(terminal)).toEqual([
      ...before.slice(0, 10),
      "The Repository Settings File is not",
      "trusted; run /trust or pass",
      "--trust-project to edit it.",
    ]);
  });
});

describe("the inspector of /settings on a short terminal", () => {
  const size = sizeForView(96, 10);

  it("gives up its blank rows before any of its facts", async () => {
    const { terminal } = await open({ ...size, settings: EVERY_SOURCE });

    expect(inspector(terminal)).toEqual([
      "Cache warming · cacheWarming",
      "Effective: streaming (env)",
      "Env var:   CODING_AGENT_CACHE_WARMING = streaming",
      "Global:    idle",
      "Repo:      global-only (spend/security)",
      "Default:   idle",
      "Applies:   immediate",
      "Repeats the last request to keep the prompt cache…",
    ]);
  });

  it("keeps the facts, the field and why its text is refused", async () => {
    const { terminal, press } = await open(size);

    await press("/", "output reserve", KEYS.enter, "g", "x", KEYS.enter);
    expect(inspector(terminal)).toEqual([
      "Output reserve · compaction.outputReserve",
      "Effective: 16384 (default)",
      "Global:    (unset)",
      "Repo:      global-only (spend/security)",
      "Default:   16384",
      "Applies:   next Agent Run",
      "Edit Global: 16384x",
      "Enter a whole number of 1 or more.",
    ]);
    expect(await terminal.cursorAt()).toEqual([9, 2 + 46 + "Edit Global: 16384x".length]);
  });

  it("cuts each fact to one row where the pane is narrow", async () => {
    const { terminal } = await open(sizeForView(72, 10));

    expect(inspector(terminal)).toEqual([
      "Cache warming · cacheWarming",
      "Effective: idle (default)",
      "Env var:   CODING_AGENT_CACHE_WARMIN…",
      "Global:    (unset)",
      "Repo:      global-only (spend/securi…",
      "Default:   idle",
      "Applies:   immediate",
      "Repeats the last request to keep the…",
    ]);
  });

  it("still shows where to edit the Scoped Models", async () => {
    const { terminal, press } = await open({
      ...size,
      settings: { global: { scopedModels: ["anthropic/*", "openai/gpt-5"] } },
    });

    await press("/", "scopedModels", KEYS.enter);
    expect(inspector(terminal).at(-1)).toBe("Edit scopedModels in settings.json.");
    expect(inspector(terminal)).toContain("Entries:   anthropic/*, openai/gpt-5");
  });
});

describe("/settings during an Agent Run", () => {
  const RUN = { id: "run-1", modelTurn: 1, maxModelTurns: 30 };
  const APPROVAL: PendingApproval = {
    approvalId: "approval-1",
    toolName: "write",
    summary: "src/app.ts (12 lines)",
  };
  const CONFIRM: PendingExtensionDialog = {
    dialogId: "dialog-1",
    extensionId: "release",
    kind: "confirm",
    title: "Release now?",
  };

  it("opens and edits while the run goes on", async () => {
    const { tui, terminal, press, settled, updates } = await open({ model: { run: RUN } });

    await press("j", "j", "g");
    const answer: SessionViewEntry = {
      kind: "assistant",
      id: "m-2",
      text: "Next.",
      status: "completed",
    };
    tui.update({ run: { ...RUN, modelTurn: 2 }, sessionView: [...SESSION_VIEW, answer] });
    await settled();
    expect(topBorder(terminal).right).toContain("turn 2/30");
    expect(selectedRow(terminal)).toBe("▸G Steering mode            all");
    await press("r");
    expect(updates()).toEqual([
      { key: "steeringMode", scope: "global", value: "all" },
      { key: "steeringMode", scope: "repo", value: "one-at-a-time" },
    ]);
  });

  for (const [what, pending, title, answer, call] of [
    [
      "an Approval",
      { pendingApproval: APPROVAL },
      "write src/app.ts (12 lines)",
      "y",
      {
        id: "run.resolveApproval",
        args: { runId: "run-1", approvalId: "approval-1", decision: "allow" },
      },
    ],
    [
      "an Extension Dialog",
      { pendingDialogs: [CONFIRM] },
      "Release now?",
      "n",
      { id: "dialog.resolve", args: { dialogId: "dialog-1", value: false } },
    ],
  ] as const) {
    it(`gives way to ${what} and comes back with its filter and its field`, async () => {
      const { tui, terminal, press, settled, clock, calls, updates } = await open({
        model: { run: RUN },
      });
      await press("/", "output reserve", KEYS.enter, "g", "0");

      tui.update({ run: RUN, sessionView: SESSION_VIEW, ...pending });
      await settled();
      expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
      expect(viewport(terminal).join("\n")).toContain(title);
      expect(viewport(terminal).join("\n")).not.toContain("Output reserve");
      clock.advance(QUIET_MS);
      await press("g", "x");
      clock.advance(QUIET_MS);
      await press(answer);
      expect(calls.at(-1)).toEqual(call);

      expect(header(terminal)).toContain("Filter: output reserve");
      expect(inspector(terminal)).toContain("Edit Global: 163840");
      await press("1", KEYS.enter);
      expect(updates()).toEqual([
        { key: "compaction.outputReserve", scope: "global", value: 1_638_401 },
      ]);
    });
  }

  it("shows what an edit led to once the Approval that came first is decided", async () => {
    const update = held<SettingsUpdateReply>();
    const { tui, terminal, press, settled, clock } = await open({
      model: { run: RUN },
      replies: { "settings.update": update.reply },
    });
    await press("j", "j", "g");
    tui.update({ run: RUN, sessionView: SESSION_VIEW, pendingApproval: APPROVAL });
    update.resolve({ ok: false, reason: { code: "compacting" } });
    await settled();

    clock.advance(QUIET_MS);
    await press("y");
    expect(inspector(terminal)).toContain("A compaction is running; change settings once it");
  });

  it("cancels the run on Ctrl+C and stays open", async () => {
    const { terminal, press, calls } = await open({ model: { run: RUN } });

    await press(KEYS.ctrlC);
    expect(calls.at(-1)).toEqual({ id: "run.cancel", args: { runId: "run-1" } });
    expect(selectedRow(terminal)).toStartWith("▸· Cache warming");
  });
});

describe("/settings beside the rest of the TUI", () => {
  const CTRL_R = "\u0012";
  type SubmitReply = Awaited<TuiActions["session.submit"]["reply"]>;
  const NO_SESSIONS = {
    "session.list": () => Promise.resolve({ ok: true, root: "/repo", sessions: [] } as const),
  };
  const pickerShown = (terminal: TestTerminal) =>
    viewport(terminal)[0]?.startsWith("Resume a Session");

  it("lists the keys of its list, its filter and its field in the bottom border", async () => {
    const { terminal, press } = await open();

    expect(hint(terminal)).toBe(
      "Enter edit · Tab scope · x unset · / filter · Esc back · g global · r repo · Up/Down move",
    );
    await press("/", "output reserve");
    expect(hint(terminal)).toBe("Enter done · Up/Down move · Esc clear");
    await press(KEYS.enter, "g");
    expect(hint(terminal)).toBe("Enter save · Esc cancel");
  });

  it("reads its letters in either case, as the Approval overlay does", async () => {
    const { terminal, press, updates } = await open();

    await press("J", "J", "J", "K", "G", "R", "X");
    expect(selectedRow(terminal)).toContain("Steering mode");
    expect(updates()).toEqual([
      { key: "steeringMode", scope: "global", value: "all" },
      { key: "steeringMode", scope: "repo", value: "one-at-a-time" },
      { key: "steeringMode", scope: "repo", value: null },
    ]);
  });

  it("asks before Ctrl+C quits with no run, and quits on the next one", async () => {
    const { terminal, press, calls } = await open({
      replies: { "app.quit": () => ({ ok: true }) },
    });

    await press(KEYS.ctrlC);
    expect(hint(terminal)).toContain("again to quit");
    expect(selectedRow(terminal)).toStartWith("▸· Cache warming");
    await press(KEYS.ctrlC);
    expect(calls.at(-1)).toEqual({ id: "app.quit", args: { discard: 0 } });
  });

  it("does not scroll the Session view it hides", async () => {
    const text = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
    const { terminal, press } = await open({
      model: { sessionView: [{ kind: "assistant", id: "m-1", text, status: "completed" }] },
    });

    await press(WHEEL.up, KEYS.pageUp, "/", KEYS.pageUp, KEYS.escape, KEYS.escape);
    expect(viewport(terminal).at(-1)).toBe("line 60");
  });

  it("takes the place of a Session picker opened before it", async () => {
    const submit = held<SubmitReply>();
    const { terminal, press, settled } = mount({
      replies: { ...NO_SESSIONS, "session.submit": submit.reply },
    });
    await press("/settings", KEYS.enter, CTRL_R);
    expect(pickerShown(terminal)).toBe(true);

    submit.resolve({ ok: true, handled: true, clientAction: { type: "open_settings" } });
    await settled();
    expect(selectedRow(terminal)).toStartWith("▸· Cache warming");
    await press(KEYS.escape);
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });

  it("gives its place to a Session picker opened after it", async () => {
    const resume = held<SubmitReply>();
    const opened = fakeSettings()["session.submit"];
    const { terminal, press, settled } = mount({
      replies: {
        ...NO_SESSIONS,
        "session.submit": (args) => (args.text === "/resume" ? resume.reply() : opened(args)),
      },
    });
    await press("/resume", KEYS.enter, "/settings", KEYS.enter);
    expect(selectedRow(terminal)).toStartWith("▸· Cache warming");

    resume.resolve({ ok: true, handled: true, clientAction: { type: "open_picker" } });
    await settled();
    expect(pickerShown(terminal)).toBe(true);
    await press(KEYS.escape);
    expect(viewport(terminal).slice(0, 2)).toEqual(SESSION_ROWS);
  });
});

describe("the layout of /settings", () => {
  const WIDE = { columns: 96, height: 21 };
  const after = (state: SettingsState, ...actions: SettingsAction[]) =>
    actions.reduce(
      (before, action) =>
        settingsStep(before, action, settingsField(before, WIDE)).state ?? OPENED_SETTINGS,
      state,
    );
  const insert = (text: string): SettingsAction => ({ kind: "insert", text });
  const scopedModels = Array.from({ length: 30 }, (_, index) => `provider/model-${index}`);
  const loaded: SettingsState = {
    ...OPENED_SETTINGS,
    snapshot: settingsSnapshot({ ...EVERY_SOURCE, global: { scopedModels } }),
  };
  const filtered = (text: string) => after(loaded, { kind: "filterSettings" }, insert(text));
  const editing = after(
    filtered("default model"),
    { kind: "submit" },
    { kind: "editSetting" },
    insert("a-provider/with-a-long-model-id ".repeat(5)),
  );
  const states: readonly (readonly [string, SettingsState])[] = [
    ["before the snapshot", OPENED_SETTINGS],
    ["with nothing selected", filtered("no such key")],
    ["with a long filter", filtered("compaction ".repeat(20))],
    ["with an edit", editing],
    ["with an edit and feedback", { ...editing, feedback: "The change was not saved. ".repeat(9) }],
    ["on a key with an env var", { ...loaded, selected: "cacheWarming" }],
    ["on a list", { ...loaded, selected: "scopedModels" }],
  ];

  const heights = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 21];
  const sizes = [1, 12, 30, 71, 72, 140].flatMap((columns) =>
    heights.map((height) => ({ columns, height })),
  );
  // Ink cuts the rows of a view narrower than this.
  const NARROWEST = 30;
  const fits = (state: SettingsState, size: (typeof sizes)[number]) => {
    const { rows, cursor } = settingsLayout(state, size, 0);
    const widths = rows.map((row) => stringWidth(row.map((span) => span.text).join("")));
    return (
      rows.length <= size.height &&
      (size.columns < NARROWEST || Math.max(0, ...widths) <= size.columns) &&
      (cursor === undefined || (cursor.x < size.columns && cursor.y < size.height))
    );
  };

  for (const [what, state] of states) {
    it(`stays inside the frame at every size ${what}`, () => {
      expect(sizes.filter((size) => !fits(state, size))).toEqual([]);
    });
  }

  it("moves no fact when an edit opens below them", () => {
    const before: SettingsState = {
      ...OPENED_SETTINGS,
      selected: "defaultModel",
      snapshot: settingsSnapshot({
        global: { defaultModel: "anthropic/claude-sonnet-4-5" },
        repoFile: UNTRUSTED,
      }),
    };
    const facts = (state: SettingsState, height: number) => {
      const { rows } = settingsLayout(state, { columns: 76, height }, 0);
      const texts = rows.map((row) => row.map((span) => span.text).join(""));
      return texts.slice(0, texts.findIndex((text) => text.includes("Applies:")) + 1);
    };
    const edited = after(before, { kind: "editSetting" });
    expect(edited.edit).toBeDefined();

    for (const height of [10, 11, 12, 13, 14, 15, 16, 17, 18]) {
      expect(facts(before, height).at(-1)).toContain("next startup");
      expect(facts(edited, height)).toEqual(facts(before, height));
    }
  });
});
