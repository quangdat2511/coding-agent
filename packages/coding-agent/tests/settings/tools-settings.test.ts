import { describe, expect, it } from "bun:test";
import { SettingsManager } from "../../src/settings/manager.ts";
import { parseToolsFlag, resolveBuiltInTools } from "../../src/tools-settings.ts";
import { SECRET, TRUSTING_GATE } from "./support.ts";

const DEFAULTS = ["read", "grep", "find", "ls", "write", "edit", "bash"] as const;
const TRUSTED = { trustGate: TRUSTING_GATE };

describe("defaultTools", () => {
  it("layers both settings files while showing each tier as written", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { defaultTools: ["-bash", "-bash"] },
      repo: { defaultTools: ["+powershell", "+read"] },
    });
    const effective = ["read", "grep", "find", "ls", "write", "edit", "powershell"];
    expect(manager.get("defaultTools")).toEqual(effective);
    expect(manager.getEffective().defaultTools).toEqual(effective);
    expect(manager.getSettings().defaultTools).toEqual(effective);

    const entry = manager.getSnapshot().entries.find(({ key }) => key === "defaultTools");
    expect(entry).toMatchObject({
      section: "Tools",
      kind: "readonly",
      applies: "next_run",
      globalOnly: false,
      effectiveValue: effective,
      effectiveSource: "repo",
      globalValue: ["-bash", "-bash"],
      repoValue: ["+powershell", "+read"],
      defaultValue: DEFAULTS,
    });
    expect(entry?.description).toContain("--tools");
    expect(manager.drainErrors()).toEqual([]);
  });

  it("replaces lower tiers with explicit lists, including an empty list", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { defaultTools: ["powershell", "read", "read"] },
      repo: { defaultTools: [] },
    });
    expect(manager.inspect("defaultTools")).toMatchObject({ source: "repo", value: [] });

    await manager.unset("defaultTools", "repo");
    expect(manager.inspect("defaultTools")).toMatchObject({
      source: "global",
      value: ["read", "powershell"],
    });
  });

  it("records a valid no-op delta as a contributing tier", async () => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      repo: { defaultTools: ["+read", "-powershell"] },
    });
    expect(manager.inspect("defaultTools")).toMatchObject({ source: "repo", value: DEFAULTS });
    expect(manager.drainErrors()).toEqual([]);
  });

  it.each([
    ["mixed forms", ["+powershell", "read"], "must use the same selection form at entry 2"],
    [
      "unknown tools",
      ["+powershell", `+${SECRET}`],
      "must name a canonical Built-in Tool at entry 2",
    ],
    ["wrong case", ["+powershell", "-Bash"], "must name a canonical Built-in Tool at entry 2"],
    ["wildcards", ["+powershell", "-*"], "must name a canonical Built-in Tool at entry 2"],
    [
      "Skill Read Tool",
      ["+powershell", "+read_skill"],
      "must name a canonical Built-in Tool at entry 2",
    ],
    [
      "contradictory deltas",
      ["+powershell", "-powershell"],
      "must not add and remove the same Built-in Tool at entry 2",
    ],
    ["non-string entries", ["+powershell", { name: SECRET }], "must contain a string at entry 2"],
    ["non-array values", SECRET, "must be an array"],
  ])("rejects the whole repository tier for %s", async (_case, defaultTools, rule) => {
    const manager = await SettingsManager.inMemory({
      ...TRUSTED,
      global: { defaultTools: ["-bash"] },
      repo: { defaultTools },
    });
    expect(manager.inspect("defaultTools")).toMatchObject({
      source: "global",
      value: ["read", "grep", "find", "ls", "write", "edit"],
    });
    expect(manager.drainErrors()).toEqual([
      {
        kind: "value",
        scope: "repo",
        key: "defaultTools",
        message: `Ignored defaultTools in .coding-agent/settings.json: it ${rule}.`,
        refusal: `invalid configuration: defaultTools in .coding-agent/settings.json ${rule}`,
      },
    ]);
  });

  it("skips an invalid global tier and never reads an untrusted repository tier", async () => {
    const global = { defaultTools: ["-bash", SECRET] };
    const repo = { defaultTools: ["+powershell"] };
    const trusted = await SettingsManager.inMemory({ ...TRUSTED, global, repo });
    expect(trusted.get("defaultTools")).toEqual([...DEFAULTS, "powershell"]);

    const untrusted = await SettingsManager.inMemory({ global, repo });
    expect(untrusted.inspect("defaultTools")).toMatchObject({ source: "default", value: DEFAULTS });
    expect(untrusted.getSnapshot().entries.find(({ key }) => key === "defaultTools")).toMatchObject(
      {
        globalValue: null,
        repoValue: null,
      },
    );
  });
});

describe("parseToolsFlag", () => {
  it("parses trimmed comma-separated explicit lists and deltas", () => {
    expect(parseToolsFlag("read, edit , bash")).toEqual({
      ok: true,
      value: ["read", "edit", "bash"],
    });
    expect(parseToolsFlag(" -bash , +powershell ")).toEqual({
      ok: true,
      value: ["-bash", "+powershell"],
    });
  });

  it("rejects empty values, empty entries, mixed forms, and unknown tools", () => {
    expect(parseToolsFlag("")).toMatchObject({ ok: false });
    expect(parseToolsFlag("   ")).toMatchObject({ ok: false });
    expect(parseToolsFlag("read,")).toMatchObject({ ok: false });
    expect(parseToolsFlag("read, ,edit")).toMatchObject({ ok: false });
    expect(parseToolsFlag("read,+powershell")).toMatchObject({ ok: false });
    expect(parseToolsFlag("not_a_tool")).toMatchObject({ ok: false });
    expect(parseToolsFlag("+bash,-bash")).toMatchObject({ ok: false });
  });
});

describe("resolveBuiltInTools platform filter", () => {
  it("keeps powershell on win32 without probing for binaries", () => {
    const fromSettings = resolveBuiltInTools({
      settingsDefaultTools: [...DEFAULTS, "powershell"],
      platform: "win32",
    });
    expect(fromSettings).toEqual({
      ok: true,
      tools: [...DEFAULTS, "powershell"],
      notices: [],
    });

    const fromCli = resolveBuiltInTools({
      settingsDefaultTools: DEFAULTS,
      cliTools: ["+powershell"],
      platform: "win32",
    });
    expect(fromCli).toEqual({
      ok: true,
      tools: [...DEFAULTS, "powershell"],
      notices: [],
    });
  });

  it("omits Settings File powershell on non-win32 with a notice", () => {
    const result = resolveBuiltInTools({
      settingsDefaultTools: [...DEFAULTS, "powershell"],
      platform: "linux",
    });
    expect(result).toEqual({
      ok: true,
      tools: DEFAULTS,
      notices: ['Tool "powershell" was omitted because it is only available on Windows.'],
    });
  });

  it("applies [-bash, +powershell] literally on non-win32 and hints --tools=+bash", () => {
    const result = resolveBuiltInTools({
      settingsDefaultTools: ["read", "grep", "find", "ls", "write", "edit", "powershell"],
      platform: "darwin",
    });
    expect(result).toEqual({
      ok: true,
      tools: ["read", "grep", "find", "ls", "write", "edit"],
      notices: [
        'Tool "powershell" was omitted because it is only available on Windows. No shell tool is selected; use --tools=+bash to enable bash.',
      ],
    });
  });

  it("refuses --tools enabling powershell on non-win32", () => {
    expect(
      resolveBuiltInTools({
        settingsDefaultTools: DEFAULTS,
        cliTools: ["+powershell"],
        platform: "linux",
      }),
    ).toMatchObject({ ok: false });

    expect(
      resolveBuiltInTools({
        settingsDefaultTools: DEFAULTS,
        cliTools: ["read", "powershell"],
        platform: "darwin",
      }),
    ).toMatchObject({ ok: false });
  });

  it("allows --tools=-powershell on non-win32 even when Settings File had powershell", () => {
    const result = resolveBuiltInTools({
      settingsDefaultTools: [...DEFAULTS, "powershell"],
      cliTools: ["-powershell"],
      platform: "linux",
    });
    expect(result).toEqual({ ok: true, tools: DEFAULTS, notices: [] });
  });
});
