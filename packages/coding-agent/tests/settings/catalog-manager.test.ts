import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { SettingsManager } from "../../src/settings/manager.ts";
import { InMemorySettingsStorage } from "../../src/settings/storage.ts";
import { json, SECRET, TRUSTING_GATE, withSettingsLayout } from "./support.ts";

const TRUSTED = { trustGate: TRUSTING_GATE };

describe("Stage 4 precedence and provenance", () => {
  it("takes env, then trusted repo, then global, then the default", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { notices: { cacheWarming: false }, steeringMode: "all", followUpMode: "all" },
      repo: { notices: { cacheWarming: true }, steeringMode: "one-at-a-time" },
      env: { CODING_AGENT_CACHE_WARMING_NOTICES: " FALSE " },
    });
    expect(manager.inspect("notices.cacheWarming")).toMatchObject({
      source: "env",
      value: false,
      envVar: "CODING_AGENT_CACHE_WARMING_NOTICES",
      envValue: false,
      globalValue: false,
      repoValue: true,
    });
    expect(manager.inspect("steeringMode")).toMatchObject({
      source: "repo",
      value: "one-at-a-time",
    });
    expect(manager.inspect("followUpMode")).toMatchObject({ source: "global", value: "all" });
    expect(manager.inspect("defaultThinkingLevel")).toMatchObject({
      source: "default",
      value: undefined,
    });
  });

  it("ignores global-only keys in a trusted repository with one notice per parent", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { compaction: { contextWindow: 50_000 } },
      repo: {
        cacheWarming: "streaming",
        compaction: { contextWindow: 10 },
        retry: { maxRetries: 10 },
        notices: { cacheWarming: true },
      },
    });
    expect(manager.getSettings()).toMatchObject({
      cacheWarming: "idle",
      compaction: { contextWindow: 50_000 },
      retry: { maxRetries: 2 },
      notices: { cacheWarming: true },
    });
    expect(manager.drainErrors().map((error) => error.message)).toEqual([
      "Ignored cacheWarming in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored compaction in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored retry in .coding-agent/settings.json: it can only be set in the Global Settings File.",
    ]);
  });

  it("ignores defaultProjectTrust in a trusted repository with the global-only notice", async () => {
    // A repository must not trust itself (ADR 0020 §2, step 5).
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { defaultProjectTrust: "never" },
      repo: { defaultProjectTrust: "always" },
    });
    expect(manager.getSettings().defaultProjectTrust).toBe("never");
    expect(manager.inspect("defaultProjectTrust")).toMatchObject({
      source: "global",
      value: "never",
    });
    expect(manager.drainErrors().map((error) => error.message)).toEqual([
      "Ignored defaultProjectTrust in .coding-agent/settings.json: it can only be set in the Global Settings File.",
    ]);

    expect(() => manager.set("defaultProjectTrust", "always", "repo")).toThrow(
      "defaultProjectTrust can only be set in the Global Settings File",
    );
    expect(manager.getSettings().defaultProjectTrust).toBe("never");
  });

  it("persists a write while a valid env variable pins Effective Settings", async () => {
    const storage = new InMemorySettingsStorage({ global: "{}", repo: "{}" });
    const manager = await SettingsManager.fromStorage(storage, {
      ...TRUSTED,
      env: { CODING_AGENT_COMPACTION: "0", CODING_AGENT_CACHE_WARMING_NOTICES: "1" },
    });

    expect(await manager.set("compaction.enabled", true, "global")).toEqual({ persisted: true });
    expect(await manager.set("notices.cacheWarming", false, "global")).toEqual({
      persisted: true,
    });
    expect(await manager.set("notices.cacheWarming", false, "repo")).toEqual({ persisted: true });

    expect(JSON.parse(storage.text("global") ?? "")).toEqual({
      compaction: { enabled: true },
      notices: { cacheWarming: false },
    });
    expect(JSON.parse(storage.text("repo") ?? "")).toEqual({ notices: { cacheWarming: false } });
    expect(manager.inspect("compaction.enabled")).toMatchObject({
      source: "env",
      value: false,
      envVar: "CODING_AGENT_COMPACTION",
      envValue: false,
      globalValue: true,
    });
    expect(manager.inspect("notices.cacheWarming")).toMatchObject({
      source: "env",
      value: true,
      envVar: "CODING_AGENT_CACHE_WARMING_NOTICES",
      globalValue: false,
      repoValue: false,
    });
    expect(manager.getSettings().compaction.enabled).toBe(false);
    expect(manager.getSettings().notices.cacheWarming).toBe(true);
  });

  it("drops an invalid env variable to the file value and keeps its name", async () => {
    const manager = await SettingsManager.inMemory({
      global: { cacheWarming: "streaming" },
      env: { CODING_AGENT_CACHE_WARMING: "always" },
    });
    expect(manager.inspect("cacheWarming")).toMatchObject({
      source: "global",
      value: "streaming",
      envVar: "CODING_AGENT_CACHE_WARMING",
    });
    expect(manager.inspect("cacheWarming").envValue).toBeUndefined();
    expect(manager.drainErrors().map((error) => error.message)).toEqual([
      "Ignored CODING_AGENT_CACHE_WARMING: it must be off, streaming or idle.",
    ]);
  });
});

describe("Stage 4 SettingsSnapshot", () => {
  it("lists all keys with every tier, the env variable and the files", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: {
        retry: { maxRetries: 4 },
        scopedModels: ["a/b", { model: "c/d", thinkingLevel: "high" }],
        defaultModel: "a/b",
      },
      repo: { defaultModel: "c/d", followUpMode: "all" },
      env: { CODING_AGENT_COMPACTION: "false" },
    });
    const snapshot = manager.getSnapshot();
    expect(snapshot.globalFile).toEqual({ path: "settings.json" });
    expect(snapshot.repoFile).toEqual({
      path: ".coding-agent/settings.json",
      exists: true,
      trusted: true,
    });
    expect(snapshot.entries.map((entry) => [entry.section, entry.key])).toEqual([
      ["Runtime & Notices", "cacheWarming"],
      ["Runtime & Notices", "notices.cacheWarming"],
      ["Prompt Queue", "steeringMode"],
      ["Prompt Queue", "followUpMode"],
      ["Compaction", "compaction.enabled"],
      ["Compaction", "compaction.contextWindow"],
      ["Compaction", "compaction.thresholdPercent"],
      ["Compaction", "compaction.outputReserve"],
      ["Compaction", "compaction.keptMessagesBudget"],
      ["Compaction", "compaction.toolResultPruning"],
      ["Transport Retry", "retry.enabled"],
      ["Transport Retry", "retry.maxRetries"],
      ["Models", "defaultModel"],
      ["Models", "defaultThinkingLevel"],
      ["Models", "scopedModels"],
      ["Project Trust", "defaultProjectTrust"],
      ["Tools", "defaultTools"],
      ["Packages", "packages"],
      ["Telemetry", "enableInstallTelemetry"],
      ["Telemetry", "enableLocalTelemetryTrace"],
    ]);
    const entry = (key: string) => snapshot.entries.find((candidate) => candidate.key === key);
    expect(entry("compaction.enabled")).toMatchObject({
      effectiveValue: false,
      effectiveSource: "env",
      envVar: "CODING_AGENT_COMPACTION",
      envValue: false,
      globalValue: null,
      repoValue: null,
      defaultValue: true,
      globalOnly: true,
      applies: "next_run",
    });
    expect(entry("retry.maxRetries")).toMatchObject({
      kind: "integer",
      min: 0,
      max: 10,
      effectiveValue: 4,
      effectiveSource: "global",
      globalValue: 4,
      defaultValue: 2,
    });
    expect(entry("defaultModel")).toMatchObject({
      effectiveValue: "c/d",
      effectiveSource: "repo",
      globalValue: "a/b",
      repoValue: "c/d",
      defaultValue: null,
      clearable: true,
      applies: "next_startup",
    });
    expect(entry("scopedModels")).toMatchObject({
      kind: "readonly",
      effectiveValue: ["a/b", "c/d (thinking high)"],
      defaultValue: [],
    });
    expect(entry("scopedModels")?.readOnlyReason).toBeString();
    expect(entry("cacheWarming")?.envVar).toBe("CODING_AGENT_CACHE_WARMING");
    expect(entry("cacheWarming")).not.toHaveProperty("envValue");
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it("reports an untrusted repository and broken files without their text", async () => {
    const untrusted = await SettingsManager.fromStorage(
      new InMemorySettingsStorage({ global: `{ "x": "${SECRET}"`, repo: "{}" }),
      {},
    );
    expect(untrusted.getSnapshot().globalFile).toEqual({
      path: "settings.json",
      loadError: "settings.json is not valid JSON",
    });
    expect(untrusted.getSnapshot().repoFile).toEqual({
      path: ".coding-agent/settings.json",
      exists: true,
      trusted: false,
      trustReason:
        "Repository Settings File skipped: this repository is not trusted (run /trust or pass --trust-project)",
    });

    const brokenRepo = await SettingsManager.fromStorage(
      new InMemorySettingsStorage({ repo: "[1]" }),
      TRUSTED,
    );
    expect(brokenRepo.getSnapshot().repoFile).toEqual({
      path: ".coding-agent/settings.json",
      exists: true,
      trusted: true,
      loadError: ".coding-agent/settings.json is not a JSON object",
    });
  });

  it("marks the Repository Settings File as existing once a write creates it", async () => {
    const manager = await SettingsManager.fromStorage(new InMemorySettingsStorage(), TRUSTED);
    expect(manager.getSnapshot().repoFile.exists).toBe(false);
    await manager.set("steeringMode", "all", "repo");
    expect(manager.getSnapshot().repoFile.exists).toBe(true);
  });

  it("keeps the repository file state whole while a reload waits for the file status", async () => {
    // A test that never reaches the held call fails by its timeout instead of hanging.
    const asked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let statusCalls = 0;
    class HeldStatusStorage extends InMemorySettingsStorage {
      override async repoStatus() {
        statusCalls += 1;
        if (statusCalls > 1) {
          asked.resolve();
          await released.promise;
        }
        return await super.repoStatus();
      }
    }
    const manager = await SettingsManager.fromStorage(
      new HeldStatusStorage({ repo: "{}" }),
      TRUSTED,
    );
    const reload = manager.reload();
    await asked.promise;
    expect(manager.getSnapshot().repoFile).toMatchObject({ exists: true, trusted: true });
    released.resolve();
    await reload;
    expect(manager.getSnapshot().repoFile).toMatchObject({ exists: true, trusted: true });
  });

  it("shows a Repository Settings File that is the Global Settings File as missing", async () => {
    class SameFileStorage extends InMemorySettingsStorage {
      override async repoStatus() {
        return { exists: true, sameAsGlobal: true };
      }
    }
    const manager = await SettingsManager.fromStorage(
      new SameFileStorage({ global: "{}", repo: "{}" }),
      TRUSTED,
    );
    expect(manager.getSnapshot().repoFile).toEqual({
      path: ".coding-agent/settings.json",
      exists: false,
      trusted: false,
    });
  });
});

describe("Stage 4 headless refusal", () => {
  const refusalOf = async (global: string | undefined, env: Record<string, string> = {}) => {
    const manager = await SettingsManager.fromStorage(
      new InMemorySettingsStorage(global === undefined ? {} : { global }),
      { env },
    );
    return manager.getHeadlessRefusal();
  };

  it("refuses nothing for a missing file or valid values", async () => {
    expect(await refusalOf(undefined)).toBeUndefined();
    expect(
      await refusalOf(json({ compaction: { enabled: false }, retry: { maxRetries: 0 } })),
    ).toBeUndefined();
  });

  it("checks the Global Settings File before the compaction keys", async () => {
    expect(await refusalOf("{ not json", { CODING_AGENT_COMPACTION: "maybe" })).toBe(
      "invalid configuration: settings.json is not valid JSON",
    );
    expect(await refusalOf("[]")).toBe("invalid configuration: settings.json is not a JSON object");
  });

  it("checks the compaction keys and CODING_AGENT_COMPACTION before the retry keys", async () => {
    const bothBroken = json({ retry: { maxRetries: 11 }, compaction: { outputReserve: 0 } });
    expect(await refusalOf(bothBroken)).toBe(
      "invalid configuration: compaction.outputReserve in settings.json must be a whole number above zero",
    );
    expect(
      await refusalOf(json({ retry: { enabled: 1 } }), { CODING_AGENT_COMPACTION: "maybe" }),
    ).toBe("invalid configuration: CODING_AGENT_COMPACTION must be true, 1, false or 0");
    expect(await refusalOf(json({ retry: "on" }))).toBe(
      "invalid configuration: retry.enabled in settings.json must be true or false",
    );
    expect(await refusalOf(json({ retry: { maxRetries: 1.5 } }))).toBe(
      "invalid configuration: retry.maxRetries in settings.json must be a whole number from 0 to 10",
    );
  });

  it("ignores interactive-only keys, their env variables and unknown keys", async () => {
    const refusal = await refusalOf(
      json({
        cacheWarming: SECRET,
        notices: SECRET,
        steeringMode: SECRET,
        followUpMode: SECRET,
        defaultModel: "*",
        defaultThinkingLevel: SECRET,
        scopedModels: SECRET,
        defaultTools: SECRET,
        retry: { enabled: true, baseDelayMs: SECRET },
        somethingNew: SECRET,
      }),
      { CODING_AGENT_CACHE_WARMING: SECRET, CODING_AGENT_CACHE_WARMING_NOTICES: SECRET },
    );
    expect(refusal).toBeUndefined();
  });

  it("works on a read-only manager and never reads the Repository Settings File", async () => {
    await withSettingsLayout(async ({ home, globalFile, repoFolder, repoFile }) => {
      await mkdir(home, { recursive: true });
      await mkdir(repoFolder, { recursive: true });
      await writeFile(globalFile, json({ compaction: [], steeringMode: SECRET }));
      await writeFile(repoFile, "{ not json");
      const manager = await SettingsManager.createReadOnly({ home, env: {} });
      expect(manager.getHeadlessRefusal()).toBe(
        `invalid configuration: compaction.enabled in ${globalFile} must be true or false`,
      );
      expect(manager.drainErrors().map((error) => error.key)).toEqual([
        "compaction.enabled",
        "compaction.contextWindow",
        "compaction.thresholdPercent",
        "compaction.outputReserve",
        "compaction.keptMessagesBudget",
        "compaction.toolResultPruning",
      ]);
      expect(manager.getSnapshot().repoFile).toMatchObject({ exists: false, trusted: false });
    });
  });
});
