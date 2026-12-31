import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { type ComposedSession, openSession } from "../src/open-session.ts";
import { projectSessionLogEntry } from "../src/projection.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { waitFor } from "./support/fake-tui.ts";
import { type LoopbackModel, startLoopbackModel } from "./support/loopback-model.ts";
import { savedLines } from "./support/session-file.ts";

let repoRoot: string;
let agentHome: string;
let loopback: LoopbackModel;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-reasoning-")));
  agentHome = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-home-")));
  loopback = startLoopbackModel();
  const providers = { anthropic: { baseUrl: loopback.env.ANTHROPIC_BASE_URL } };
  await writeFile(join(agentHome, "models.json"), JSON.stringify({ providers }));
});

afterEach(async () => {
  loopback.stop();
  await rm(repoRoot, { recursive: true, force: true });
  await rm(agentHome, { recursive: true, force: true });
});

async function opened(
  args: { readonly continueLatest?: true; readonly extensions?: readonly string[] } = {},
): Promise<ComposedSession> {
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const session = await openSession({
    args: {
      model: { provider: "anthropic", id: "claude-haiku-5-5" },
      repoRoot,
      approvalPolicy: "ask",
      ...args,
    },
    hasUI: false,
    cwd: repoRoot,
    env: {
      ANTHROPIC_API_KEY: loopback.env.ANTHROPIC_API_KEY,
      CODING_AGENT_HOME: agentHome,
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(agentHome, "cache"),
    },
    userHome: agentHome,
    signal: new AbortController().signal,
    launcher: launcher.launcher,
    onProgress: () => {},
  });
  if (!session.ok) throw new Error(`${session.code}: ${session.message}`);
  return session;
}

const submit = async ({ controller }: ComposedSession, text: string) =>
  expect(await controller.act("session.submit", { text, kind: "followUp" })).toMatchObject({
    ok: true,
  });

function logOf({ controller }: ComposedSession): readonly SessionLogEntry[] {
  let log: readonly SessionLogEntry[] = [];
  controller.subscribe((update) => {
    if (update.type === "opened") log = update.log;
  })();
  return log;
}

const untilIdle = ({ controller }: ComposedSession) =>
  waitFor(() => controller.state().idle, "the end of the Agent Run");

const reasoningPieces = (session: ComposedSession): string[] =>
  logOf(session).flatMap((entry) =>
    entry.type === "assistant_content_delta" && entry.data.kind === "reasoning"
      ? [entry.data.delta]
      : [],
  );

const shownMessages = (session: ComposedSession) => {
  const state = session.controller.state();
  const empty: TuiModel = { sessionView: [], session: state.session, queue: state.queue };
  const { sessionView } = logOf(session).reduce(
    (model, entry) => projectSessionLogEntry(entry, model),
    empty,
  );
  return sessionView.filter((entry) => entry.kind === "assistant");
};

const savedReasoning = async () =>
  (await savedLines(sessionsFolder(agentHome, repoRoot)))
    .filter(({ record }) => record === "reasoning")
    .map(({ text }) => text);

describe("the reasoning of a Session's Agent Run", () => {
  it("is asked for, streams in pieces, and is shown again by a resumed Session", async () => {
    loopback.willReply({ reasoning: "Read the test first.", text: "Done.", paceMs: 1 });
    const shown = [{ text: "Done.", reasoning: "Read the test first.", status: "completed" }];

    const session = await opened();
    try {
      await submit(session, "Fix the test");
      await untilIdle(session);

      expect(loopback.lastRequest().thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(reasoningPieces(session)).toEqual(["Read ", "the ", "test ", "first."]);
      expect(shownMessages(session)).toMatchObject(shown);
    } finally {
      await session.close();
    }
    expect(await savedReasoning()).toEqual(["Read the test first."]);

    const resumed = await opened({ continueLatest: true });
    try {
      expect(shownMessages(resumed)).toMatchObject(shown);
    } finally {
      await resumed.close();
    }
  });

  it("is saved apart from the answer when the person stops it halfway", async () => {
    loopback.willReply({
      reasoning: "Read the test first.",
      text: "I will go on for a long time. ".repeat(200),
      paceMs: 10,
    });

    const session = await opened();
    let stoppedText: string | undefined;
    try {
      await submit(session, "Fix the test");
      const streaming = () => shownMessages(session).at(-1);
      await waitFor(() => streaming()?.text.startsWith("I will") === true, "the answer");
      expect(await session.controller.act("run.cancel", {})).toMatchObject({ ok: true });
      await untilIdle(session);

      const stopped = streaming();
      stoppedText = stopped?.text;
      expect(stopped).toMatchObject({ status: "cancelled", reasoning: "Read the test first." });
      expect(stoppedText).not.toContain("Read the test first.");
    } finally {
      await session.close();
    }

    const resumed = await opened({ continueLatest: true });
    try {
      expect(shownMessages(resumed)).toMatchObject([
        { status: "cancelled", reasoning: "Read the test first.", text: stoppedText },
      ]);
    } finally {
      await resumed.close();
    }
  });

  it("reaches the run_event observers of an Extension", async () => {
    const probe = join(agentHome, "pieces.json");
    const extension = join(agentHome, "probe.ts");
    await writeFile(
      extension,
      [
        'import { writeFileSync } from "node:fs";',
        "export default (api) => {",
        "  const pieces = [];",
        "  api.on('run_event', ({ type, data }) => {",
        "    if (type !== 'assistant_content_delta') return;",
        "    pieces.push(data.kind + ': ' + data.delta);",
        `    writeFileSync(${JSON.stringify(probe)}, JSON.stringify(pieces));`,
        "  });",
        "};",
      ].join("\n"),
    );
    loopback.willReply({ reasoning: "Read it first.", text: "Done." });
    const seen = (): string[] => (existsSync(probe) ? JSON.parse(readFileSync(probe, "utf8")) : []);

    const session = await opened({ extensions: [extension] });
    try {
      await submit(session, "Fix the test");
      await waitFor(() => seen().length === 2, "both pieces");

      expect(seen()).toEqual(["reasoning: Read it first.", "text: Done."]);
    } finally {
      await session.close();
    }
  });

  it("has a credential replaced in the live pieces and in the saved copy", async () => {
    const credential = loopback.env.ANTHROPIC_API_KEY;
    loopback.willReply({ reasoning: `The key is ${credential} here.`, text: "Done.", paceMs: 1 });

    const session = await opened();
    try {
      await submit(session, "Fix the test");
      await untilIdle(session);

      expect(reasoningPieces(session).join("")).toBe("The key is [redacted] here.");
    } finally {
      await session.close();
    }
    expect(await savedReasoning()).toEqual(["The key is [redacted] here."]);
  });
});
