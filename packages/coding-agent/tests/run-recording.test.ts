import { describe, expect, it } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { NAMING_SYSTEM_PROMPT } from "../src/session-name.ts";
import { runnerChainIsClean } from "./support/ancestor-chain.ts";
import { NAMED_TASK_REPO } from "./support/named-task.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  withTemporaryDirectory,
} from "./support/process.ts";
import { fixedClockReplayCli, sentBodies } from "./support/replay-cli.ts";
import {
  expectRecorded,
  type RecordedAdapter,
  recordingEnv,
  stableText,
} from "./support/run-recording.ts";

const cleanChain = await runnerChainIsClean();

interface RecordedRun {
  readonly adapter: RecordedAdapter;
  readonly credentialName: string;
  readonly flags: readonly string[];
}

const recordedRuns: RecordedRun[] = [
  {
    adapter: "anthropic",
    credentialName: "ANTHROPIC_API_KEY",
    flags: ["--provider", "anthropic", "--model", "claude-haiku-4-5"],
  },
  {
    adapter: "google",
    credentialName: "GOOGLE_API_KEY",
    flags: ["--provider", "google", "--model", "gemini-3.5-flash-lite", "--thinking", "low"],
  },
  {
    adapter: "chat-completions",
    credentialName: "OPENCODE_API_KEY",
    flags: ["--provider", "opencode", "--model", "deepseek-v4.1-flash"],
  },
];

describe("the text of a recording", () => {
  const linuxHost = { repo: "/tmp/t-1/repo", platform: "linux" } as const;
  const windowsHost = { repo: "C:\\Temp\\t-1\\repo", platform: "win32" } as const;
  const environment = (repo: string, platform: string) =>
    `Working directory: ${repo} (the repository root)\nPlatform: ${platform}\n\nNext section`;

  it("names neither the repository's folder nor the host's platform", () => {
    const stable = environment("<repo>", "<platform>");
    expect(stableText(environment("/tmp/t-1/repo", "linux"), linuxHost)).toBe(stable);
    expect(stableText(environment("C:\\Temp\\t-1\\repo", "win32"), windowsHost)).toBe(stable);
  });

  it("writes a quoted path in the repository with / on every platform", () => {
    const stable = '"<repo>/src/slugify.ts" (1 replacement applied)';
    expect(stableText('"/tmp/t-1/repo/src/slugify.ts" (1 replacement applied)', linuxHost)).toBe(
      stable,
    );
    expect(
      stableText(
        String.raw`"C:\\Temp\\t-1\\repo\\src\\slugify.ts" (1 replacement applied)`,
        windowsHost,
      ),
    ).toBe(stable);
  });

  it("keeps a platform that is not the host's and a backslash outside a path", () => {
    expect(stableText(environment("<repo>", "darwin"), linuxHost)).toBe(
      environment("<repo>", "darwin"),
    );
    expect(stableText(String.raw`replace(/[^\w\s-]/g, "")`, windowsHost)).toBe(
      String.raw`replace(/[^\w\s-]/g, "")`,
    );
  });
});

it("records a Session naming request like any other request", async () => {
  await withTemporaryDirectory(async (directory) => {
    const body = { system: NAMING_SYSTEM_PROMPT };
    const probe = join(directory, "probe.ts");
    await Bun.write(
      probe,
      `await fetch("https://provider.invalid", ${JSON.stringify({ method: "POST", body: JSON.stringify(body) })});`,
    );
    const { exitCode, stderr } = await runProcess(
      [
        ...bunLikeShebang,
        "--preload",
        join(import.meta.dir, "support", "replay-provider.ts"),
        probe,
      ],
      { cwd: directory, env: recordingEnv("anthropic", join(directory, "sent")) },
    );
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const sent: unknown[] = await sentBodies(join(directory, "sent"));
    expect(sent).toEqual([body]);
  });
});

describe.skipIf(!cleanChain)("coding-agent run, compared with its recording", () => {
  it.each(recordedRuns)(
    "sends and logs what it did when the $adapter run was recorded",
    async ({ adapter, credentialName, flags }) => {
      await withTemporaryDirectory(async (directory) => {
        const repo = join(directory, "repo");
        const outputDir = join(directory, "out");
        const sentDir = join(directory, "sent");
        await cp(NAMED_TASK_REPO, repo, { recursive: true });
        await Bun.write(join(directory, "task.md"), "Make `slugify` drop punctuation.\n");

        const { exitCode, stderr } = await runProcess(
          [
            ...fixedClockReplayCli,
            "run",
            "--task-file",
            "task.md",
            ...flags,
            "--approval-policy",
            "auto-approve",
            "--profile",
            "terminalbench",
            "--output-dir",
            outputDir,
            "--repo-root",
            repo,
          ],
          {
            cwd: directory,
            env: {
              [credentialName]: "not-a-real-credential",
              ...recordingEnv(adapter, sentDir),
            },
          },
        );
        expect(firstLine(stderr)).toBe("coding-agent: succeeded; workspace changed: yes");
        expect(exitCode).toBe(0);

        await expectRecorded(adapter, { repo, outputDir, sentDir });
      });
    },
    30_000,
  );
});
