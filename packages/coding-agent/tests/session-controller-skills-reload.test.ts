import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest } from "../src/agent-run-factory.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type SessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import {
  createSessionFile,
  type SessionFile,
  type SessionFileSystem,
} from "../src/session-file.ts";
import type { Skill } from "../src/skills.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import {
  SAVED_SESSION_ID,
  savedLines,
  sessionFileNames,
  sessionFileOptions,
} from "./support/session-file.ts";

let sandbox: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-controller-skills-reload-")));
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

async function writeSkillFile(name: string, body: string): Promise<Skill> {
  const filePath = join(sandbox, `${name}.md`);
  await Bun.write(filePath, `---\nname: ${name}\ndescription: Skill ${name}\n---\n${body}\n`);
  const canonicalFilePath = await realpath(filePath);
  return {
    name,
    description: `Skill ${name}`,
    disableModelInvocation: false,
    kind: "flat",
    filePath,
    canonicalFilePath,
    source: "user",
    confinedToRepoRoot: false,
  };
}

const passthroughInput = async (event: { readonly text: string }) => ({
  action: "continue" as const,
  text: event.text,
  transformed: false,
});

function createController(options: Partial<SessionControllerOptions> = {}) {
  const requests: AgentRunRequest[] = [];
  const agent = scriptedAgent({ requests });
  const controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: "Initial prompt",
      toolNames: ["read", "bash"],
      file: undefined,
    },
    root: sandbox,
    model: { provider: "google", id: "gemini-test" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: agent.open,
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  const resolvedApprovals = new Set<string>();
  controller.subscribe((update) => {
    updates.push(update);
    if (
      update.type === "appended" &&
      update.entry.type === "approval_requested" &&
      !resolvedApprovals.has(update.entry.data.approvalId)
    ) {
      resolvedApprovals.add(update.entry.data.approvalId);
      void controller.act("run.resolveApproval", {
        runId: update.entry.runId,
        approvalId: update.entry.data.approvalId,
        decision: "allow",
      });
    }
  });
  const notices = () =>
    updates.flatMap((update) =>
      update.type === "appended" && update.entry.type === "session_notice"
        ? [{ text: update.entry.text, tone: update.entry.tone }]
        : [],
    );
  const objectives = () =>
    updates.flatMap((update) =>
      update.type === "appended" && update.entry.type === "run_started"
        ? [update.entry.data.task.objective]
        : [],
    );
  return { requests, controller, notices, objectives };
}

async function submitAndSettle(controller: SessionController, text: string): Promise<void> {
  const reply = await controller.act("session.submit", { text, kind: "steer" });
  expect(reply.ok).toBe(true);
  await controller.idle();
}

describe("Session Controller /reload with Skills and system_prompt persistence", () => {
  it("replaces active Skills in SlashCommandRegistry and /skill:<name> expansion on /reload", async () => {
    const initialSkill = await writeSkillFile("alpha", "Alpha instructions.");
    const reloadedSkill = await writeSkillFile("beta", "Beta instructions.");

    const { requests, controller, objectives } = createController({
      skills: [initialSkill],
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "Reloaded prompt with beta",
          toolNames: ["bash", "read", "read_skill"],
          skills: [reloadedSkill],
        }),
      },
    });

    expect(controller.state().slashCommands.map((cmd) => cmd.name)).toContain("skill:alpha");
    expect(controller.state().slashCommands.map((cmd) => cmd.name)).not.toContain("skill:beta");

    const reply = await controller.act("extensions.reload", {});
    expect(reply).toEqual({ ok: true, loaded: [], failed: [], skipped: [] });

    expect(controller.state().slashCommands.map((cmd) => cmd.name)).not.toContain("skill:alpha");
    expect(controller.state().slashCommands.map((cmd) => cmd.name)).toContain("skill:beta");

    await submitAndSettle(controller, "/skill:beta run now");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.systemPrompt).toBe("Reloaded prompt with beta");
    expect(objectives()[0]).toContain("Beta instructions.");
    expect(objectives()[0]).toContain("run now");
  });

  it("updates the held pre-first-run system_prompt record on /reload without creating the file early", async () => {
    const folder = join(sandbox, "sessions");
    await mkdir(folder, { recursive: true });
    const file = createSessionFile(
      sessionFileOptions(folder, {
        systemPrompt: "Initial prompt",
        toolNames: ["read", "bash"],
      }),
    );

    const { controller } = createController({
      session: {
        id: SAVED_SESSION_ID,
        systemPrompt: "Initial prompt",
        toolNames: ["read", "bash"],
        file,
      },
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "Reloaded prompt",
          toolNames: ["read_skill", "read", "bash"],
          skills: [],
        }),
      },
    });

    const reply = await controller.act("extensions.reload", {});
    expect(reply.ok).toBe(true);
    // File is still held in memory before the first Coding Task.
    expect(await sessionFileNames(folder)).toEqual([]);

    await submitAndSettle(controller, "hello");

    const lines = await savedLines(folder);
    const prompts = lines.filter(({ record }) => record === "system_prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      schemaVersion: 1,
      record: "system_prompt",
      text: "Reloaded prompt",
      tools: ["bash", "read", "read_skill"],
    });
  });

  it("appends a new system_prompt record on /reload after the first run only when prompt or sorted tools change", async () => {
    const folder = join(sandbox, "sessions");
    await mkdir(folder, { recursive: true });
    const file = createSessionFile(
      sessionFileOptions(folder, {
        systemPrompt: "Initial prompt",
        toolNames: ["read", "bash"],
      }),
    );

    const nextPrompt = "Initial prompt";
    let nextTools = ["bash", "read"];
    const { controller } = createController({
      session: {
        id: SAVED_SESSION_ID,
        systemPrompt: "Initial prompt",
        toolNames: ["read", "bash"],
        file,
      },
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: nextPrompt,
          toolNames: nextTools,
        }),
      },
    });

    await submitAndSettle(controller, "first task");

    // Unchanged prompt and same sorted tools: must NOT append a duplicate system_prompt record.
    expect((await controller.act("extensions.reload", {})).ok).toBe(true);
    expect(
      (await savedLines(folder)).filter(({ record }) => record === "system_prompt"),
    ).toHaveLength(1);

    // Changed toolNames (even with same prompt text): must append a new system_prompt record.
    nextTools = ["read_skill", "bash", "read"];
    expect((await controller.act("extensions.reload", {})).ok).toBe(true);
    const prompts = (await savedLines(folder)).filter(({ record }) => record === "system_prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatchObject({
      schemaVersion: 1,
      record: "system_prompt",
      text: "Initial prompt",
      tools: ["bash", "read", "read_skill"],
    });
  });

  it("falls back to stopSaving() on disk I/O error while succeeding reload in memory", async () => {
    const skill = await writeSkillFile("gamma", "Gamma instructions.");
    let failAppend = false;
    const files: SessionFileSystem = {
      create: () => undefined,
      append: () => {
        if (failAppend) {
          throw Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" });
        }
      },
    };
    const file: SessionFile = createSessionFile(
      sessionFileOptions(join(sandbox, "sessions"), {
        systemPrompt: "Initial prompt",
        toolNames: ["read"],
        files,
      }),
    );

    const { requests, controller, notices } = createController({
      session: {
        id: SAVED_SESSION_ID,
        systemPrompt: "Initial prompt",
        toolNames: ["read"],
        file,
      },
      extensions: {
        dispatchInput: passthroughInput,
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "Reloaded prompt after disk full",
          toolNames: ["read", "read_skill"],
          skills: [skill],
        }),
      },
    });

    await submitAndSettle(controller, "first task");

    failAppend = true;
    const reply = await controller.act("extensions.reload", {});
    expect(reply).toEqual({ ok: true, loaded: [], failed: [], skipped: [] });
    expect(notices().map((n) => n.text)).toContain(
      "This Session is no longer saved: ENOSPC: disk full",
    );
    expect(controller.state().slashCommands.map((cmd) => cmd.name)).toContain("skill:gamma");

    // Subsequent run uses the reloaded prompt in memory without crashing.
    await submitAndSettle(controller, "second task");
    expect(requests[1]?.systemPrompt).toBe("Reloaded prompt after disk full");
  });
});
