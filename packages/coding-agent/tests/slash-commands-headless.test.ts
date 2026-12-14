// `coding-agent run` takes its objective as written: Slash Commands and Prompt Templates belong to
// interactive Sessions only (ADR 0005, ADR 0014 §3.6 and §4.6).
import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { firstLine, runProcess, withTemporaryDirectory } from "./support/process.ts";
import { replayCli, replayEnv, replayModelFlags, sentBodies } from "./support/replay-cli.ts";

// Runs `coding-agent run` in a repository that holds /review as a Prompt Template and an Extension
// that registers /ship, and hands back what the provider was sent.
async function runHeadlessCli(objective: string, flags: readonly string[] = []) {
  return await withTemporaryDirectory(async (root) => {
    const repoRoot = join(root, "repo");
    const sentDir = join(root, "sent");
    const outputDir = join(root, "out");
    await mkdir(sentDir);
    await Bun.write(
      join(repoRoot, ".coding-agent", "prompts", "review.md"),
      "Please review $1 closely.",
    );
    const extension = join(root, "ship.ts");
    await Bun.write(
      extension,
      [
        "export default (api) => {",
        '  api.registerCommand("ship", {',
        '    description: "Ship it",',
        '    handler() { process.stderr.write("the command ran\\n"); },',
        "  });",
        "};",
      ].join("\n"),
    );
    const taskFile = join(root, "task.md");
    await Bun.write(taskFile, objective);

    const result = await runProcess(
      [
        ...replayCli,
        "run",
        "--task-file",
        taskFile,
        ...replayModelFlags,
        "--approval-policy",
        "auto-approve",
        "--output-dir",
        outputDir,
        "--repo-root",
        repoRoot,
        "--extension",
        extension,
        ...flags,
      ],
      { cwd: root, env: replayEnv(root, sentDir) },
    );
    return { ...result, sent: await sentBodies(sentDir) };
  });
}

describe("Slash Commands under coding-agent run", () => {
  it.each(["/review parser", "/help", "/ship now"])(
    "sends the objective %s to the model as written",
    async (objective) => {
      const { exitCode, stderr, sent } = await runHeadlessCli(objective);

      expect(exitCode).toBe(0);
      expect(sent.map((request) => request.contents)).toEqual([
        [{ role: "user", parts: [{ text: objective }] }],
      ]);
      expect(stderr).not.toContain("the command ran");
    },
    30_000,
  );

  it("accepts --no-prompt-templates and changes nothing", async () => {
    const { exitCode, sent } = await runHeadlessCli("/review parser", ["--no-prompt-templates"]);

    expect(exitCode).toBe(0);
    expect(sent.map((request) => request.contents)).toEqual([
      [{ role: "user", parts: [{ text: "/review parser" }] }],
    ]);
  }, 30_000);

  it("refuses --prompt-template with exit 2 before it asks the model", async () => {
    const { exitCode, stderr, sent } = await runHeadlessCli("/review parser", [
      "--prompt-template",
      "./review.md",
    ]);

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe('coding-agent: unknown flag "--prompt-template"');
    expect(sent).toEqual([]);
  }, 30_000);
});
