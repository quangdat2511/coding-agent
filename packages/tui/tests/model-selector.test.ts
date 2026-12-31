import { afterEach, expect, it } from "bun:test";
import type { TuiActions, TuiModelList, TuiSelectableModel } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  hint,
  mountOn,
  prompt,
  recordingHandlers,
  SESSION,
  topBorder,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const CTRL_L = "\x0c";
const CTRL_C = "\x03";

afterEach(unmountTui);

const current: TuiSelectableModel = {
  ...SESSION.model,
  kind: "physical",
  name: "Gemini Test",
  available: true,
  blocked: false,
  refusal: null,
  current: true,
  isDefault: false,
  scoped: null,
  contextWindow: null,
  maxOutputTokens: null,
  thinkingLevels: null,
  cost: null,
};

const next: TuiSelectableModel = {
  ...current,
  provider: "zeta",
  id: "beta",
  name: "Shared Flash",
  current: false,
  isDefault: true,
  contextWindow: 400_000,
  maxOutputTokens: 128_000,
  thinkingLevels: ["low", "medium", "high"],
  cost: { input: 0.14, output: 0.28, cacheRead: 0, cacheWrite: 0 },
};

const missing: TuiSelectableModel = {
  ...next,
  provider: "alpha",
  id: "missing",
  name: "Missing Flash",
  isDefault: false,
  available: false,
  refusal: "no credential for alpha/missing: set ALPHA_API_KEY",
};

const listed: TuiModelList = {
  models: [next, missing, current],
  providers: [
    { provider: "zeta", state: "failing", label: "⚠ last request rejected (401)" },
    { provider: "google", state: "keyless", label: "no key needed" },
    { provider: "alpha", state: "missing", label: "no credential: set ALPHA_API_KEY" },
  ],
  problems: ["Models File was ignored"],
  scopedEntries: [],
  scopeFile: "settings.json",
};

it.each([72, 100])(
  "lays out the Model selector at %i columns and keeps the draft",
  async (columns) => {
    const terminal = createTestTerminal(columns, 24);
    const { handlers, calls } = recordingHandlers({
      "model.list": async () => ({ ok: true, ...listed }),
    });
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        queue: {
          items: [{ id: "next-1", text: "follow-up text hidden in selector", kind: "followUp" }],
        },
      },
      handlers,
    );
    await terminal.press("add a regression test", CTRL_L);
    await tui.flush();
    expect(calls).toEqual([{ id: "model.list", args: {} }]);
    expect(prompt(terminal)).toContain("add a regression test");
    expect(terminal.screen().at(-2)).toContain("↑0 ↓0");
    const available = viewport(terminal);
    expect(available[0]).toBe("Select a model · 2 available");
    expect(available).toContain("! Models File was ignored");
    expect(available.join("\n")).not.toContain("follow-up text hidden in selector");
    expect(available.join("\n")).toContain("alpha) · Tab shows them");
    expect(available.join("\n")).toContain("✓ gemini-test");
    expect(available.join("\n")).toContain("google/gemini-test · cost unknown");
    expect(available.join("\n")).toContain("default");
    expect(available.findIndex((row) => row.startsWith("google "))).toBeLessThan(
      available.findIndex((row) => row.startsWith("zeta ")),
    );
    const header = available.find((row) => row.startsWith("    MODEL"));
    expect(header).toContain("CONTEXT");
    expect(header?.includes("MAX OUT")).toBe(columns === 100);
    expect(header?.includes("THINKING")).toBe(columns === 100);
    await terminal.press("\t");
    await tui.flush();
    expect(viewport(terminal).join("\n")).toContain("✓ gemini-test");
    await terminal.press(KEYS.up, KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("no credential for alpha/missing: set ALPHA_API_KEY");
    expect(calls).toEqual([{ id: "model.list", args: {} }]);
    await terminal.press("ZETA flash");
    await tui.flush();
    const search = viewport(terminal).join("\n");
    expect(search.replace(/\n\s*/gu, " ")).toContain(
      "zeta/beta · $0.14 in / $0.28 out per Mtok · thinking low, medium, high",
    );
    expect(search).not.toContain("gemini-test");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(prompt(terminal)).toContain("add a regression test");
  },
);

it("shows loading, no matches, no Available Model and list errors", async () => {
  const terminal = createTestTerminal(100, 24);
  const loading = Promise.withResolvers<Awaited<TuiActions["model.list"]["reply"]>>();
  let count = 0;
  const { handlers } = recordingHandlers({
    "model.list": () =>
      count++ === 0
        ? loading.promise
        : Promise.resolve({
            ok: false,
            reason: { code: "failed", message: "snapshot unavailable" },
          }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(CTRL_L);
  await tui.flush();
  expect(viewport(terminal)).toContain("Loading models…");
  loading.resolve({ ok: true, ...listed, models: [missing] });
  await tui.flush();
  expect(viewport(terminal)).toContain("No available models.");
  await terminal.press("absent");
  await tui.flush();
  expect(viewport(terminal)).toContain('No models match "absent".');
  await terminal.press(KEYS.escape, CTRL_L);
  await tui.flush();
  expect(viewport(terminal)).toContain("Could not list models: snapshot unavailable");
  expect(viewport(terminal)).toContain("Esc closes; the current model is kept.");
});

it("clamps navigation, rechecks a failing model, and leaves the selector open after a refusal", async () => {
  const terminal = createTestTerminal(100, 24);
  const { handlers, calls } = recordingHandlers({
    "model.list": async () => ({ ok: true, ...listed }),
    "model.select": async () => ({
      ok: false,
      reason: { code: "blocked", message: "Provider is now blocked." },
    }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(CTRL_L, KEYS.enter);
  await tui.flush();
  expect(calls).toEqual([{ id: "model.list", args: {} }]);
  await terminal.press(CTRL_L, KEYS.down, KEYS.down, KEYS.left, KEYS.enter);
  await tui.flush();
  expect(calls.at(-1)).toEqual({ id: "model.select", args: { provider: "zeta", id: "beta" } });
  expect(hint(terminal)).toBe("Provider is now blocked.");
  expect(viewport(terminal)[0]).toContain("Select a model");
  await terminal.press(CTRL_C);
  await tui.flush();
  expect(hint(terminal)).toContain("again to quit");
});

it.each([72, 100])(
  "keeps the active model visible beside the next selection at %i columns",
  async (columns) => {
    const terminal = createTestTerminal(columns, 24);
    const run = {
      id: "run-1",
      modelTurn: 1,
      maxModelTurns: 4,
      selection: { model: SESSION.model, thinkingLevel: "medium" as const },
    };
    const tui = mountOn(terminal, { sessionView: [], run });
    await tui.flush();
    expect(terminal.screen().join("\n")).toMatch(/Now: +google\/gemini-test +Thinking medium/u);
    tui.update({
      sessionView: [],
      run,
      session: { ...SESSION, model: next, thinkingLevel: "low" },
    });
    await tui.flush();
    const screen = terminal.screen();
    expect(screen.at(-4)).toMatch(/Now: +google\/gemini-test +Thinking medium/u);
    expect(screen.at(-3)).toMatch(/Next: zeta\/beta +Thinking low/u);
    expect(screen.at(-4)?.indexOf("Thinking")).toBe(screen.at(-3)?.indexOf("Thinking"));
    expect(screen.at(-2)).toContain("↑0 ↓0");
    expect(topBorder(terminal).left).not.toContain("zeta/beta");
    tui.update({ sessionView: [], session: { ...SESSION, model: next, thinkingLevel: "low" } });
    await tui.flush();
    expect(terminal.screen().at(-3)).toMatch(/Selected: zeta\/beta +Thinking low/u);
  },
);

it("retains the reference, exact levels and missing credential text at 72 columns", async () => {
  const terminal = createTestTerminal(72, 24);
  const provider = "p".repeat(64);
  const { handlers } = recordingHandlers({
    "model.list": async () => ({
      ok: true,
      models: [
        {
          ...missing,
          provider,
          id: "long-model-id",
          thinkingLevels: ["off", "low", "medium", "high", "max"],
        },
      ],
      providers: [{ provider, state: "missing", label: "no credential: set LONG_API_KEY" }],
      problems: [],
      scopedEntries: [],
      scopeFile: "settings.json",
    }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(CTRL_L, "\t");
  await tui.flush();
  const rows = viewport(terminal);
  expect(rows.join("\n")).toContain("no credential: set LONG_API_KEY");
  expect(rows.join("")).toContain(`${provider}/long-model-id`);
  expect(rows.join(" ").replace(/\s+/gu, " ")).toContain("off, low, medium, high, max");
});

it("sorts missing providers, keeps column gutters, tags blocked rows, and dims search placeholder", async () => {
  const terminal = createTestTerminal(100, 24);
  const crowded: TuiSelectableModel = {
    ...next,
    provider: "openai",
    id: "gpt-5-super-long-model-identifier-name",
    name: "OpenAI Super Long Display Name Value",
    thinkingLevels: ["low", "high", "max"],
    isDefault: true,
    available: true,
    blocked: false,
    refusal: null,
  };
  const blocked: TuiSelectableModel = {
    ...missing,
    provider: "broken",
    id: "bad-model",
    name: "Blocked Model",
    available: false,
    blocked: true,
    refusal: "broken/bad-model is blocked (configuration): run coding-agent models --all",
  };
  const { handlers } = recordingHandlers({
    "model.list": async () => ({
      ok: true,
      models: [crowded, blocked, current],
      providers: [
        { provider: "zeta-missing", state: "missing", label: "no credential: set ZETA_KEY" },
        { provider: "alpha-missing", state: "missing", label: "no credential: set ALPHA_KEY" },
        { provider: "openai", state: "ready", label: "OPENAI_API_KEY" },
        { provider: "google", state: "keyless", label: "no key needed" },
        {
          provider: "broken",
          state: "ready",
          label: "blocked (configuration) · BROKEN_API_KEY",
        },
      ],
      problems: [],
      scopedEntries: [],
      scopeFile: "settings.json",
    }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(CTRL_L);
  await tui.flush();
  const rows = viewport(terminal);
  // Placeholder is shown directly after "Search " when the query is empty.
  expect(rows[1]).toBe("Search type to filter provider/id or name");
  // Missing providers are sorted ascending regardless of snapshot order.
  expect(rows.join("\n")).toContain(
    "2 providers need a credential (alpha-missing, zeta-missing) · Tab shows them",
  );
  // Full-width columns keep a two-space gutter and never collide with adjacent values or tags.
  const crowdedRow = rows.find((row) => row.includes("gpt-5-super-long"));
  expect(crowdedRow).toMatch(
    /… {2}OpenAI Super Long.*… {2}400k {5}128k {5}low,high,max {2}default/,
  );
  // All-models view shows blocked tag and exact local refusal on Enter.
  await terminal.press("\t", KEYS.up, KEYS.enter);
  await tui.flush();
  const allRows = viewport(terminal);
  expect(allRows.find((row) => row.includes("bad-model"))).toContain("blocked");
  expect(hint(terminal)).toBe(
    "broken/bad-model is blocked (configuration): run coding-agent models --all",
  );
});

it("ignores Ctrl+L outside Prompt and yields the overlay slot to Approvals", async () => {
  const terminal = createTestTerminal(100, 24);
  const { handlers, calls } = recordingHandlers({
    "model.list": async () => ({ ok: true, ...listed }),
  });
  const pendingApproval = {
    approvalId: "app-1",
    toolName: "bash",
    summary: "Run git status",
    details: { command: "git status" },
  };
  const tui = mountOn(
    terminal,
    {
      sessionView: [],
      pendingApproval,
    },
    handlers,
  );
  await tui.flush();
  // Ctrl+L does nothing while an Approval overlay is active.
  await terminal.press(CTRL_L);
  await tui.flush();
  expect(calls).toEqual([]);
  expect(viewport(terminal).join("\n")).not.toContain("Select a model");

  // Clear the Approval, open the Model selector, then verify a new Approval takes priority over it.
  tui.update({ sessionView: [] });
  await tui.flush();
  await terminal.press(CTRL_L);
  await tui.flush();
  expect(viewport(terminal)[0]).toBe("Select a model · 2 available");

  tui.update({ sessionView: [], pendingApproval });
  await tui.flush();
  expect(viewport(terminal).join("\n")).toContain("Run git status");
  expect(viewport(terminal).join("\n")).not.toContain("Select a model");

  // Once the Approval clears, the Model selector reappears with its state intact.
  tui.update({ sessionView: [] });
  await tui.flush();
  expect(viewport(terminal)[0]).toBe("Select a model · 2 available");
});

it.each([72, 100])(
  "separates a virtual route from pending choices at %i columns",
  async (columns) => {
    const terminal = createTestTerminal(columns, 24);
    const model = { provider: "router", id: "auto" };
    const session = {
      ...SESSION,
      model,
      virtual: true as const,
      thinkingLevel: "high" as const,
      thinkingLevels: ["off", "low", "medium", "high", "max"] as const,
    };
    const selection = { model: SESSION.model, thinkingLevel: "low" as const };
    const run = {
      id: "run",
      modelTurn: 1,
      maxModelTurns: 4,
      selection,
      virtualSelection: { model, thinkingLevel: "high" as const },
    };
    const tui = mountOn(terminal, { sessionView: [], session, run });
    await tui.flush();
    const now = /Now: +router\/auto → google\/gemini-test +Thinking low/u;
    expect(terminal.screen().at(-3)).toMatch(now);
    expect(terminal.screen().join("\n")).not.toContain("Next:");
    tui.update({ sessionView: [], session: { ...session, thinkingLevel: "max" }, run });
    await tui.flush();
    expect(terminal.screen().at(-4)).toMatch(now);
    expect(terminal.screen().at(-3)).toMatch(/Next: +router\/auto +Thinking max/u);
    tui.update({
      sessionView: [],
      session: {
        ...session,
        lastRun: selection,
        usage: { inputTokens: 20, outputTokens: 4, costUsd: 0.5 },
        subscriptionCost: "part sub",
      },
    });
    await tui.flush();
    expect(terminal.screen().at(-4)).toMatch(/Selected: +router\/auto +Thinking high/u);
    expect(terminal.screen().at(-3)).toMatch(
      /Last run: router\/auto → google\/gemini-test +Thinking low/u,
    );
    expect(terminal.screen().at(-2)).toContain("(part sub)");
    await terminal.press("\x14");
    await tui.flush();
    const screen = terminal.screen().join("\n");
    expect(screen).toContain("Router can override");
    expect(screen).toContain("physical model");
    for (const level of ["default", ...session.thinkingLevels]) expect(screen).toContain(level);
  },
);

it("marks virtual choices without inventing a credential or price", async () => {
  const terminal = createTestTerminal(72, 24);
  const router = {
    ...current,
    provider: "router",
    id: "team/auto:v1",
    name: "Choose",
    kind: "virtual" as const,
  };
  const { handlers } = recordingHandlers({
    "model.list": async () => ({
      ok: true,
      ...listed,
      models: [router],
      providers: [],
      problems: [],
    }),
  });
  const tui = mountOn(
    terminal,
    { sessionView: [], session: { ...SESSION, model: router, virtual: true } },
    handlers,
  );
  await terminal.press(CTRL_L);
  await tui.flush();
  const screen = terminal.screen().join("\n");
  expect(screen).toContain("router/team/auto:v1 · virtual");
  expect(screen).not.toMatch(/cost unknown|no key needed|needs a credential/u);
});

it("keeps both sides of a long route visible at 72 columns", async () => {
  const terminal = createTestTerminal(72, 24);
  const model = { provider: "r".repeat(54), id: "auto" };
  const session = { ...SESSION, model, virtual: true as const };
  const selection = { model: SESSION.model };
  const run = { id: "run", modelTurn: 1, maxModelTurns: 4, selection, virtualSelection: { model } };
  const tui = mountOn(terminal, { sessionView: [], session, run });
  await tui.flush();
  expect(terminal.screen().at(-3)).toMatch(/Now: +r+… → google\/gemini-test +default/u);
  tui.update({ sessionView: [], session: { ...session, lastRun: selection } });
  await tui.flush();
  expect(terminal.screen().at(-3)).toMatch(/Last run: +r+… → google\/gemini-test +default/u);
});
