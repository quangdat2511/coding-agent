import { describe, expect, it } from "bun:test";
import type { SettingKeyDescriptor } from "../../src/settings/descriptors.ts";
import { SettingsManager, type SettingsWriteOutcome } from "../../src/settings/manager.ts";
import { InMemorySettingsStorage } from "../../src/settings/storage.ts";
import {
  accessDenied,
  expectNoSecret,
  HeldWriteStorage,
  RecordingStorage,
  refusalOf,
  SECRET,
  SlowReadStorage,
  SlowWriteStorage,
  TEST_SECTIONS,
  TRUSTING_GATE,
  UnreadableStorage,
  UnwritableStorage,
} from "./support.ts";

const sections = TEST_SECTIONS;

const anything: SettingKeyDescriptor = {
  key: "extra",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: "none",
  applies: "immediate",
  validate: (value) => ({ ok: true, value }),
  ui: "hidden",
};
const ANYTHING_GOES = [{ id: "extra", title: "Extra", keys: [anything] }];

const messagesOf = (manager: SettingsManager): string[] => {
  const errors = manager.drainErrors();
  expectNoSecret(errors);
  return errors.map((error) => error.message);
};

describe("SettingsManager Settings Trust Gate", () => {
  it("skips an existing Repository Settings File by default without reading it", async () => {
    const storage = new RecordingStorage(
      new InMemorySettingsStorage({ global: "{}", repo: `{ "theme": "${SECRET}" }` }),
    );
    const manager = await SettingsManager.fromStorage(storage, { sections });

    expect(manager.get("theme")).toBe("light");
    expect(storage.reads).toEqual(["global"]);
    expect(manager.drainErrors()).toEqual([
      {
        kind: "untrusted",
        scope: "repo",
        message:
          "Repository Settings File skipped (.coding-agent/settings.json): this repository is not trusted (run /trust or pass --trust-project).",
      },
    ]);
  });

  it("treats a gate that throws as a denial", async () => {
    const storage = new RecordingStorage(new InMemorySettingsStorage({ repo: '{"theme":"dark"}' }));
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: {
        evaluate: () => {
          throw new Error(SECRET);
        },
      },
    });

    expect(manager.get("theme")).toBe("light");
    expect(storage.reads).toEqual(["global"]);
    expect(messagesOf(manager)).toEqual([
      "Repository Settings File skipped (.coding-agent/settings.json): the Settings Trust Gate failed.",
    ]);
  });

  it("says nothing when there is no Repository Settings File to skip", async () => {
    const manager = await SettingsManager.inMemory({ sections, global: { theme: "dark" } });

    expect(manager.get("theme")).toBe("dark");
    expect(manager.drainErrors()).toEqual([]);
  });

  it("passes the gate the Repository Root and the file it decides on", async () => {
    const targets: unknown[] = [];
    await SettingsManager.fromStorage(
      new InMemorySettingsStorage({}, { repoRoot: "/work/repo", repo: "/work/repo/settings" }),
      {
        sections,
        trustGate: {
          evaluate: (target) => {
            targets.push(target);
            return { allowed: true };
          },
        },
      },
    );

    expect(targets).toEqual([{ repoRoot: "/work/repo", settingsPath: "/work/repo/settings" }]);
  });
});

describe("SettingsManager raw tiers", () => {
  it("returns a frozen deep copy of each tier, with unknown keys", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      global: { theme: "dark", plugins: [{ name: "a" }] },
      repo: { network: { timeout: 9, unknown: true } },
    });

    const global = manager.getGlobalRaw();
    expect(global).toEqual({ theme: "dark", plugins: [{ name: "a" }] });
    expect(manager.getRepoRaw()).toEqual({ network: { timeout: 9, unknown: true } });
    expect(() => {
      (global as { theme: string }).theme = "light";
    }).toThrow(TypeError);
    expect(manager.get("theme")).toBe("dark");
  });

  it("gives an empty Repository Settings File while it is untrusted", async () => {
    const manager = await SettingsManager.inMemory({ sections, repo: { theme: "dark" } });

    expect(manager.getRepoRaw()).toEqual({});
  });

  it("drops __proto__, constructor and prototype keys and pollutes no prototype", async () => {
    const storage = new InMemorySettingsStorage({
      global:
        '{"__proto__": {"polluted": true}, "notices": {"constructor": {"prototype": {"polluted": true}}, "tips": true}, "prototype": 1, "theme": "dark"}',
      repo: '{"__proto__": {"theme": "light"}, "network": {"__proto__": {"timeout": 1}}}',
    });
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: TRUSTING_GATE,
    });

    expect(manager.get("theme")).toBe("dark");
    expect(manager.get("network.timeout")).toBe(30);
    expect(manager.get("notices.tips")).toBe(true);
    expect(Object.keys(manager.getGlobalRaw())).toEqual(["notices", "theme"]);
    expect(Object.keys(manager.getGlobalRaw().notices as object)).toEqual(["tips"]);
    expect(Object.keys(manager.getRepoRaw())).toEqual(["network"]);
    expect(Object.keys(manager.getRepoRaw().network as object)).toEqual([]);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

describe("SettingsManager global-only shield", () => {
  it("never reads a global-only key from a trusted Repository Settings File", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      global: { spendMode: "on", budget: { limit: 5 } },
      repo: {
        spendMode: "off",
        budget: { enabled: false, limit: 7, unknown: 1 },
        network: { proxy: SECRET, timeout: 9 },
      },
    });

    expect(manager.inspect("spendMode")).toMatchObject({ value: "on", source: "global" });
    expect(manager.inspect("budget.enabled")).toMatchObject({ value: true, source: "default" });
    expect(manager.inspect("budget.limit")).toMatchObject({ value: 5, source: "global" });
    expect(manager.inspect("network.proxy")).toMatchObject({ value: undefined, source: "default" });
    expect(manager.inspect("network.timeout")).toMatchObject({ value: 9, source: "repo" });
    expect(messagesOf(manager)).toEqual([
      "Ignored spendMode in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored budget in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored network.proxy in .coding-agent/settings.json: it can only be set in the Global Settings File.",
    ]);
  });

  it("names a wholly global-only parent once whatever its value", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      repo: { budget: SECRET },
    });

    expect(manager.get("budget.enabled")).toBe(true);
    expect(manager.drainErrors()).toEqual([
      {
        kind: "global_only",
        scope: "repo",
        key: "budget",
        message:
          "Ignored budget in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      },
    ]);
  });
});

describe("SettingsManager invalid values", () => {
  it("falls back past an invalid repository value to the valid global value", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      global: { theme: "dark" },
      repo: { theme: SECRET },
    });

    expect(manager.inspect("theme")).toMatchObject({ value: "dark", source: "global" });
    expect(messagesOf(manager)).toEqual([
      "Ignored theme in .coding-agent/settings.json: it must be light or dark. Using the value in settings.json.",
    ]);
    expect(manager.drainErrors()).toEqual([]);
  });

  it("rejects an explicit JSON null in either file", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      global: { theme: null, budget: { limit: null } },
      repo: { notices: { tips: null } },
    });

    expect(manager.get("theme")).toBe("light");
    expect(manager.get("notices.tips")).toBe(false);
    expect(manager.get("budget.limit")).toBe(1_000_000);
    expect(messagesOf(manager)).toEqual([
      "Ignored theme in settings.json: it must be light or dark. Using light.",
      "Ignored notices.tips in .coding-agent/settings.json: it must be true or false. Using false.",
      "Ignored budget.limit in settings.json: it must be a whole number above zero. Using 1,000,000.",
    ]);
  });

  it("rejects null even for a key whose validator accepts anything", async () => {
    const manager = await SettingsManager.inMemory({
      sections: ANYTHING_GOES,
      global: { extra: null },
    });

    expect(manager.get("extra")).toBe("none");
    expect(messagesOf(manager)).toEqual(["Ignored extra in settings.json: it must not be null."]);
  });

  it("words one problem for each child of a parent that is not an object", async () => {
    const manager = await SettingsManager.inMemory({ sections, global: { budget: SECRET } });

    expect(manager.get("budget.enabled")).toBe(true);
    expect(manager.drainErrors()).toEqual([
      {
        kind: "value",
        scope: "global",
        key: "budget.enabled",
        message: "Ignored budget.enabled in settings.json: it must be true or false. Using true.",
        refusal: "invalid configuration: budget.enabled in settings.json must be true or false",
      },
      {
        kind: "value",
        scope: "global",
        key: "budget.limit",
        message:
          "Ignored budget.limit in settings.json: it must be a whole number above zero. Using 1,000,000.",
        refusal:
          "invalid configuration: budget.limit in settings.json must be a whole number above zero",
      },
    ]);
  });

  it("ignores an invalid variable, naming only the variable, and uses the file value", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      env: { TEST_THEME: SECRET, TEST_BUDGET: "  " },
      global: { theme: "dark", budget: { enabled: false } },
    });

    expect(manager.inspect("theme")).toMatchObject({ value: "dark", source: "global" });
    expect(manager.inspect("budget.enabled")).toMatchObject({ value: false, source: "global" });
    expect(manager.drainErrors()).toEqual([
      {
        kind: "env",
        variable: "TEST_THEME",
        message: "Ignored TEST_THEME: it must be light or dark.",
        refusal: "invalid configuration: TEST_THEME must be light or dark",
      },
    ]);
  });

  it("keeps the valid entries of an array and names only the positions it dropped", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      global: { favorites: ["openai/gpt-5", SECRET, 3, "anthropic/claude-opus"] },
    });

    expect(manager.get("favorites")).toEqual(["openai/gpt-5", "anthropic/claude-opus"]);
    expect(messagesOf(manager)).toEqual(["Favorites: ignored entries 2, 3 in settings.json."]);
  });
});

describe("SettingsManager Effective Settings", () => {
  it("reads a key from the Global Settings File and the default for a key it lacks", async () => {
    const manager = await SettingsManager.inMemory({ sections, global: { theme: "dark" } });

    expect(manager.get("theme")).toBe("dark");
    expect(manager.get("notices.tips")).toBe(false);
    expect(manager.get("budget.limit")).toBe(1_000_000);
  });

  it("layers a trusted Repository Settings File over the Global Settings File, key by key", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      global: { theme: "light", notices: { tips: true }, network: { timeout: 5 } },
      repo: { theme: "dark", network: { timeout: 9 } },
    });

    expect(manager.inspect("theme")).toEqual({
      key: "theme",
      value: "dark",
      source: "repo",
      envVar: "TEST_THEME",
      globalValue: "light",
      repoValue: "dark",
      defaultValue: "light",
    });
    expect(manager.inspect("notices.tips")).toMatchObject({ value: true, source: "global" });
    expect(manager.inspect("network.timeout")).toMatchObject({ value: 9, source: "repo" });
    expect(manager.inspect("budget.limit")).toMatchObject({ value: 1_000_000, source: "default" });
  });

  it("pins a key to a valid environment variable over both files", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      env: { TEST_THEME: " light " },
      global: { theme: "dark" },
      repo: { theme: "dark" },
    });

    expect(manager.inspect("theme")).toMatchObject({
      value: "light",
      source: "env",
      envVar: "TEST_THEME",
      envValue: "light",
    });
  });
});

describe("SettingsManager writes", () => {
  it("changes Effective Settings at once and writes the change to its file", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"theme":"light","unknown":{"keep":1}}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    const written = manager.set("theme", "dark", "global");

    expect(manager.get("theme")).toBe("dark");
    expect(await written).toEqual({ persisted: true });
    expect(storage.text("global")).toBe(
      '{\n  "theme": "dark",\n  "unknown": {\n    "keep": 1\n  }\n}\n',
    );
  });

  it("writes the value as it was when it was set, whatever the caller does to it later", async () => {
    const storage = new InMemorySettingsStorage({});
    const manager = await SettingsManager.fromStorage(storage, { sections: ANYTHING_GOES });
    const list = ["first"];

    const written = manager.set("extra", list, "global");
    list.push("second");
    await written;

    expect(manager.get("extra")).toEqual(["first"]);
    expect(JSON.parse(storage.text("global") ?? "")).toEqual({ extra: ["first"] });
  });

  it("refuses a write at once, naming no value", async () => {
    const manager = await SettingsManager.inMemory({ sections, repo: {} });

    expect(refusalOf(() => manager.set("nope", 1, "global"))).toEqual({
      code: "unknown_key",
      message: "nope is not a known setting",
    });
    expect(refusalOf(() => manager.set("theme", SECRET, "global"))).toEqual({
      code: "invalid_value",
      message: "theme must be light or dark",
    });
    expect(refusalOf(() => manager.set("theme", null, "global")).code).toBe("invalid_value");
    expect(refusalOf(() => manager.set("favorites", ["a/b", SECRET], "global")).code).toBe(
      "invalid_value",
    );
    expect(refusalOf(() => manager.set("budget.limit", 5, "repo"))).toEqual({
      code: "global_only",
      message: "budget.limit can only be set in the Global Settings File",
    });
    expect(refusalOf(() => manager.unset("spendMode", "repo")).code).toBe("global_only");
    expect(refusalOf(() => manager.set("theme", "dark", "repo"))).toEqual({
      code: "repo_untrusted",
      message: "the Repository Settings File is not trusted",
    });
    expect(manager.get("theme")).toBe("light");
  });

  it("writes a trusted Repository Settings File and leaves the Global Settings File alone", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"theme":"light"}' });
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: TRUSTING_GATE,
    });

    await manager.set("theme", "dark", "repo");

    expect(manager.inspect("theme")).toMatchObject({ value: "dark", source: "repo" });
    expect(storage.text("repo")).toBe('{\n  "theme": "dark"\n}\n');
    expect(storage.text("global")).toBe('{"theme":"light"}');
  });
});

describe("SettingsManager read-modify-write", () => {
  const writtenGlobal = (storage: InMemorySettingsStorage): unknown =>
    JSON.parse(storage.text("global") ?? "null");

  it("keeps unknown keys and another process's edits to keys it did not change", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"theme":"light","notices":{"tips":false,"other":1}}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    storage.setText(
      "global",
      '{"$schema":"x","theme":"dark","notices":{"tips":false,"other":2,"added":true},"budget":{"limit":7}}',
    );

    await manager.set("notices.tips", true, "global");

    expect(writtenGlobal(storage)).toEqual({
      $schema: "x",
      theme: "dark",
      notices: { tips: true, other: 2, added: true },
      budget: { limit: 7 },
    });
  });

  it("patches a leaf three objects deep, keeping the siblings at every level", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"appearance":{"font":"mono","colors":{"accent":"blue","muted":"grey"}}}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    await manager.set("appearance.colors.accent", "green", "global");

    expect(writtenGlobal(storage)).toEqual({
      appearance: { font: "mono", colors: { accent: "green", muted: "grey" } },
    });
  });

  it("replaces a parent that is not an object when it sets a key inside it", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"budget":5,"theme":"dark"}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    manager.drainErrors();

    await manager.set("budget.limit", 9, "global");

    expect(writtenGlobal(storage)).toEqual({ budget: { limit: 9 }, theme: "dark" });
    expect(manager.get("budget.limit")).toBe(9);
  });

  it("deletes an unset leaf and prunes the parents it leaves empty", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"appearance":{"colors":{"accent":"green"}},"notices":{"tips":true},"theme":"dark"}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    manager.unset("appearance.colors.accent", "global");
    await manager.unset("notices.tips", "global");

    expect(writtenGlobal(storage)).toEqual({ theme: "dark" });
    expect(manager.inspect("notices.tips")).toMatchObject({ value: false, source: "default" });
    expect(manager.getGlobalRaw()).toEqual({ theme: "dark" });
  });

  it("keeps a parent that still holds an unknown key, or that was already empty", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"network":{"timeout":5,"retries":2},"notices":{},"appearance":{"colors":{}}}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    manager.unset("network.timeout", "global");
    manager.unset("notices.tips", "global");
    await manager.unset("appearance.colors.accent", "global");

    expect(writtenGlobal(storage)).toEqual({
      network: { retries: 2 },
      notices: {},
      appearance: { colors: {} },
    });
  });

  it("keeps another process's later edits to keys it wrote before", async () => {
    const storage = new InMemorySettingsStorage({
      global: '{"theme":"dark","network":{"timeout":5}}',
    });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    await manager.set("theme", "light", "global");
    await manager.unset("network.timeout", "global");
    storage.setText("global", '{"theme":"dark","network":{"timeout":9}}');

    await manager.set("notices.tips", true, "global");

    expect(writtenGlobal(storage)).toEqual({
      theme: "dark",
      network: { timeout: 9 },
      notices: { tips: true },
    });
  });

  it("writes a change made while the file was being written in the next write", async () => {
    const storage = new HeldWriteStorage({ global: "{}" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    const first = manager.set("theme", "dark", "global");
    await storage.stored;

    const second = manager.set("notices.tips", true, "global");
    storage.release();

    expect(await Promise.all([first, second])).toEqual([{ persisted: true }, { persisted: true }]);
    expect(writtenGlobal(storage)).toEqual({ theme: "dark", notices: { tips: true } });
  });
});

describe("SettingsManager write queue", () => {
  it("writes one file at a time, and flush waits for every queued write", async () => {
    const files = new InMemorySettingsStorage({ global: "{}" });
    const storage = new SlowWriteStorage(files);
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: TRUSTING_GATE,
    });

    manager.set("theme", "dark", "global");
    manager.set("network.timeout", 5, "repo");
    manager.set("notices.tips", true, "global");
    await manager.flush();

    expect(storage.mostActive).toBe(1);
    expect(JSON.parse(files.text("global") ?? "")).toEqual({
      theme: "dark",
      notices: { tips: true },
    });
    expect(JSON.parse(files.text("repo") ?? "")).toEqual({ network: { timeout: 5 } });
  });

  it("resolves at once when nothing is queued", async () => {
    const manager = await SettingsManager.inMemory({ sections });

    await manager.flush();

    expect(manager.drainErrors()).toEqual([]);
  });
});

describe("SettingsManager subscribers", () => {
  it("hears each accepted change at once, past a subscriber that throws", async () => {
    const manager = await SettingsManager.inMemory({});
    const seen: unknown[] = [];
    manager.subscribe(() => {
      throw new Error("a subscriber failed");
    });
    const unsubscribe = manager.subscribe((effective) => seen.push(effective));

    const written = manager.set("steeringMode", "all", "global");

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(manager.getSettings());
    expect(manager.getSettings().steeringMode).toBe("all");
    expect(await written).toEqual({ persisted: true });
    unsubscribe();
    await manager.set("steeringMode", "one-at-a-time", "global");
    expect(seen).toHaveLength(1);
  });

  it("gives the Effective Settings of every known key as one frozen object", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      trustGate: TRUSTING_GATE,
      env: { TEST_BUDGET: "false" },
      global: { theme: "dark", favorites: ["openai/gpt-5"], unknown: 1 },
      repo: { network: { timeout: 9 } },
    });

    const effective = manager.getEffective();

    expect(effective).toEqual({
      theme: "dark",
      notices: { tips: false },
      appearance: { colors: { accent: "blue" } },
      spendMode: "off",
      budget: { enabled: false, limit: 1_000_000 },
      network: { timeout: 9 },
      favorites: ["openai/gpt-5"],
    });
    expect(Object.isFrozen(effective.favorites)).toBe(true);
    expect(manager.get("favorites")).toEqual(["openai/gpt-5"]);
  });
});

describe("SettingsManager load errors", () => {
  it("treats an unparsable Global Settings File as empty and never overwrites it", async () => {
    const broken = `{"theme": "${SECRET}",`;
    const storage = new InMemorySettingsStorage({ global: broken });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    expect(manager.get("theme")).toBe("light");
    expect(manager.drainErrors()).toEqual([
      {
        kind: "file",
        scope: "global",
        message: "Ignored settings.json: it is not valid JSON. Using the default values.",
        refusal: "invalid configuration: settings.json is not valid JSON",
      },
    ]);

    expect(await manager.set("theme", "dark", "global")).toEqual({ persisted: false });
    expect(manager.get("theme")).toBe("dark");
    expect(storage.text("global")).toBe(broken);
    expect(messagesOf(manager)).toEqual([
      "Changes to settings.json are not saved while it is not valid JSON.",
    ]);
  });

  it("records the warning once however many changes a broken file keeps out", async () => {
    const storage = new InMemorySettingsStorage({ global: "not json" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    manager.drainErrors();

    await manager.set("theme", "dark", "global");
    await manager.set("theme", "light", "global");
    const warning = "Changes to settings.json are not saved while it is not valid JSON.";
    expect(messagesOf(manager)).toEqual([warning]);

    await manager.unset("theme", "global");
    expect(messagesOf(manager)).toEqual([warning]);
  });

  it("strips a byte order mark before parsing", async () => {
    const storage = new InMemorySettingsStorage({ global: '\uFEFF{"theme":"dark"}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    expect(manager.get("theme")).toBe("dark");
    expect(manager.drainErrors()).toEqual([]);
  });

  it("keeps the Global Settings File when the trusted Repository Settings File is broken", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"theme":"dark"}', repo: "[1, 2]" });
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: TRUSTING_GATE,
    });

    expect(manager.get("theme")).toBe("dark");
    expect(manager.getRepoRaw()).toEqual({});
    expect(messagesOf(manager)).toEqual([
      "Ignored .coding-agent/settings.json: it is not a JSON object.",
    ]);
    expect(await manager.set("network.timeout", 5, "repo")).toEqual({ persisted: false });
    expect(storage.text("repo")).toBe("[1, 2]");
  });

  it("names an unreadable file by its errno code only", async () => {
    const storage = new UnreadableStorage(new InMemorySettingsStorage({ global: "{}" }));
    const manager = await SettingsManager.fromStorage(storage, { sections });

    expect(messagesOf(manager)).toEqual([
      "Ignored settings.json: it cannot be read (EACCES). Using the default values.",
    ]);
  });

  it("does not overwrite a file that broke after it was read", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"theme":"light"}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    storage.setText("global", `{"theme": "${SECRET}"`);

    expect(await manager.set("theme", "dark", "global")).toEqual({ persisted: false });
    expect(storage.text("global")).toBe(`{"theme": "${SECRET}"`);
    expect(messagesOf(manager)).toEqual([
      "Changes to settings.json are not saved while it is not valid JSON.",
    ]);
  });
});

describe("SettingsManager failed writes", () => {
  it("goes back to the saved value, and tells subscribers", async () => {
    const storage = new UnwritableStorage({ global: '{"followUpMode":"all"}' });
    const manager = await SettingsManager.fromStorage(storage, {});
    const modes: unknown[] = [];
    manager.subscribe((effective) => modes.push(effective.followUpMode));

    const written = manager.set("followUpMode", "one-at-a-time", "global");

    expect(await written).toEqual({ persisted: false });
    expect(manager.get("followUpMode")).toBe("all");
    expect(modes).toEqual(["one-at-a-time", "all"]);
    expect(messagesOf(manager)).toEqual([
      "Could not save settings.json: it cannot be written (EACCES).",
    ]);
  });

  it("keeps the failed change out of the next write", async () => {
    const storage = new UnwritableStorage({ global: "{}" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    await manager.set("theme", "dark", "global");
    storage.writable = true;

    expect(await manager.set("notices.tips", true, "global")).toEqual({ persisted: true });

    expect(JSON.parse(storage.text("global") ?? "")).toEqual({ notices: { tips: true } });
  });

  it("puts back every change of the write, with the keys around them", async () => {
    const saved = { theme: "dark", notices: { tips: true }, network: 5, unknown: { keep: 1 } };
    const storage = new UnwritableStorage({ global: JSON.stringify(saved) });
    const manager = await SettingsManager.fromStorage(storage, { sections });

    const written = [
      manager.unset("notices.tips", "global"),
      manager.set("network.timeout", 9, "global"),
      manager.set("theme", "light", "global"),
    ];

    expect(await Promise.all(written)).toEqual(written.map(() => ({ persisted: false })));
    expect(manager.getGlobalRaw()).toEqual(saved);
  });

  it("puts back a failed Repository Settings File change only", async () => {
    const storage = new UnwritableStorage({ repo: '{"network":{"timeout":5}}' });
    storage.writable = true;
    const manager = await SettingsManager.fromStorage(storage, {
      sections,
      trustGate: TRUSTING_GATE,
    });
    await manager.set("theme", "dark", "global");
    storage.writable = false;

    await manager.set("network.timeout", 9, "repo");

    expect(manager.get("network.timeout")).toBe(5);
    expect(manager.get("theme")).toBe("dark");
  });

  it("keeps a change made during the failed write, which has a write of its own", async () => {
    const storage = new UnwritableStorage({ global: "{}" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    const later: Promise<SettingsWriteOutcome>[] = [];
    storage.beforeFailure = () => {
      storage.writable = true;
      later.push(manager.set("notices.tips", true, "global"));
    };

    expect(await manager.set("theme", "dark", "global")).toEqual({ persisted: false });
    expect(manager.get("theme")).toBe("light");
    expect(manager.get("notices.tips")).toBe(true);

    expect(await Promise.all(later)).toEqual([{ persisted: true }]);
    expect(JSON.parse(storage.text("global") ?? "")).toEqual({ notices: { tips: true } });
  });

  it("goes back to a value that was saved while the failed change was made", async () => {
    class OneWriteStorage extends HeldWriteStorage {
      #writes = 0;

      override async update(...args: Parameters<HeldWriteStorage["update"]>): Promise<void> {
        this.#writes += 1;
        if (this.#writes > 1) throw accessDenied();
        await super.update(...args);
      }
    }
    const storage = new OneWriteStorage({ global: '{"network":{"timeout":10}}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    const first = manager.set("network.timeout", 20, "global");
    await storage.stored;

    const second = manager.set("network.timeout", 30, "global");
    storage.release();

    expect(await Promise.all([first, second])).toEqual([{ persisted: true }, { persisted: false }]);
    expect(manager.get("network.timeout")).toBe(20);
  });

  it("goes back to what the last reload read", async () => {
    const storage = new UnwritableStorage({ global: '{"network":{"timeout":10}}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    storage.setText("global", '{"network":{"timeout":20}}');
    await manager.reload();

    await manager.set("network.timeout", 30, "global");

    expect(manager.get("network.timeout")).toBe(20);
  });
});

describe("SettingsManager reload", () => {
  it("reads both files again and tells subscribers", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"followUpMode":"one-at-a-time"}' });
    const manager = await SettingsManager.fromStorage(storage, {});
    const modes: unknown[] = [];
    manager.subscribe((effective) => modes.push(effective.followUpMode));
    storage.setText("global", '{"followUpMode":"all"}');

    await manager.reload();

    expect(manager.get("followUpMode")).toBe("all");
    expect(modes).toEqual(["all"]);
  });

  it("writes every queued change before it reads", async () => {
    const files = new InMemorySettingsStorage({ global: "{}" });
    const manager = await SettingsManager.fromStorage(new SlowWriteStorage(files), { sections });

    manager.set("theme", "dark", "global");
    await manager.reload();

    expect(manager.get("theme")).toBe("dark");
    expect(JSON.parse(files.text("global") ?? "")).toEqual({ theme: "dark" });
  });

  it("keeps the last good values of a file that broke, and stops writing it", async () => {
    const storage = new InMemorySettingsStorage({ global: '{"theme":"dark"}' });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    storage.setText("global", `{"theme": "${SECRET}"`);

    await manager.reload();

    expect(manager.get("theme")).toBe("dark");
    expect(manager.drainErrors()).toEqual([
      {
        kind: "file",
        scope: "global",
        message:
          "Could not reload settings.json: it is not valid JSON. Keeping its last loaded values.",
        refusal: "invalid configuration: settings.json is not valid JSON",
      },
    ]);
    expect(await manager.set("notices.tips", true, "global")).toEqual({ persisted: false });
    expect(storage.text("global")).toBe(`{"theme": "${SECRET}"`);
  });

  it("lets a repaired file win over changes made while it was broken, then writes it again", async () => {
    const storage = new InMemorySettingsStorage({ global: "{broken" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    await manager.set("theme", "dark", "global");
    storage.setText("global", '{"notices":{"tips":true}}');

    await manager.reload();

    expect(manager.get("theme")).toBe("light");
    expect(manager.get("notices.tips")).toBe(true);
    expect(await manager.set("appearance.colors.accent", "green", "global")).toEqual({
      persisted: true,
    });
    expect(JSON.parse(storage.text("global") ?? "")).toEqual({
      notices: { tips: true },
      appearance: { colors: { accent: "green" } },
    });
  });

  it("forgets the keys it changed before, so another process's later edits to them stay", async () => {
    const storage = new InMemorySettingsStorage({ global: "{}" });
    const manager = await SettingsManager.fromStorage(storage, { sections });
    await manager.set("theme", "dark", "global");
    await manager.reload();
    storage.setText("global", '{"theme":"light"}');

    await manager.set("notices.tips", true, "global");

    expect(JSON.parse(storage.text("global") ?? "")).toEqual({
      theme: "light",
      notices: { tips: true },
    });
  });

  it("keeps a change made after reload was called", async () => {
    const files = new InMemorySettingsStorage({ global: '{"notices":{"tips":true}}' });
    const manager = await SettingsManager.fromStorage(new SlowReadStorage(files), { sections });

    const reloading = manager.reload();
    const written = manager.set("theme", "dark", "global");
    await reloading;

    expect(manager.get("theme")).toBe("dark");
    expect(await written).toEqual({ persisted: true });
    expect(JSON.parse(files.text("global") ?? "")).toEqual({
      notices: { tips: true },
      theme: "dark",
    });
  });

  it("reports again what is still wrong", async () => {
    const manager = await SettingsManager.inMemory({
      sections,
      global: { theme: SECRET },
      repo: { theme: "dark" },
    });
    const atStartup = messagesOf(manager);

    await manager.reload();

    expect(atStartup).toEqual([
      "Repository Settings File skipped (.coding-agent/settings.json): this repository is not trusted (run /trust or pass --trust-project).",
      "Ignored theme in settings.json: it must be light or dark. Using light.",
    ]);
    expect(messagesOf(manager)).toEqual(atStartup);
  });

  it("asks the Settings Trust Gate again", async () => {
    let allowed = false;
    const manager = await SettingsManager.inMemory({
      sections,
      repo: { theme: "dark" },
      trustGate: {
        evaluate: () =>
          allowed
            ? { allowed: true }
            : { allowed: false, code: "untrusted_repo_settings", reason: "untrusted" },
      },
    });
    manager.drainErrors();

    allowed = true;
    await manager.reload();
    expect(manager.inspect("theme")).toMatchObject({ value: "dark", source: "repo" });

    allowed = false;
    await manager.reload();
    expect(manager.inspect("theme")).toMatchObject({ value: "light", source: "default" });
    expect(manager.getRepoRaw()).toEqual({});
    expect(messagesOf(manager)).toEqual([
      "Repository Settings File skipped (.coding-agent/settings.json): this repository is not trusted (run /trust or pass --trust-project).",
    ]);
  });
});
