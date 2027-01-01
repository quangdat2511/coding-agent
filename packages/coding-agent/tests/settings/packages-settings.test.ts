import { describe, expect, it } from "bun:test";
import { extensionSettingsSnapshot } from "../../src/extensions/settings.ts";
import { SettingsManager } from "../../src/settings/manager.ts";
import { expectNoSecret, SECRET, TRUSTING_GATE } from "./support.ts";

const loaded = (global: unknown, repo?: unknown) =>
  SettingsManager.inMemory({
    trustGate: TRUSTING_GATE,
    global: { packages: global },
    ...(repo === undefined ? {} : { repo: { packages: repo } }),
  });

const messagesOf = (manager: SettingsManager): string[] => {
  const errors = manager.drainErrors();
  expectNoSecret(errors);
  return errors.map((error) => error.message);
};

const entryOf = (manager: SettingsManager) =>
  manager.getSnapshot().entries.find(({ key }) => key === "packages");

describe("packages setting", () => {
  it("is empty by default", async () => {
    const manager = await SettingsManager.inMemory({});
    expect(manager.getPackages()).toEqual({ global: [], repository: [] });
    expect(messagesOf(manager)).toEqual([]);
  });

  it("keeps the Global and Repository lists apart, in file order", async () => {
    const manager = await loaded(
      ["npm:a", "npm:b"],
      [{ source: "npm:a", autoload: false, skills: ["x"] }],
    );
    expect(manager.getPackages()).toEqual({
      global: [{ source: "npm:a" }, { source: "npm:b" }],
      repository: [{ source: "npm:a", autoload: false, skills: ["x"] }],
    });
    expect(messagesOf(manager)).toEqual([]);
  });

  it("leaves unknown filter keys for package discovery to report", async () => {
    const manager = await loaded([{ source: "npm:a", themes: ["dark"] }]);
    expect(manager.getPackages().global).toEqual([{ source: "npm:a", themes: ["dark"] }]);
    expect(messagesOf(manager)).toEqual([]);
  });

  it("drops bad entries and names only their positions, once for each file", async () => {
    const manager = await loaded(
      ["npm:ok", 7, `${SECRET}`, `https://user:${SECRET}@host.test/o/r`, { autoload: true }],
      [{ source: "npm:ok", skills: SECRET }, "npm:ok2", { source: "npm:x", autoload: "no" }],
    );
    expect(manager.getPackages()).toEqual({
      global: [{ source: "npm:ok" }],
      repository: [{ source: "npm:ok2" }],
    });
    const messages = messagesOf(manager);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toStartWith("Packages: ignored entries 2, 3, 4, 5 in settings.json.");
    expect(messages[1]).toStartWith(
      "Packages: ignored entries 1, 3 in .coding-agent/settings.json.",
    );
    expect(JSON.stringify(manager.getSnapshot())).not.toContain(SECRET);
  });

  it("rejects autoload: false in the Global Settings File only", async () => {
    const manager = await loaded(
      [{ source: "npm:a", autoload: false }, "npm:b"],
      [{ source: "npm:a", autoload: false }],
    );
    expect(manager.getPackages()).toEqual({
      global: [{ source: "npm:b" }],
      repository: [{ source: "npm:a", autoload: false }],
    });
    expect(messagesOf(manager)).toEqual([expect.stringContaining("entry 1 in settings.json")]);
  });

  it("ignores a value that is not an array", async () => {
    const manager = await loaded("npm:a");
    expect(manager.getPackages().global).toEqual([]);
    expect(messagesOf(manager)).toEqual([
      "Ignored packages in settings.json: it must be an array.",
    ]);
  });

  it("does not read the Repository list when the Repository Settings File is not trusted", async () => {
    const manager = await SettingsManager.inMemory({ repo: { packages: ["npm:a"] } });
    expect(manager.getPackages().repository).toEqual([]);
  });

  it("shows in /settings as read only, with a safe label for each source", async () => {
    const manager = await loaded([
      "npm:@org/p@1.0.0",
      `https://host.test/o/r?token=${SECRET}`,
      "./local",
    ]);
    expect(entryOf(manager)).toMatchObject({
      section: "Packages",
      kind: "readonly",
      globalOnly: false,
      applies: "next_startup",
      showListValues: true,
      globalValue: ["npm:@org/p@1.0.0", "git:host.test/o/r", "./local"],
    });
    expect(entryOf(manager)?.readOnlyReason).toContain("settings.json");
  });

  it("shows no URL that an npm source carries as its version", async () => {
    const manager = await loaded([`npm:x@https://host.test/x.tgz?token=${SECRET}`]);
    expect(entryOf(manager)?.globalValue).toEqual(["npm:x"]);
  });

  it.each([
    [`npm:x@//host.test/x.tgz?token=${SECRET}`, "npm:x"],
    [`npm:x@1.0.0?token=${SECRET}`, "npm:x"],
    [`npm:x@1.0.0#${SECRET}`, "npm:x"],
    [`https://host.test/o/r@main?token=${SECRET}`, "git:host.test/o/r@main"],
  ])("shows no query or fragment of %s", async (source, label) => {
    const manager = await loaded([source]);
    expect(entryOf(manager)?.globalValue).toEqual([label]);
  });

  it("shows a local source without its control characters", async () => {
    const manager = await loaded(["./a\u001b[31mb"]);
    expect(entryOf(manager)?.globalValue).toEqual(["./ab"]);
  });

  it("is left out of what an Extension reads", async () => {
    const manager = await loaded(["npm:a"]);
    expect(extensionSettingsSnapshot(manager.getSettings())).not.toHaveProperty("packages");
    expect(JSON.stringify(extensionSettingsSnapshot(manager.getSettings()))).not.toContain("npm:a");
  });
});
