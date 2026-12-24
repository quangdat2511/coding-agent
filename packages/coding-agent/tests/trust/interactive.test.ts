import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SettingsManager } from "../../src/settings/manager.ts";
import { reloadSettingsNotices } from "../../src/settings/reload.ts";
import { createProjectSettingsTrustGate } from "../../src/settings/trust.ts";
import { startInteractiveProjectTrust } from "../../src/trust/interactive.ts";
import { DiskTrustStore, TRUST_STORE_FILE_NAME } from "../../src/trust/store.ts";
import { withTemporaryDirectory } from "../support/process.ts";

// ADR 0020 §5: the Project Trust of the interactive path and the first step of `/reload`.

async function layout(directory: string) {
  const home = join(directory, "home");
  const repoRoot = join(directory, "repo");
  await mkdir(join(repoRoot, ".coding-agent", "extensions"), { recursive: true });
  await mkdir(home);
  await writeFile(join(repoRoot, ".coding-agent", "extensions", "repo.ts"), "export default 1;");
  await writeFile(
    join(repoRoot, ".coding-agent", "settings.json"),
    JSON.stringify({ steeringMode: "all" }),
  );
  return { home, repoRoot };
}

const start = (home: string, repoRoot: string) =>
  startInteractiveProjectTrust({ home, env: {}, repoRoot, sessionRoot: repoRoot, flags: {} });

describe("startInteractiveProjectTrust", () => {
  it("keeps a session-only trust across /reload, for both gates", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot } = await layout(directory);
      const trust = await start(home, repoRoot);
      const { projectTrust } = trust;
      expect(projectTrust.state()).toMatchObject({ decision: "undecided", ask: true });
      const manager = await SettingsManager.create({
        home,
        repoRoot,
        env: {},
        trustGate: createProjectSettingsTrustGate(projectTrust),
      });
      expect(manager.getSettings().steeringMode).toBe("one-at-a-time");

      expect(await projectTrust.decide("trust_session")).toMatchObject({ ok: true });
      await reloadSettingsNotices(manager, (text) => text, {
        refreshProjectTrust: () => trust.refresh(),
      });
      expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "session" });
      expect(projectTrust.isTrusted("extensions")).toBe(true);
      expect(manager.getSettings().steeringMode).toBe("all");

      await reloadSettingsNotices(manager, (text) => text, {
        refreshProjectTrust: () => trust.refresh(),
      });
      expect(projectTrust.state().source).toBe("session");
      expect(manager.getSettings().steeringMode).toBe("all");
    });
  });

  it("reads the Trust Store and defaultProjectTrust again at each refresh", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot } = await layout(directory);
      const globalFile = join(home, "settings.json");
      await writeFile(globalFile, JSON.stringify({ defaultProjectTrust: "always" }));
      const trust = await start(home, repoRoot);
      expect(trust.projectTrust.state()).toMatchObject({ decision: "trusted", source: "default" });

      await writeFile(globalFile, JSON.stringify({ defaultProjectTrust: "never" }));
      expect(await trust.refresh()).toEqual([]);
      expect(trust.projectTrust.state()).toMatchObject({
        decision: "untrusted",
        source: "default",
      });

      const saved = await new DiskTrustStore({ home }).save(repoRoot, "trusted");
      expect(saved.ok).toBe(true);
      await trust.refresh();
      expect(trust.projectTrust.state()).toMatchObject({ decision: "trusted", source: "saved" });
    });
  });

  it("gives a damaged Trust Store as one notice, and the root stays untrusted", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot } = await layout(directory);
      await writeFile(join(home, TRUST_STORE_FILE_NAME), "not json");
      const trust = await start(home, repoRoot);

      expect(trust.notices).toHaveLength(1);
      expect(trust.projectTrust.isTrusted("settings")).toBe(false);
      expect(await trust.refresh()).toEqual([]);
    });
  });

  it("registers the Gated Resources of other features before the first resolve", async () => {
    await withTemporaryDirectory(async (directory) => {
      const { home, repoRoot } = await layout(directory);
      const trust = await startInteractiveProjectTrust({
        home,
        env: {},
        repoRoot,
        sessionRoot: repoRoot,
        flags: {},
        resources: [{ id: "mcp", label: "MCP servers", detect: async () => ["mcp.json"] }],
      });

      expect(trust.projectTrust.state().resources.map(({ id }) => id)).toEqual([
        "extensions",
        "settings",
        "mcp",
      ]);
      expect(() =>
        trust.projectTrust.registerResource({ id: "late", label: "Late", detect: async () => [] }),
      ).toThrow(/before Project Trust resolves/);
    });
  });
});

describe("reloadSettingsNotices with Project Trust", () => {
  it("refreshes Project Trust before the Settings Files, and goes on when the refresh fails", async () => {
    const order: string[] = [];
    const manager = {
      reload: async () => {
        order.push("settings");
      },
      drainErrors: () => [],
    };

    expect(
      await reloadSettingsNotices(manager, (text) => text.replace("secret", "[redacted]"), {
        refreshProjectTrust: async () => {
          order.push("trust");
          return ["Trust Store notice secret"];
        },
      }),
    ).toEqual(["Trust Store notice [redacted]"]);
    expect(order).toEqual(["trust", "settings"]);

    expect(
      await reloadSettingsNotices(manager, (text) => text, {
        refreshProjectTrust: async () => {
          throw new Error("boom");
        },
      }),
    ).toEqual(["Failed to refresh Project Trust: boom"]);
    expect(order).toEqual(["trust", "settings", "settings"]);
  });
});
