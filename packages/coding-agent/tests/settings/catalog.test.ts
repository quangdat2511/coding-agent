import { describe, expect, it } from "bun:test";
import { cacheWarmingSettingsOf } from "../../src/cache-warming-settings.ts";
import { compactionSettingsOf } from "../../src/compaction/settings.ts";
import { modelSettingsOf } from "../../src/model-settings.ts";
import { effectiveTransportRetryBound } from "../../src/retry-settings.ts";
import { effectiveSettingsOf, SETTINGS_CATALOG } from "../../src/settings/catalog.ts";
import { SettingsManager } from "../../src/settings/manager.ts";
import { keySegments, readPath } from "../../src/settings/objects.ts";
import type { SettingsFile } from "../../src/settings-file.ts";
import { expectNoSecret, SECRET } from "./support.ts";

const keysOf = () => SETTINGS_CATALOG.flatMap((section) => section.keys);

const descriptorOf = (key: string) => {
  const descriptor = keysOf().find((candidate) => candidate.key === key);
  if (descriptor === undefined) throw new Error(`${key} is not in the catalog`);
  return descriptor;
};

const loaded = (global: Record<string, unknown>, env: Record<string, string> = {}) =>
  SettingsManager.inMemory({ global, env });

const messagesOf = (manager: SettingsManager): string[] => {
  const errors = manager.drainErrors();
  expectNoSecret(errors);
  return errors.map((error) => error.message);
};

const fileOf = (values: Record<string, unknown>): SettingsFile => ({
  path: "settings.json",
  values,
  problems: [],
});

describe("Stage 4 settings catalog", () => {
  it("lists the five sections in /settings order", () => {
    expect(
      SETTINGS_CATALOG.map(({ id, title, parentObjectKey }) => ({ id, title, parentObjectKey })),
    ).toEqual([
      { id: "runtime-notices", title: "Runtime & Notices", parentObjectKey: undefined },
      { id: "prompt-queue", title: "Prompt Queue", parentObjectKey: undefined },
      { id: "compaction", title: "Compaction", parentObjectKey: "compaction" },
      { id: "transport-retry", title: "Transport Retry", parentObjectKey: "retry" },
      { id: "models", title: "Models", parentObjectKey: undefined },
    ]);
  });

  it("matches the 13-key schema of ADR 0016 §3.1", () => {
    const rows = keysOf().map((descriptor) => ({
      key: descriptor.key,
      defaultValue: descriptor.defaultValue,
      globalOnly: descriptor.globalOnly,
      headlessRelevant: descriptor.headlessRelevant,
      envVar: descriptor.envOverride?.variable,
      applies: descriptor.applies,
      kind: descriptor.ui === "hidden" ? "hidden" : descriptor.ui.kind,
    }));
    expect(rows).toEqual([
      {
        key: "cacheWarming",
        defaultValue: "idle",
        globalOnly: true,
        headlessRelevant: false,
        envVar: "CODING_AGENT_CACHE_WARMING",
        applies: "immediate",
        kind: "enum",
      },
      {
        key: "notices.cacheWarming",
        defaultValue: false,
        globalOnly: false,
        headlessRelevant: false,
        envVar: "CODING_AGENT_CACHE_WARMING_NOTICES",
        applies: "immediate",
        kind: "boolean",
      },
      {
        key: "steeringMode",
        defaultValue: "one-at-a-time",
        globalOnly: false,
        headlessRelevant: false,
        envVar: undefined,
        applies: "immediate",
        kind: "enum",
      },
      {
        key: "followUpMode",
        defaultValue: "one-at-a-time",
        globalOnly: false,
        headlessRelevant: false,
        envVar: undefined,
        applies: "immediate",
        kind: "enum",
      },
      {
        key: "compaction.enabled",
        defaultValue: true,
        globalOnly: true,
        headlessRelevant: true,
        envVar: "CODING_AGENT_COMPACTION",
        applies: "next_run",
        kind: "boolean",
      },
      {
        key: "compaction.contextWindow",
        defaultValue: 1_000_000,
        globalOnly: true,
        headlessRelevant: true,
        envVar: undefined,
        applies: "next_run",
        kind: "integer",
      },
      {
        key: "compaction.outputReserve",
        defaultValue: 16_384,
        globalOnly: true,
        headlessRelevant: true,
        envVar: undefined,
        applies: "next_run",
        kind: "integer",
      },
      {
        key: "compaction.keptMessagesBudget",
        defaultValue: 20_000,
        globalOnly: true,
        headlessRelevant: true,
        envVar: undefined,
        applies: "next_run",
        kind: "integer",
      },
      {
        key: "retry.enabled",
        defaultValue: true,
        globalOnly: true,
        headlessRelevant: true,
        envVar: undefined,
        applies: "next_run",
        kind: "boolean",
      },
      {
        key: "retry.maxRetries",
        defaultValue: 2,
        globalOnly: true,
        headlessRelevant: true,
        envVar: undefined,
        applies: "next_run",
        kind: "integer",
      },
      {
        key: "defaultModel",
        defaultValue: undefined,
        globalOnly: false,
        headlessRelevant: false,
        envVar: undefined,
        applies: "next_startup",
        kind: "model_reference",
      },
      {
        key: "defaultThinkingLevel",
        defaultValue: undefined,
        globalOnly: false,
        headlessRelevant: false,
        envVar: undefined,
        applies: "immediate",
        kind: "enum",
      },
      {
        key: "scopedModels",
        defaultValue: [],
        globalOnly: false,
        headlessRelevant: false,
        envVar: undefined,
        applies: "immediate",
        kind: "readonly",
      },
    ]);
  });

  it("gives the /settings view its choices, bounds and clearable keys", () => {
    const ui = (key: string) => {
      const { ui: metadata } = descriptorOf(key);
      if (metadata === "hidden") throw new Error(`${key} is hidden`);
      return metadata;
    };
    expect(ui("cacheWarming").options).toEqual(["off", "streaming", "idle"]);
    expect(ui("steeringMode").options).toEqual(["one-at-a-time", "all"]);
    expect(ui("followUpMode").options).toEqual(["one-at-a-time", "all"]);
    expect(ui("defaultThinkingLevel").options).toEqual(["off", "low", "medium", "high", "max"]);
    expect(ui("defaultThinkingLevel").clearable).toBe(true);
    expect(ui("defaultModel").clearable).toBe(true);
    for (const key of [
      "compaction.contextWindow",
      "compaction.outputReserve",
      "compaction.keptMessagesBudget",
    ]) {
      expect({ min: ui(key).min, max: ui(key).max }).toEqual({ min: 1, max: undefined });
    }
    expect({ min: ui("retry.maxRetries").min, max: ui("retry.maxRetries").max }).toEqual({
      min: 0,
      max: 10,
    });
    expect(ui("scopedModels").readOnlyReason).toContain("settings.json");
    for (const descriptor of keysOf()) {
      expect(descriptor.ui === "hidden" ? "" : descriptor.ui.label).not.toBe("");
    }
  });
});

describe("Stage 4 key validation", () => {
  const accepts: readonly [string, unknown][] = [
    ["cacheWarming", "off"],
    ["cacheWarming", "streaming"],
    ["cacheWarming", "idle"],
    ["notices.cacheWarming", true],
    ["notices.cacheWarming", false],
    ["steeringMode", "one-at-a-time"],
    ["steeringMode", "all"],
    ["followUpMode", "one-at-a-time"],
    ["followUpMode", "all"],
    ["compaction.enabled", true],
    ["compaction.enabled", false],
    ["compaction.contextWindow", 1],
    ["compaction.outputReserve", Number.MAX_SAFE_INTEGER],
    ["compaction.keptMessagesBudget", 5_000],
    ["retry.enabled", true],
    ["retry.enabled", false],
    ["retry.maxRetries", 0],
    ["retry.maxRetries", 10],
    ["defaultModel", "anthropic/claude-sonnet-4-5"],
    ["defaultModel", "provider/model:with:colons"],
    ["defaultThinkingLevel", "off"],
    ["defaultThinkingLevel", "low"],
    ["defaultThinkingLevel", "medium"],
    ["defaultThinkingLevel", "high"],
    ["defaultThinkingLevel", "max"],
    ["scopedModels", ["a/b", { model: "c/d", thinkingLevel: "low" }]],
  ];
  for (const [key, value] of accepts) {
    it(`accepts ${key} = ${JSON.stringify(value)}`, () => {
      expect(descriptorOf(key).validate(value).ok).toBe(true);
    });
  }

  const rejects: readonly [string, unknown][] = [
    ["cacheWarming", "on"],
    ["notices.cacheWarming", "true"],
    ["steeringMode", "one"],
    ["followUpMode", 1],
    ["compaction.enabled", 1],
    ["compaction.contextWindow", 0],
    ["compaction.contextWindow", -1],
    ["compaction.outputReserve", 1.5],
    ["compaction.keptMessagesBudget", Number.MAX_SAFE_INTEGER + 1],
    ["retry.enabled", "yes"],
    ["retry.maxRetries", -1],
    ["retry.maxRetries", 11],
    ["retry.maxRetries", 1.5],
    ["defaultModel", ""],
    ["defaultModel", " anthropic/x"],
    ["defaultModel", "anthropic/"],
    ["defaultModel", "anthropic/claude-*"],
    ["defaultModel", "anthropic/claude-{a,b}"],
    ["defaultModel", "anthropic/@(a|b)"],
    ["defaultModel", 42],
    ["defaultThinkingLevel", "xhigh"],
    ["scopedModels", "a/b"],
  ];
  for (const [key, value] of rejects) {
    it(`rejects ${key} = ${JSON.stringify(value)}`, () => {
      expect(descriptorOf(key).validate(value).ok).toBe(false);
    });
  }

  it("rejects JSON null for every key and names no value", async () => {
    for (const descriptor of keysOf()) {
      const segments = descriptor.key.split(".");
      const global =
        segments.length === 1
          ? { [descriptor.key]: null }
          : { [segments[0] as string]: { [segments[1] as string]: null } };
      const manager = await loaded(global);
      expect(manager.inspect(descriptor.key).source).toBe("default");
      const messages = messagesOf(manager);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toStartWith(`Ignored ${descriptor.key} in settings.json: it must`);
    }
  });

  it("never shows a value in a notice or a refusal", async () => {
    const manager = await loaded(
      {
        cacheWarming: SECRET,
        notices: { cacheWarming: SECRET },
        steeringMode: SECRET,
        followUpMode: SECRET,
        compaction: {
          enabled: SECRET,
          contextWindow: SECRET,
          outputReserve: SECRET,
          keptMessagesBudget: SECRET,
        },
        retry: { enabled: SECRET, maxRetries: SECRET },
        defaultModel: `${SECRET}*`,
        defaultThinkingLevel: SECRET,
        scopedModels: [`${SECRET}*`, { model: SECRET, extra: SECRET }],
      },
      {
        CODING_AGENT_CACHE_WARMING: SECRET,
        CODING_AGENT_CACHE_WARMING_NOTICES: SECRET,
        CODING_AGENT_COMPACTION: SECRET,
      },
    );
    const errors = manager.drainErrors();
    expect(errors).toHaveLength(16);
    expectNoSecret(errors);
    for (const error of errors) {
      expect(error.refusal ?? "").not.toContain(SECRET);
    }
    expect(manager.getHeadlessRefusal()).toBe(
      "invalid configuration: CODING_AGENT_COMPACTION must be true, 1, false or 0",
    );
    expect(JSON.stringify(manager.getSnapshot())).not.toContain(SECRET);
  });
});

describe("Stage 4 parity with the startup readers", () => {
  it("gives one problem for each compaction key when compaction is not an object", async () => {
    for (const compaction of [7, "on", [], null]) {
      const manager = await loaded({ compaction });
      const errors = manager.drainErrors();
      const old = compactionSettingsOf(fileOf({ compaction }), {}).problems;
      expect(errors.map(({ message, refusal }) => ({ notice: message, refusal }))).toEqual([
        ...old,
      ]);
      expect(errors.map((error) => error.key)).toEqual([
        "compaction.enabled",
        "compaction.contextWindow",
        "compaction.outputReserve",
        "compaction.keptMessagesBudget",
      ]);
    }
  });

  it("words each compaction problem as compactionSettingsOf does", async () => {
    const values = { compaction: { enabled: "no", contextWindow: 0, outputReserve: 1.5 } };
    const env = { CODING_AGENT_COMPACTION: "maybe" };
    const manager = await loaded(values, env);
    const old = compactionSettingsOf(fileOf(values), env).problems;
    expect(
      manager.drainErrors().map(({ message, refusal }) => ({ notice: message, refusal })),
    ).toEqual([...old]);
  });

  it("gives one problem for each retry key when retry is not an object", async () => {
    const manager = await loaded({ retry: true });
    expect(manager.drainErrors()).toEqual([
      {
        kind: "value",
        scope: "global",
        key: "retry.enabled",
        message: "Ignored retry.enabled in settings.json: it must be true or false. Using true.",
        refusal: "invalid configuration: retry.enabled in settings.json must be true or false",
      },
      {
        kind: "value",
        scope: "global",
        key: "retry.maxRetries",
        message:
          "Ignored retry.maxRetries in settings.json: it must be a whole number from 0 to 10. Using 2.",
        refusal:
          "invalid configuration: retry.maxRetries in settings.json must be a whole number from 0 to 10",
      },
    ]);
    expect(manager.getSettings().retry).toEqual({ enabled: true, maxRetries: 2 });
  });

  it("gives one problem for notices.cacheWarming when notices is not an object", async () => {
    for (const notices of [true, "on", [1], null]) {
      const manager = await loaded({ notices });
      const old = cacheWarmingSettingsOf(fileOf({ notices }), {}).startupNotices;
      expect(messagesOf(manager)).toEqual([...old]);
      expect(old).toHaveLength(1);
    }
  });

  it("words cache warming and model problems as the startup readers do", async () => {
    const values = {
      cacheWarming: "always",
      defaultThinkingLevel: "huge",
      scopedModels: ["a/b", "c/*", { model: "d/e", thinkingLevel: "xhigh" }],
    };
    const manager = await loaded(values, { CODING_AGENT_CACHE_WARMING: "sometimes" });
    const oldCache = cacheWarmingSettingsOf(fileOf(values), {
      CODING_AGENT_CACHE_WARMING: "sometimes",
    }).startupNotices;
    const oldModels = modelSettingsOf(fileOf(values)).startupNotices;
    expect(messagesOf(manager).sort()).toEqual([...oldCache, ...oldModels].sort());
  });
});

describe("Stage 4 model keys", () => {
  it("keeps the valid scopedModels entries in order and names the others by position", async () => {
    const manager = await loaded({
      scopedModels: ["a/b", 7, { model: "c/d", thinkingLevel: "high" }, "e/*", { model: "f/g" }],
    });
    expect(manager.getSettings().scopedModels).toEqual([
      { model: "a/b" },
      { model: "c/d", thinkingLevel: "high" },
      { model: "f/g" },
    ]);
    expect(messagesOf(manager)).toEqual([
      "Scoped models: ignored entries 2, 4 in settings.json. Use a Model Reference or an object " +
        "with model and optional thinkingLevel (off, low, medium, high or max). Globs are unsupported.",
    ]);
  });

  it("falls back to the global scopedModels when a trusted repository sets a non-array", async () => {
    const manager = await SettingsManager.inMemory({
      global: { scopedModels: ["a/b"] },
      repo: { scopedModels: { model: "c/d" } },
      trustGate: { evaluate: () => ({ allowed: true }) },
    });
    expect(manager.inspect("scopedModels").source).toBe("global");
    expect(manager.getSettings().scopedModels).toEqual([{ model: "a/b" }]);
    expect(messagesOf(manager)).toEqual([
      "Ignored scopedModels in .coding-agent/settings.json: it must be an array.",
    ]);
  });

  it("lets a trusted repository scopedModels array replace the global one", async () => {
    const manager = await SettingsManager.inMemory({
      global: { scopedModels: ["a/b", "c/d"] },
      repo: { scopedModels: ["e/f", "g/*"] },
      trustGate: { evaluate: () => ({ allowed: true }) },
    });
    expect(manager.getSettings().scopedModels).toEqual([{ model: "e/f" }]);
    expect(messagesOf(manager)).toEqual([
      "Scoped models: ignored entry 2 in .coding-agent/settings.json. Use a Model Reference or " +
        "an object with model and optional thinkingLevel (off, low, medium, high or max). Globs " +
        "are unsupported.",
    ]);
  });

  it("keeps an unresolved defaultModel verbatim and refuses a glob", async () => {
    const kept = await loaded({ defaultModel: "nobody/unknown-model:v2" });
    expect(kept.getSettings().defaultModel).toBe("nobody/unknown-model:v2");
    expect(kept.drainErrors()).toEqual([]);

    const globbed = await loaded({ defaultModel: "anthropic/claude-?" });
    expect(globbed.getSettings().defaultModel).toBeUndefined();
    expect(messagesOf(globbed)).toEqual([
      "Ignored defaultModel in settings.json: it must be a Model Reference without globs.",
    ]);
  });
});

describe("Stage 4 typed Effective Settings", () => {
  it("gives the defaults of every key", async () => {
    const manager = await loaded({});
    expect(manager.getSettings()).toEqual({
      cacheWarming: "idle",
      notices: { cacheWarming: false },
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      compaction: {
        enabled: true,
        contextWindow: 1_000_000,
        outputReserve: 16_384,
        keptMessagesBudget: 20_000,
      },
      retry: { enabled: true, maxRetries: 2 },
      defaultModel: undefined,
      defaultThinkingLevel: undefined,
      scopedModels: [],
    });
    expect(Object.isFrozen(manager.getSettings().compaction)).toBe(true);
  });

  it("follows each change, and keeps one object while nothing changes", async () => {
    const manager = await loaded({ retry: { maxRetries: 5 } });
    const before = manager.getSettings();
    expect(manager.getSettings()).toBe(before);
    expect(before.retry.maxRetries).toBe(5);
    await manager.set("retry.enabled", false, "global");
    expect(manager.getSettings().retry).toEqual({ enabled: false, maxRetries: 5 });
    expect(effectiveTransportRetryBound(manager.getSettings().retry)).toBe(0);
    expect(effectiveTransportRetryBound(before.retry)).toBe(5);
  });

  it("gives every catalog key, so a key added to the catalog cannot go missing", async () => {
    // One valid value for each key that is not its default. A key added to the catalog fails here
    // until it gets a value, and then fails again until `effectiveSettingsOf` reads it.
    const manager = await loaded({
      cacheWarming: "streaming",
      notices: { cacheWarming: true },
      steeringMode: "all",
      followUpMode: "all",
      compaction: {
        enabled: false,
        contextWindow: 50_000,
        outputReserve: 8_000,
        keptMessagesBudget: 4_000,
      },
      retry: { enabled: false, maxRetries: 7 },
      defaultModel: "a/b",
      defaultThinkingLevel: "high",
      scopedModels: ["c/d"],
    });
    const settings = manager.getSettings() as unknown as Readonly<Record<string, unknown>>;
    for (const { key } of keysOf()) {
      expect({ key, source: manager.inspect(key).source }).toEqual({ key, source: "global" });
      expect({ key, value: readPath(settings, keySegments(key)) }).toEqual({
        key,
        value: manager.get(key),
      });
    }
  });

  it("reads a tree built from other sections as the defaults", () => {
    expect(effectiveSettingsOf({ retry: { maxRetries: 99 }, steeringMode: "all" })).toMatchObject({
      retry: { enabled: true, maxRetries: 2 },
      steeringMode: "all",
    });
  });
});
