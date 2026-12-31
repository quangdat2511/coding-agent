import { describe, expect, it } from "bun:test";
import type { ProviderDirectorySnapshot } from "../src/provider-directory.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  createScopedModels,
  nextScopedModel,
  resolveScopedModels,
  scopedModelsNotice,
  scopeSummaryOf,
} from "../src/scoped-models.ts";
import { createSessionController } from "../src/session-controller.ts";
import { projectSessionModelList } from "../src/session-model-list.ts";

const secret = "sk-test-credential-value";
const redact = (text: string) => text.replaceAll(secret, "[redacted]");

const model = (provider: string, id: string) => ({ provider, id, name: id });
const provider = (id: string, models: readonly string[], state = "ready", usable = true) => ({
  id,
  name: id,
  models: models.map((name) => model(id, name)),
  credentialStatus: { state },
  credentialLabel: state === "missing" ? "no credential: set BETA_KEY" : "KEY",
  configuration: { usable, blockingProblemIds: [] },
});

const snapshot = {
  revision: 1,
  providers: [
    provider("alpha", ["one", "two", "shared"]),
    provider("beta", ["lost", "shared"], "missing"),
    provider("gamma", ["held"], "ready", false),
    provider("delta", ["weak"], "failing"),
  ],
  virtualModels: [{ kind: "virtual", provider: "router", id: "auto", name: "auto" }],
  problems: [],
} as unknown as ProviderDirectorySnapshot;

const resolve = (...models: readonly string[]) =>
  resolveScopedModels(
    {
      scopedModels: models.map((model) => ({ model })),
      positions: models.map((_, index) => index + 1),
      snapshot,
    },
    redact,
  );

describe("resolving Scoped Models", () => {
  it("cycles through a Virtual Model like any other", () => {
    const entries = resolve("alpha/one", "router/auto");
    const auto = { provider: "router", id: "auto" };
    expect(entries[1]).toEqual({
      reference: "router/auto",
      position: 2,
      cycles: true,
      model: auto,
    });
    expect(nextScopedModel(entries, { provider: "alpha", id: "one" }, "next")).toEqual({
      ok: true,
      model: auto,
    });
  });

  it("keeps every entry in file order with its identity, participation and reason", () => {
    expect(
      resolve(
        "two",
        "alpha/one",
        "nope",
        "shared",
        "beta/lost",
        "gamma/held",
        "alpha/two",
        "delta/weak",
      ),
    ).toEqual([
      { reference: "two", position: 1, cycles: true, model: { provider: "alpha", id: "two" } },
      {
        reference: "alpha/one",
        position: 2,
        cycles: true,
        model: { provider: "alpha", id: "one" },
      },
      {
        reference: "nope",
        position: 3,
        cycles: false,
        reason: { code: "unknown", message: "not a known model" },
      },
      {
        reference: "shared",
        position: 4,
        cycles: false,
        reason: { code: "ambiguous", message: "names more than one model" },
      },
      {
        reference: "beta/lost",
        position: 5,
        cycles: false,
        model: { provider: "beta", id: "lost" },
        reason: { code: "missing", message: "no credential for beta/lost: set BETA_KEY" },
      },
      {
        reference: "gamma/held",
        position: 6,
        cycles: false,
        model: { provider: "gamma", id: "held" },
        reason: {
          code: "blocked",
          message: "gamma/held is blocked (configuration): run coding-agent models --all",
        },
      },
      {
        reference: "alpha/two",
        position: 7,
        cycles: false,
        model: { provider: "alpha", id: "two" },
        reason: { code: "duplicate", message: "repeats entry 1" },
      },
      {
        reference: "delta/weak",
        position: 8,
        cycles: true,
        model: { provider: "delta", id: "weak" },
      },
    ]);
  });

  it("keeps the first duplicate's level, and redacts a credential in the original text", () => {
    const entries = resolveScopedModels(
      {
        scopedModels: [
          { model: "one" },
          { model: "alpha/one", thinkingLevel: "high" },
          { model: `alpha/${secret}`, thinkingLevel: "low" },
        ],
        positions: [2, 4, 5],
        snapshot,
      },
      redact,
    );
    expect(entries.map(({ thinkingLevel }) => thinkingLevel)).toEqual([undefined, "high", "low"]);
    expect(entries.map(({ cycles }) => cycles)).toEqual([true, false, false]);
    expect(entries[1]).toMatchObject({ reason: { message: "repeats entry 2" } });
    expect(entries[2]?.reference).toBe("alpha/[redacted]");
  });
});

describe("the model that an entry names", () => {
  const withProviders = (...providers: readonly unknown[]) =>
    ({
      revision: 1,
      providers,
      virtualModels: [],
      problems: [],
    }) as unknown as ProviderDirectorySnapshot;
  const alpha = provider("alpha", ["shared"]);
  const beta = provider("beta", ["shared", "alpha/shared"]);
  const other = { provider: "beta", id: "shared" };

  function scoped(...texts: readonly string[]) {
    const source = {
      scopedModels: texts.map((model) => ({ model, thinkingLevel: "high" as const })),
      positions: texts.map((_, index) => index + 1),
      snapshot: withProviders(alpha),
    };
    return { source, models: createScopedModels(() => source, redact) };
  }

  it("stays while its Model Provider is gone, and is not kept from the middle of a Reload", () => {
    const { source, models } = scoped("shared", "late");
    models.beginReload();
    source.snapshot = withProviders(beta, provider("gone", ["late"]));
    expect(models.entries()).toMatchObject([
      { cycles: false, model: { provider: "alpha", id: "shared" }, reason: { code: "unknown" } },
      { cycles: true, model: { provider: "gone", id: "late" } },
    ]);
    expect(models.thinkingLevelOf({ ...other, name: "Shared" })).toBeUndefined();
    source.snapshot = withProviders(alpha, beta, provider("final", ["late"]));
    models.endReload();
    expect(models.entries()).toMatchObject([
      { cycles: true, model: { provider: "alpha", id: "shared" } },
      { cycles: true, model: { provider: "final", id: "late" } },
    ]);
    expect(models.thinkingLevelOf({ provider: "alpha", id: "shared", name: "Shared" })).toBe(
      "high",
    );
  });

  it.each([
    { name: "is registered", registered: [alpha] },
    { name: "is gone but still the Session's", registered: [] },
  ])("stays once the entry gave the level of a model that $name", ({ registered }) => {
    const { source, models } = scoped("shared");
    source.snapshot = withProviders(...registered);
    const kept = { provider: "alpha", id: "shared", name: "Shared" };
    expect(models.thinkingLevelOf(kept)).toBe("high");
    source.snapshot = withProviders(beta);
    expect(models.entries()).toMatchObject([
      { cycles: false, model: { provider: "alpha", id: "shared" }, reason: { code: "unknown" } },
    ]);
  });

  it("is chosen again once the person has removed the entry", () => {
    const { source, models } = scoped("shared");
    models.entries();
    source.scopedModels = [];
    models.entries();
    source.scopedModels = [{ model: "shared", thinkingLevel: "high" }];
    source.snapshot = withProviders(beta);
    expect(models.entries()).toMatchObject([{ cycles: true, model: other }]);
  });
});

describe("the next Scoped Model", () => {
  const two = { provider: "alpha", id: "two" };
  const one = { provider: "alpha", id: "one" };
  const weak = { provider: "delta", id: "weak" };
  const entries = resolve("two", "nope", "alpha/one", "beta/lost", "alpha/two", "delta/weak");

  it.each([
    ["next", two, one],
    ["next", one, weak],
    ["next", weak, two],
    ["previous", two, weak],
    ["previous", weak, one],
    ["next", { provider: "alpha", id: "shared" }, two],
    ["previous", { provider: "alpha", id: "shared" }, weak],
    // Known, listed and skipped: it is outside the cycle set.
    ["next", { provider: "beta", id: "lost" }, two],
  ] as const)("goes %s from %o to %o", (direction, current, model) => {
    expect(nextScopedModel(entries, current, direction)).toEqual({ ok: true, model });
  });

  it("enters the cycle set while no model is selected, also when it holds one model", () => {
    const single = resolve("one");
    expect(nextScopedModel(single, undefined, "next")).toEqual({ ok: true, model: one });
    expect(nextScopedModel(single, undefined, "previous")).toEqual({ ok: true, model: one });
  });

  it("refuses an empty cycle set, and one that holds only the current model", () => {
    expect(nextScopedModel([], one, "next")).toEqual({ ok: false, code: "no_scoped_models" });
    expect(nextScopedModel(resolve("nope", "beta/lost"), one, "previous")).toEqual({
      ok: false,
      code: "no_scoped_models",
    });
    expect(nextScopedModel(resolve("one", "alpha/one"), one, "next")).toEqual({
      ok: false,
      code: "no_other_scoped_model",
    });
    expect(nextScopedModel(resolve("one"), two, "previous")).toEqual({ ok: true, model: one });
  });
});

describe("the scope summary", () => {
  it("counts the usable and skipped entries and places the selection among the usable ones", () => {
    const entries = resolve("nope", "one", "beta/lost", "alpha/one", "two");
    const at = (id: string) => scopeSummaryOf(entries, { provider: "alpha", id });
    expect(at("one")).toEqual({ position: 1, usable: 2, skipped: 3 });
    expect(at("two")).toEqual({ position: 2, usable: 2, skipped: 3 });
    expect(at("shared")).toEqual({ position: null, usable: 2, skipped: 3 });
    // An entry names it, but the cycle skips that entry.
    expect(scopeSummaryOf(entries, { provider: "beta", id: "lost" })?.position).toBeNull();
    expect(scopeSummaryOf(entries, undefined)?.position).toBeNull();
    expect(scopeSummaryOf([], { provider: "alpha", id: "one" })).toBeUndefined();
  });
});

describe("Scoped Models in model.list and the Session state", () => {
  const listOf = (...models: readonly string[]) =>
    projectSessionModelList(snapshot, undefined, undefined, redact, {
      entries: resolve(...models),
      file: "settings.json",
    });

  it("lists every entry in file order and marks a model with its first entry's position", () => {
    const list = listOf("nope", "alpha/one", "beta/lost", "one", "router/auto");
    expect(list.scopeFile).toBe("settings.json");
    expect(list.scopedEntries.map(({ position, skipped }) => [position, skipped?.code])).toEqual([
      [1, "unknown"],
      [2, undefined],
      [3, "missing"],
      [4, "duplicate"],
      [5, undefined],
    ]);
    expect(list.scopedEntries[0]?.model).toBeNull();
    expect(list.scopedEntries[3]?.model).toEqual({ provider: "alpha", id: "one" });
    const scoped = list.models.flatMap(({ provider, id, scoped }) =>
      scoped === null ? [] : [[`${provider}/${id}`, scoped]],
    );
    expect(scoped).toEqual([
      ["alpha/one", 2],
      ["beta/lost", 3],
      ["router/auto", 5],
    ]);
  });

  it("prints no credential that was pasted into the list", () => {
    expect(JSON.stringify(listOf(secret, `alpha/${secret}`))).not.toContain(secret);
  });

  it("puts the scope summary in the Session state only while there are entries", () => {
    const stateWith = (...models: readonly string[]) =>
      createSessionController({
        session: { id: "session-1", systemPrompt: "prompt" },
        root: "/repo",
        limits: RUN_LIMITS_BY_PROFILE.default,
        models: {
          check: () => ({ ok: false, message: "unused" }),
          prepare: () => {
            throw new Error("no model is prepared");
          },
          scopedEntries: () => resolve(...models),
        },
      }).state().session;
    expect(stateWith("one", "nope")).toMatchObject({
      scope: { position: null, usable: 1, skipped: 1 },
    });
    expect(stateWith()).not.toHaveProperty("scope");
  });
});

describe("the Scoped Models notice", () => {
  const fileProblem = "Scoped models: ignored entry 2 in settings.json. Globs are unsupported.";

  it("names skipped entries by position and leaves out missing and blocked providers", () => {
    const entries = resolve("one", "nope", "shared", "beta/lost", "gamma/held", "alpha/one");
    const skipped =
      "entry 2 (not a known model), entry 3 (names more than one model), entry 6 (repeats entry 1) in settings.json.";
    expect(scopedModelsNotice([], entries, "settings.json")).toBe(
      `Scoped models: skipped ${skipped}`,
    );
    expect(scopedModelsNotice([fileProblem], entries, "settings.json")).toBe(
      `${fileProblem} Skipped ${skipped}`,
    );
  });

  it("is absent with nothing to report, and only the file problems with nothing skipped", () => {
    expect(scopedModelsNotice([], resolve("one", "beta/lost"), "settings.json")).toBeUndefined();
    expect(scopedModelsNotice([fileProblem], [], "settings.json")).toBe(fileProblem);
  });
});
