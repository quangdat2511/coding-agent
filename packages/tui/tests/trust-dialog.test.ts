import { afterEach, describe, expect, it } from "bun:test";
import { QUIET_MS } from "../src/input.ts";
import { describeTrustRefusal } from "../src/replies.ts";
import type { PendingApproval, PendingExtensionDialog, TuiProjectTrust } from "../src/types.ts";
import { createTestTerminal, KEYS, WHEEL } from "./support/terminal.ts";
import {
  FRAME_COLUMNS,
  hint,
  manualClock,
  mountOn,
  prompt,
  recordingHandlers,
  type TestModel,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const HINT = "Up/Down move · Enter choose · Esc decide later";
const NOTHING_ASKED_HINT = "Up/Down move · Enter choose · Esc close";

const UNDECIDED: TuiProjectTrust = {
  repoRoot: "/work/acme-shop",
  state: { decision: "undecided", source: "none" },
  resources: [
    {
      label: "Extensions",
      paths: [
        ".coding-agent/extensions/deploy.ts",
        ".coding-agent/extensions/lint.ts",
        ".coding-agent/extensions/release.ts",
        ".coding-agent/extensions/review.ts",
        ".coding-agent/extensions/triage.ts",
      ],
    },
    { label: "Repository Settings File", paths: [".coding-agent/settings.json"] },
  ],
  ask: true,
};

function mount(
  model: Partial<TestModel> = {},
  options: {
    columns?: number;
    rows?: number;
    replies?: Parameters<typeof recordingHandlers>[0];
  } = {},
) {
  const terminal = createTestTerminal(options.columns ?? 80, options.rows ?? 24);
  const { handlers, calls } = recordingHandlers(options.replies);
  const clock = manualClock();
  const tui = mountOn(
    terminal,
    { sessionView: [], projectTrust: UNDECIDED, ...model },
    handlers,
    {},
    { now: clock.now },
  );
  const pause = () => clock.advance(QUIET_MS);
  return { tui, terminal, calls, clock, pause };
}

const boxed = (columns: number, rows: readonly string[]) => {
  const inner = columns - FRAME_COLUMNS;
  return [
    `╭${"─".repeat(inner - 2)}╮`,
    ...rows.map((row) => `│ ${row.padEnd(inner - 4)} │`),
    `╰${"─".repeat(inner - 2)}╯`,
  ];
};

afterEach(unmountTui);

describe("the Trust dialog", () => {
  it.each([120, 80])(
    "shows the root, the Gated Resources and the described options at %i columns",
    async (columns) => {
      const { tui, terminal } = mount({}, { columns });
      await tui.flush();
      const expected = boxed(columns, [
        "Trust this folder?",
        "  /work/acme-shop",
        "  Extensions",
        "    .coding-agent/extensions/deploy.ts",
        "    .coding-agent/extensions/lint.ts",
        "    .coding-agent/extensions/release.ts",
        "    +2 more",
        "  Repository Settings File",
        "    .coding-agent/settings.json",
        "Standalone Skills, Prompt Templates and AGENTS.md load either way.",
        "",
        "  Trust — load them now and remember for this folder",
        "  Trust this session only — load them now, ask again next time",
        "▸ Do not trust — keep them off and remember",
      ]);
      expect(viewport(terminal).slice(-expected.length)).toEqual(expected);
      expect(hint(terminal)).toBe(HINT);
    },
  );

  it("drops the descriptions at 79 columns", async () => {
    const { tui, terminal } = mount({}, { columns: 79 });
    await tui.flush();
    expect(viewport(terminal).slice(-4)).toEqual(
      boxed(79, ["  Trust", "  Trust this session only", "▸ Do not trust"]).slice(1),
    );
  });

  it("wraps long lines under their indent at 50 columns and cuts none", async () => {
    const { tui, terminal } = mount(
      {
        projectTrust: {
          ...UNDECIDED,
          repoRoot: "/home/dev/work/clients/acme/shop-frontend-monorepo",
          resources: [
            { label: "Extensions", paths: [".coding-agent/extensions/deploy-to-staging.ts"] },
          ],
        },
      },
      { columns: 50 },
    );
    await tui.flush();
    const expected = boxed(50, [
      "Trust this folder?",
      "  /home/dev/work/clients/acme/shop-fronten",
      "  d-monorepo",
      "  Extensions",
      "    .coding-agent/extensions/deploy-to-sta",
      "    ging.ts",
      "Standalone Skills, Prompt Templates and",
      "AGENTS.md load either way.",
      "",
      "  Trust",
      "  Trust this session only",
      "▸ Do not trust",
    ]);
    expect(viewport(terminal).slice(-expected.length)).toEqual(expected);
    // The Frame cuts any hint wider than its border.
    expect(hint(terminal)).toBe(`${HINT.slice(0, 42)}…`);
  });

  it("scrolls the body on a terminal of 12 rows and keeps every option in view", async () => {
    const { tui, terminal, calls, pause } = mount({}, { rows: 12 });
    await tui.flush();
    const options = [
      "   Trust — load them now and remember for this folder",
      "   Trust this session only — load them now, ask again next time",
      " ▸ Do not trust — keep them off and remember",
    ];
    expect(viewport(terminal)).toEqual([
      " Trust this folder?",
      "   /work/acme-shop",
      "   Extensions",
      " Rows 1-3 of 10 · PageUp/PageDown scroll",
      ...options,
    ]);
    expect(hint(terminal)).toBe(HINT);

    await terminal.press(KEYS.pageDown, KEYS.pageDown, KEYS.pageDown, KEYS.pageDown, KEYS.pageDown);
    await tui.flush();
    expect(viewport(terminal)).toEqual([
      "   Repository Settings File",
      "     .coding-agent/settings.json",
      " Standalone Skills, Prompt Templates and AGENTS.md load either way.",
      " Rows 8-10 of 10 · PageUp/PageDown scroll",
      ...options,
    ]);

    await terminal.press(KEYS.pageUp);
    await tui.flush();
    expect(viewport(terminal)[3]).toBe(" Rows 6-8 of 10 · PageUp/PageDown scroll");
    await terminal.press(WHEEL.up);
    await tui.flush();
    expect(viewport(terminal)[3]).toBe(" Rows 5-7 of 10 · PageUp/PageDown scroll");

    pause();
    await terminal.press(KEYS.enter);
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
  });

  it("takes the keys that follow a scroll at once", async () => {
    const { terminal, calls, pause } = mount({}, { rows: 12 });
    await terminal.press(KEYS.pageDown, KEYS.enter);
    expect(calls).toEqual([]);
    pause();
    await terminal.press(KEYS.pageDown, KEYS.up, KEYS.enter);
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "trust_session" } }]);
  });

  it("takes only Esc on a terminal too short to show what a choice covers", async () => {
    const { tui, terminal, calls, pause } = mount({}, { rows: 9 });
    await tui.flush();
    expect(viewport(terminal).at(-1)).toBe(" Enlarge the terminal to decide.");
    expect(hint(terminal)).toBe("enlarge to answer · Esc decide later");
    pause();
    await terminal.press(KEYS.up, KEYS.enter);
    expect(calls).toEqual([]);
    pause();
    await terminal.press(KEYS.escape);
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "later" } }]);
  });

  it("drops the control characters of a path", async () => {
    const { tui, terminal } = mount({
      projectTrust: {
        ...UNDECIDED,
        resources: [{ label: "Extensions", paths: ["a\n\u001b[2Jb.ts"] }],
      },
    });
    await tui.flush();
    expect(viewport(terminal)).toContain(boxed(80, ["    a [2Jb.ts"])[1] ?? "");
  });
});

describe("the decision the Trust dialog names", () => {
  const firstRow = (terminal: Parameters<typeof viewport>[0]) => {
    const rows = viewport(terminal);
    return rows[rows.findIndex((row) => row.startsWith("╭")) + 1]?.slice(1, -1).trim();
  };

  it.each<[string, TuiProjectTrust["state"]]>([
    [
      "Trusted, saved 2026-12-21",
      { decision: "trusted", source: "saved", decidedAt: new Date(2026, 11, 21, 9).toISOString() },
    ],
    [
      "Not trusted, saved 2026-12-05",
      { decision: "untrusted", source: "saved", decidedAt: new Date(2026, 11, 5, 9).toISOString() },
    ],
    ["Trusted for this session only", { decision: "trusted", source: "session" }],
    ["Trusted by --trust-project", { decision: "trusted", source: "flag" }],
    ["Not trusted by --no-trust-project", { decision: "untrusted", source: "flag" }],
    [
      "Trusted by defaultProjectTrust in the Global Settings File",
      { decision: "trusted", source: "default" },
    ],
    ["Trust this folder?", { decision: "undecided", source: "none" }],
  ])("starts with %p", async (first, state) => {
    const { tui, terminal } = mount({ projectTrust: { ...UNDECIDED, state } });
    await tui.flush();
    expect(firstRow(terminal)).toBe(first);
    expect(viewport(terminal).join("\n")).toContain("Trust this folder?");
  });
});

describe("answering the Trust dialog", () => {
  it("ignores a stray Enter as it opens, and answers distrust on a later one", async () => {
    const { tui, terminal, calls, clock, pause } = mount();
    clock.advance(QUIET_MS - 1);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint(terminal)).toBe(HINT);

    pause();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
    expect(viewport(terminal).join("")).toBe("");
  });

  it.each([
    [1, "trust_session"],
    [2, "trust"],
    [3, "trust"],
  ] as const)("answers the option %i rows up with %s", async (rows, choice) => {
    const { tui, terminal, calls, pause } = mount();
    pause();
    await terminal.press(...Array.from({ length: rows }, () => KEYS.up), KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice } }]);
  });

  it("moves back down and stays on the last option", async () => {
    const { tui, terminal, calls, pause } = mount();
    pause();
    await terminal.press(KEYS.up, KEYS.down, KEYS.down, KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
  });

  it("answers later on Esc and closes, though the model still asks", async () => {
    const { tui, terminal, calls, pause } = mount();
    await terminal.press(KEYS.escape);
    expect(calls).toEqual([]);
    pause();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "later" } }]);
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    await tui.flush();
    expect(viewport(terminal).join("")).toBe("");
  });

  it("keeps the Prompt behind it, with its draft", async () => {
    const { tui, terminal, calls, pause } = mount({ projectTrust: { ...UNDECIDED, ask: false } });
    await terminal.press("draft");
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    pause();
    await terminal.press("xyz");
    await tui.flush();
    expect(prompt(terminal)).toBe("› draft");
    pause();
    await terminal.press(KEYS.enter, "!");
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
    expect(prompt(terminal)).toBe("› draft!");
  });

  it("asks again once the model stopped asking and starts again", async () => {
    const { tui, terminal, pause } = mount();
    pause();
    await terminal.press(KEYS.enter);
    tui.update({ sessionView: [], projectTrust: { ...UNDECIDED, ask: false } });
    await tui.flush();
    expect(hint(terminal)).not.toBe(HINT);
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    await tui.flush();
    expect(hint(terminal)).toBe(HINT);
  });

  it("starts over when the question comes back, whatever was selected before", async () => {
    const { tui, terminal, calls, pause } = mount();
    pause();
    await terminal.press(KEYS.up, KEYS.up);
    tui.update({ sessionView: [], projectTrust: { ...UNDECIDED, ask: false } });
    pause();
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    await tui.flush();
    expect(viewport(terminal).join("\n")).toContain("▸ Do not trust");
    await terminal.press(KEYS.enter);
    expect(calls).toEqual([]);
  });

  it("does not take a key pressed while it was hidden for the first one it accepts", async () => {
    const { tui, terminal, calls, pause } = mount({}, { rows: 9 });
    pause();
    await terminal.press(KEYS.enter);
    terminal.resize(80, 24);
    await tui.flush();
    expect(hint(terminal)).toBe(HINT);
    await terminal.press(KEYS.enter);
    expect(calls).toEqual([]);
    pause();
    await terminal.press(KEYS.enter);
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
  });
});

const APPROVAL: PendingApproval = {
  approvalId: "approval-1",
  toolName: "write",
  summary: "src/app.ts (12 lines)",
};

const DIALOG: PendingExtensionDialog = {
  dialogId: "dialog-1",
  extensionId: "git",
  kind: "confirm",
  title: "Push to origin?",
};

const RUN = { id: "run-1", modelTurn: 1, maxModelTurns: 30 };

describe("the Trust dialog and the other overlays", () => {
  it("comes before a pending Approval and Extension Dialog, which show after it closes", async () => {
    const waiting = { sessionView: [], run: RUN, pendingApproval: APPROVAL };
    const { tui, terminal, calls, pause } = mount({ ...waiting, pendingDialogs: [DIALOG] });
    await tui.flush();
    const shown = () => viewport(terminal).join("\n");
    expect(shown()).toContain("Trust this folder?");
    expect(shown()).not.toContain("write src/app.ts");
    expect(shown()).not.toContain("Push to origin?");

    pause();
    await terminal.press("y");
    expect(calls).toEqual([]);
    pause();
    await terminal.press(KEYS.enter, "y");
    await tui.flush();
    expect(calls).toEqual([{ id: "trust.decide", args: { choice: "distrust" } }]);
    expect(shown()).toContain("Push to origin?");

    pause();
    await terminal.press("y");
    await tui.flush();
    expect(calls.at(-1)).toEqual({
      id: "dialog.resolve",
      args: { dialogId: "dialog-1", value: true },
    });
    expect(shown()).toContain("write src/app.ts");
  });

  it("covers an Approval already open, whose keys rest again once it closes", async () => {
    const waiting = { sessionView: [], run: RUN, pendingApproval: APPROVAL };
    const { tui, terminal, calls, pause } = mount({ ...waiting, projectTrust: undefined });
    pause();
    tui.update({ ...waiting, projectTrust: UNDECIDED });
    await terminal.press(KEYS.enter, "y");
    await tui.flush();
    expect(calls).toEqual([]);
    expect(viewport(terminal).join("\n")).toContain("Trust this folder?");
    tui.update({ ...waiting, projectTrust: { ...UNDECIDED, ask: false } });
    await terminal.press("y");
    expect(calls).toEqual([]);
    pause();
    await terminal.press("y");
    expect(calls).toEqual([
      {
        id: "run.resolveApproval",
        args: { runId: "run-1", approvalId: "approval-1", decision: "allow" },
      },
    ]);
  });

  it("leaves Ctrl+C to cancel the run", async () => {
    const { terminal, calls } = mount({ run: RUN });
    await terminal.press(KEYS.ctrlC);
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
  });
});

describe("/trust", () => {
  const TRUSTED: TuiProjectTrust = {
    ...UNDECIDED,
    state: { decision: "trusted", source: "session" },
    ask: false,
  };
  const openTrust = async () =>
    ({ ok: true, handled: true, clientAction: { type: "open_trust" } }) as const;

  it("opens the dialog with nothing to ask, and its Enter is no answer", async () => {
    const { tui, terminal, calls, pause } = mount(
      { projectTrust: TRUSTED },
      { replies: { "session.submit": openTrust } },
    );
    await tui.flush();
    expect(hint(terminal)).not.toBe(NOTHING_ASKED_HINT);
    pause();
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(NOTHING_ASKED_HINT);
    expect(viewport(terminal).join("\n")).toContain("Trusted for this session only");

    await terminal.press(KEYS.enter);
    expect(calls).toHaveLength(1);
    pause();
    await terminal.press(KEYS.up, KEYS.up, KEYS.enter);
    await tui.flush();
    expect(calls.slice(1)).toEqual([{ id: "trust.decide", args: { choice: "trust" } }]);
    expect(hint(terminal)).not.toBe(NOTHING_ASKED_HINT);
  });

  it("only closes on Esc with nothing to ask, so a later question still comes", async () => {
    const { tui, terminal, calls, pause } = mount(
      { projectTrust: TRUSTED },
      { replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    pause();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls.map(({ id }) => id)).toEqual(["session.submit"]);
    expect(viewport(terminal).join("\n")).not.toContain("Trust this folder?");
  });

  it("answers later on Esc once the model asks, though /trust opened it", async () => {
    const { tui, terminal, calls, pause } = mount(
      { projectTrust: TRUSTED },
      { replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    await tui.flush();
    expect(hint(terminal)).toBe(HINT);
    pause();
    await terminal.press(KEYS.escape);
    expect(calls.slice(1)).toEqual([{ id: "trust.decide", args: { choice: "later" } }]);
  });

  it("closes on Esc during a run without a refusal, and rests the keys of the Approval behind it", async () => {
    const running = { sessionView: [], projectTrust: TRUSTED, run: RUN, pendingApproval: APPROVAL };
    const { tui, terminal, calls, pause } = mount(
      { projectTrust: TRUSTED },
      {
        replies: {
          "session.submit": openTrust,
          "trust.decide": async () => ({ ok: false, reason: { code: "run_active" } }),
        },
      },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    tui.update(running);
    pause();
    await terminal.press(KEYS.escape, "y");
    await tui.flush();
    expect(hint(terminal)).not.toContain("open /trust once it ends");
    expect(calls.map(({ id }) => id)).toEqual(["session.submit"]);
    pause();
    await terminal.press("y");
    expect(calls.map(({ id }) => id)).toEqual(["session.submit", "run.resolveApproval"]);
  });

  it("offers to close on a terminal too short to choose, with nothing to ask", async () => {
    const { tui, terminal } = mount(
      { projectTrust: TRUSTED },
      { rows: 9, replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("enlarge to answer · Esc close");
  });

  it("still shows a question the model asks after it was closed", async () => {
    const { tui, terminal, pause } = mount(
      { projectTrust: TRUSTED },
      { replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    pause();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).not.toBe(NOTHING_ASKED_HINT);
    tui.update({ sessionView: [], projectTrust: UNDECIDED });
    await tui.flush();
    expect(hint(terminal)).toBe(HINT);
  });

  it("does not come back by itself after the model dropped the Project Trust it showed", async () => {
    const { tui, terminal } = mount(
      { projectTrust: TRUSTED },
      { replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(NOTHING_ASKED_HINT);
    tui.update({ sessionView: [] });
    tui.update({ sessionView: [], projectTrust: TRUSTED });
    await tui.flush();
    expect(hint(terminal)).not.toBe(NOTHING_ASKED_HINT);
  });

  it("shows nothing when the model carries no Project Trust", async () => {
    const { tui, terminal } = mount(
      { projectTrust: undefined },
      { replies: { "session.submit": openTrust } },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    tui.update({ sessionView: [], projectTrust: TRUSTED });
    await tui.flush();
    expect(hint(terminal)).not.toBe(NOTHING_ASKED_HINT);
  });

  it("closes on a refusal, which it words in the bottom border", async () => {
    const { tui, terminal, pause } = mount(
      { projectTrust: TRUSTED },
      {
        replies: {
          "session.submit": openTrust,
          "trust.decide": async () => ({ ok: false, reason: { code: "run_active" } }),
        },
      },
    );
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    pause();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("A Coding Task is running; open /trust once it ends.");
    expect(viewport(terminal).join("")).toBe("");
  });
});

describe("a refused trust.decide", () => {
  it("asks again while the model asks, from the start position and with resting keys", async () => {
    const { tui, terminal, calls, pause } = mount(
      {},
      {
        replies: {
          "trust.decide": async () => ({ ok: false, reason: { code: "write_failed" } }),
        },
      },
    );
    pause();
    await terminal.press(KEYS.up, KEYS.up, KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("The trust decision could not be saved; nothing changed.");
    expect(viewport(terminal).join("\n")).toContain("▸ Do not trust");
    await terminal.press(KEYS.enter);
    expect(calls).toHaveLength(1);
    pause();
    await terminal.press(KEYS.enter);
    expect(calls.map((call) => call.args)).toEqual([{ choice: "trust" }, { choice: "distrust" }]);
  });

  it("does not bring the dialog back after Esc", async () => {
    const { tui, terminal, pause } = mount(
      {},
      { replies: { "trust.decide": async () => ({ ok: false, reason: { code: "run_active" } }) } },
    );
    pause();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(viewport(terminal).join("")).toBe("");
  });

  it("leaves a waiting Approval in view when the refusal comes during a run", async () => {
    const reply = Promise.withResolvers<{ ok: false; reason: { code: "write_failed" } }>();
    const { tui, terminal, pause } = mount(
      {},
      { replies: { "trust.decide": () => reply.promise } },
    );
    pause();
    await terminal.press(KEYS.enter);
    tui.update({ sessionView: [], projectTrust: UNDECIDED, run: RUN, pendingApproval: APPROVAL });
    reply.resolve({ ok: false, reason: { code: "write_failed" } });
    await tui.flush();
    expect(hint(terminal)).toBe("The trust decision could not be saved; nothing changed.");
    expect(viewport(terminal).join("\n")).toContain("write src/app.ts");
    expect(viewport(terminal).join("\n")).not.toContain("Trust this folder?");
  });

  it("stays closed while a compaction would refuse the next choice too", async () => {
    const { tui, terminal, pause } = mount(
      { compaction: { id: "compaction-1", startedAt: 0 } },
      { replies: { "trust.decide": async () => ({ ok: false, reason: { code: "compacting" } }) } },
    );
    pause();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("A compaction is running; open /trust once it ends.");
    expect(viewport(terminal).join("\n")).not.toContain("Trust this folder?");
  });

  it("does not undo an Esc that came after the refused choice", async () => {
    const reply = Promise.withResolvers<{ ok: false; reason: { code: "write_failed" } }>();
    const { tui, terminal, calls, pause } = mount(
      {},
      {
        replies: {
          "session.submit": async () =>
            ({ ok: true, handled: true, clientAction: { type: "open_trust" } }) as const,
          "trust.decide": ({ choice }) =>
            choice === "later" ? Promise.resolve({ ok: true }) : reply.promise,
        },
      },
    );
    pause();
    await terminal.press(KEYS.enter);
    await terminal.press("/trust", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe(HINT);
    pause();
    await terminal.press(KEYS.escape);
    reply.resolve({ ok: false, reason: { code: "write_failed" } });
    await tui.flush();
    expect(calls.at(-1)).toEqual({ id: "trust.decide", args: { choice: "later" } });
    expect(viewport(terminal).join("")).toBe("");
  });

  it("words every refusal code without the one-resource flags", () => {
    const refusals = ["run_active", "compacting", "write_failed", "stopping"] as const;
    const texts = refusals.map((code) => describeTrustRefusal({ code }));
    expect(texts).toEqual([
      "A Coding Task is running; open /trust once it ends.",
      "A compaction is running; open /trust once it ends.",
      "The trust decision could not be saved; nothing changed.",
      "Coding Agent is stopping.",
    ]);
    expect(texts.join(" ")).not.toContain("--trust-repo-");
  });
});
