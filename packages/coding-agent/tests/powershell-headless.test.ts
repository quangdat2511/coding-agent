import { expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { runHeadless } from "../src/headless.ts";
import { parseRunArgs } from "../src/run-args.ts";
import { loggedEvents } from "./support/event-log.ts";
import { NAMED_TASK_FILE } from "./support/named-task.ts";
import { notWindows } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { inOrder, withProvider } from "./support/recorded-provider.ts";

function turn(delta: object, finish: "tool_calls" | "stop") {
  return () => {
    const chunk = (part: object, reason: string | null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`;
    return new Response(
      `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish)}data: [DONE]\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  };
}

it.skipIf(notWindows)(
  "records a real PowerShell call enabled by --tools=+powershell",
  async () => {
    await withTemporaryDirectory(async (cwd) => {
      const home = join(cwd, "home");
      const outputDir = join(cwd, "out");
      await mkdir(home);
      await mkdir(join(cwd, "repo"));
      const local = {
        variant: "chat_completions",
        baseUrl: "https://custom.example/v1",
        models: [{ id: "fixture" }],
      };
      await writeFile(join(home, "models.json"), JSON.stringify({ providers: { local } }));
      const parsed = parseRunArgs(
        [
          "run",
          "--profile",
          "default",
          "--tools=+powershell",
          "--task-file",
          NAMED_TASK_FILE,
          "--provider",
          "local",
          "--model",
          "fixture",
          "--approval-policy",
          "auto-approve",
          "--repo-root",
          join(cwd, "repo"),
          "--output-dir",
          outputDir,
        ],
        cwd,
      );
      if (!parsed.ok) throw new Error(parsed.message);
      const children = createConfiguredChildLauncher();
      if (!children.ok) throw new Error(children.message);
      const call = {
        index: 0,
        id: "call_shell",
        type: "function",
        function: {
          name: "powershell",
          arguments: JSON.stringify({ command: "[Console]::Write(6 * 7)" }),
        },
      };
      const respond = inOrder([
        turn({ tool_calls: [call] }, "tool_calls"),
        turn({ content: "Done." }, "stop"),
      ]);
      await withProvider(respond, async () => {
        let stderr = "";
        const result = await runHeadless({
          args: parsed.args,
          cwd,
          env: { CODING_AGENT_HOME: home },
          launcher: children.launcher,
          signal: new AbortController().signal,
          stdout() {},
          stderr: (text) => {
            stderr += text;
          },
        });
        if (result.exitCode !== 0) throw new Error(stderr);
        expect(await Bun.file(join(outputDir, "run.json")).json()).toMatchObject({
          profile: "default",
          provider: "local",
          tools: expect.arrayContaining(["bash", "powershell"]),
        });
        const completed = (await loggedEvents(outputDir)).find(
          (event) => event.type === "tool_call_completed",
        );
        expect(completed?.data).toMatchObject({
          outcome: "succeeded",
          result: { toolName: "powershell", content: "42\n[exit code: 0]" },
        });
      });
    });
  },
  15_000,
);
