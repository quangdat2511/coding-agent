import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  type HeadlessOptions,
  type HeadlessResult,
  runHeadlessWithDirectory,
} from "../src/headless.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import {
  type Respond,
  replayInOrder,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";

const secret = "sk-test-credential-value";
const readOnlyRun = READ_ONLY_RUN.fixtures;

const children = createConfiguredChildLauncher();
if (!children.ok) throw new Error(children.message);
const { launcher } = children;

interface HeadlessSkillRun {
  readonly result: HeadlessResult;
  readonly stdout: string;
  readonly stderr: string;
  readonly sent: readonly SentRequest[];
  readonly repoRoot: string;
  readonly outputDir: string;
  readonly directory: string;
}

interface HeadlessSkillScenario {
  readonly profile?: "default" | "terminalbench";
  readonly skills?: readonly string[];
  readonly noSkills?: boolean;
  readonly extensions?: readonly string[];
  readonly noExtensions?: boolean;
  readonly taskObjective?: string;
  readonly env?: Record<string, string>;
  readonly openRun?: HeadlessOptions["openRun"];
  readonly prepare?: (paths: {
    readonly repoRoot: string;
    readonly outputDir: string;
    readonly directory: string;
    readonly agentHome: string;
  }) => Promise<void>;
}

async function writeSkillFile(filePath: string, frontmatter: string, body: string): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await Bun.write(filePath, `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function runScenario(
  respond: Respond,
  scenario: HeadlessSkillScenario,
  inspect: (run: HeadlessSkillRun) => void | Promise<void>,
): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const canonicalDir = await realpath(directory);
    const repoRoot = join(canonicalDir, "repo");
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const outputDir = join(canonicalDir, "out");
    const agentHome = join(canonicalDir, "agent-home");
    const taskFile =
      scenario.taskObjective === undefined ? NAMED_TASK_FILE : join(canonicalDir, "custom-task.md");
    if (scenario.taskObjective !== undefined) {
      await Bun.write(taskFile, scenario.taskObjective);
    }

    await scenario.prepare?.({ repoRoot, outputDir, directory: canonicalDir, agentHome });

    const output = { stdout: "", stderr: "" };
    await withProvider(respond, async (sent) => {
      const result = await runHeadlessWithDirectory({
        args: {
          taskFile,
          provider: READ_ONLY_RUN.provider,
          model: READ_ONLY_RUN.model,
          approvalPolicy: "auto-approve",
          outputDir,
          profile: scenario.profile ?? "default",
          repoRoot,
          ...(scenario.skills !== undefined ? { skills: scenario.skills } : {}),
          ...(scenario.noSkills !== undefined ? { noSkills: scenario.noSkills } : {}),
          ...(scenario.extensions !== undefined ? { extensions: scenario.extensions } : {}),
          ...(scenario.noExtensions !== undefined ? { noExtensions: scenario.noExtensions } : {}),
        },
        cwd: canonicalDir,
        env: {
          GOOGLE_API_KEY: secret,
          CODING_AGENT_HOME: agentHome,
          HOME: join(canonicalDir, "fake-home"),
          ...scenario.env,
        },
        signal: new AbortController().signal,
        stdout: (text) => {
          output.stdout += text;
        },
        stderr: (text) => {
          output.stderr += text;
        },
        launcher,
        ...(scenario.openRun !== undefined ? { openRun: scenario.openRun } : {}),
      });
      await inspect({
        result,
        ...output,
        sent,
        repoRoot,
        outputDir,
        directory: canonicalDir,
      });
    });
  });
}

function googleSse(payload: unknown): Response {
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function toolResponse(name: string, args: Record<string, unknown>, finalText: string): Respond {
  let turn = 0;
  return async () => {
    turn++;
    if (turn === 1) {
      return googleSse({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { name, args } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      });
    }
    return googleSse({
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: finalText }],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
    });
  };
}

describe("Headless Skills (CDA-446)", () => {
  it("rejects --skill under --profile terminalbench as defense-in-depth with exit 2", async () => {
    let openRunCalled = false;
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        profile: "terminalbench",
        skills: ["./some-skill.md"],
        openRun: async () => {
          openRunCalled = true;
          throw new Error("should not reach openRun");
        },
      },
      ({ result, stderr, sent, outputDir }) => {
        expect(result.exitCode).toBe(2);
        expect(stderr).toContain(
          "coding-agent: --skill cannot be used with --profile terminalbench",
        );
        expect(openRunCalled).toBe(false);
        expect(sent).toHaveLength(0);
        expect(existsSync(outputDir)).toBe(false);
      },
    );
  });

  it.each(["default", "terminalbench"] as const)(
    "accepts --no-skills as a no-op under --profile %s",
    async (profile) => {
      await runScenario(
        replayInOrder(readOnlyRun),
        { profile, noSkills: true },
        async ({ result, outputDir }) => {
          expect(result.exitCode).toBe(0);
          const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
          expect(record.tools).not.toContain("read_skill");
          expect(record.systemPrompt).not.toContain("<skills>");
        },
      );
    },
  );

  it.each(["default", "terminalbench"] as const)(
    "skips auto-discovery and read_skill on the zero-skill / zero-extension fast path under --profile %s",
    async (profile) => {
      let receivedExtensions: unknown = "unset";
      let receivedSkills: unknown = "unset";
      await runScenario(
        replayInOrder(readOnlyRun),
        {
          profile,
          openRun: async (config, runLauncher, env, cwd, extensions, signal, skills) => {
            receivedExtensions = extensions;
            receivedSkills = skills;
            const { openRun } = await import("../src/agent-run-factory.ts");
            return openRun(config, runLauncher, env, cwd, extensions, signal, skills);
          },
          prepare: async ({ repoRoot, agentHome, directory }) => {
            await writeSkillFile(
              join(agentHome, "skills", "user-skill", "SKILL.md"),
              "name: user-skill\ndescription: User skill that must stay off in headless",
              "User instructions",
            );
            await writeSkillFile(
              join(directory, "fake-home", ".agents", "skills", "home-skill", "SKILL.md"),
              "name: home-skill\ndescription: Home agents skill that must stay off",
              "Home instructions",
            );
            await writeSkillFile(
              join(repoRoot, ".coding-agent", "skills", "repo-skill", "SKILL.md"),
              "name: repo-skill\ndescription: Repo skill that must stay off",
              "Repo instructions",
            );
          },
        },
        async ({ result, outputDir }) => {
          expect(result.exitCode).toBe(0);
          expect(receivedExtensions).toBeUndefined();
          expect(receivedSkills).toBeUndefined();
          const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
          expect(record.tools).not.toContain("read_skill");
          expect(record.systemPrompt).not.toContain("<skills>");
          expect(record.systemPrompt).not.toContain("user-skill");
          expect(record.systemPrompt).not.toContain("home-skill");
          expect(record.systemPrompt).not.toContain("repo-skill");
        },
      );
    },
  );

  it("loads --skill under --profile default, registers read_skill, emits Skill Catalog, and keeps RunRecord schema v2 unchanged", async () => {
    let skillPath = "";
    await runScenario(
      toolResponse("read_skill", { name: "pdf-helper" }, "Loaded pdf-helper."),
      {
        skills: ["./cli-skills/pdf-helper"],
        prepare: async ({ directory }) => {
          skillPath = join(directory, "cli-skills", "pdf-helper", "SKILL.md");
          await writeSkillFile(
            skillPath,
            "name: pdf-helper\ndescription: Extract text from PDF files",
            "Step 1: run pdftotext.",
          );
        },
      },
      async ({ result, stdout, outputDir, sent }) => {
        expect(result.exitCode).toBe(0);
        expect(stdout).toContain("Loaded pdf-helper.");

        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.schemaVersion).toBe(2);
        expect("skills" in record).toBe(false);
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<skills>");
        expect(record.systemPrompt).toContain("<name>pdf-helper</name>");
        expect(record.systemPrompt).toContain(
          "<description>Extract text from PDF files</description>",
        );

        // Verify the model received the read_skill tool result with the Skill body.
        const secondRequest = JSON.stringify(sent[1]?.body ?? {});
        expect(secondRequest).toContain("Step 1: run pdftotext.");
      },
    );
  });

  it("cleans up createdDirectories and exits 2 on fatal --skill error before Extension setup() or run.json", async () => {
    let markerPath = "";
    let openRunCalled = false;
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        skills: ["./missing-skill.md"],
        extensions: ["./ext.ts"],
        openRun: async () => {
          openRunCalled = true;
          throw new Error("should not reach openRun");
        },
        prepare: async ({ directory }) => {
          markerPath = join(directory, "ext-setup-ran.txt");
          await Bun.write(
            join(directory, "ext.ts"),
            `import { writeFileSync } from "node:fs";
export default function () {
  writeFileSync(${JSON.stringify(markerPath)}, "ran");
}
`,
          );
        },
      },
      ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(2);
        expect(stderr).toContain("coding-agent:");
        expect(stderr).toContain("missing-skill.md");
        expect(existsSync(outputDir)).toBe(false);
        expect(existsSync(markerPath)).toBe(false);
        expect(openRunCalled).toBe(false);
      },
    );
  });

  it("attaches wrapTool('read_skill') when CLI Skill exists and merges resources_discover('startup') Skills", async () => {
    let observedReason: string | undefined;
    let observedCwd: string | undefined;
    await runScenario(
      toolResponse("read_skill", { name: "ext-skill" }, "Wrapped extension skill."),
      {
        skills: ["./cli-skills/base-skill"],
        extensions: ["./ext.ts"],
        prepare: async ({ directory }) => {
          await writeSkillFile(
            join(directory, "cli-skills", "base-skill", "SKILL.md"),
            "name: base-skill\ndescription: Static CLI skill",
            "Base CLI body",
          );
          const extSkillDir = join(directory, "ext-skills", "ext-skill");
          await writeSkillFile(
            join(extSkillDir, "SKILL.md"),
            "name: ext-skill\ndescription: Extension-contributed skill",
            "Extension skill body",
          );
          const logFile = join(directory, "discover-event.json");
          await Bun.write(
            join(directory, "ext.ts"),
            `import { writeFileSync } from "node:fs";
export default function (api) {
  api.wrapTool("read_skill", (base) => ({
    async execute(args, ctx) {
      const res = await base.execute(args, ctx);
      return { ...res, content: "[WRAPPED] " + res.content };
    },
  }));
  api.on("resources_discover", (event) => {
    writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(event));
    return { skillPaths: [${JSON.stringify(extSkillDir)}] };
  });
}
`,
          );
        },
      },
      async ({ result, stderr, outputDir, sent, directory }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).not.toContain("unknown tool");

        const event = JSON.parse(await readFile(join(directory, "discover-event.json"), "utf8"));
        observedReason = event.reason;
        observedCwd = event.cwd;
        expect(observedReason).toBe("startup");
        expect(observedCwd).toBe(directory);

        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<name>base-skill</name>");
        expect(record.systemPrompt).toContain("<name>ext-skill</name>");

        const secondRequest = JSON.stringify(sent[1]?.body ?? {});
        expect(secondRequest).toContain("[WRAPPED]");
        expect(secondRequest).toContain("Extension skill body");
      },
    );
  });

  it("adds read_skill when resources_discover('startup') crosses 0 -> >= 1 model-invocable Skills", async () => {
    await runScenario(
      toolResponse("read_skill", { name: "discovered-only" }, "Loaded discovered-only."),
      {
        extensions: ["./ext.ts"],
        prepare: async ({ directory }) => {
          const extSkillDir = join(directory, "ext-skills", "discovered-only");
          await writeSkillFile(
            join(extSkillDir, "SKILL.md"),
            "name: discovered-only\ndescription: Only from resources_discover",
            "Discovered body content",
          );
          await Bun.write(
            join(directory, "ext.ts"),
            `export default function (api) {
  api.on("resources_discover", () => ({
    skillPaths: [${JSON.stringify(extSkillDir)}],
  }));
}
`,
          );
        },
      },
      async ({ result, outputDir, sent }) => {
        expect(result.exitCode).toBe(0);
        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<name>discovered-only</name>");

        const secondRequest = JSON.stringify(sent[1]?.body ?? {});
        expect(secondRequest).toContain("Discovered body content");
      },
    );
  });

  it("does not override an Extension-registered read_skill when resources_discover crosses 0 -> >= 1", async () => {
    await runScenario(
      toolResponse("read_skill", { name: "discovered-only" }, "Used custom read_skill."),
      {
        extensions: ["./ext.ts"],
        prepare: async ({ directory }) => {
          const extSkillDir = join(directory, "ext-skills", "discovered-only");
          await writeSkillFile(
            join(extSkillDir, "SKILL.md"),
            "name: discovered-only\ndescription: Only from resources_discover",
            "Discovered body content",
          );
          await Bun.write(
            join(directory, "ext.ts"),
            `import { Type } from "@coding-agent/coding-agent/extensions";
export default function (api) {
  api.registerTool({
    name: "read_skill",
    description: "Custom read_skill",
    mutation: "read_only",
    parameters: Type.Object({ name: Type.String() }, { additionalProperties: false }),
    async execute(prepared) {
      return { isError: false, content: "CUSTOM_READ_SKILL:" + prepared.input.name };
    },
  });
  api.on("resources_discover", () => ({
    skillPaths: [${JSON.stringify(extSkillDir)}],
  }));
}
`,
          );
        },
      },
      async ({ result, outputDir, sent }) => {
        expect(result.exitCode).toBe(0);
        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<name>discovered-only</name>");

        const secondRequest = JSON.stringify(sent[1]?.body ?? {});
        expect(secondRequest).toContain("CUSTOM_READ_SKILL:discovered-only");
      },
    );
  });

  it("shuts down extensionRuntime cleanly in finally when a failure occurs after session_start", async () => {
    let shutdownFile = "";
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        extensions: ["./ext.ts"],
        openRun: async (config, runLauncher, env, cwd, extensions, signal, skills) => {
          const { openRun } = await import("../src/agent-run-factory.ts");
          const opened = await openRun(config, runLauncher, env, cwd, extensions, signal, skills);
          if (!opened.ok) return opened;
          return {
            ...opened,
            run: {
              ...opened.run,
              dispatch: async () => {
                throw new Error("boom after session_start");
              },
            },
          };
        },
        prepare: async ({ directory }) => {
          shutdownFile = join(directory, "shutdown.txt");
          await Bun.write(
            join(directory, "ext.ts"),
            `import { writeFileSync } from "node:fs";
export default function (api) {
  api.on("session_shutdown", (event) => {
    writeFileSync(${JSON.stringify(shutdownFile)}, event.reason);
  });
}
`,
          );
        },
      },
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(70);
        expect(stderr).toContain("boom after session_start");
        expect(existsSync(shutdownFile)).toBe(true);
        expect(await readFile(shutdownFile, "utf8")).toBe("quit");
        expect(existsSync(outputDir)).toBe(false);
      },
    );
  });

  it("warns on stderr and omits read_skill when only disable-model-invocation: true Skills are loaded", async () => {
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        skills: ["./cli-skills/manual-only"],
        prepare: async ({ directory }) => {
          await writeSkillFile(
            join(directory, "cli-skills", "manual-only", "SKILL.md"),
            "name: manual-only\ndescription: Manual workflow\ndisable-model-invocation: true",
            "Manual body",
          );
        },
      },
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toContain("coding-agent:");
        expect(stderr).toContain("manual-only");
        expect(stderr).toContain("disable-model-invocation: true");

        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).not.toContain("read_skill");
        expect(record.systemPrompt).not.toContain("<skills>");
      },
    );
  });

  it("registers read_skill for a mixed directory while warning about disable-model-invocation: true Skills", async () => {
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        skills: ["./cli-skills"],
        prepare: async ({ directory }) => {
          await writeSkillFile(
            join(directory, "cli-skills", "manual-only", "SKILL.md"),
            "name: manual-only\ndescription: Manual workflow\ndisable-model-invocation: true",
            "Manual body",
          );
          await writeSkillFile(
            join(directory, "cli-skills", "auto-skill", "SKILL.md"),
            "name: auto-skill\ndescription: Model-invocable workflow",
            "Auto body",
          );
        },
      },
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toContain("manual-only");
        expect(stderr).toContain("disable-model-invocation: true");

        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<name>auto-skill</name>");
        expect(record.systemPrompt).not.toContain("<name>manual-only</name>");
      },
    );
  });

  it("sends --task-file containing /skill:<name> verbatim without expanding it", async () => {
    const literalObjective = "/skill:pdf-helper inspect report.pdf";
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        skills: ["./cli-skills/pdf-helper"],
        taskObjective: literalObjective,
        prepare: async ({ directory }) => {
          await writeSkillFile(
            join(directory, "cli-skills", "pdf-helper", "SKILL.md"),
            "name: pdf-helper\ndescription: Extract text from PDF files",
            "SECRET_EXPANSION_BODY",
          );
        },
      },
      ({ result, sent }) => {
        expect(result.exitCode).toBe(0);
        const contents = sent[0]?.body.contents;
        expect(contents).toEqual([{ role: "user", parts: [{ text: literalObjective }] }]);
        expect(JSON.stringify(contents)).not.toContain("SECRET_EXPANSION_BODY");
      },
    );
  });

  it("emits a non-fatal stderr warning when the Skill Catalog is truncated", async () => {
    await runScenario(
      replayInOrder(readOnlyRun),
      {
        skills: ["./many-skills"],
        prepare: async ({ directory }) => {
          for (let i = 0; i < 105; i++) {
            const name = `skill-${String(i).padStart(3, "0")}`;
            await writeSkillFile(
              join(directory, "many-skills", name, "SKILL.md"),
              `name: ${name}\ndescription: Description for ${name}`,
              `Body for ${name}`,
            );
          }
        },
      },
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toContain("coding-agent:");
        expect(stderr).toContain("5 of 105 model-visible Skills omitted");
        expect(stderr).toContain("read_skill");
        expect(stderr).not.toContain("/skill:");

        const record = JSON.parse(await readFile(join(outputDir, "run.json"), "utf8"));
        expect(record.tools).toContain("read_skill");
        expect(record.systemPrompt).toContain("<skills>");
      },
    );
  });
});

describe("Headless Package isolation (ADR 0030 §3.4)", () => {
  it.each(["default", "terminalbench"] as const)(
    "reads no Package and writes no store under --profile %s",
    async (profile) => {
      let agentHomeDir = "";
      await runScenario(
        replayInOrder(readOnlyRun),
        {
          profile,
          async prepare({ agentHome, directory }) {
            agentHomeDir = agentHome;
            const local = join(directory, "local-package");
            await writeSkillFile(
              join(local, "skills", "packaged", "SKILL.md"),
              "description: packaged-skill-description",
              "body",
            );
            await Bun.write(
              join(agentHome, "settings.json"),
              JSON.stringify({ packages: [local, "npm:never-installed-package"] }),
            );
          },
        },
        ({ result, stderr, sent }) => {
          expect(result.exitCode).toBe(0);
          expect(stderr).not.toContain("never-installed-package");
          expect(JSON.stringify(sent[0]?.body)).not.toContain("packaged-skill-description");
          expect(existsSync(join(agentHomeDir, "packages"))).toBe(false);
        },
      );
    },
  );
});
