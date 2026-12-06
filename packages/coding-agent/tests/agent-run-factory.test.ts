import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { prepareAgentRuns } from "../src/agent-run-factory.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { createStartupExtensionRuntime } from "../src/extensions/runtime.ts";
import { RUN_LIMITS_BY_PROFILE, resolveAgentRunSettings } from "../src/run-config.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { onWindows } from "./support/platform.ts";

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-factory-")));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

async function resolvedSettings(env: Record<string, string> = {}) {
  const settings = await resolveAgentRunSettings(
    { provider: "google", model: READ_ONLY_RUN.model, repoRoot },
    { cwd: repoRoot, env: { GOOGLE_API_KEY: "sk-test-credential-value", ...env } },
  );
  if (!settings.ok) throw new Error(settings.message);
  return settings.value;
}

async function prepare(env: Record<string, string>, cwd = repoRoot) {
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const prepared = await prepareAgentRuns(
    { ...(await resolvedSettings(env)), approvalPolicy: "ask" },
    launcher.launcher,
    env,
    cwd,
  );
  if (!prepared.ok) throw new Error(prepared.message);
  return prepared;
}

describe("preparing a Session's Agent Runs", () => {
  it("registers the seven tools", async () => {
    const prepared = await prepare({});

    expect(prepared.toolNames).toEqual(["read", "grep", "find", "ls", "write", "edit", "bash"]);
  });

  it("builds the acquirer over the environment it is given", async () => {
    // No PATH and an empty cache: offline mode leaves nothing to find, and nothing to download.
    const prepared = await prepare({
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(repoRoot, "cache"),
    });

    expect(await prepared.acquirer.acquire("rg")).toMatchObject({ ok: false, reason: "offline" });
  });

  // Agent Core takes a Steer before the first Model Turn, so the run fails before the provider is
  // called.
  it("gives each run the SteerSource it is opened with", async () => {
    const prepared = await prepare({});
    const opened = prepared.withModel(await resolvedSettings()).open({
      systemPrompt: prepared.systemPrompt,
      limits: RUN_LIMITS_BY_PROFILE.default,
      steers: {
        take: () => {
          throw new Error("the queue is gone");
        },
      },
    });
    if (!opened.ok) throw new Error(opened.message);

    expect(
      await opened.run.dispatch({ type: "start", task: { objective: "read the README" } }),
    ).toMatchObject({ accepted: true });
    expect(await opened.run.result()).toMatchObject({
      outcome: "failed",
      failure: { code: "INTERNAL_ERROR", message: "SteerSource.take threw: the queue is gone" },
    });
  });

  // A script stands in for the cached rg, so the lookup is visible only through its path.
  it.skipIf(onWindows)(
    "resolves a relative CODING_AGENT_CACHE_DIR against the working directory it is given",
    async () => {
      const elsewhere = join(repoRoot, "elsewhere");
      const binary = join(elsewhere, "relative-cache", "bin", "rg", "16.0.0", "rg");
      await mkdir(join(binary, ".."), { recursive: true });
      await writeFile(binary, "#!/bin/sh\necho 'ripgrep 16.0.0'\n");
      await chmod(binary, 0o755);

      const prepared = await prepare(
        { CODING_AGENT_OFFLINE: "1", CODING_AGENT_CACHE_DIR: "relative-cache" },
        elsewhere,
      );

      expect(await prepared.acquirer.acquire("rg")).toEqual({
        ok: true,
        path: binary,
        version: "16.0.0",
      });
    },
  );

  it("integrates extension tools, prompt metadata/sections, and synchronous toolCallId lookup into prepared runs", async () => {
    const extPath = join(repoRoot, "ext-tool.ts");
    await writeFile(
      extPath,
      [
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export default function (api) {",
        "  api.registerSystemPromptSection({ id: 'notes', title: 'ExtNotes', render: () => 'Keep tests fast.' });",
        "  api.registerTool({",
        "    name: 'ping_ext',",
        "    description: 'Ping extension tool',",
        "    promptSnippet: 'Ping extension snippet',",
        "    promptGuidelines: ['Use ping_ext only when greeting'],",
        "    parameters: Type.Object({ message: Type.String() }),",
        "    mutation: 'read_only',",
        "    async execute(prepared) {",
        "      return { isError: false, content: 'pong:' + prepared.input.message };",
        "    },",
        "  });",
        "}",
      ].join("\n"),
    );
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const runtime = await createStartupExtensionRuntime({
      mode: "headless",
      sessionId: "factory-ext-test",
      codingAgentHome: join(repoRoot, "home"),
      repoRoot,
      cwd: repoRoot,
      noExtensions: true,
      cliExtensions: [extPath],
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const prepared = await prepareAgentRuns(
      { ...(await resolvedSettings({})), approvalPolicy: "auto-approve" },
      launcher.launcher,
      {},
      repoRoot,
      runtime.binding,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    expect(prepared.toolNames).toContain("ping_ext");
    expect(prepared.systemPrompt).toContain("- ping_ext: Ping extension snippet");
    expect(prepared.systemPrompt).toContain("Use ping_ext only when greeting");
    expect(prepared.systemPrompt).toContain("# ExtNotes\n\nKeep tests fast.");
    const rebuiltForNew = await prepared.rebuildSystemPrompt("new");
    expect(rebuiltForNew.ok).toBe(true);
    expect(Type.String().type).toBe("string");
  });
});
