import { describe, expect, it } from "bun:test";
import { buildSlashCommandRegistry, formatHelpGroups } from "../src/slash-commands.ts";

const BUILTIN = { kind: "builtin" } as const;

describe("buildSlashCommandRegistry", () => {
  it("lists exactly the Built-in Slash Commands, with no aliases", () => {
    const { registry, notices } = buildSlashCommandRegistry({});
    expect(registry.entries.map((entry) => [entry.name, entry.source, entry.argumentHint])).toEqual(
      [
        ["new", BUILTIN, undefined],
        ["resume", BUILTIN, undefined],
        ["compact", BUILTIN, "[focus]"],
        ["export", BUILTIN, "[path]"],
        ["debug", BUILTIN, undefined],
        ["bug-report", BUILTIN, "[path]"],
        ["reload", BUILTIN, undefined],
        ["packages", BUILTIN, undefined],
        ["model", BUILTIN, "[reference]"],
        ["thinking", BUILTIN, "[level|default]"],
        ["scoped-models", BUILTIN, undefined],
        ["settings", BUILTIN, undefined],
        ["login", BUILTIN, "[provider]"],
        ["logout", BUILTIN, "[provider]"],
        ["trust", BUILTIN, undefined],
        ["hotkeys", BUILTIN, undefined],
        ["help", BUILTIN, undefined],
        ["quit", BUILTIN, undefined],
      ],
    );
    for (const entry of registry.entries) expect(entry.description).not.toBe("");
    expect(registry.entries.find((entry) => entry.name === "settings")?.description).toBe(
      "View and edit Coding Agent settings",
    );
    expect(registry.entries.find((entry) => entry.name === "trust")?.description).toBe(
      "Show or change whether this repository is trusted",
    );
    expect(notices).toEqual([]);
  });

  it("hands out a deeply frozen snapshot that one caller cannot change for the next", () => {
    const { registry } = buildSlashCommandRegistry({
      extensionCommands: [{ extensionId: "ops", name: "deploy", description: "Deploy" }],
      promptTemplates: [{ name: "review", description: "Review", origin: "repo" }],
    });
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.entries)).toBe(true);
    for (const entry of registry.entries) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.source)).toBe(true);
    }
    expect(() => {
      (registry.entries[0] as { description: string }).description = "changed";
    }).toThrow(TypeError);
    expect(buildSlashCommandRegistry({}).registry.entries[0]?.description).not.toBe("changed");
  });
});

describe("SlashCommandRegistry.lookup for Built-in Slash Commands", () => {
  const { registry } = buildSlashCommandRegistry({});

  it.each(["login", "logout"] as const)("takes one optional provider for /%s", (name) => {
    const { registry } = buildSlashCommandRegistry({});
    expect(registry.lookup(`/${name}`)).toEqual({ kind: "builtin", name });
    expect(registry.lookup(`  /${name}  openrouter \n`)).toEqual({
      kind: "builtin",
      name,
      provider: "openrouter",
    });
    expect(registry.lookup(`/${name} openrouter xai`)).toEqual({
      kind: "invalid_args",
      command: name,
      message: `/${name} takes one Model Provider id.`,
    });
  });

  it.each([
    "new",
    "resume",
    "reload",
    "scoped-models",
    "settings",
    "trust",
    "hotkeys",
    "help",
    "quit",
  ])("resolves /%s with no arguments", (name) => {
    expect(registry.lookup(`/${name}`)).toEqual({ kind: "builtin", name });
    expect(registry.lookup(`  /${name}  \n`)).toEqual({ kind: "builtin", name });
  });

  it.each([
    "new",
    "resume",
    "reload",
    "scoped-models",
    "settings",
    "trust",
    "hotkeys",
    "help",
    "quit",
  ])("rejects arguments after /%s with invalid_args", (name) => {
    const result = registry.lookup(`/${name} now please`);
    expect(result).toMatchObject({ kind: "invalid_args", command: name });
    expect(result.kind === "invalid_args" && result.message).toContain(`/${name}`);
  });

  it("takes the rest of the line after /export as one path, spaces included", () => {
    expect(registry.lookup("/export")).toEqual({ kind: "builtin", name: "export" });
    expect(registry.lookup("/export  \n")).toEqual({ kind: "builtin", name: "export" });
    expect(registry.lookup("  /export  my pages/login.html \n")).toEqual({
      kind: "builtin",
      name: "export",
      path: "my pages/login.html",
    });
  });

  it("resolves /compact without a focus when none, or only whitespace, follows", () => {
    expect(registry.lookup("/compact")).toEqual({ kind: "builtin", name: "compact" });
    expect(registry.lookup("/compact   \n\t ")).toEqual({ kind: "builtin", name: "compact" });
  });

  it("passes the /compact focus trimmed, keeping its inner lines", () => {
    expect(registry.lookup("/compact \n  keep the API notes\n  and the test plan \n")).toEqual({
      kind: "builtin",
      name: "compact",
      focus: "keep the API notes\n  and the test plan",
    });
  });

  it("resolves /model with empty or trimmed reference text", () => {
    expect(registry.lookup("/model")).toEqual({ kind: "builtin", name: "model", reference: "" });
    expect(registry.lookup("/model   google/gemini-2.5-flash  ")).toEqual({
      kind: "builtin",
      name: "model",
      reference: "google/gemini-2.5-flash",
    });
  });
});

describe("SlashCommandRegistry.lookup fallthrough", () => {
  const { registry } = buildSlashCommandRegistry({});

  it.each([
    "/etc/hosts",
    "/usr/local/bin is on PATH",
    "/",
    "/ new",
    "/New",
    "/HELP",
    "/helpme",
    "/skill",
    "please /new",
    "",
  ])("lets %p through as normal prompt text", (text) => {
    expect(registry.lookup(text)).toEqual({ kind: "fallthrough" });
  });
});

describe("Extension Commands", () => {
  const deploy = {
    extensionId: "ops",
    name: "deploy",
    description: "Deploy the app",
    argumentHint: "<env>",
  };

  it("lists an Extension Command after the built-ins", () => {
    const { registry, notices } = buildSlashCommandRegistry({ extensionCommands: [deploy] });
    expect(registry.entries.at(-1)).toEqual({
      name: "deploy",
      source: { kind: "extension", extensionId: "ops" },
      description: "Deploy the app",
      argumentHint: "<env>",
    });
    expect(notices).toEqual([]);
  });

  it("resolves it with its arguments, leading whitespace removed", () => {
    const { registry } = buildSlashCommandRegistry({ extensionCommands: [deploy] });
    expect(registry.lookup("/deploy   prod  \n now")).toEqual({
      kind: "extension",
      name: "deploy",
      extensionId: "ops",
      registeredName: "deploy",
      args: "prod  \n now",
    });
    expect(registry.lookup("/deploy")).toMatchObject({ kind: "extension", args: "" });
  });
});

describe("Extension Command colliding with a Built-in Slash Command", () => {
  it("skips the Extension Command with a warning notice; the built-in still wins", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [{ extensionId: "my-ext", name: "help", description: "Other help" }],
    });
    expect(registry.entries.filter((entry) => entry.name === "help")).toEqual([
      expect.objectContaining({ source: { kind: "builtin" } }),
    ]);
    expect(registry.lookup("/help")).toEqual({ kind: "builtin", name: "help" });
    expect(notices).toEqual([
      {
        code: "extension_shadowed_by_builtin",
        name: "help",
        extensionId: "my-ext",
        message: expect.stringMatching(/my-ext.*\/help/),
      },
    ]);
  });
});

describe("Extension Commands colliding with each other", () => {
  const extensionCommands = [
    { extensionId: "alpha", name: "deploy", description: "Alpha deploy" },
    { extensionId: "beta", name: "lint", description: "Beta lint" },
    { extensionId: "beta", name: "deploy", description: "Beta deploy" },
    { extensionId: "gamma", name: "deploy", description: "Gamma deploy" },
  ];

  it("renames every colliding command to <name>:1, <name>:2, ... in load order", () => {
    const { registry, notices } = buildSlashCommandRegistry({ extensionCommands });
    expect(
      registry.entries
        .filter((entry) => entry.source.kind === "extension")
        .map((entry) => [entry.name, entry.description]),
    ).toEqual([
      ["deploy:1", "Alpha deploy"],
      ["lint", "Beta lint"],
      ["deploy:2", "Beta deploy"],
      ["deploy:3", "Gamma deploy"],
    ]);
    const renamed = (extensionId: string, renamedTo: string) => ({
      code: "extension_renamed" as const,
      name: "deploy",
      extensionId,
      renamedTo,
      message: expect.stringMatching(new RegExp(`${extensionId}.*/${renamedTo}`)),
    });
    expect(notices).toEqual([
      renamed("alpha", "deploy:1"),
      renamed("beta", "deploy:2"),
      renamed("gamma", "deploy:3"),
    ]);
  });

  it("dispatches a renamed command under its suffixed name", () => {
    const { registry } = buildSlashCommandRegistry({ extensionCommands });
    expect(registry.lookup("/deploy:2 prod")).toEqual({
      kind: "extension",
      name: "deploy:2",
      extensionId: "beta",
      registeredName: "deploy",
      args: "prod",
    });
  });

  it("refuses the bare name with ambiguous_command listing the candidates", () => {
    const { registry } = buildSlashCommandRegistry({ extensionCommands });
    const result = registry.lookup("/deploy prod");
    expect(result).toEqual({
      kind: "ambiguous_command",
      command: "deploy",
      candidates: ["deploy:1", "deploy:2", "deploy:3"],
      message: expect.stringContaining("/deploy:1"),
    });
    expect(registry.entries.some((entry) => entry.name === "deploy")).toBe(false);
  });

  it("renames a name one Extension registers twice without blaming other Extensions", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [
        { extensionId: "ops", name: "go", description: "First" },
        { extensionId: "ops", name: "go", description: "Second" },
      ],
    });
    expect(registry.lookup("/go:2")).toMatchObject({ kind: "extension", extensionId: "ops" });
    expect(notices.map((notice) => notice.renamedTo)).toEqual(["go:1", "go:2"]);
    for (const notice of notices) {
      expect(notice.message).toContain("registered more than once");
      expect(notice.message).not.toContain("more than one Extension");
    }
  });
});

describe("Prompt Templates", () => {
  const review = {
    name: "review",
    description: "Review the diff",
    argumentHint: "<focus>",
    origin: "repo" as const,
  };

  it("lists a Prompt Template last and resolves it with its arguments", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [{ extensionId: "ops", name: "deploy", description: "Deploy" }],
      promptTemplates: [review],
    });
    expect(registry.entries.map((entry) => entry.name).slice(-2)).toEqual(["deploy", "review"]);
    expect(registry.entries.at(-1)).toEqual({
      name: "review",
      source: { kind: "prompt", origin: "repo" },
      description: "Review the diff",
      argumentHint: "<focus>",
    });
    expect(registry.lookup("/review  tests first ")).toEqual({
      kind: "prompt",
      name: "review",
      origin: "repo",
      args: "tests first ",
    });
    expect(notices).toEqual([]);
  });

  it("drops a Prompt Template shadowed by a built-in, an Extension Command or a reserved bare name", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [
        { extensionId: "ops", name: "lint", description: "Lint" },
        { extensionId: "alpha", name: "deploy", description: "Alpha deploy" },
        { extensionId: "beta", name: "deploy", description: "Beta deploy" },
      ],
      promptTemplates: [
        { name: "compact", description: "Mine", origin: "user" },
        { name: "lint", description: "Mine", origin: "repo" },
        { name: "deploy", description: "Mine", origin: "cli" },
        review,
      ],
    });
    expect(
      registry.entries.filter((entry) => entry.source.kind === "prompt").map((entry) => entry.name),
    ).toEqual(["review"]);
    expect(registry.lookup("/compact")).toEqual({ kind: "builtin", name: "compact" });
    expect(registry.lookup("/lint")).toMatchObject({ kind: "extension", extensionId: "ops" });
    expect(registry.lookup("/deploy")).toMatchObject({ kind: "ambiguous_command" });
    const shadowed = (name: string, message: RegExp) => ({
      code: "prompt_shadowed" as const,
      name,
      message: expect.stringMatching(message),
    });
    expect(notices.filter((notice) => notice.code === "prompt_shadowed")).toEqual([
      shadowed("compact", /\/compact.*Built-in/),
      shadowed("lint", /\/lint.*Extension Command/),
      shadowed("deploy", /\/deploy.*more than one/),
    ]);
  });
});

describe("command name validation", () => {
  const longest = `a${"b".repeat(63)}`;

  it("accepts lowercase ASCII names of 1 to 64 characters with . _ -", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [
        { extensionId: "ops", name: longest, description: "Long" },
        { extensionId: "ops", name: "9to5", description: "Digit first" },
        { extensionId: "ops", name: "a.b_c-d", description: "Punctuation" },
      ],
      promptTemplates: [{ name: "x", description: "Short", origin: "user" }],
    });
    expect(registry.lookup(`/${longest}`)).toMatchObject({ kind: "extension" });
    expect(registry.lookup("/a.b_c-d")).toMatchObject({ kind: "extension" });
    expect(registry.lookup("/x")).toMatchObject({ kind: "prompt" });
    expect(notices).toEqual([]);
  });

  it("skips a command whose name breaks the rule, with a notice", () => {
    const bad = ["Deploy", "/deploy", "de ploy", "deploy:1", "-deploy", "", `${longest}c`];
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: bad.map((name) => ({ extensionId: "ops", name, description: "Bad" })),
      promptTemplates: [{ name: "My", description: "Bad", origin: "repo" }],
    });
    expect(registry.entries.map((entry) => entry.source.kind)).toEqual(Array(18).fill("builtin"));
    expect(registry.lookup("/Deploy")).toEqual({ kind: "fallthrough" });
    expect(registry.lookup("/deploy:1")).toEqual({ kind: "fallthrough" });
    expect(notices.map((notice) => notice.code)).toEqual(Array(8).fill("invalid_name"));
    expect(notices[0]).toEqual({
      code: "invalid_name",
      name: "Deploy",
      extensionId: "ops",
      message: expect.stringContaining('"Deploy"'),
    });
    expect(notices.at(-1)).toEqual({
      code: "invalid_name",
      name: "My",
      message: expect.stringContaining("Prompt Template"),
    });
  });
});

describe("Skills (slot 3)", () => {
  it("updates /reload built-in description to include Skills, Settings first (ADR 0016 §7)", () => {
    const { registry } = buildSlashCommandRegistry({});
    const reload = registry.entries.find((entry) => entry.name === "reload");
    expect(reload?.description).toBe(
      "Reload Settings, Extensions, Skills, Prompt Templates, and the Keybindings File",
    );
  });

  it("registers Skills into slot 3 between Extension Commands and Prompt Templates in discovery order", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [{ extensionId: "ops", name: "deploy", description: "Deploy" }],
      skills: [
        { name: "cli-tool", description: "CLI skill", origin: "cli" },
        {
          name: "user-manual",
          description: "Manual user skill",
          origin: "user",
          disableModelInvocation: true,
        },
        {
          name: "repo-guide",
          description: "Repo skill",
          origin: "repo",
          disableModelInvocation: false,
        },
        { name: "ext-helper", description: "Extension skill", origin: "extension" },
      ],
      promptTemplates: [{ name: "review", description: "Review", origin: "repo" }],
    });
    expect(notices).toEqual([]);
    expect(registry.entries.map((entry) => entry.source.kind)).toEqual([
      ...Array(18).fill("builtin"),
      "extension",
      "skill",
      "skill",
      "skill",
      "skill",
      "prompt",
    ]);
    const skillEntries = registry.entries.filter((entry) => entry.source.kind === "skill");
    expect(skillEntries).toEqual([
      {
        name: "skill:cli-tool",
        source: { kind: "skill", origin: "cli" },
        description: "CLI skill",
        argumentHint: "[args]",
      },
      {
        name: "skill:user-manual",
        source: { kind: "skill", origin: "user", disableModelInvocation: true },
        description: "Manual user skill",
        argumentHint: "[args]",
      },
      {
        name: "skill:repo-guide",
        source: { kind: "skill", origin: "repo" },
        description: "Repo skill",
        argumentHint: "[args]",
      },
      {
        name: "skill:ext-helper",
        source: { kind: "skill", origin: "extension" },
        description: "Extension skill",
        argumentHint: "[args]",
      },
    ]);
    // disableModelInvocation is omitted when false.
    expect("disableModelInvocation" in (skillEntries[2]?.source ?? {})).toBe(false);
  });

  it("accepts warn-and-loaded Skill names, looks up case-sensitively, and skips hard-invalid names", () => {
    const longName = "A".repeat(70);
    const { registry, notices } = buildSlashCommandRegistry({
      skills: [
        { name: "My_Skill.v2", description: "Mixed case", origin: "user" },
        { name: "-leading--double-", description: "Hyphens", origin: "repo" },
        { name: longName, description: "Long name", origin: "cli" },
        { name: "", description: "Empty", origin: "user" },
        { name: "bad name", description: "Space", origin: "user" },
        { name: "bad:colon", description: "Colon", origin: "user" },
        { name: "bad/slash", description: "Slash", origin: "user" },
      ],
    });
    expect(registry.lookup("/skill:My_Skill.v2  arg1 arg2")).toEqual({
      kind: "skill",
      name: "My_Skill.v2",
      origin: "user",
      args: "arg1 arg2",
    });
    expect(registry.lookup("/skill:my_skill.v2")).toMatchObject({
      kind: "unknown_skill",
      name: "my_skill.v2",
    });
    expect(registry.lookup(`/skill:${longName}`)).toEqual({
      kind: "skill",
      name: longName,
      origin: "cli",
      args: "",
    });
    expect(notices.map((notice) => notice.code)).toEqual([
      "invalid_name",
      "invalid_name",
      "invalid_name",
      "invalid_name",
    ]);
  });

  it("shadows a Skill when a tier-2 Extension Command occupies skill:<n>", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [
        { extensionId: "alpha", name: "skill", description: "Alpha skill cmd" },
        { extensionId: "beta", name: "skill", description: "Beta skill cmd" },
      ],
      skills: [
        { name: "1", description: "Colliding skill", origin: "repo" },
        { name: "pdf", description: "PDF tools", origin: "user" },
      ],
    });
    expect(registry.lookup("/skill:1 extra")).toEqual({
      kind: "extension",
      name: "skill:1",
      extensionId: "alpha",
      registeredName: "skill",
      args: "extra",
    });
    expect(registry.lookup("/skill")).toMatchObject({
      kind: "ambiguous_command",
      command: "skill",
      candidates: ["skill:1", "skill:2"],
    });
    expect(registry.lookup("/skill:pdf")).toEqual({
      kind: "skill",
      name: "pdf",
      origin: "user",
      args: "",
    });
    expect(notices.filter((notice) => notice.code === "skill_shadowed")).toEqual([
      {
        code: "skill_shadowed",
        name: "1",
        message: expect.stringMatching(/\/skill:1.*Extension Command from alpha/),
      },
    ]);
  });

  it("returns unknown_skill for missing /skill:<name> and bare /skill:, while bare /skill falls through", () => {
    const { registry } = buildSlashCommandRegistry({
      skills: [{ name: "pdf", description: "PDF tools", origin: "user" }],
    });
    expect(registry.lookup("/skill:missing arg")).toEqual({
      kind: "unknown_skill",
      name: "missing",
      message: 'Unknown Skill "missing".',
    });
    expect(registry.lookup("/skill:")).toEqual({
      kind: "unknown_skill",
      name: "",
      message: "Missing Skill name after /skill:.",
    });
    expect(registry.lookup("  /skill:   trailing")).toEqual({
      kind: "unknown_skill",
      name: "",
      message: "Missing Skill name after /skill:.",
    });
    expect(registry.lookup("/skill")).toEqual({ kind: "fallthrough" });
    expect(registry.lookup("/skill arg")).toEqual({ kind: "fallthrough" });
  });

  it("formats Skills in /help between Extension commands and Prompt templates", () => {
    const { registry } = buildSlashCommandRegistry({
      extensionCommands: [{ extensionId: "ops", name: "deploy", description: "Deploy" }],
      skills: [
        { name: "pdf", description: "Extract PDFs", origin: "user" },
        {
          name: "release",
          description: "Release checklist",
          origin: "repo",
          disableModelInvocation: true,
        },
      ],
      promptTemplates: [{ name: "review", description: "Review code", origin: "repo" }],
    });
    const groups = formatHelpGroups(registry.entries);
    expect(groups).toHaveLength(4);
    expect(groups[0]).toStartWith("Built-in commands:\n");
    expect(groups[0]).toContain("\n  /trust — Show or change whether this repository is trusted\n");
    expect(groups[1]).toStartWith("Extension commands:\n");
    expect(groups[2]).toBe(
      [
        "Skills:",
        "  /skill:pdf [args] — Extract PDFs (user)",
        "  /skill:release [args] — Release checklist (repo, manual)",
      ].join("\n"),
    );
    expect(groups[3]).toStartWith("Prompt templates:\n");
  });
});
