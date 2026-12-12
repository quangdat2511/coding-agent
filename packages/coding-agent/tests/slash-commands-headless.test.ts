// `coding-agent run` takes its objective as written: Slash Commands and Prompt Templates belong to
// interactive Sessions only (ADR 0005, ADR 0014 §3.6 and §4.6).
import { describe, expect, it } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  withTemporaryDirectory,
} from "./support/process.ts";
import { REPLAY_FIXTURES_ENV_VAR, SENT_REQUESTS_ENV_VAR } from "./support/recorded-provider.ts";

const bin = join(import.meta.dir, "..", "src", "cli.ts");
const replayProvider = join(import.meta.dir, "support", "replay-provider.ts");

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
        ...bunLikeShebang,
        "--preload",
        replayProvider,
        bin,
        "run",
        "--task-file",
        taskFile,
        "--provider",
        READ_ONLY_RUN.provider,
        "--model",
        READ_ONLY_RUN.model,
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
      {
        cwd: root,
        env: {
          GOOGLE_API_KEY: "sk-test-credential-value",
          CODING_AGENT_HOME: join(root, "agent-home"),
          [REPLAY_FIXTURES_ENV_VAR]: "google/named-task-read-only/turn-3.txt",
          [SENT_REQUESTS_ENV_VAR]: sentDir,
        },
      },
    );
    const sent = await Promise.all(
      (await readdir(sentDir))
        .sort()
        .map(
          (file) => Bun.file(join(sentDir, file)).json() as Promise<{ readonly contents: unknown }>,
        ),
    );
    return { ...result, sent };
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
