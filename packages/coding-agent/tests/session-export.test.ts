import { describe, expect, it } from "bun:test";
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderSessionViewHtml } from "@coding-agent/tui/session-html";
import { resumeSession } from "../src/resume-session.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import { createSessionController } from "../src/session-controller.ts";
import { type ExportSessionOptions, exportSession } from "../src/session-export.ts";
import { createSessionLocks } from "../src/session-lock.ts";
import { attachTui } from "../src/tui-adapter.ts";
import { fakeTui } from "./support/fake-tui.ts";
import { noModeBits, permissionsIgnored, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import {
  compactionLine,
  compactionUsage,
  completedCompaction,
  eventLine,
  headerLine,
  promptLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
  sessionFileOptions,
  writeSessionLines,
} from "./support/session-file.ts";

const noSymlinks = await symlinksDisallowed();
const TASK = "Fix login";
const SESSION = [
  headerLine(SAVED_SESSION_ID, "/home/ana/work/shop"),
  promptLine(),
  ...runLines("run-1", TASK, "11:00"),
];

const optionsFor = (
  directory: string,
  sessionFile: string,
  overrides: Partial<ExportSessionOptions> = {},
): ExportSessionOptions => ({
  sessionFile,
  cwd: directory,
  redact: (text) => text,
  buildInfo: { version: "0.5.0", commit: "f2d17ff0c1d2e3f4" },
  now: () => "2026-12-21T09:15:42.000Z",
  ...overrides,
});

async function pageOf(
  lines: readonly string[],
  overrides: Partial<ExportSessionOptions> = {},
): Promise<string> {
  return await withTemporaryDirectory(async (directory) => {
    const sessionFile = await writeSessionLines(
      join(directory, "sessions"),
      SAVED_SESSION_ID,
      lines,
    );
    const exported = await exportSession(optionsFor(directory, sessionFile, overrides));
    if (!exported.ok) throw new Error(`refused: ${JSON.stringify(exported.reason)}`);
    return await readFile(exported.path, "utf8");
  });
}

const factsOf = (html: string) =>
  [...html.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(([, label, value]) => [label, value]);

describe("the page of exportSession", () => {
  it("shows the Session view of the Session file under the facts, in their order", async () => {
    const html = await pageOf([
      ...SESSION,
      recordLine("name", { occurredAt: "2026-12-02T10:45:00.000Z", name: "Login redirect" }),
    ]);

    expect(html).toContain("<title>Login redirect</title>");
    expect(factsOf(html)).toEqual([
      ["Session", `Login redirect (${SAVED_SESSION_ID})`],
      ["Repository", "shop"],
      ["Model", "scripted/scripted-1"],
      ["Created", "2026-12-02 10:43 UTC"],
      ["Exported", "2026-12-21 09:15 UTC"],
      ["Usage", "1 in · 1 out"],
    ]);
    expect(html).not.toContain("/home/ana");
    expect(html).toContain(TASK);
    expect(html).toContain("Done.");
    expect(html).toContain("<footer>Exported by Coding Agent 0.5.0 (f2d17ff)</footer>");
  });

  it("sums the Usage of the Session, its cost included when every part is known", async () => {
    const usage = (cost: number | undefined) => ({
      inputTokens: 200_000,
      outputTokens: 9_000,
      cachedInputTokens: 380_000,
      cacheWriteTokens: 12_000,
      ...(cost === undefined
        ? {}
        : { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } }),
    });
    const turn = (sequence: number, cost: number | undefined) =>
      eventLine("run-2", sequence, `12:00:0${sequence}`, "model_turn_completed", {
        modelTurnId: `turn-${sequence}`,
        outcome: "completed",
        usage: usage(cost),
      });
    const usageFact = async (lines: readonly string[]) =>
      factsOf(await pageOf([...SESSION.slice(0, 2), ...lines])).find(
        ([label]) => label === "Usage",
      );

    expect(await usageFact([turn(1, 0.04), turn(2, 0.0471)])).toEqual([
      "Usage",
      "400k in · 18k out · 760k cache read · 24k cache write · $0.087",
    ]);
    expect(await usageFact([turn(1, 0.04), turn(2, undefined)])).toEqual([
      "Usage",
      "400k in · 18k out · 760k cache read · 24k cache write",
    ]);
  });

  it("names a Session without a name, a Model Turn or a commit for what it is", async () => {
    const html = await pageOf(SESSION.slice(0, 2), {
      buildInfo: { version: "0.5.0", commit: null },
    });

    expect(html).toContain("<h1>Untitled Session</h1>");
    expect(factsOf(html).map(([label]) => label)).toEqual([
      "Session",
      "Repository",
      "Created",
      "Exported",
    ]);
    expect(html).toContain("<footer>Exported by Coding Agent 0.5.0 (no commit)</footer>");
  });

  it("has the compaction rows that the Session view has after resume", async () => {
    const automatic = (sequence: number, compactionId: string, reason: string, data: object) => [
      eventLine("run-2", sequence, `12:00:0${sequence}`, "compaction_started", {
        compactionId,
        reason,
      }),
      eventLine("run-2", sequence + 1, `12:00:0${sequence + 1}`, "compaction_completed", {
        compactionId,
        ...data,
      }),
    ];
    const lines = [
      ...SESSION,
      eventLine("run-2", 1, "12:00:01", "run_started", {
        task: { objective: "Add a test" },
        carriedMessages: 2,
      }),
      ...automatic(2, "automatic", "threshold", completedCompaction("Threshold notes")),
      ...automatic(4, "overflow", "overflow", completedCompaction("Overflow notes")),
      eventLine("run-2", 6, "12:00:06", "run_settled", {
        result: {
          outcome: "succeeded",
          usage: compactionUsage,
          workspaceChanged: false,
          partialChangesPossible: false,
          lastSequence: 6,
        },
      }),
      compactionLine({
        occurredAt: "2026-12-02T12:10:00.000Z",
        compactionId: "manual-1",
        ...completedCompaction("Manual notes"),
      }),
      compactionLine({
        occurredAt: "2026-12-02T12:11:00.000Z",
        compactionId: "manual-2",
        outcome: "failed",
        failure: { message: "the summary request timed out" },
      }),
    ];
    const compactionsIn = (html: string) =>
      html.match(/<section class="entry compaction">.*?<\/section>/gs) ?? [];

    await withTemporaryDirectory(async (home) => {
      const locks = createSessionLocks({ home, repoRoot: "/repo" });
      const sessionFile = await writeSessionLines(locks.folder, SAVED_SESSION_ID, [
        headerLine(SAVED_SESSION_ID, "/repo"),
        ...lines.slice(1),
      ]);
      const exported = await exportSession(optionsFor(home, sessionFile));
      if (!exported.ok) throw new Error(`refused: ${JSON.stringify(exported.reason)}`);
      const page = await readFile(exported.path, "utf8");

      const resumed = await resumeSession({
        locks,
        sessionId: SAVED_SESSION_ID,
        builtNow: sessionFileOptions(locks.folder),
        builtNowNotices: [],
        redact: (text) => text,
      });
      if (!resumed.ok) throw new Error(`refused: ${JSON.stringify(resumed.reason)}`);
      const tui = fakeTui();
      attachTui(
        createSessionController({
          session: resumed.read.open(),
          root: "/repo",
          model: { provider: "scripted", id: "scripted-1" },
          limits: RUN_LIMITS_BY_PROFILE.default,
          openRun: () => {
            throw new Error("no Agent Run in this test");
          },
        }),
        tui.render,
      );
      resumed.lock.release();
      const shown = tui.latest().sessionView.filter(({ kind }) => kind === "compaction");

      expect(shown.map((entry) => "status" in entry && entry.status)).toEqual([
        "completed",
        "completed",
        "completed",
        "failed",
      ]);
      expect(compactionsIn(page)).toEqual(
        compactionsIn(
          renderSessionViewHtml({ title: "", facts: [], sessionView: shown, footer: "" }),
        ),
      );
      expect(compactionsIn(page)).toHaveLength(4);
      for (const text of ["Threshold notes", "Overflow notes", "Manual notes", "timed out"]) {
        expect(page).toContain(text);
      }
    });
  });

  it("shows the stored reasoning of each message, also of one that was stopped", async () => {
    const reasoningLine = (text: string) =>
      recordLine("reasoning", {
        occurredAt: "2026-12-02T11:00:04.000Z",
        assistantMessageId: "message-1",
        text,
      });
    const withReasoning = (lines: readonly string[], text: string) =>
      lines.toSpliced(3, 0, reasoningLine(text));
    const html = await pageOf([
      ...SESSION.slice(0, 2),
      ...withReasoning(runLines("run-1", TASK, "11:00"), "Read the test first."),
      ...withReasoning(
        [
          ...runLines("run-2", "Go on", "12:00").slice(0, 3),
          eventLine("run-2", 5, "12:00:05", "assistant_message_completed", {
            messageId: "message-1",
            outcome: "cancelled",
            message: {
              role: "assistant",
              content: [],
              model: "scripted-1",
              finishReason: { reason: "cancelled" },
              usage: { inputTokens: 1, outputTokens: 1 },
            },
          }),
        ],
        "Look at the clock.",
      ),
    ]);
    const messages = html.match(/<section class="entry assistant">.*?<\/section>/gs) ?? [];

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatch(/\[completed\].*Read the test first\..*▸ thinking.*Done\./s);
    expect(messages[1]).toMatch(/\[cancelled\].*Look at the clock\..*▸ thinking/s);
    expect(html).toContain("Collapse thinking");
  });

  it("has no button for reasoning when the Session file holds none", async () => {
    expect(await pageOf(SESSION)).not.toContain("Collapse thinking");
  });

  it("shows an Assistant Message that is still streaming, and closes nothing", async () => {
    const html = await pageOf(SESSION.slice(0, 5));

    expect(html).toContain("assistant [streaming]");
    expect(html).not.toContain("interrupted");
  });

  it("never shows an Extension Message that the Session view hides, even as its run's task", async () => {
    const content = "hidden instruction of an Extension";
    const html = await pageOf([
      ...SESSION,
      recordLine("extension_message", {
        occurredAt: "2026-12-02T12:00:00.000Z",
        extension: "review",
        customType: "review-note",
        content,
        display: false,
        triggerTurn: true,
      }),
      ...runLines("run-2", content, "12:01"),
    ]);

    expect(html).not.toContain(content);
  });
});

describe("Extension Tool Results on the page", () => {
  const callLines = [
    ...SESSION,
    eventLine("run-2", 1, "12:00:01", "run_started", {
      task: { objective: "Record a note" },
      carriedMessages: 2,
    }),
    eventLine("run-2", 2, "12:00:02", "tool_call_queued", {
      modelTurnId: "turn-1",
      queueIndex: 0,
      toolCall: {
        id: "call-1",
        providerId: "provider-1",
        name: "audit_note",
        arguments: '{"tag":"t1"}',
      },
    }),
    eventLine("run-2", 3, "12:00:03", "tool_call_completed", {
      toolCallId: "call-1",
      outcome: "succeeded",
      result: {
        toolCallId: "call-1",
        toolName: "audit_note",
        content: "plain content",
        isError: false,
        details: { tag: "t1" },
      },
    }),
  ];
  const NOTE = "Extension results show as plain text.";

  it("are the lines of renderCall and renderResult when renderers are given", async () => {
    const html = await pageOf(callLines, {
      renderersOf: (toolName) =>
        toolName === "audit_note"
          ? {
              renderCall: { extensionId: "audit", render: () => "audit_note(t1)" },
              renderResult: {
                extensionId: "audit",
                render: (details) => [[{ text: `AUDIT ${details?.tag}`, tone: "accent" }]],
              },
            }
          : undefined,
    });

    expect(html).toContain("audit_note(t1)");
    expect(html).toContain('<span class="tone-accent">AUDIT t1</span>');
    expect(html).not.toContain(NOTE);
  });

  it("are their content text without renderers, and the page says so", async () => {
    const html = await pageOf(callLines);

    expect(html).toContain("plain content");
    expect(html).toContain(`<p class="note">${NOTE}</p>`);
  });
});

describe("a secret that the redactor knows", () => {
  const secret = "sk-top-secret-value";
  const redact = (text: string) => text.replaceAll(secret, "[redacted]");

  it("is on no part of the page, whatever wrote it there", async () => {
    const html = await pageOf(
      [
        headerLine(SAVED_SESSION_ID, `/work/${secret}`),
        promptLine(),
        ...runLines("run-1", `Use ${secret}`, "11:00", {
          model: { id: secret, name: "Scripted", provider: "scripted" },
        }),
        eventLine("run-2", 1, "12:00:01", "run_started", {
          task: { objective: "Call it" },
          carriedMessages: 2,
        }),
        eventLine("run-2", 2, "12:00:02", "tool_call_queued", {
          modelTurnId: "turn-1",
          queueIndex: 0,
          toolCall: { id: "c1", providerId: "p1", name: "audit_note", arguments: "{}" },
        }),
        eventLine("run-2", 3, "12:00:03", "assistant_message_started", {
          modelTurnId: "turn-2",
          messageId: "message-2",
        }),
        recordLine("reasoning", {
          occurredAt: "2026-12-02T12:00:04.000Z",
          assistantMessageId: "message-2",
          text: `Try ${secret}`,
        }),
        recordLine("name", { occurredAt: "2026-12-02T12:01:00.000Z", name: `About ${secret}` }),
      ],
      {
        redact,
        renderersOf: () => ({
          renderCall: { extensionId: "audit", render: () => `key ${secret}` },
        }),
      },
    );

    expect(html).not.toContain(secret);
    expect(html).toContain("<title>About [redacted]</title>");
    expect(html).toContain("Use [redacted]");
    expect(html).toContain("key [redacted]");
    expect(html).toContain("Try [redacted]");
  });

  it("is not on the page when escape sequences or control characters split it in the Session file", async () => {
    const split = "\u001b[01;31m\u001b[Ksk-\u001b[m\u001b[Ktop-\u202esecret\u0000-value";
    const html = await pageOf(
      [
        headerLine(SAVED_SESSION_ID, `/work/${split}`),
        promptLine(),
        ...runLines("run-1", `Use ${split}`, "11:00"),
        eventLine("run-2", 1, "12:00:01", "run_started", {
          task: { objective: "Search" },
          carriedMessages: 2,
        }),
        eventLine("run-2", 2, "12:00:02", "tool_call_queued", {
          modelTurnId: "turn-1",
          queueIndex: 0,
          toolCall: {
            id: "c1",
            providerId: "p1",
            name: "bash",
            arguments: JSON.stringify({ command: `echo ${split}` }),
          },
        }),
        eventLine("run-2", 3, "12:00:03", "tool_call_completed", {
          toolCallId: "c1",
          outcome: "succeeded",
          result: {
            toolCallId: "c1",
            toolName: "bash",
            content: `.env:KEY=${split}`,
            isError: false,
          },
        }),
        recordLine("name", { occurredAt: "2026-12-02T12:01:00.000Z", name: `About ${split}` }),
      ],
      { redact },
    );

    expect(html).not.toContain(secret);
    expect(html).toContain("<title>About [redacted]</title>");
    expect(html).toContain("<dd>[redacted]</dd>");
    expect(html).toContain("Use [redacted]");
    expect(html).toContain("echo [redacted]");
    expect(html).toContain(".env:KEY=[redacted]");
  });
});

describe("the file of exportSession", () => {
  const DEFAULT_NAME = `coding-agent-session-${SAVED_SESSION_ID}.html`;

  async function withSession(
    body: (session: {
      readonly directory: string;
      readonly sessionFile: string;
      readonly exportTo: (outputPath?: string) => ReturnType<typeof exportSession>;
    }) => Promise<void>,
    lines: readonly string[] = SESSION,
  ): Promise<void> {
    await withTemporaryDirectory(async (directory) => {
      const sessionFile = await writeSessionLines(
        join(directory, "sessions"),
        SAVED_SESSION_ID,
        lines,
      );
      await body({
        directory,
        sessionFile,
        exportTo: (outputPath) => exportSession(optionsFor(directory, sessionFile, { outputPath })),
      });
    });
  }

  it("has the Session's id in its default name, in the working directory", async () => {
    await withSession(async ({ directory, exportTo }) => {
      const path = join(directory, DEFAULT_NAME);
      expect(await exportTo()).toEqual({ ok: true, path });
      expect(await readFile(path, "utf8")).toStartWith("<!DOCTYPE html>");
    });
  });

  it("goes to a relative path from the working directory, or to an absolute one, in folders it creates", async () => {
    await withSession(async ({ directory, exportTo }) => {
      const relative = join(directory, "pages", "of today", "login.html");
      expect(await exportTo("pages/of today/login.html")).toEqual({ ok: true, path: relative });
      const absolute = join(directory, "elsewhere", "login.HTM");
      expect(await exportTo(absolute)).toEqual({ ok: true, path: absolute });
      for (const path of [relative, absolute]) {
        expect(await readFile(path, "utf8")).toContain(TASK);
      }
    });
  });

  it.each([
    "notes.txt",
    "page",
    "page.html.txt",
    "",
    "folder.html",
    "folder.html/",
    "missing.html/",
  ])("refuses the path %p and writes nothing", async (outputPath) => {
    await withSession(async ({ directory, exportTo }) => {
      await mkdir(join(directory, "folder.html"));
      expect(await exportTo(outputPath)).toEqual({
        ok: false,
        reason: { code: "invalid_path" },
      });
      expect((await readdir(directory)).toSorted()).toEqual(["folder.html", "sessions"]);
    });
  });

  it("replaces an earlier page and leaves no temporary file", async () => {
    await withSession(async ({ directory, sessionFile, exportTo }) => {
      const path = join(directory, "page.html");
      await writeFile(path, "something older and much longer than nothing");
      await exportTo("page.html");
      expect(await readFile(path, "utf8")).toStartWith("<!DOCTYPE html>");

      await writeFile(
        sessionFile,
        `${[...SESSION, ...runLines("run-2", "Add a test", "12:00")].join("\n")}\n`,
      );
      expect(await exportTo("page.html")).toEqual({ ok: true, path });
      expect(await readFile(path, "utf8")).toContain("Add a test");
      expect((await readdir(directory)).toSorted()).toEqual(["page.html", "sessions"]);
    });
  });

  it.skipIf(noModeBits)("is only for its owner, even over a page that was not", async () => {
    await withSession(async ({ directory, exportTo }) => {
      const path = join(directory, "page.html");
      await writeFile(path, "older", { mode: 0o644 });
      await exportTo("page.html");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    });
  });

  it.skipIf(noSymlinks)(
    "never changes the Session file, even when the path links to it",
    async () => {
      await withSession(async ({ directory, sessionFile, exportTo }) => {
        const before = await readFile(sessionFile, "utf8");
        await symlink(sessionFile, join(directory, "page.html"));
        expect(await exportTo("page.html")).toMatchObject({ ok: true });
        expect(await readFile(sessionFile, "utf8")).toBe(before);
        expect(await readFile(join(directory, "page.html"), "utf8")).toStartWith("<!DOCTYPE html>");
      });
    },
  );

  it.skipIf(permissionsIgnored)("names only the errno code of a write that fails", async () => {
    await withSession(async ({ directory, exportTo }) => {
      const locked = join(directory, "locked");
      await mkdir(locked);
      await chmod(locked, 0o500);
      expect(await exportTo("locked/page.html")).toEqual({
        ok: false,
        reason: { code: "write_failed", errno: "EACCES" },
      });
    });
  });

  it("refuses with nothing_to_export when the Session file is gone", async () => {
    await withTemporaryDirectory(async (directory) => {
      expect(await exportSession(optionsFor(directory, join(directory, "a_b.jsonl")))).toEqual({
        ok: false,
        reason: { code: "nothing_to_export" },
      });
    });
  });

  it.each([
    ["damaged", "{"],
    ["newer", JSON.stringify({ schemaVersion: 99, record: "event" })],
  ] as const)("refuses a %s Session file instead of writing a part of it", async (code, line) => {
    await withSession(
      async ({ directory, exportTo }) => {
        expect(await exportTo()).toEqual({ ok: false, reason: { code } });
        expect(await readdir(directory)).toEqual(["sessions"]);
      },
      [...SESSION, line, ...runLines("run-2", "Add a test", "12:00")],
    );
  });
});

it("leaves local Assistant Message Diagnostics out of Session Export", async () => {
  const enriched = SESSION.map((line) => {
    const entry = JSON.parse(line);
    if (entry.type === "assistant_message_completed")
      entry.data.message.diagnostics = [
        { type: "private-trace", timestamp: 1, error: { message: "internal failure" } },
      ];
    return JSON.stringify(entry);
  });
  expect(enriched.join("")).toContain("private-trace");
  expect(await pageOf(enriched)).toEqual(await pageOf(SESSION));
});
