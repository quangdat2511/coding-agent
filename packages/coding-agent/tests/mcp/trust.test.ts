import { describe, expect, it } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMcpGatedResource, mcpGatedResource } from "../../src/mcp/trust.ts";
import { startInteractiveProjectTrust } from "../../src/trust/interactive.ts";
import { symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const noSymlinks = await symlinksDisallowed();

describe("mcpGatedResource", () => {
  it("exposes id 'mcp' and label 'MCP servers' and detects repo mcp.json", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const configDir = join(repoRoot, ".coding-agent");
      await mkdir(configDir, { recursive: true });

      expect(mcpGatedResource.id).toBe("mcp");
      expect(mcpGatedResource.label).toBe("MCP servers");
      expect(await mcpGatedResource.detect(repoRoot)).toEqual([]);

      const repoMcpPath = join(configDir, "mcp.json");
      await writeFile(repoMcpPath, JSON.stringify({ mcpServers: {} }));
      expect(await mcpGatedResource.detect(repoRoot)).toEqual([repoMcpPath]);
    });
  });

  it("ignores repository-root .mcp.json fallback", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      await mkdir(repoRoot, { recursive: true });
      await writeFile(join(repoRoot, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
      expect(await mcpGatedResource.detect(repoRoot)).toEqual([]);
    });
  });

  it.skipIf(noSymlinks)(
    "rejects escaping symlinks when detecting repository mcp.json",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoRoot = join(dir, "repo");
        const outside = join(dir, "outside.json");
        await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
        await writeFile(outside, JSON.stringify({ mcpServers: {} }));
        await symlink(outside, join(repoRoot, ".coding-agent", "mcp.json"));

        expect(await mcpGatedResource.detect(repoRoot)).toEqual([]);
      });
    },
  );

  it.skipIf(noSymlinks)(
    "rejects a symlink at .coding-agent/mcp.json pointing to repoRoot itself",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoRoot = join(dir, "repo");
        await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
        await symlink(repoRoot, join(repoRoot, ".coding-agent", "mcp.json"));

        expect(await mcpGatedResource.detect(repoRoot)).toEqual([]);
      });
    },
  );

  it("does not count the Global MCP Configuration File as a Repository Gated Resource", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const home = join(repoRoot, ".coding-agent");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: {} }));

      const resource = createMcpGatedResource({ home });
      expect(await resource.detect(repoRoot)).toEqual([]);
    });
  });

  it("registers through startInteractiveProjectTrust before the first refresh", async () => {
    await withTemporaryDirectory(async (dir) => {
      const home = join(dir, "home");
      const repoRoot = join(dir, "repo");
      await mkdir(home, { recursive: true });
      await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
      const repoMcpPath = join(repoRoot, ".coding-agent", "mcp.json");
      await writeFile(repoMcpPath, JSON.stringify({ mcpServers: {} }));

      const { projectTrust } = await startInteractiveProjectTrust({
        home,
        env: {},
        repoRoot,
        sessionRoot: repoRoot,
        flags: {},
        resources: [createMcpGatedResource({ home })],
      });

      expect(projectTrust.state()).toMatchObject({
        decision: "undecided",
        ask: true,
        resources: [{ id: "mcp", label: "MCP servers", paths: [repoMcpPath] }],
      });
      expect(projectTrust.isTrusted("mcp")).toBe(false);

      expect(await projectTrust.decide("trust")).toMatchObject({ ok: true });
      expect(projectTrust.isTrusted("mcp")).toBe(true);
    });
  });
});
