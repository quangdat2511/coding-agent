// Runs `coding-agent run` where MCP is configured, for the tests that show it takes no notice.
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOOPBACK_MODEL_FLAGS, type ModelRequest } from "./loopback-model.ts";
import {
  type McpFolders,
  repositoryFolder,
  stdioServer,
  withMcpFolders,
  writeMcpConfig,
} from "./mcp-agent.ts";
import { runProcess } from "./process.ts";

/** Checks that MCP Servers and sign-ins change nothing in what a headless run does. */
export async function expectHeadlessIgnoresMcp(
  executable: readonly string[],
  profile: "default" | "terminalbench",
): Promise<void> {
  await withMcpFolders(async (folders: McpFolders) => {
    const { directory, home, root, model, authStorePath, logPath } = folders;
    const task = join(directory, "task.md");
    await writeFile(task, "Say hello.\n");
    const run = async (): Promise<readonly ModelRequest[]> => {
      const output = join(directory, "out");
      const before = model.requests.length;
      const finished = await runProcess(
        [
          ...executable,
          "run",
          ...LOOPBACK_MODEL_FLAGS,
          ...["--task-file", task, "--approval-policy", "ask", "--profile", profile],
          ...["--output-dir", output, "--repo-root", root],
        ],
        { cwd: root, env: folders.env },
      );
      expect(finished.stderr).not.toMatch(/mcp/i);
      expect(finished.exitCode).toBe(0);
      expect(JSON.stringify(await Bun.file(join(output, "run.json")).json())).not.toMatch(/mcp/i);
      await rm(output, { recursive: true });
      return model.requests.slice(before);
    };

    const without = await run();
    expect(without).toHaveLength(1);

    const servers = await Promise.all(
      ["global", "repo"].map((name) => stdioServer(directory, name)),
    );
    await writeMcpConfig(home, { global: servers[0]?.config });
    await writeMcpConfig(repositoryFolder(folders), { repo: servers[1]?.config });
    // The interactive path would report this file.
    await writeFile(authStorePath, "{ not JSON");
    expect(await run()).toEqual(without);

    for (const server of servers) expect(await server.starts()).toEqual([]);
    expect(existsSync(logPath)).toBe(false);
  });
}
