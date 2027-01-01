// End-to-end tests of compaction (ADR 0013): real Coding Agent processes on recorded provider
// responses, with CODING_AGENT_HOME in a temporary folder whose Settings File sets a Context Window
// of 32,000 tokens. Replay never compares a request with the recorded one, so each test reads the
// requests that the provider was sent.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { runnerChainIsClean } from "./support/ancestor-chain.ts";
import {
  COMPACTION_MODEL,
  COMPACTION_PRUNE_RUN,
  COMPACTION_RUN,
  COMPACTION_TASK_FILE,
  MANUAL_RUN,
  OVERFLOW_REFUSAL,
  PRUNE_TASK_FILE,
  prepareCompactionFolders,
} from "./support/compaction-task.ts";
import { loggedEvents } from "./support/event-log.ts";
import {
  type Agent,
  mounted,
  outcomes,
  quit,
  runCodingTask,
  STEP_MS,
  screenOf,
  sentBodies,
  startAgent,
  TEST_MS,
} from "./support/fake-tui-driver.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import {
  RELEASE_FILE_ENV_VAR,
  REPLAY_FIXTURES_ENV_VAR,
  SENT_REQUESTS_ENV_VAR,
} from "./support/recorded-provider.ts";
import { savedLines } from "./support/session-file.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const replayProvider = join(import.meta.dir, "support", "replay-provider.ts");

// `coding-agent run` is under "auto-approve", so on Linux it meets the ancestor check first.
const cleanChain = await runnerChainIsClean();

const task = (await Bun.file(COMPACTION_TASK_FILE).text()).trim();
const FOCUS = "keep the test plan";
// A line that only docs/design.md holds, and one that only docs/test-plan.md holds.
const DESIGN_LINE = "R-001: when a warehouse clerk submits";
const PLAN_LINE = "T-000: a negative stock quantity is refused";
const PRUNE_MARKER = "characters of this tool output were pruned to save context.";
// A Compaction Summary as a message. The system prompt names the tag too, so the bare tag is no sign.
const SUMMARY_MESSAGE = '"text":"<compaction_summary>';

interface Folders {
  readonly root: string;
  readonly home: string;
  readonly env: Record<string, string>;
  // Where the provider's requests are written, and the file that lets a held answer through.
  readonly sentDir: string;
  readonly releaseFile: string;
}

async function withFolders(body: (folders: Folders) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const { root, home } = await prepareCompactionFolders(directory);
    const releaseFile = join(directory, "release");
    await body({
      root,
      home,
      sentDir: join(directory, "sent"),
      releaseFile,
      env: {
        GOOGLE_API_KEY: "sk-test-credential-value",
        CODING_AGENT_HOME: home,
        CODING_AGENT_OFFLINE: "1",
        CODING_AGENT_CACHE_DIR: join(directory, "cache"),
        [RELEASE_FILE_ENV_VAR]: releaseFile,
      },
    });
  });
}

// Starts an agent for the body and leaves no process behind when a step fails.
async function withAgent(
  folders: Folders,
  fixtures: readonly string[],
  body: (agent: Agent) => Promise<void>,
  { args = [] as string[], sentDir = folders.sentDir } = {},
): Promise<void> {
  const agent = startAgent([...COMPACTION_MODEL, ...args], folders, fixtures, sentDir);
  try {
    await body(agent);
  } finally {
    await agent.stop();
  }
}

const compactions = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "compaction" ? [entry] : []));

const rowsWith = (screen: readonly string[], text: string) =>
  screen.filter((row) => row.includes(text));

async function waitForRequest(directory: string, count: number): Promise<void> {
  const last = join(directory, `request-${count}.json`);
  for (const end = Date.now() + STEP_MS; !existsSync(last); await Bun.sleep(25)) {
    if (Date.now() > end) throw new Error(`the provider never got request ${count}`);
  }
}

const AUTOMATIC_RUN = [
  COMPACTION_RUN.readDesign,
  COMPACTION_RUN.readTestPlan,
  COMPACTION_RUN.summary,
  COMPACTION_RUN.answer,
];

describe("Automatic Compaction in a Session", () => {
  it(
    "compacts once the threshold is passed and goes on from the summary and the Kept Messages",
    async () => {
      await withFolders(async (folders) => {
        const { root, home, sentDir, releaseFile } = folders;
        const fixtures = AUTOMATIC_RUN.map((fixture) =>
          fixture === COMPACTION_RUN.summary ? `held:${fixture}` : fixture,
        );
        await withAgent(folders, fixtures, async (agent) => {
          await mounted(agent);
          expect(await agent.act("session.submit", { text: task, kind: "steer" })).toMatchObject({
            ok: true,
          });
          const running = await agent.waitUntil(
            (model) => compactions(model).length > 0,
            "compaction row",
          );
          expect(rowsWith(await screenOf(running), "compaction [running, automatic]")).toHaveLength(
            1,
          );

          // Selecting the next model cannot change later requests of this Agent Run.
          expect(
            await agent.act("model.select", { provider: "google", id: "gemini-2.5-flash" }),
          ).toEqual({ ok: true });

          await Bun.write(releaseFile, "");
          const done = await agent.waitUntil(
            (model) => model.run === undefined && outcomes(model).length > 0,
            "settled Agent Run",
          );
          expect(outcomes(done)).toEqual(["succeeded"]);
          const [row, ...more] = compactions(done);
          expect(more).toEqual([]);
          expect(row).toMatchObject({ reason: "threshold", status: "completed" });
          expect(row?.contextTokensAfter).toBeLessThan(row?.contextTokensBefore ?? 0);
          expect((await screenOf(done)).join("\n")).toMatch(
            /compaction \[completed, automatic\] 20k → \d+k tokens/,
          );
          await quit(agent);
        });

        const bodies = await sentBodies(sentDir);
        expect(bodies).toHaveLength(4);
        const next = bodies[3] ?? "";
        expect(next).toContain("<compaction_summary>");
        expect(next).toContain(PLAN_LINE);
        expect(next).not.toContain(DESIGN_LINE);

        // An Automatic Compaction is stored as the two Run Events of its Agent Run, and they are
        // the only lines at version 2. A `compaction` record is a Manual Compaction's.
        const lines = await savedLines(sessionsFolder(home, root));
        const newer = lines.filter(({ schemaVersion }) => schemaVersion === 2);
        expect(newer.map(({ record, type }) => [record, type])).toEqual([
          ["event", "compaction_started"],
          ["event", "compaction_completed"],
        ]);
        expect(lines.filter(({ record }) => record === "compaction")).toEqual([]);
        expect(lines.filter(({ type }) => type === "model_turn_started")).toEqual(
          Array.from({ length: 3 }, () =>
            expect.objectContaining({
              data: expect.objectContaining({
                model: expect.objectContaining({ provider: "google", id: "gemini-3.5-flash-lite" }),
              }),
            }),
          ),
        );
      });
    },
    TEST_MS,
  );

  it(
    "redraws the compaction row on --continue and sends the compacted Transcript",
    async () => {
      await withFolders(async (folders) => {
        let before: ReturnType<typeof compactions> = [];
        await withAgent(folders, AUTOMATIC_RUN, async (agent) => {
          before = compactions(await runCodingTask(agent, task));
          await quit(agent);
        });
        expect(before).toHaveLength(1);

        const sentDir = `${folders.sentDir}-resumed`;
        await withAgent(
          folders,
          [COMPACTION_RUN.answer],
          async (agent) => {
            const resumed = await mounted(agent);
            expect(compactions(resumed)).toEqual(before);
            expect(rowsWith(await screenOf(resumed), "compaction [completed, automatic]")).toEqual([
              expect.stringContaining("20k → "),
            ]);
            await runCodingTask(agent, "Which file did you read last?");
            await quit(agent);
          },
          { args: ["--continue"], sentDir },
        );

        const [next, ...more] = await sentBodies(sentDir);
        expect(more).toEqual([]);
        expect(next).toContain("<compaction_summary>");
        expect(next).toContain(PLAN_LINE);
        expect(next).toContain("Which file did you read last?");
        expect(next).not.toContain(DESIGN_LINE);
      });
    },
    TEST_MS,
  );
});

// `/compact` is not bound to `session.compact` yet, so these ask for the Action that it will ask
// for, and `compaction.cancel` is the Action of the cancel key.
describe("Manual Compaction in a Session", () => {
  async function compactAfterTask(agent: Agent): Promise<string> {
    await runCodingTask(agent, MANUAL_RUN.task);
    const reply = (await agent.act("session.compact", { focus: FOCUS })) as {
      ok: boolean;
      compactionId: string;
    };
    expect(reply.ok).toBe(true);
    return reply.compactionId;
  }

  const savedCompactions = async ({ home, root }: Folders) =>
    (await savedLines(sessionsFolder(home, root))).filter(({ record }) => record === "compaction");

  it(
    "shows the elapsed time on a temporary row, replaces it with the compaction row and sends the focus text",
    async () => {
      await withFolders(async (folders) => {
        const fixtures = [MANUAL_RUN.readTestPlan, MANUAL_RUN.answer, `held:${MANUAL_RUN.summary}`];
        await withAgent(folders, fixtures, async (agent) => {
          await compactAfterTask(agent);
          const running = await agent.waitUntil(
            (model) => model.compaction !== undefined,
            "running compaction",
          );
          expect(
            await agent.act("model.select", { provider: "google", id: "gemini-2.5-flash" }),
          ).toEqual({
            ok: false,
            reason: { code: "compacting" },
            message: "A compaction is running; try again once it ends.",
          });
          const seconds = async () => {
            const [row] = rowsWith(await screenOf(running), "compaction [running, manual]");
            const [, minutes, rest] = /(\d+):(\d\d)/.exec(row ?? "") ?? [];
            expect(rest).toBeDefined();
            return Number(minutes) * 60 + Number(rest);
          };
          const first = await seconds();
          await Bun.sleep(1_100);
          expect(await seconds()).toBeGreaterThan(first);

          await Bun.write(folders.releaseFile, "");
          const done = await agent.waitUntil(
            (model) => model.compaction === undefined && compactions(model).length > 0,
            "compaction row",
          );
          const [row] = compactions(done);
          expect(row).toMatchObject({ reason: "manual", status: "completed" });
          const screen = await screenOf(done);
          expect(rowsWith(screen, "compaction [running")).toEqual([]);
          expect(rowsWith(screen, "compaction [completed, manual]")).toHaveLength(1);
          await quit(agent);
        });

        const summaryRequest = (await sentBodies(folders.sentDir))[2] ?? "";
        expect(summaryRequest).toContain(
          JSON.stringify(`<focus>\n${FOCUS}\n</focus>`).slice(1, -1),
        );
        expect(await savedCompactions(folders)).toMatchObject([
          { schemaVersion: 2, outcome: "completed" },
        ]);
      });
    },
    TEST_MS,
  );

  it(
    "gets a cancelled row when the cancel key is pressed",
    async () => {
      await withFolders(async (folders) => {
        const fixtures = [MANUAL_RUN.readTestPlan, MANUAL_RUN.answer, "hang"];
        await withAgent(folders, fixtures, async (agent) => {
          const compactionId = await compactAfterTask(agent);
          await waitForRequest(folders.sentDir, 3);
          expect(await agent.act("compaction.cancel", { compactionId })).toEqual({ ok: true });
          const done = await agent.waitUntil(
            (model) => model.compaction === undefined && compactions(model).length > 0,
            "cancelled compaction row",
          );
          expect(compactions(done)).toMatchObject([{ reason: "manual", status: "cancelled" }]);
          expect(rowsWith(await screenOf(done), "compaction [cancelled, manual]")).toHaveLength(1);
          await quit(agent);
        });
        expect(await savedCompactions(folders)).toMatchObject([
          { schemaVersion: 2, outcome: "cancelled" },
        ]);
      });
    },
    TEST_MS,
  );
});

describe("Overflow Recovery", () => {
  // The second Model Turn is refused before the Agent Run has passed the threshold.
  const refusedRun = async (
    fixtures: readonly string[],
    check: (done: TuiModel, bodies: string[]) => void,
  ) => {
    await withFolders(async (folders) => {
      await withAgent(folders, fixtures, async (agent) => {
        const done = await runCodingTask(agent, task);
        check(done, await sentBodies(folders.sentDir));
        await quit(agent);
      });
    });
  };

  it(
    "compacts once, retries the Model Turn and succeeds",
    async () => {
      await refusedRun(
        [
          COMPACTION_RUN.readDesign,
          OVERFLOW_REFUSAL,
          COMPACTION_RUN.summary,
          COMPACTION_RUN.answer,
        ],
        (done, bodies) => {
          expect(outcomes(done)).toEqual(["succeeded"]);
          expect(compactions(done)).toMatchObject([{ reason: "overflow", status: "completed" }]);
          expect(bodies).toHaveLength(4);
          expect(bodies[3]).toContain("<compaction_summary>");
        },
      );
    },
    TEST_MS,
  );

  it(
    "fails the Agent Run when the retried Model Turn is refused too",
    async () => {
      await refusedRun(
        [COMPACTION_RUN.readDesign, OVERFLOW_REFUSAL, COMPACTION_RUN.summary, OVERFLOW_REFUSAL],
        (done, bodies) => {
          expect(outcomes(done)).toEqual(["failed"]);
          expect(done.sessionView.at(-1)).toMatchObject({ failure: { code: "MODEL_FAILURE" } });
          expect(compactions(done)).toMatchObject([{ reason: "overflow", status: "completed" }]);
          expect(bodies).toHaveLength(4);
        },
      );
    },
    TEST_MS,
  );
});

describe.skipIf(!cleanChain)("compaction in a headless run", () => {
  async function headlessRun(
    { root, env }: Folders,
    outputDir: string,
    fixtures: readonly string[],
    {
      taskFile = COMPACTION_TASK_FILE,
      extra = {},
    }: { readonly taskFile?: string; readonly extra?: Record<string, string> } = {},
  ): Promise<void> {
    const finished = await runProcess(
      [
        ...bunLikeShebang,
        "--preload",
        replayProvider,
        cli,
        "run",
        "--task-file",
        taskFile,
        ...COMPACTION_MODEL,
        "--approval-policy",
        "auto-approve",
        "--output-dir",
        outputDir,
        "--repo-root",
        root,
      ],
      { cwd: root, env: { ...env, ...extra, [REPLAY_FIXTURES_ENV_VAR]: fixtures.join(",") } },
    );
    expect(finished.exitCode).toBe(0);
  }

  const compactionEvents = async (outputDir: string) =>
    (await loggedEvents(outputDir)).filter(({ type }) => type.startsWith("compaction_"));

  const runRecord = async (outputDir: string) => Bun.file(join(outputDir, "run.json")).json();

  it(
    "logs the compaction and records the settings, and logs none with the switch off",
    async () => {
      await withFolders(async (folders) => {
        const on = join(folders.home, "..", "on");
        const off = join(folders.home, "..", "off");
        await headlessRun(folders, on, AUTOMATIC_RUN);
        await headlessRun(
          folders,
          off,
          AUTOMATIC_RUN.filter((fixture) => fixture !== COMPACTION_RUN.summary),
          { extra: { CODING_AGENT_COMPACTION: "0" } },
        );

        expect(await compactionEvents(on)).toMatchObject([
          { schemaVersion: 2, type: "compaction_started", data: { reason: "threshold" } },
          { schemaVersion: 2, type: "compaction_completed", data: { outcome: "completed" } },
        ]);
        expect(await runRecord(on)).toMatchObject({
          compaction: { enabled: true, contextWindow: 32_000 },
        });
        expect(await compactionEvents(off)).toEqual([]);
        expect(await runRecord(off)).toMatchObject({ compaction: { enabled: false } });
      });
    },
    TEST_MS,
  );

  it(
    "logs a Tool Result Pruning outcome when pruning reaches the Pruning Goal",
    async () => {
      await withFolders(async (folders) => {
        const pruned = join(folders.home, "..", "pruned");
        const sentDir = join(folders.home, "..", "sent-pruned");
        await headlessRun(
          folders,
          pruned,
          [
            COMPACTION_PRUNE_RUN.readDesign,
            COMPACTION_PRUNE_RUN.readTestPlanHeader,
            COMPACTION_PRUNE_RUN.readTestPlan,
            COMPACTION_PRUNE_RUN.answer,
          ],
          { taskFile: PRUNE_TASK_FILE, extra: { [SENT_REQUESTS_ENV_VAR]: sentDir } },
        );

        expect(await compactionEvents(pruned)).toMatchObject([
          { schemaVersion: 2, type: "compaction_started", data: { reason: "threshold" } },
          {
            schemaVersion: 2,
            type: "compaction_completed",
            data: {
              outcome: "pruned",
              prunedToolResults: [
                {
                  index: 2,
                  providerToolCallId: expect.any(String),
                  content: expect.stringContaining(PRUNE_MARKER),
                },
              ],
              details: { prunedFailed: 0, prunedLong: 1 },
            },
          },
        ]);
        expect(await runRecord(pruned)).toMatchObject({
          compaction: { enabled: true, contextWindow: 32_000, toolResultPruning: true },
        });
        const bodies = await sentBodies(sentDir);
        expect(bodies).toHaveLength(4);
        expect(bodies[3]).toContain(PRUNE_MARKER);
        expect(bodies.some((body) => body.includes(SUMMARY_MESSAGE))).toBe(false);
      });
    },
    TEST_MS,
  );
});

// The Coding Task of MANUAL_RUN reads docs/test-plan.md, then the task file reads both documents.
// Before the third Model Turn of the second task, the Context Tokens pass the threshold of 16,000.
// The read of the first task lies before the Protected Start, and pruning it alone reaches the
// Pruning Goal of 12,800, so the port sends no summary request (ADR 0013 §18).
const PRUNED_SESSION = [
  MANUAL_RUN.readTestPlan,
  MANUAL_RUN.answer,
  COMPACTION_RUN.readDesign,
  COMPACTION_RUN.readTestPlan,
  COMPACTION_RUN.answer,
];

describe("Tool Result Pruning in a Session", () => {
  it(
    "prunes an old read instead of a summary, and resumes from the Session file to the same Transcript",
    async () => {
      await withFolders(async (folders) => {
        const { root, home, sentDir } = folders;
        let before: ReturnType<typeof compactions> = [];
        await withAgent(folders, PRUNED_SESSION, async (agent) => {
          await runCodingTask(agent, MANUAL_RUN.task);
          const done = await runCodingTask(agent, task);
          expect(outcomes(done)).toEqual(["succeeded", "succeeded"]);
          before = compactions(done);
          expect(before).toEqual([
            expect.objectContaining({ reason: "threshold", status: "pruned", prunedLong: 1 }),
          ]);
          expect((await screenOf(done)).join("\n")).toMatch(
            /compaction \[pruned, automatic\] \d+k → \d+k tokens · 1 long tool result/,
          );
          await quit(agent);
        });

        const bodies = await sentBodies(sentDir);
        expect(bodies).toHaveLength(5);
        const afterPrune = bodies[4] ?? "";
        expect(bodies.some((body) => body.includes(SUMMARY_MESSAGE))).toBe(false);
        expect(afterPrune).toContain(PRUNE_MARKER);
        // The read of the second task is a Protected Message, so it is sent whole.
        expect(afterPrune).toContain(DESIGN_LINE);

        const lines = await savedLines(sessionsFolder(home, root));
        expect(
          lines.filter(({ schemaVersion }) => schemaVersion === 4).map(({ type }) => type),
        ).toEqual(["compaction_completed"]);

        const resumedDir = `${sentDir}-resumed`;
        await withAgent(
          folders,
          [COMPACTION_RUN.answer],
          async (agent) => {
            const resumed = await mounted(agent);
            expect(compactions(resumed)).toEqual(before);
            await runCodingTask(agent, "Which file did you read last?");
            await quit(agent);
          },
          { args: ["--continue"], sentDir: resumedDir },
        );
        const [next, ...more] = await sentBodies(resumedDir);
        expect(more).toEqual([]);
        expect(next).toContain(PRUNE_MARKER);
        expect(next).not.toContain(SUMMARY_MESSAGE);
      });
    },
    TEST_MS,
  );
});
