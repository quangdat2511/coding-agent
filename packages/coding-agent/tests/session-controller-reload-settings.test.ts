import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceResolver } from "@coding-agent/tools";
import { createStartupExtensionRuntime } from "../src/extensions/runtime.ts";
import { liveModelSettings } from "../src/model-settings.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type SessionControllerOptions,
  type SessionExtensions,
} from "../src/session-controller.ts";
import { SettingsManager } from "../src/settings/manager.ts";
import { reloadSettingsNotices } from "../src/settings/reload.ts";
import { createProjectSettingsTrustGate } from "../src/settings/trust.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "./support/session-file.ts";

const secret = "sk-pasted-by-mistake";

let sandbox: string;
let home: string;
let repoRoot: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-controller-settings-")));
  home = join(sandbox, "home");
  repoRoot = sandbox;
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

const settingsPath = () => join(home, "settings.json");
const writeSettings = async (text: string) => {
  await Bun.write(settingsPath(), text);
};

const reloadedExtensions: NonNullable<SessionExtensions["reload"]> = async () => ({
  ok: true,
  loaded: [],
  failed: [],
  skipped: [],
  systemPrompt: "reloaded",
});

function start(options: Partial<Omit<SessionControllerOptions, "session">>) {
  const agent = scriptedAgent();
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "prompt", file: undefined },
    root: repoRoot,
    model: { provider: "google", id: "gemini-test" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: agent.open,
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const notices = () =>
    updates.flatMap((update) =>
      update.type === "appended" && update.entry.type === "session_notice"
        ? [{ text: update.entry.text, tone: update.entry.tone }]
        : [],
    );
  return { controller, notices };
}

// The same port as the interactive path.
const reloaderOf = (manager: SettingsManager) => () =>
  reloadSettingsNotices(manager, (text) => text);

async function diskManager(): Promise<SettingsManager> {
  return await SettingsManager.create({
    home,
    repoRoot,
    env: {},
    trustGate: createProjectSettingsTrustGate({ isTrusted: () => false }),
  });
}

describe("Session Controller extensions.reload and the Settings Files", () => {
  it("returns the latest Scoped Models errors to the caller after each reload", async () => {
    const manager = await diskManager();
    let scopedProblems: readonly string[] = [];
    const reload = () =>
      reloadSettingsNotices(manager, (text) => text, {
        onErrors: (errors) => {
          scopedProblems = errors
            .filter(({ key }) => key === "scopedModels")
            .map(({ message }) => message);
        },
      });

    await writeSettings('{"scopedModels": "invalid"}');
    await reload();
    expect(scopedProblems).toEqual(["Ignored scopedModels in settings.json: it must be an array."]);

    await writeSettings('{"scopedModels": []}');
    await reload();
    expect(scopedProblems).toEqual([]);
  });

  it("reads the Settings Files again before it reloads the Extensions, and keeps its reply", async () => {
    const order: string[] = [];
    const { controller, notices } = start({
      reloadSettings: async () => {
        order.push("settings");
        return ["Ignored compaction.contextWindow in settings.json: it must be a whole number."];
      },
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: async (sessionId, control) => {
          order.push("extensions");
          return await reloadedExtensions(sessionId, control);
        },
      },
      reloadPromptTemplates: async () => {
        order.push("prompt templates");
        return { templates: [], diagnostics: [] };
      },
      reloadKeybindings: async () => {
        order.push("keybindings");
        return { path: join(home, "keybindings.json"), overrides: {}, notices: [] };
      },
    });

    expect(await controller.act("extensions.reload", {})).toEqual({
      ok: true,
      loaded: [],
      failed: [],
      skipped: [],
    });
    expect(order).toEqual(["settings", "extensions", "prompt templates", "keybindings"]);
    expect(notices()).toEqual([
      {
        text: "Ignored compaction.contextWindow in settings.json: it must be a whole number.",
        tone: "warning",
      },
    ]);
  });

  it("goes on with the reload when reading the Settings Files fails", async () => {
    let reloads = 0;
    const { controller, notices } = start({
      reloadSettings: async () => {
        throw new Error(`storage broke ${secret}`);
      },
      redact: (text) => text.replaceAll(secret, "[redacted]"),
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: async (sessionId, control) => {
          reloads += 1;
          return await reloadedExtensions(sessionId, control);
        },
      },
    });

    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(reloads).toBe(1);
    expect(notices()).toEqual([
      { text: "Failed to reload Settings: storage broke [redacted]", tone: "warning" },
    ]);
  });

  it("lets a reloaded Extension read the edited Global Settings File in setup()", async () => {
    await writeSettings('{"compaction": {"contextWindow": 100000}}');
    const manager = await diskManager();
    const seen: number[] = [];
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: SAVED_SESSION_ID,
      codingAgentHome: home,
      repoRoot,
      cwd: repoRoot,
      noExtensions: true,
      builtins: [
        {
          id: "builtin:reader",
          setup(api) {
            seen.push(api.getSettings().compaction.contextWindow);
          },
        },
      ],
      redact: (text) => text,
      cancelRun: async () => false,
      getSettings: () => manager.getSettings(),
    });
    const workspace = await createWorkspaceResolver(repoRoot);
    if (!workspace.ok) throw new Error(workspace.message);
    const prepared = await runtime.binding?.prepare({
      workspace: workspace.workspace,
      baseTools: { get: () => undefined, list: () => [] },
    });
    if (!prepared?.ok) throw new Error("expected prepared extensions");
    await runtime.dispatchSessionStart("startup");
    const { controller, notices } = start({
      reloadSettings: reloaderOf(manager),
      extensions: {
        dispatchInput: runtime.dispatchInput,
        reload: async (sessionId) => ({
          ok: true,
          ...(await runtime.reload(sessionId)),
          systemPrompt: "reloaded",
        }),
      },
    });

    await writeSettings('{"compaction": {"contextWindow": 250000}}');
    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(seen).toEqual([100_000, 250_000]);

    // Fail-open: a broken file keeps its last loaded values and the Extensions still reload.
    await writeSettings(`{"compaction": {"contextWindow": "${secret}"`);
    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(seen).toEqual([100_000, 250_000, 250_000]);

    // Disk wins: the repaired file is read on the next reload.
    await writeSettings('{"compaction": {"contextWindow": 300000}}');
    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(seen).toEqual([100_000, 250_000, 250_000, 300_000]);

    expect(notices()).toEqual([
      {
        text: "Could not reload settings.json: it is not valid JSON. Keeping its last loaded values.",
        tone: "warning",
      },
    ]);
    expect(JSON.stringify(notices())).not.toContain(secret);
    await runtime.shutdown("quit");
  });

  it("writes nothing to a file that a reload found broken, writes again once it is repaired, and never shows that failed write as a reload problem", async () => {
    await writeSettings('{"cacheWarming": "idle"}');
    const manager = await diskManager();
    const { controller, notices } = start({
      reloadSettings: reloaderOf(manager),
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: reloadedExtensions,
      },
    });

    const broken = `{"cacheWarming": "${secret}"`;
    await writeSettings(broken);
    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(await manager.set("cacheWarming", "off", "global")).toEqual({ persisted: false });
    expect(await readFile(settingsPath(), "utf8")).toBe(broken);
    expect(manager.getSettings().cacheWarming).toBe("off");

    await writeSettings('{"cacheWarming": "streaming", "$schema": "kept"}');
    expect(await controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(manager.getSettings().cacheWarming).toBe("streaming");
    expect(await manager.set("cacheWarming", "off", "global")).toEqual({ persisted: true });
    expect(JSON.parse(await readFile(settingsPath(), "utf8"))).toEqual({
      cacheWarming: "off",
      $schema: "kept",
    });
    // The failed write came back in the reply of the write, so the second reload shows nothing.
    expect(notices().map(({ text }) => text)).toEqual([
      "Could not reload settings.json: it is not valid JSON. Keeping its last loaded values.",
    ]);
  });

  it("shows each invalid value of a reloaded file as a value-free notice, again at every reload", async () => {
    const manager = await diskManager();
    const { controller, notices } = start({
      reloadSettings: reloaderOf(manager),
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: reloadedExtensions,
      },
    });

    await writeSettings(`{"steeringMode": "${secret}"}`);
    await controller.act("extensions.reload", {});
    await controller.act("extensions.reload", {});
    const texts = notices().map(({ text }) => text);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("steeringMode");
    expect(texts[1]).toBe(texts[0] as string);
    expect(texts.join("\n")).not.toContain(secret);
  });
});

describe("Session Controller modelSettings", () => {
  it("follows the Settings Manager after a reload", async () => {
    await writeSettings('{"scopedModels": ["google/gemini-2.5-flash"]}');
    const manager = await diskManager();
    const { controller } = start({
      modelSettings: liveModelSettings(() => manager.getSettings()),
      reloadSettings: reloaderOf(manager),
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: reloadedExtensions,
      },
    });
    expect(controller.modelSettings?.scopedModels).toEqual([{ model: "google/gemini-2.5-flash" }]);

    await writeSettings(
      '{"scopedModels": [{"model": "anthropic/claude-sonnet-5", "thinkingLevel": "low"}]}',
    );
    await controller.act("extensions.reload", {});
    expect(controller.modelSettings?.scopedModels).toEqual([
      { model: "anthropic/claude-sonnet-5", thinkingLevel: "low" },
    ]);
  });
});
