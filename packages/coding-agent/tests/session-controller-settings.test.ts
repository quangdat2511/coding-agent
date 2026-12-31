import { describe, expect, it } from "bun:test";
import { liveModelSettings } from "../src/model-settings.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ActionId,
  type ControllerActions,
  createSessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import { SettingsManager } from "../src/settings/manager.ts";
import {
  InMemorySettingsStorage,
  type InMemorySettingsTexts,
  type SettingsStorage,
} from "../src/settings/storage.ts";
import { createProjectSettingsTrustGate } from "../src/settings/trust.ts";
import { HeldWriteStorage, json, SECRET, UnwritableStorage } from "./settings/support.ts";
import { heldCompactions } from "./support/held-compactions.ts";

const GLOBAL_PATH = "/home/ana/.coding-agent/settings.json";
const REPO_PATH = "/repo/.coding-agent/settings.json";

const storageOf = (texts: InMemorySettingsTexts = {}) =>
  new InMemorySettingsStorage(texts, { global: GLOBAL_PATH, repoRoot: "/repo", repo: REPO_PATH });

type SetupOptions = Partial<SessionControllerOptions> & {
  readonly storage?: SettingsStorage;
  readonly trusted?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly live?: (manager: SettingsManager) => Partial<SessionControllerOptions>;
};

async function setup({ storage, trusted = true, env = {}, live, ...options }: SetupOptions = {}) {
  const manager = await SettingsManager.fromStorage(storage ?? storageOf(), {
    env,
    trustGate: createProjectSettingsTrustGate({ isTrusted: () => trusted }),
  });
  manager.drainErrors();
  const controller = createSessionController({
    session: { id: "11111111-1111-4111-8111-111111111111", systemPrompt: "sys" },
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: () => {
      throw new Error("this test opens no Agent Run");
    },
    settings: manager,
    ...options,
    ...live?.(manager),
  });
  manager.subscribe(controller.settingsChanged);
  return { controller, manager };
}

async function replyOf<K extends ActionId>(
  controller: ReturnType<typeof createSessionController>,
  id: K,
  args: ControllerActions[K]["args"],
): Promise<Awaited<ControllerActions[K]["reply"]>> {
  const reply = await controller.act(id, args);
  expect(JSON.parse(JSON.stringify(reply))).toEqual(reply);
  expect(JSON.stringify(reply)).not.toContain(SECRET);
  return reply;
}

describe("settings.get", () => {
  it("returns the files, and every setting with its value in each tier", async () => {
    const { controller } = await setup({
      storage: storageOf({
        global: json({ steeringMode: "all", defaultTools: ["read"] }),
        repo: json({ steeringMode: "one-at-a-time", defaultTools: ["+powershell"] }),
      }),
    });

    const reply = await replyOf(controller, "settings.get", {});

    if (!reply.ok) throw new Error(reply.reason.code);
    expect(Object.keys(reply)).toEqual(["ok", "snapshot"]);
    expect(reply.snapshot.globalFile).toEqual({ path: GLOBAL_PATH });
    expect(reply.snapshot.repoFile).toEqual({ path: REPO_PATH, exists: true, trusted: true });
    expect(reply.snapshot.entries).toHaveLength(20);
    expect(reply.snapshot.entries.slice(-2)).toMatchObject([
      { key: "enableInstallTelemetry", defaultValue: true, globalOnly: true },
      { key: "enableLocalTelemetryTrace", defaultValue: false, globalOnly: true },
    ]);
    expect(reply.snapshot.entries.find(({ key }) => key === "steeringMode")).toMatchObject({
      effectiveValue: "one-at-a-time",
      effectiveSource: "repo",
      globalValue: "all",
      repoValue: "one-at-a-time",
      defaultValue: "one-at-a-time",
    });
    expect(reply.snapshot.entries.find(({ key }) => key === "defaultTools")).toMatchObject({
      kind: "readonly",
      effectiveValue: ["read", "powershell"],
      effectiveSource: "repo",
      globalValue: ["read"],
      repoValue: ["+powershell"],
      showListValues: true,
    });
  });

  it("names a broken file without its text", async () => {
    const { controller } = await setup({ storage: storageOf({ global: `{"a": "${SECRET}"` }) });

    expect(await replyOf(controller, "settings.get", {})).toMatchObject({
      ok: true,
      snapshot: { globalFile: { loadError: "settings.json is not valid JSON" } },
    });
  });

  it("replaces a credential in what it returns", async () => {
    const storage = new InMemorySettingsStorage({}, { global: "/home/key-123/settings.json" });
    const { controller } = await setup({
      storage,
      redact: (text) => text.replaceAll("key-123", "[redacted]"),
    });

    expect(await replyOf(controller, "settings.get", {})).toMatchObject({
      snapshot: { globalFile: { path: "/home/[redacted]/settings.json" } },
    });
  });
});

describe("settings.update", () => {
  const shownEntry = (
    reply: Awaited<ControllerActions["settings.update"]["reply"]>,
    shownKey: string,
  ) => (reply.ok ? reply.snapshot.entries.find(({ key }) => key === shownKey) : undefined);

  it("writes the Global Settings File and returns the new snapshot", async () => {
    const storage = storageOf({ global: json({ $schema: "kept" }) });
    const { controller } = await setup({ storage });

    const reply = await replyOf(controller, "settings.update", {
      key: "compaction.contextWindow",
      scope: "global",
      value: 64_000,
    });

    if (!reply.ok) throw new Error(reply.reason.code);
    expect(Object.keys(reply)).toEqual(["ok", "snapshot", "persisted"]);
    expect(reply.persisted).toBe(true);
    expect(shownEntry(reply, "compaction.contextWindow")).toMatchObject({
      effectiveValue: 64_000,
      effectiveSource: "global",
      globalValue: 64_000,
    });
    expect(storage.text("global")).toBe(
      json({ $schema: "kept", compaction: { contextWindow: 64_000 } }),
    );
  });

  it("writes a trusted Repository Settings File and leaves the other file alone", async () => {
    const storage = storageOf({ global: json({ followUpMode: "one-at-a-time" }) });
    const { controller } = await setup({ storage });

    const reply = await replyOf(controller, "settings.update", {
      key: "followUpMode",
      scope: "repo",
      value: "all",
    });

    expect(reply).toMatchObject({
      ok: true,
      persisted: true,
      snapshot: { repoFile: { exists: true } },
    });
    expect(reply).not.toHaveProperty("notice");
    expect(shownEntry(reply, "followUpMode")).toMatchObject({
      effectiveValue: "all",
      effectiveSource: "repo",
      globalValue: "one-at-a-time",
    });
    expect(storage.text("repo")).toBe(json({ followUpMode: "all" }));
    expect(storage.text("global")).toBe(json({ followUpMode: "one-at-a-time" }));
  });

  it("unsets the key in its file when the value is null", async () => {
    const storage = storageOf({
      global: json({ steeringMode: "all" }),
      repo: json({ steeringMode: "one-at-a-time", notices: { cacheWarming: true } }),
    });
    const { controller } = await setup({ storage });

    const reply = await replyOf(controller, "settings.update", {
      key: "steeringMode",
      scope: "repo",
      value: null,
    });

    expect(reply).toMatchObject({ ok: true, persisted: true });
    expect(reply).not.toHaveProperty("notice");
    expect(shownEntry(reply, "steeringMode")).toMatchObject({
      effectiveValue: "all",
      effectiveSource: "global",
      repoValue: null,
    });
    expect(storage.text("repo")).toBe(json({ notices: { cacheWarming: true } }));
  });

  it("replies only once the file is written", async () => {
    const storage = new HeldWriteStorage();
    const { controller } = await setup({ storage });
    let replied = false;

    const update = controller
      .act("settings.update", { key: "steeringMode", scope: "global", value: "all" })
      .finally(() => {
        replied = true;
      });
    await storage.stored;
    await Bun.sleep(0);
    expect(replied).toBe(false);

    storage.release();
    expect(await update).toMatchObject({ ok: true, persisted: true });
  });

  it.each([
    ["unknown_key", { key: "noSuchSetting", scope: "global", value: true }, true],
    ["read_only", { key: "scopedModels", scope: "global", value: SECRET }, true],
    ["read_only", { key: "scopedModels", scope: "global", value: null }, true],
    ["read_only", { key: "defaultTools", scope: "repo", value: null }, true],
    ["global_only", { key: "cacheWarming", scope: "repo", value: "off" }, true],
    ["global_only", { key: "retry.maxRetries", scope: "repo", value: null }, true],
    ["repo_untrusted", { key: "steeringMode", scope: "repo", value: "all" }, false],
    ["repo_untrusted", { key: "steeringMode", scope: "repo", value: null }, false],
    ["invalid_value", { key: "cacheWarming", scope: "global", value: SECRET }, true],
    ["invalid_value", { key: "retry.maxRetries", scope: "global", value: 1.5 }, true],
    ["invalid_value", { key: "defaultModel", scope: "repo", value: `${SECRET}/*` }, true],
  ] as const)("refuses with %s and changes nothing: %j", async (code, update, trusted) => {
    const texts = { global: json({ steeringMode: "all" }), repo: json({}) };
    const storage = storageOf(texts);
    const { controller, manager } = await setup({ storage, trusted });
    const before = manager.getSnapshot();

    expect(await replyOf(controller, "settings.update", update)).toEqual({
      ok: false,
      reason: { code },
      message: expect.any(String),
    });

    expect(manager.getSnapshot()).toEqual(before);
    expect(storage.text("global")).toBe(texts.global);
    expect(storage.text("repo")).toBe(texts.repo);
  });

  it("refuses a repository tier that is the Global Settings File with repo_untrusted", async () => {
    class SameFileStorage extends InMemorySettingsStorage {
      override async repoStatus() {
        return { exists: true, sameAsGlobal: true };
      }
    }
    const { controller } = await setup({ storage: new SameFileStorage() });

    expect(
      await replyOf(controller, "settings.update", {
        key: "steeringMode",
        scope: "repo",
        value: "all",
      }),
    ).toEqual({ ok: false, reason: { code: "repo_untrusted" }, message: expect.any(String) });
  });

  it("refuses with write_failed, and undoes the change, when the file cannot be written", async () => {
    const storage = new UnwritableStorage();
    const { controller, manager } = await setup({ storage });

    expect(
      await replyOf(controller, "settings.update", {
        key: "steeringMode",
        scope: "global",
        value: "all",
      }),
    ).toEqual({ ok: false, reason: { code: "write_failed" }, message: expect.any(String) });
    expect(manager.getSettings().steeringMode).toBe("one-at-a-time");

    storage.writable = true;
    const reply = await replyOf(controller, "settings.update", {
      key: "followUpMode",
      scope: "global",
      value: "all",
    });

    expect(shownEntry(reply, "steeringMode")).toMatchObject({
      effectiveValue: "one-at-a-time",
      effectiveSource: "default",
    });
    expect(storage.text("global")).toBe(json({ followUpMode: "all" }));
  });

  it.each([
    ["global", "Not saved: settings.json is not valid JSON, so the file was not changed."],
    [
      "repo",
      "Not saved: .coding-agent/settings.json is not valid JSON, so the file was not changed.",
    ],
  ] as const)("applies a change but keeps out of a broken %s file", async (scope, notice) => {
    const broken = `{"steeringMode": "${SECRET}"`;
    const storage = storageOf({ [scope]: broken });
    const { controller, manager } = await setup({ storage });

    const reply = await replyOf(controller, "settings.update", {
      key: "steeringMode",
      scope,
      value: "all",
    });

    expect(reply).toMatchObject({ ok: true, persisted: false, notice });
    expect(shownEntry(reply, "steeringMode")).toMatchObject({
      effectiveValue: "all",
      effectiveSource: scope,
    });
    expect(manager.getSettings().steeringMode).toBe("all");
    expect(storage.text(scope)).toBe(broken);
  });

  it("gives the same notice when the file broke after it was read", async () => {
    const storage = storageOf({ global: "{}" });
    const { controller } = await setup({ storage });
    storage.setText("global", `{"theme": "${SECRET}"`);

    expect(
      await replyOf(controller, "settings.update", {
        key: "steeringMode",
        scope: "global",
        value: "all",
      }),
    ).toMatchObject({
      ok: true,
      persisted: false,
      notice: "Not saved: settings.json is not valid JSON, so the file was not changed.",
      snapshot: { globalFile: { loadError: "settings.json is not valid JSON" } },
    });
  });

  it.each([
    ["global", true],
    ["repo", true],
    ["global", null],
  ] as const)("says that a variable still pins a %s change to %p", async (scope, value) => {
    const storage = storageOf({ global: json({ notices: { cacheWarming: false } }) });
    const { controller } = await setup({
      storage,
      env: { CODING_AGENT_CACHE_WARMING_NOTICES: "false" },
    });

    const reply = await replyOf(controller, "settings.update", {
      key: "notices.cacheWarming",
      scope,
      value,
    });

    expect(reply).toMatchObject({
      ok: true,
      persisted: true,
      notice: "Saved; CODING_AGENT_CACHE_WARMING_NOTICES still pins it until unset.",
    });
    expect(shownEntry(reply, "notices.cacheWarming")).toMatchObject({
      effectiveValue: false,
      effectiveSource: "env",
      [`${scope}Value`]: value,
    });
  });

  it("says that the Repository Settings File still overrides a global change", async () => {
    const storage = storageOf({ repo: json({ steeringMode: "one-at-a-time" }) });
    const { controller } = await setup({ storage });

    const reply = await replyOf(controller, "settings.update", {
      key: "steeringMode",
      scope: "global",
      value: "all",
    });

    expect(reply).toMatchObject({
      ok: true,
      persisted: true,
      notice: "Saved; .coding-agent/settings.json still overrides it until unset there.",
    });
    expect(storage.text("global")).toBe(json({ steeringMode: "all" }));
  });
});

describe("what settings.update changes at once", () => {
  it("refreshes the Context Window fallback and the compaction switch in the state", async () => {
    const { controller } = await setup({
      live: (manager) => ({
        systemPromptAndToolsTokens: () => 0,
        contextWindow: () => manager.getSettings().compaction.contextWindow,
        getAutoCompactEnabled: () => manager.getSettings().compaction.enabled,
      }),
      session: {
        id: "11111111-1111-4111-8111-111111111111",
        systemPrompt: "sys",
        log: [
          {
            runId: "run-1",
            sequence: 1,
            occurredAt: "2026-12-19T00:00:00.000Z",
            type: "model_turn_completed",
            data: {
              modelTurnId: "turn-1",
              outcome: "completed",
              usage: { inputTokens: 300, outputTokens: 20 },
            },
          },
        ],
      },
    });
    expect(controller.state().session).toMatchObject({
      context: { window: 1_000_000 },
      autoCompactEnabled: true,
    });

    for (const [key, value] of [
      ["compaction.contextWindow", 64_000],
      ["compaction.enabled", false],
    ] as const) {
      await replyOf(controller, "settings.update", { key, scope: "global", value });
    }

    expect(controller.state().session).toMatchObject({
      context: { window: 64_000 },
      autoCompactEnabled: false,
    });
  });

  it("is in effect before the file is written", async () => {
    const storage = new HeldWriteStorage();
    const { controller, manager } = await setup({ storage });

    const update = controller.act("settings.update", {
      key: "followUpMode",
      scope: "global",
      value: "all",
    });
    expect(manager.getSettings().followUpMode).toBe("all");

    storage.release();
    expect(await update).toMatchObject({ ok: true });
  });

  it("shows in the model settings of the Session Controller", async () => {
    const { controller } = await setup({
      storage: storageOf({ global: json({ scopedModels: ["openai/gpt-5"] }) }),
      live: (manager) => ({ modelSettings: liveModelSettings(() => manager.getSettings()) }),
    });
    expect(controller.modelSettings?.scopedModels).toEqual([{ model: "openai/gpt-5" }]);
    expect(controller.modelSettings?.defaultThinkingLevel).toBeUndefined();

    await replyOf(controller, "settings.update", {
      key: "defaultThinkingLevel",
      scope: "global",
      value: "high",
    });

    expect(controller.modelSettings?.defaultThinkingLevel).toBe("high");
  });
});

describe("the settings Actions while the Session Controller cannot take them", () => {
  const update = { key: "steeringMode", scope: "global", value: "all" } as const;

  it("refuses both with compacting during a Manual Compaction", async () => {
    const held = heldCompactions();
    const storage = storageOf();
    const { controller } = await setup({ storage, compact: held.compact });
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });

    const refusal = {
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    } as const;
    expect(await replyOf(controller, "settings.get", {})).toEqual(refusal);
    expect(await replyOf(controller, "settings.update", update)).toEqual(refusal);
    expect(storage.text("global")).toBeUndefined();

    held.end();
    await controller.idle();
    expect(await replyOf(controller, "settings.get", {})).toMatchObject({ ok: true });
  });

  it("refuses both with reloading during an Extension Reload", async () => {
    const gate = Promise.withResolvers<void>();
    const storage = storageOf();
    const { controller } = await setup({
      storage,
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        reload: async () => {
          await gate.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: "sys" };
        },
      },
    });
    const reloaded = controller.act("extensions.reload", {});

    const refusal = {
      ok: false,
      reason: { code: "reloading" },
      message: expect.any(String),
    } as const;
    expect(await replyOf(controller, "settings.get", {})).toEqual(refusal);
    expect(await replyOf(controller, "settings.update", update)).toEqual(refusal);
    expect(storage.text("global")).toBeUndefined();

    gate.resolve();
    expect(await reloaded).toMatchObject({ ok: true });
  });

  it("refuses both with stopping once it stops", async () => {
    const storage = storageOf();
    const { controller } = await setup({ storage });
    controller.stop();

    const refusal = {
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    } as const;
    expect(await replyOf(controller, "settings.get", {})).toEqual(refusal);
    expect(await replyOf(controller, "settings.update", update)).toEqual(refusal);
    expect(storage.text("global")).toBeUndefined();
  });
});
