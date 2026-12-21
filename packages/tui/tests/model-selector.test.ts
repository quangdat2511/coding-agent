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
    expect(terminal.screen().join("\n")).toContain("Now: google/gemini-test · thinking medium");
    tui.update({
      sessionView: [],
      run,
      session: { ...SESSION, model: next, thinkingLevel: "low" },
    });
    await tui.flush();
    const screen = terminal.screen();
    expect(screen.at(-4)).toContain("Now: google/gemini-test · thinking medium");
    expect(screen.at(-3)).toContain("Next: zeta/beta · thinking low");
    expect(screen.at(-2)).toContain("↑0 ↓0");
    expect(topBorder(terminal).left).not.toContain("zeta/beta");
    tui.update({ sessionView: [], session: { ...SESSION, model: next, thinkingLevel: "low" } });
    await tui.flush();
    expect(terminal.screen().at(-3)).toContain("Selected: zeta/beta · thinking low");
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
