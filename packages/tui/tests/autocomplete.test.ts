import { afterEach, describe, expect, it } from "bun:test";
import {
  autocompleteRows,
  autocompleteView,
  enterCompletion,
  filterSlashCommands,
  formatCommandSource,
  sameSlashCommands,
  scoreCommand,
  tabCompletionText,
  wantedAutocompleteRows,
} from "../src/autocomplete.ts";
import { frameLayout } from "../src/frame.tsx";
import { AUTOCOMPLETE_HINTS } from "../src/hints.ts";
import { routeAutocompleteKey } from "../src/input.ts";
import { describeSubmitRefusal, newSessionConfirmation, quitConfirmation } from "../src/replies.ts";
import { sessionViewRows } from "../src/rows.ts";
import type { TuiActions, TuiArgumentCompletionItem, TuiSlashCommand } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  footerRow,
  hint,
  manualClock,
  mountOn,
  prompt,
  promptRows,
  recordingHandlers,
  SESSION,
  type TestKeys,
  type TestModel,
  unframe,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const COMMANDS: readonly TuiSlashCommand[] = [
  { name: "new", source: { kind: "builtin" }, description: "Start a new Session" },
  { name: "resume", source: { kind: "builtin" }, description: "Resume a saved Session" },
  {
    name: "compact",
    source: { kind: "builtin" },
    description: "Compact the Session context",
    argumentHint: "[focus]",
  },
  {
    name: "reload",
    source: { kind: "builtin" },
    description: "Reload Extensions and Prompt Templates",
  },
  { name: "help", source: { kind: "builtin" }, description: "List the available Slash Commands" },
  { name: "quit", source: { kind: "builtin" }, description: "Quit Coding Agent" },
  {
    name: "review",
    source: { kind: "extension", extensionId: "reviewer" },
    description: "Review the working-tree diff",
    argumentHint: "[path]",
  },
  {
    name: "deploy",
    source: { kind: "extension", extensionId: "deployer" },
    description: "Deploy the current branch",
    argumentHint: "<env>",
  },
  {
    name: "fix-test",
    source: { kind: "prompt", origin: "repo" },
    description: "Fix a failing test",
    argumentHint: "<test-file>",
  },
  {
    name: "explain",
    source: { kind: "prompt", origin: "user" },
    description: "Explain code clearly",
    argumentHint: "[symbol]",
  },
  {
    name: "changelog",
    source: { kind: "prompt", origin: "cli" },
    description: "Draft release notes",
  },
];

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(
  model: TestModel = { sessionView: [], slashCommands: COMMANDS },
  replies: Replies = {},
  keys: TestKeys = {},
  size: { readonly columns?: number; readonly rows?: number } = {},
) {
  const terminal = createTestTerminal(size.columns ?? 92, size.rows ?? 16);
  const { handlers, calls } = recordingHandlers(replies);
  const clock = manualClock();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now }, keys);
  return { tui, terminal, calls, clock };
}

function autocompleteLines(
  terminal: ReturnType<typeof createTestTerminal>,
  count: number,
): string[] {
  // Slash-command autocomplete sits directly above Prompt (-3), Footer (-2), Bottom border (-1).
  const screen = terminal.screen();
  return screen.slice(-3 - count, -3).map(unframe);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(unmountTui);

describe("three-tier slash-command scoring", () => {
  it("scores prefix (0), substring (10 + index), and subsequence (100 + gaps) case-insensitively", () => {
    expect(scoreCommand("reload", "")).toBe(0);
    expect(scoreCommand("reload", "RE")).toBe(0);
    expect(scoreCommand("preview", "re")).toBe(11);
    expect(scoreCommand("review", "rw")).toBe(104);
    expect(scoreCommand("help", "xyz")).toBeUndefined();
  });

  it("ranks prefix before substring before subsequence and preserves registry order on ties", () => {
    const candidates: readonly TuiSlashCommand[] = [
      { name: "r-e-v", source: { kind: "prompt", origin: "repo" }, description: "subsequence 2" },
      { name: "preview", source: { kind: "extension", extensionId: "p" }, description: "substr 1" },
      { name: "resume", source: { kind: "builtin" }, description: "prefix 1" },
      { name: "are", source: { kind: "prompt", origin: "user" }, description: "substr 1 (later)" },
      { name: "reload", source: { kind: "builtin" }, description: "prefix 2" },
      { name: "r--e", source: { kind: "prompt", origin: "cli" }, description: "subsequence 2 tie" },
    ];
    expect(filterSlashCommands(candidates, "re").map((entry) => entry.name)).toEqual([
      "resume",
      "reload",
      "preview",
      "are",
      "r-e-v",
      "r--e",
    ]);
  });
});

describe("autocomplete row layout and windowing", () => {
  it("caps visible rows at 5, scrolls with selection, marks the selected row, and right-aligns source badges", () => {
    const view = autocompleteView(COMMANDS, "/", 1, 6);
    expect(view?.phase).toBe("command");
    expect(wantedAutocompleteRows(view)).toBe(6);

    const { rows, start } = autocompleteRows(view, 6, 80, 0);
    expect(start).toBe(2);
    expect(rows).toHaveLength(6);

    const rendered = rows.map((row) => row.map((span) => span.text).join(""));
    expect(rendered[0]).toContain("/compact [focus]");
    expect(rendered[4]).toContain("▸ /review");
    expect(rendered[4]).toContain("ext:reviewer");
    expect(rendered[5]?.trim()).toBe("7/11 ↑↓ more");

    // Selected row uses inverse video on /name; built-in entries omit a source badge.
    const topView = autocompleteView(COMMANDS, "/", 1, 0);
    const topRows = autocompleteRows(topView, 6, 80, 0).rows;
    expect(topRows[0]?.find((span) => span.inverse)?.text).toBe("/new");
    expect(topRows[0]?.some((span) => span.tone === "meta")).toBe(false);
    expect(rows.some((row) => row.some((span) => span.text.trim() === "ext:reviewer"))).toBe(true);

    // Prompt template origins render as repo, user, and cli.
    const promptView = autocompleteView(COMMANDS, "/", 1, 10);
    const promptList = autocompleteRows(promptView, 6, 80, 5).rows;
    const promptText = promptList.map((row) => row.map((span) => span.text).join(""));
    expect(promptText.some((line) => line.endsWith("repo"))).toBe(true);
    expect(promptText.some((line) => line.endsWith("user"))).toBe(true);
    expect(promptText.some((line) => line.endsWith("cli"))).toBe(true);
  });

  it("drops description first, then source, on narrow terminals while keeping /name and argumentHint", () => {
    const view = autocompleteView(COMMANDS, "/dep", 4, 0);
    // Wide enough for name+hint + source, too narrow for description (>= 12 cols).
    const noDesc = autocompleteRows(view, 5, 34).rows;
    const noDescLine = noDesc[0]?.map((span) => span.text).join("") ?? "";
    expect(noDescLine).toContain("/deploy");
    expect(noDescLine).toContain("<env>");
    expect(noDescLine).not.toContain("Deploy the current branch");
    expect(noDescLine).toContain("ext:deployer");

    // Narrower still: drops source too, keeping /name and argumentHint.
    const noSource = autocompleteRows(view, 5, 22).rows;
    const noSourceLine = noSource[0]?.map((span) => span.text).join("") ?? "";
    expect(noSourceLine).toContain("/deploy");
    expect(noSourceLine).toContain("<env>");
    expect(noSourceLine).not.toContain("ext:deployer");
    expect(noSourceLine).not.toContain("Deploy");
  });

  it("renders a single non-selectable hint row throughout the argument phase when no completions exist", () => {
    const emptyArgView = autocompleteView(COMMANDS, "/compact ", 9, 0);
    expect(emptyArgView?.phase).toBe("hint");
    expect(wantedAutocompleteRows(emptyArgView)).toBe(1);
    const { rows } = autocompleteRows(emptyArgView, 5, 80);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.map((span) => span.text).join("")).toBe(
      "/compact [focus]  Compact the Session context",
    );

    const typedArgView = autocompleteView(COMMANDS, "/compact keep auth", 18, 0);
    expect(typedArgView?.phase).toBe("hint");
    expect(
      autocompleteRows(typedArgView, 5, 80)
        .rows[0]?.map((span) => span.text)
        .join(""),
    ).toBe("/compact [focus]  Compact the Session context");
  });

  it("compares Slash Command snapshots structurally without string serialization", () => {
    const cloned: readonly TuiSlashCommand[] = COMMANDS.map((entry) => ({
      ...entry,
      source: { ...entry.source },
    }));
    expect(sameSlashCommands(COMMANDS, cloned)).toBe(true);
    expect(
      sameSlashCommands(COMMANDS, [
        ...COMMANDS.slice(0, -1),
        {
          name: "changelog",
          source: { kind: "prompt", origin: "repo" },
          description: "Draft release notes",
        },
      ]),
    ).toBe(false);
  });
});

describe("Skill command source", () => {
  type SkillOrigin = Extract<TuiSlashCommand["source"], { kind: "skill" }>["origin"];
  const skill = (origin: SkillOrigin, disableModelInvocation?: boolean): TuiSlashCommand => ({
    name: "skill:pdf",
    source:
      disableModelInvocation === undefined
        ? { kind: "skill", origin }
        : { kind: "skill", origin, disableModelInvocation },
    description: "Extract text from PDFs",
    argumentHint: "[args]",
  });

  it("shows the origin as the badge, with or without disableModelInvocation", () => {
    for (const origin of ["cli", "user", "repo", "extension"] as const) {
      expect(formatCommandSource(skill(origin).source)).toBe(origin);
      expect(formatCommandSource(skill(origin, true).source)).toBe(origin);
    }
  });

  it("tells snapshots apart by origin and disableModelInvocation", () => {
    expect(sameSlashCommands([skill("repo", true)], [skill("repo", true)])).toBe(true);
    expect(sameSlashCommands([skill("repo")], [skill("user")])).toBe(false);
    expect(sameSlashCommands([skill("repo")], [skill("repo", true)])).toBe(false);
  });

  const skills: readonly TuiSlashCommand[] = [
    skill("repo", true),
    { ...skill("user"), name: "skill:release-notes", description: "Draft release notes" },
  ];
  const commands = [...COMMANDS, ...skills];

  it("lists every Skill for /skill: and matches a fragment of a Skill name", () => {
    expect(filterSlashCommands(commands, "skill:").map((entry) => entry.name)).toEqual([
      "skill:pdf",
      "skill:release-notes",
    ]);
    expect(filterSlashCommands(commands, "pdf").map((entry) => entry.name)).toEqual(["skill:pdf"]);
  });

  it("completes the selected Skill: Tab leaves room for [args], Enter submits at once", () => {
    const view = autocompleteView(commands, "/skill:", 7, 1);
    if (view === undefined) {
      throw new Error("autocomplete did not open");
    }
    expect(tabCompletionText(view)).toEqual({ text: "/skill:release-notes ", dismiss: false });
    expect(enterCompletion(view)).toEqual({ text: "/skill:release-notes", submit: true });
    expect(autocompleteView(commands, "/skill:release-notes ", 21, 0)?.phase).toBe("hint");

    const rows = autocompleteRows(view, 5, 80).rows.map((row) =>
      row.map((span) => span.text).join(""),
    );
    expect(rows[0]).toContain("/skill:pdf [args]");
    expect(rows[0]?.endsWith("repo")).toBe(true);
    expect(rows[1]).toContain("▸ /skill:release-notes");
    expect(rows[1]?.endsWith("user")).toBe(true);
  });
});

describe("frameLayout with autocomplete", () => {
  it("claims height from Session view first, keeping Prompt, Footer, and bottom border stationary", () => {
    const closed = frameLayout(24, 1, 0, 0, 0);
    const open = frameLayout(24, 1, 0, 0, 6);
    expect(open.autocomplete).toBe(6);
    expect(open.promptTop).toBe(closed.promptTop);
    expect(open.sessionViewHeight).toBe(closed.sessionViewHeight - 6);
    expect(open.footer).toBe(true);
    expect(open.bottom).toBe(true);
  });

  it("claims separators, Queue strip, and Extension Widgets on short terminals and keeps 4 candidates + counter on 8 rows", () => {
    const eight = frameLayout(8, 1, 2, 2, 6);
    expect(eight.top).toBe(true);
    expect(eight.bottom).toBe(true);
    expect(eight.prompt).toBe(1);
    expect(eight.autocomplete).toBe(5);
    expect(eight.sessionViewHeight).toBe(0);
    expect(eight.widgets).toBe(0);
    expect(eight.queue).toBe(0);
    expect(eight.height).toBe(8);

    const view = autocompleteView(COMMANDS, "/", 1, 0);
    const { rows } = autocompleteRows(view, eight.autocomplete, 76);
    expect(rows).toHaveLength(5);
    expect(
      rows[4]
        ?.map((span) => span.text)
        .join("")
        .trim(),
    ).toBe("1/11 ↑↓ more");

    // 4-row terminal keeps at least 1 autocomplete row.
    const four = frameLayout(4, 1, 0, 0, 6);
    expect(four.autocomplete).toBe(1);
    expect(four.height).toBe(4);

    // At 12 rows with queue=2 and widget=2 and autocomplete=6: autocomplete claims Session view
    // and Extension Widgets before Queue strip.
    const twelve = frameLayout(12, 1, 2, 2, 6);
    expect(twelve.autocomplete).toBe(6);
    expect(twelve.queue).toBe(2);
    expect(twelve.widgets).toBe(0);
    expect(twelve.sessionViewHeight).toBe(0);
    expect(twelve.height).toBe(12);
  });
});

describe("autocomplete key routing and refusal wording", () => {
  it("routes Up/Down, Tab, Enter, and Esc ahead of the Key table and ignores modified keys", () => {
    expect(routeAutocompleteKey("", { upArrow: true })).toEqual({ kind: "move", direction: -1 });
    expect(routeAutocompleteKey("", { downArrow: true })).toEqual({ kind: "move", direction: 1 });
    expect(routeAutocompleteKey("\t", {})).toEqual({ kind: "tab" });
    expect(routeAutocompleteKey("", { tab: true })).toEqual({ kind: "tab" });
    expect(routeAutocompleteKey("", { return: true })).toEqual({ kind: "enter" });
    expect(routeAutocompleteKey("", { escape: true })).toEqual({ kind: "close" });

    expect(routeAutocompleteKey("", { upArrow: true, shift: true })).toBeUndefined();
    expect(routeAutocompleteKey("", { return: true, shift: true })).toBeUndefined();
    expect(routeAutocompleteKey("c", { ctrl: true })).toBeUndefined();
  });

  it("words an unknown_skill refusal", () => {
    expect(
      describeSubmitRefusal({
        code: "unknown_skill",
        name: "pfd",
        message: "Unknown Skill /skill:pfd.",
      }),
    ).toBe("Unknown Skill /skill:pfd.");
    expect(describeSubmitRefusal({ code: "unknown_skill", name: "pfd", message: "" })).toBe(
      'Unknown Skill "pfd".',
    );
  });

  it("words run_active, compacting, reloading, invalid_args, and ambiguous_command refusals", () => {
    expect(describeSubmitRefusal({ code: "run_active" })).toBe(
      "A Coding Task is running; run this command once it ends.",
    );
    expect(describeSubmitRefusal({ code: "compacting" })).toBe(
      "A compaction is running; send this again once it ends.",
    );
    expect(describeSubmitRefusal({ code: "reloading" })).toBe(
      "Extensions are reloading; try again once reload completes.",
    );
    expect(
      describeSubmitRefusal({
        code: "invalid_args",
        command: "reload",
        message: "/reload takes no arguments.",
      }),
    ).toBe("/reload takes no arguments.");
    expect(
      describeSubmitRefusal({
        code: "ambiguous_command",
        command: "deploy",
        candidates: ["deploy:1", "deploy:2"],
        message: "ambiguous",
      }),
    ).toBe("/deploy is ambiguous; use /deploy:1, /deploy:2.");
  });
});

describe("Extension Message rendering", () => {
  it("renders [<extensionId>] plain text and wraps long lines without tone colors", async () => {
    const laidOut = sessionViewRows(
      [{ kind: "extension_message", id: "em-1", extensionId: "todos", text: "alpha beta gamma" }],
      14,
    );
    expect(laidOut.every((row) => row.spans.every((span) => span.tone === undefined))).toBe(true);
    expect(
      laidOut.map((row) =>
        row.spans
          .map((span) => span.text)
          .join("")
          .trimEnd(),
      ),
    ).toEqual(["[todos] alpha", "beta gamma"]);

    const { tui, terminal } = mount({
      sessionView: [
        {
          kind: "extension_message",
          id: "em-1",
          extensionId: "reviewer",
          text: "Checked 3 files.",
        },
      ],
    });
    await tui.flush();
    expect(viewport(terminal)).toContain("[reviewer] Checked 3 files.");
  });
});

describe("slash-command autocomplete in the Full-screen TUI", () => {
  it("opens directly above Prompt on single-line `/` with cursor at end, keeping Footer and border stationary", async () => {
    const { tui, terminal } = mount({
      sessionView: [{ kind: "user", id: "u-1", text: "previous task" }],
      session: {
        ...SESSION,
        usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.01 },
      },
      slashCommands: COMMANDS,
    });
    await tui.flush();
    const usageBefore = terminal.screen().findIndex((row) => row.includes("$0.01"));
    const bottomBefore = terminal.screen().length - 1;

    await terminal.press("/");
    await tui.flush();

    expect(prompt(terminal)).toBe("› /");
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);
    expect(terminal.screen().findIndex((row) => row.includes("$0.01"))).toBe(usageBefore);
    expect(terminal.screen().length - 1).toBe(bottomBefore);
    expect(footerRow(terminal)).toContain("$0.01");

    const lines = autocompleteLines(terminal, 6);
    expect(lines[0]).toContain("▸ /new");
    expect(lines[5]?.trim()).toBe("1/11 ↑↓ more");

    // Moving cursor left closes autocomplete; moving back right reopens it.
    await terminal.press(KEYS.left);
    await tui.flush();
    expect(hint(terminal)).not.toBe(AUTOCOMPLETE_HINTS);

    await terminal.press(KEYS.right);
    await tui.flush();
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);

    // Multi-line input closes autocomplete.
    await terminal.press(KEYS.ctrlJ);
    await tui.flush();
    expect(promptRows(terminal)).toEqual(["› /", ""]);
    expect(hint(terminal)).not.toBe(AUTOCOMPLETE_HINTS);
  });

  it.each([6, 7])("keeps the last Session view row with autocomplete at 80×%i", async (height) => {
    const terminal = createTestTerminal(80, height);
    const tui = mountOn(terminal, {
      sessionView: [{ kind: "notice", id: "n-1", text: "previous turn" }],
      slashCommands: COMMANDS.slice(0, 1),
      statuses: [{ extensionId: "git", key: "branch", spans: [{ text: "git: main" }] }],
    });
    await tui.flush();
    const closed = terminal.screen();
    expect(closed[1]).toContain("previous turn");
    expect(closed.at(-2)).toContain("git: main");

    await terminal.press("/");
    await tui.flush();
    const opened = terminal.screen();
    expect(opened[1]).toContain("previous turn");
    expect(opened[2]).toContain("▸ /new");
    expect(opened[3]).toContain("› /");
    expect(opened[4]).toContain("↑0 ↓0");
    if (height === 6) {
      expect(opened.join("\n")).not.toContain("git: main");
    } else {
      expect(opened.slice(4, -1)).toEqual(closed.slice(4, -1));
    }

    await terminal.press(KEYS.escape);
    await tui.flush();
    const dismissed = terminal.screen();
    expect(dismissed.map((row) => row.replace("› /", "›  "))).toEqual(closed);
  });

  it("wraps selection with Up/Down and scrolls the 5-row window", async () => {
    const { tui, terminal } = mount();
    await tui.flush();

    await terminal.press("/");
    await tui.flush();

    // Up from index 0 wraps to the last command (11/11).
    await terminal.press(KEYS.up);
    await tui.flush();
    let lines = autocompleteLines(terminal, 6);
    expect(lines[4]).toContain("▸ /changelog");
    expect(lines[5]?.trim()).toBe("11/11 ↑↓ more");

    // Down from last wraps back to 1/11.
    await terminal.press(KEYS.down);
    await tui.flush();
    lines = autocompleteLines(terminal, 6);
    expect(lines[0]).toContain("▸ /new");
    expect(lines[5]?.trim()).toBe("1/11 ↑↓ more");
  });

  it("Tab inserts with trailing space only when argumentHint is set and never submits", async () => {
    const { tui, terminal, calls } = mount();
    await tui.flush();

    // Command without argumentHint -> `/reload` (no trailing space), no submit.
    await terminal.press("/rel", KEYS.tab);
    await tui.flush();
    expect(prompt(terminal)).toBe("› /reload");
    expect(calls).toEqual([]);

    // Clear and complete command with argumentHint -> `/compact ` (trailing space), hint row shown.
    for (let i = 0; i < "/reload".length; i++) {
      await terminal.press(KEYS.backspace);
    }
    await terminal.press("/com", KEYS.tab);
    await tui.flush();
    expect(prompt(terminal)).toBe("› /compact");
    const cursor = await terminal.cursorAt();
    expect(cursor?.[1]).toBe(2 + "› /compact ".length);
    expect(calls).toEqual([]);
    expect(autocompleteLines(terminal, 1)[0]).toContain("/compact [focus]");
    // Hint row remains visible as free-form arguments are typed, and Enter submits the prompt.
    await terminal.press("keep auth");
    await tui.flush();
    expect(autocompleteLines(terminal, 1)[0]).toContain("/compact [focus]");
  });

  it("Enter submits optional [...] commands immediately, but only inserts `/<name> ` for required <...> commands", async () => {
    const { tui, terminal, calls } = mount(
      { sessionView: [], slashCommands: COMMANDS },
      { "session.submit": async () => ({ ok: true, handled: true }) },
    );
    await tui.flush();

    // Optional [focus] -> submits `/compact`.
    await terminal.press("/comp", KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "session.submit", args: { text: "/compact", kind: "steer" } }]);
    expect(prompt(terminal)).toBe("›");

    // Required <env> -> inserts `/deploy ` without submitting, then submits once argument is typed.
    await terminal.press("/dep", KEYS.enter);
    await tui.flush();
    expect(prompt(terminal)).toBe("› /deploy");
    const cursor = await terminal.cursorAt();
    expect(cursor?.[1]).toBe(2 + "› /deploy ".length);
    expect(calls).toHaveLength(1);

    await terminal.press("staging", KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([
      { id: "session.submit", args: { text: "/compact", kind: "steer" } },
      { id: "session.submit", args: { text: "/deploy staging", kind: "steer" } },
    ]);
  });

  it("Esc closes only the autocomplete list during an active run; second Esc cancels the run", async () => {
    const { tui, terminal, calls } = mount({
      sessionView: [],
      run: { id: "run-9", modelTurn: 1, maxModelTurns: 10 },
      slashCommands: COMMANDS,
    });
    await tui.flush();

    await terminal.press("/re");
    await tui.flush();
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);

    // First Esc closes autocomplete without calling run.cancel.
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).not.toBe(AUTOCOMPLETE_HINTS);
    expect(calls).toEqual([]);

    // Editing reopens autocomplete.
    await terminal.press("l");
    await tui.flush();
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);

    // Close again, then second Esc reaches run.cancel.
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([]);

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-9" } }]);
  });

  it("restores refused slash command text, suppresses autocomplete until edited, and lists ambiguous candidates", async () => {
    let reply!: TuiActions["session.submit"]["reply"];
    const { tui, terminal } = mount(
      {
        sessionView: [],
        run: { id: "run-1", modelTurn: 1, maxModelTurns: 5 },
        slashCommands: COMMANDS,
      },
      {
        "session.submit": () => reply,
      },
    );
    await tui.flush();

    // Enter on hint row `/compact ` submits `/compact` (or `/compact ` trimmed).
    reply = Promise.resolve({
      ok: false,
      reason: { code: "run_active" },
    });
    await terminal.press("/compact ", KEYS.enter);
    await tui.flush();

    expect(prompt(terminal)).toBe("› /compact");
    expect(hint(terminal)).toBe("A Coding Task is running; run this command once it ends.");

    // Next key that doesn't change text (left arrow) clears the notice without reopening autocomplete.
    await terminal.press(KEYS.left, KEYS.right);
    await tui.flush();
    expect(hint(terminal)).not.toBe(AUTOCOMPLETE_HINTS);

    // Editing reopens autocomplete, then test ambiguous_command notice.
    reply = Promise.resolve({
      ok: false,
      reason: {
        code: "ambiguous_command",
        command: "deploy",
        candidates: ["deploy:1", "deploy:2"],
        message: "ambiguous",
      },
    });
    await terminal.press(KEYS.backspace);
    await tui.flush();
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);

    // Replace with /deploy x and submit.
    for (let i = 0; i < 8; i++) {
      await terminal.press(KEYS.backspace);
    }
    await terminal.press("/deploy x", KEYS.enter);
    await tui.flush();
    expect(prompt(terminal)).toBe("› /deploy x");
    expect(hint(terminal)).toBe("/deploy is ambiguous; use /deploy:1, /deploy:2.");
  });

  it("restores the Prompt text of an unknown_skill refusal and names it in the bottom border", async () => {
    const { tui, terminal } = mount(
      { sessionView: [], slashCommands: COMMANDS },
      {
        "session.submit": async () => ({
          ok: false,
          reason: { code: "unknown_skill", name: "pfd", message: "Unknown Skill /skill:pfd." },
        }),
      },
    );
    await tui.flush();

    await terminal.press("/skill:pfd report.pdf", KEYS.enter);
    await tui.flush();

    expect(prompt(terminal)).toBe("› /skill:pfd report.pdf");
    expect(hint(terminal)).toBe("Unknown Skill /skill:pfd.");
  });

  it("handles clientAction open_picker, confirm_new, and confirm_quit", async () => {
    const mode: { next: "picker" | "new" | "quit" } = { next: "picker" };
    const { tui, terminal, calls } = mount(
      {
        sessionView: [],
        queue: { items: [{ id: "q-1", kind: "followUp", text: "queued" }] },
        slashCommands: COMMANDS,
      },
      {
        "session.submit": async () => {
          if (mode.next === "picker") {
            return { ok: true, handled: true, clientAction: { type: "open_picker" } };
          }
          if (mode.next === "new") {
            return { ok: true, handled: true, clientAction: { type: "confirm_new", count: 1 } };
          }
          return { ok: true, handled: true, clientAction: { type: "confirm_quit", count: 1 } };
        },
        "session.list": async () => ({ ok: true, root: "/repo", sessions: [] }),
      },
    );
    await tui.flush();

    await terminal.press("/resume", KEYS.enter);
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["session.submit", "session.list"]);
    expect(viewport(terminal)[0]).toContain("Resume a Session");

    // Close picker and test confirm_new.
    await terminal.press(KEYS.escape);
    await tui.flush();
    mode.next = "new";
    await terminal.press("/new", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(newSessionConfirmation(1));

    // Test confirm_quit.
    mode.next = "quit";
    await terminal.press("/quit", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(quitConfirmation(1));
  });

  it("requests async argument completions, cancels AbortSignal, and discards stale responses", async () => {
    const requests: {
      command: string;
      prefix: string;
      signal: AbortSignal;
      deferred: ReturnType<typeof deferred<readonly TuiArgumentCompletionItem[] | null>>;
    }[] = [];

    const { tui, terminal, calls } = mount(
      { sessionView: [], slashCommands: COMMANDS },
      { "session.submit": async () => ({ ok: true, handled: true }) },
      {
        onRequestArgumentCompletions: (command, argumentPrefix, signal) => {
          const d = deferred<readonly TuiArgumentCompletionItem[] | null>();
          requests.push({ command, prefix: argumentPrefix, signal, deferred: d });
          return d.promise;
        },
      },
    );
    await tui.flush();

    // Typing `/deploy ` triggers first request.
    await terminal.press("/deploy ");
    await tui.flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.command).toBe("deploy");
    expect(requests[0]?.prefix).toBe("");
    expect(requests[0]?.signal.aborted).toBe(false);

    // Typing `p` aborts the first request and starts a second one.
    await terminal.press("p");
    await tui.flush();
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.prefix).toBe("p");

    // Resolving the stale first request is discarded (fallback argumentHint row stays, no stale item).
    requests[0]?.deferred.resolve([{ value: "stale-value" }]);
    await Promise.resolve();
    await tui.flush();
    expect(autocompleteLines(terminal, 1)[0]).toContain("/deploy <env>");
    expect(autocompleteLines(terminal, 1)[0]).not.toContain("stale-value");

    // Resolving the active request renders completions; Down + Enter submits selected value.
    requests[1]?.deferred.resolve([
      { value: "preview", description: "Preview environment" },
      { value: "production", description: "Production environment" },
    ]);
    await Promise.resolve();
    await tui.flush();

    const lines = autocompleteLines(terminal, 2);
    expect(lines[0]).toContain("▸ preview");
    expect(lines[1]).toContain("production");

    await terminal.press(KEYS.down, KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([
      { id: "session.submit", args: { text: "/deploy production", kind: "steer" } },
    ]);

    // Equivalent slashCommands snapshot (new array reference) does not abort an in-flight request.
    await terminal.press("/deploy ");
    await tui.flush();
    const reloadReq = requests[2];
    expect(reloadReq).toBeDefined();
    expect(reloadReq?.signal.aborted).toBe(false);

    tui.update({
      sessionView: [],
      slashCommands: COMMANDS.map((entry) => ({ ...entry, source: { ...entry.source } })),
    });
    await tui.flush();
    expect(reloadReq?.signal.aborted).toBe(false);

    // Reloading slashCommands with changed entries aborts the in-flight request.
    tui.update({
      sessionView: [],
      slashCommands: [
        ...COMMANDS,
        { name: "extra", source: { kind: "builtin" }, description: "Extra command" },
      ],
    });
    await tui.flush();
    expect(reloadReq?.signal.aborted).toBe(true);

    // Resolving null falls back to the non-selectable argumentHint row; cursor move aborts request.
    const hintReq = requests[3];
    expect(hintReq).toBeDefined();
    hintReq?.deferred.resolve(null);
    await Promise.resolve();
    await tui.flush();
    expect(autocompleteLines(terminal, 1)[0]).toContain("/deploy <env>");

    await terminal.press("p");
    await tui.flush();
    const cursorReq = requests[4];
    expect(cursorReq?.signal.aborted).toBe(false);
    await terminal.press(KEYS.left);
    await tui.flush();
    expect(cursorReq?.signal.aborted).toBe(true);
    cursorReq?.deferred.resolve([{ value: "late-cursor" }]);
    await Promise.resolve();
    await tui.flush();
    expect(hint(terminal)).not.toBe(AUTOCOMPLETE_HINTS);
  });

  it("shows 4 candidates, counter, Prompt, and both borders on an 8-row terminal", async () => {
    const { tui, terminal } = mount(
      { sessionView: [], slashCommands: COMMANDS },
      {},
      {},
      { columns: 80, rows: 8 },
    );
    await tui.flush();
    await terminal.press("/");
    await tui.flush();

    const screen = terminal.screen();
    expect(screen).toHaveLength(8);
    expect(screen[0]?.startsWith("╭")).toBe(true);
    expect(unframe(screen[1] ?? "")).toContain("▸ /new");
    expect(unframe(screen[4] ?? "")).toContain("/reload");
    expect(unframe(screen[5] ?? "").trim()).toBe("1/11 ↑↓ more");
    expect(unframe(screen[6] ?? "")).toBe("› /");
    expect(screen[7]?.startsWith("╰")).toBe(true);
    expect(hint(terminal)).toBe(AUTOCOMPLETE_HINTS);
  });
});
