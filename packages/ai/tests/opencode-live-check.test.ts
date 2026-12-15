import { expect, it } from "bun:test";
import { join } from "node:path";

it.each([
  { fixture: "success", level: "off", value: "disabled", status: 0, outcome: "tool-loop=passed" },
  { fixture: "success", level: "max", value: "max", status: 0, outcome: "tool-loop=passed" },
  {
    fixture: "ignores-off",
    level: "off",
    value: "disabled",
    status: 1,
    outcome: "off produced or sent reasoning",
  },
  {
    fixture: "wrong-key",
    level: "max",
    value: "max",
    status: 1,
    outcome: "did not call lookup with the expected key",
  },
  { fixture: "privacy", level: "max", value: "max", status: 1, outcome: "switched-model=failed" },
  {
    fixture: "reasoning-required",
    level: "max",
    value: "max",
    status: 1,
    outcome: "switched-model=refused",
  },
])(
  "checks OpenCode Go $level with the $fixture gateway fixture",
  async ({ fixture, level, value, status, outcome }) => {
    const processResult = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        join(import.meta.dir, "fixtures/opencode-live-fetch.ts"),
        join(import.meta.dir, "../examples/opencode-reasoning-tool-loop.ts"),
        "thinking",
        "deepseek-v4.1-flash",
        level,
        value,
      ],
      {
        env: {
          ...process.env,
          OPENCODE_API_KEY: "synthetic-opencode-key",
          CDA_369_FIXTURE: fixture,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(processResult.stdout).text(),
      new Response(processResult.stderr).text(),
      processResult.exited,
    ]);
    expect(stderr).toBe("");
    expect(stdout).not.toMatch(/synthetic-opencode-key|synthetic private reasoning|signed-fixture/);
    expect(stdout).toContain(outcome);
    if (fixture === "wrong-key" || fixture === "privacy" || fixture === "reasoning-required") {
      expect(stdout).toContain("A4 was skipped");
      expect(stdout).not.toContain("RESULT  candidate=");
    }
    expect(code).toBe(status);
  },
);
