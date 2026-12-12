import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonValue, RunEvent, ToolRegistry } from "@coding-agent/agent-core";
import { createWorkspaceResolver } from "@coding-agent/tools";
import { BUILD_INFO } from "../../src/build-info.ts";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { redactorOf } from "../../src/diagnostics.ts";
import {
  createExtensionEntryStore,
  MAX_EXTENSION_ENTRY_LINE_BYTES,
  prepareExtensionEntry,
} from "../../src/extensions/entries.ts";
import { createStartupExtensionRuntime } from "../../src/extensions/runtime.ts";
import { runHeadless } from "../../src/headless.ts";
import { resumeSession } from "../../src/resume-session.ts";
import { parseSavedSession } from "../../src/saved-session.ts";
import { createSessionFile, SCHEMA_VERSION } from "../../src/session-file.ts";
import { createSessionLocks } from "../../src/session-lock.ts";
import { transcriptOf } from "../../src/session-transcript.ts";
import { sessionsFolder } from "../../src/sessions-folder.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "../support/named-task.ts";
import { withTemporaryDirectory } from "../support/process.ts";
import { inOrder, type Respond, withProvider } from "../support/recorded-provider.ts";
import { savedLines, sessionFileOptions } from "../support/session-file.ts";

const children = createConfiguredChildLauncher();
if (!children.ok) throw new Error(children.message);
const { launcher } = children;

const googleTurn =
  (part: object): Respond =>
  () =>
    new Response(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [part], role: "model" }, finishReason: "STOP" }],
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );

const runStarted: RunEvent = {
  runId: "run-1",
  sequence: 1,
  occurredAt: "2026-12-06T10:00:01.000Z",
  type: "run_started",
  data: { task: { objective: "Fix login" }, carriedMessages: 0 },
};

const runSettled: RunEvent = {
  runId: "run-1",
  sequence: 2,
  occurredAt: "2026-12-06T10:00:05.000Z",
  type: "run_settled",
  data: {
    result: {
      outcome: "cancelled",
      cancellation: {},
      usage: { inputTokens: 0, outputTokens: 0 },
      workspaceChanged: false,
      partialChangesPossible: false,
      lastSequence: 2,
    },
  },
};

function createBaseTools(): ToolRegistry {
  return {
    get: () => undefined,
    list: () => [],
  };
}

describe("Extension Entry validation, bounds, and redaction", () => {
  const secret = "sk-live-secret-token-987654";
  const redact = redactorOf({ reveal: () => secret });

  it("rejects invalid customType values synchronously with zero write", () => {
    const written: unknown[] = [];
    const store = createExtensionEntryStore({
      redact,
      now: () => "2026-12-06T10:00:00.000Z",
    });
    store.setSink((entry) => written.push(entry));

    const badTypes = [
      "",
      "a".repeat(65),
      "has space",
      "has/slash",
      "has:colon",
      "bad$char",
      123 as unknown as string,
    ];
    for (const bad of badTypes) {
      expect(() => store.append("my-ext", bad, { ok: true })).toThrow(/customType/);
    }
    expect(written).toEqual([]);
    expect(store.getEntries("my-ext")).toEqual([]);
  });

  it("rejects non-JSON data synchronously with zero write", () => {
    const written: unknown[] = [];
    const store = createExtensionEntryStore({
      redact,
      now: () => "2026-12-06T10:00:00.000Z",
    });
    store.setSink((entry) => written.push(entry));

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const sparse = new Array(2);
    sparse[1] = "x";

    const invalidPayloads: unknown[] = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      10n,
      () => "fn",
      Symbol("sym"),
      circular,
      { nested: undefined },
      { bad: Number.NaN },
      new Date(),
      new Map(),
      sparse,
    ];

    for (const payload of invalidPayloads) {
      expect(() => store.append("my-ext", "state.v1", payload as JsonValue)).toThrow(/JSON/i);
    }
    expect(written).toEqual([]);
    expect(store.getEntries("my-ext")).toEqual([]);
  });

  it("enforces the 64 KiB UTF-8 serialized JSONL line limit synchronously with zero write", () => {
    const written: unknown[] = [];
    const store = createExtensionEntryStore({
      redact,
      now: () => "2026-12-06T10:00:00.000Z",
    });
    store.setSink((entry) => written.push(entry));

    // Compute exact overhead for an empty string payload.
    const emptyLine = `${JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      record: "extension_entry",
      occurredAt: "2026-12-06T10:00:00.000Z",
      extension: "my-ext",
      customType: "big.v1",
      data: "",
    })}\n`;
    const maxAsciiPayload = MAX_EXTENSION_ENTRY_LINE_BYTES - Buffer.byteLength(emptyLine, "utf8");

    // Exact 64 KiB boundary succeeds.
    expect(() => store.append("my-ext", "big.v1", "a".repeat(maxAsciiPayload))).not.toThrow();
    expect(written).toHaveLength(1);

    // 1 byte over limit throws synchronously and writes nothing.
    expect(() => store.append("my-ext", "big.v1", "a".repeat(maxAsciiPayload + 1))).toThrow(
      /exceeds 65536 byte limit/,
    );
    expect(written).toHaveLength(1);

    // Multi-byte UTF-8 characters (3 bytes each) exceeding 64 KiB also throw.
    const multiByteCount = Math.floor(maxAsciiPayload / 3) + 1;
    expect(() => store.append("my-ext", "big.v1", "€".repeat(multiByteCount))).toThrow(
      /exceeds 65536 byte limit/,
    );
    expect(written).toHaveLength(1);
  });

  it("redacts credentials in string values and property names without mutating extension or customType", () => {
    const overlapRedact = redactorOf({ reveal: () => "my-ext" });
    const entry = prepareExtensionEntry({
      extension: "my-ext",
      customType: "my-ext.v1",
      data: { [`key-${secret}`]: `token=${secret}`, nested: [secret] },
      occurredAt: "2026-12-06T10:00:00.000Z",
      redact,
    });

    expect(entry.data).toEqual({
      "key-[redacted]": "token=[redacted]",
      nested: ["[redacted]"],
    });
    expect(JSON.stringify(entry)).not.toContain(secret);

    // Even if a secret substring matches extension or customType, owner & customType stay intact in memory.
    const overlapping = prepareExtensionEntry({
      extension: "my-ext",
      customType: "my-ext.v1",
      data: { value: "my-ext" },
      occurredAt: "2026-12-06T10:00:00.000Z",
      redact: overlapRedact,
    });
    expect(overlapping.extension).toBe("my-ext");
    expect(overlapping.customType).toBe("my-ext.v1");
    expect(overlapping.data).toEqual({ value: "[redacted]" });

    // A `"__proto__"` key stays an own enumerable data property without triggering prototype mutation.
    const protoPayload = JSON.parse(
      `{"__proto__":{"token":${JSON.stringify(secret)}}}`,
    ) as JsonValue;
    const protoEntry = prepareExtensionEntry({
      extension: "my-ext",
      customType: "proto.v1",
      data: protoPayload,
      occurredAt: "2026-12-06T10:00:00.000Z",
      redact,
    });
    expect(Object.getPrototypeOf(protoEntry.data)).toBe(Object.prototype);
    expect(Object.hasOwn(protoEntry.data as object, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(protoEntry.data, "__proto__")?.value).toEqual({
      token: "[redacted]",
    });
  });

  it("isolates entries by owner extension id, filters by customType, and clones returned data", () => {
    const store = createExtensionEntryStore({
      redact: (t) => t,
      now: () => "2026-12-06T10:00:00.000Z",
    });

    store.append("ext-a", "todo.v1", { items: ["one"] });
    store.append("ext-b", "todo.v1", { items: ["other"] });
    store.append("ext-a", "note.v1", { text: "hello" });

    const aAll = store.getEntries("ext-a");
    expect(aAll).toEqual([
      { customType: "todo.v1", data: { items: ["one"] }, occurredAt: "2026-12-06T10:00:00.000Z" },
      { customType: "note.v1", data: { text: "hello" }, occurredAt: "2026-12-06T10:00:00.000Z" },
    ]);
    expect(store.getEntries("ext-a", "todo.v1")).toEqual([
      { customType: "todo.v1", data: { items: ["one"] }, occurredAt: "2026-12-06T10:00:00.000Z" },
    ]);
    expect(store.getEntries("ext-b")).toEqual([
      { customType: "todo.v1", data: { items: ["other"] }, occurredAt: "2026-12-06T10:00:00.000Z" },
    ]);
    expect(store.getEntries("ext-c")).toEqual([]);

    // Mutating returned object does not corrupt stored state.
    const firstData = aAll[0]?.data as { items: string[] } | undefined;
    firstData?.items.push("mutated");
    expect(store.getEntries("ext-a", "todo.v1")[0]?.data).toEqual({ items: ["one"] });
  });
});

describe("Session file extension_entry persistence, buffering, and ADR 0009 §4.2 parsing", () => {
  const secret = "sk-session-secret-12345";
  const redact = redactorOf({ reveal: () => secret });

  it("buffers entries before first run_started, flushes with header, appends in arrival order, and keeps schemaVersion 1", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder, { redact }));

      // Before first run_started: no file created yet.
      file.saveExtensionEntry({
        occurredAt: "2026-12-06T10:00:00.100Z",
        extension: "ext-a",
        customType: "pre.v1",
        data: { step: "before-file", token: secret },
      });
      expect(await readdir(folder)).toEqual([]);

      // First run_started flushes header, system_prompt, buffered entry, and run_started.
      file.save(runStarted);
      file.saveExtensionEntry({
        occurredAt: "2026-12-06T10:00:02.000Z",
        extension: "ext-b",
        customType: "mid.v1",
        data: { step: "during-run" },
      });
      file.save(runSettled);
      file.saveExtensionEntry({
        occurredAt: "2026-12-06T10:00:06.000Z",
        extension: "ext-a",
        customType: "post.v1",
        data: { step: "after-run" },
      });

      const lines = await savedLines(folder);
      expect(lines.every((line) => line.schemaVersion === 1)).toBe(true);
      expect(lines.map((line) => line.record)).toEqual([
        "header",
        "system_prompt",
        "extension_entry",
        "event",
        "extension_entry",
        "event",
        "extension_entry",
      ]);
      expect(lines[2]).toEqual({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T10:00:00.100Z",
        extension: "ext-a",
        customType: "pre.v1",
        data: { step: "before-file", token: "[redacted]" },
      });

      const [name] = await readdir(folder);
      const raw = await readFile(join(folder, name ?? ""));
      expect(raw.toString("utf8")).not.toContain(secret);

      const parsed = parseSavedSession(raw);
      expect(parsed?.condition).toBe("readable");
      expect(parsed?.extensionEntries).toEqual([
        {
          occurredAt: "2026-12-06T10:00:00.100Z",
          extension: "ext-a",
          customType: "pre.v1",
          data: { step: "before-file", token: "[redacted]" },
        },
        {
          occurredAt: "2026-12-06T10:00:02.000Z",
          extension: "ext-b",
          customType: "mid.v1",
          data: { step: "during-run" },
        },
        {
          occurredAt: "2026-12-06T10:00:06.000Z",
          extension: "ext-a",
          customType: "post.v1",
          data: { step: "after-run" },
        },
      ]);
      // Extension entries never appear in events, log, or transcript.
      expect(parsed?.events).toHaveLength(2);
      expect(parsed?.log).toHaveLength(2);
      expect(transcriptOf(parsed?.log ?? [])).toEqual({
        ok: true,
        transcript: [{ role: "user", content: "Fix login" }],
      });
    });
  });

  it("handles malformed extension_entry lines per ADR 0009 §4.2 (cut tail vs damaged middle)", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      file.save(runSettled);
      const [name] = await readdir(folder);
      const path = join(folder, name ?? "");
      const validRaw = await readFile(path, "utf8");

      // Malformed last line (cut tail) is ignored, keeping condition readable with cutAt set.
      const cutTail = `${validRaw}${JSON.stringify({ schemaVersion: 1, record: "extension_entry", extension: "ext-a" })}\n`;
      const parsedTail = parseSavedSession(Buffer.from(cutTail, "utf8"));
      expect(parsedTail?.condition).toBe("readable");
      expect(parsedTail?.cutAt).toBeDefined();
      expect(parsedTail?.extensionEntries).toEqual([]);

      // Malformed middle line marks the Session file damaged.
      const damagedMiddle = `${[
        ...validRaw.trim().split("\n").slice(0, 2),
        JSON.stringify({
          schemaVersion: 1,
          record: "extension_entry",
          occurredAt: "2026-12-06T10:00:00.000Z",
          extension: "ext-a",
          customType: "bad space",
          data: {},
        }),
        ...validRaw.trim().split("\n").slice(2),
      ].join("\n")}\n`;
      const parsedDamaged = parseSavedSession(Buffer.from(damagedMiddle, "utf8"));
      expect(parsedDamaged?.condition).toBe("damaged");
    });
  });
});

describe("StartupExtensionRuntime — persistence, Resume, unloaded notice, and Reload", () => {
  let rootDir: string;
  let homeDir: string;
  let repoDir: string;

  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-ext-entries-")));
    homeDir = join(rootDir, "home");
    repoDir = join(rootDir, "repo");
    await mkdir(homeDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("persists entries, rebuilds on Resume with owner isolation, preserves unloaded entries with one notice, and survives reload", async () => {
    const extAPath = join(rootDir, "ext-a.ts");
    const extBPath = join(rootDir, "ext-b.ts");
    const extASecret = "sk-ext-a-secret-value";

    await writeFile(
      extAPath,
      [
        "export const seen = [];",
        "export let capturedApi;",
        "export let capturedCtx;",
        "export default {",
        "  id: 'ext-a',",
        "  setup(api) {",
        "    capturedApi = api;",
        "    api.on('session_start', (ev, ctx) => {",
        "      capturedCtx = ctx;",
        "      seen.push({ reason: ev.reason, all: ctx.session.getEntries(), todos: ctx.session.getEntries('todo.v1') });",
        "      if (ev.reason === 'startup') {",
        `        api.appendEntry('todo.v1', { task: 'first', secret: ${JSON.stringify(extASecret)} });`,
        "        api.appendEntry('meta.v1', { count: 1 });",
        "      }",
        "    });",
        "  },",
        "};",
      ].join("\n"),
    );

    await writeFile(
      extBPath,
      [
        "export const seen = [];",
        "export default {",
        "  id: 'ext-b',",
        "  setup(api) {",
        "    api.on('session_start', (ev, ctx) => {",
        "      seen.push({ reason: ev.reason, all: ctx.session.getEntries() });",
        "      if (ev.reason === 'startup') {",
        "        api.appendEntry('state.v1', { owner: 'b', step: 1 });",
        "        api.appendEntry('state.v1', { owner: 'b', step: 2 });",
        "      }",
        "    });",
        "  },",
        "};",
      ].join("\n"),
    );

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    const redact = redactorOf({ reveal: () => extASecret });
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const locks = createSessionLocks({ home: homeDir, repoRoot: workspace.workspace.repoRoot });
    await mkdir(locks.folder, { recursive: true });
    const sessionFile = createSessionFile({
      folder: locks.folder,
      sessionId,
      createdAt: "2026-12-06T10:00:00.000Z",
      repoRoot: workspace.workspace.repoRoot,
      systemPrompt: "base prompt",
      toolNames: ["read"],
      codingAgent: BUILD_INFO,
      redact,
    });

    // --- 1. Startup with ext-a and ext-b ---
    const runtime1 = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId,
      codingAgentHome: homeDir,
      repoRoot: workspace.workspace.repoRoot,
      cwd: workspace.workspace.repoRoot,
      noExtensions: true,
      cliExtensions: [extAPath, extBPath],
      redact,
      cancelRun: async () => false,
    });
    if (runtime1.binding === undefined) throw new Error("expected binding");
    const prep1 = await runtime1.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prep1.ok) throw new Error(prep1.message);

    runtime1.bindSession({
      entries: [],
      writeEntry: (entry) => sessionFile.saveExtensionEntry(entry),
      checkUnloaded: false,
    });
    await runtime1.dispatchSessionStart("startup");

    // Pre-file entries buffered; file does not exist until first run_started.
    expect(await readdir(locks.folder).catch(() => [])).toEqual([]);
    sessionFile.save(runStarted);
    sessionFile.save(runSettled);

    const modA1 = await import(pathToFileURL(extAPath).href);
    const modB1 = await import(pathToFileURL(extBPath).href);
    // New Session returns [] on startup.
    expect(modA1.seen[0]).toEqual({ reason: "startup", all: [], todos: [] });
    expect(modB1.seen[0]).toEqual({ reason: "startup", all: [] });

    const staleApi = modA1.capturedApi;
    const staleCtx = modA1.capturedCtx;

    // --- 2. Extension Reload preserves pre-reload entries and leaves Session file untouched ---
    const fileBeforeReload = await readFile(
      join(locks.folder, (await readdir(locks.folder))[0] ?? ""),
      "utf8",
    );
    const reloadResult = await runtime1.reload(sessionId);
    expect(reloadResult.loaded.map((l) => l.id)).toEqual(["ext-a", "ext-b"]);

    const fileAfterReload = await readFile(
      join(locks.folder, (await readdir(locks.folder))[0] ?? ""),
      "utf8",
    );
    expect(fileAfterReload).toBe(fileBeforeReload);

    // Stale handles after reload throw synchronously and write nothing.
    expect(() => staleApi.appendEntry("stale.v1", { x: 1 })).toThrow(/stale/i);
    expect(() => staleCtx.session.getEntries()).toThrow(/stale/i);
    expect(await readFile(join(locks.folder, (await readdir(locks.folder))[0] ?? ""), "utf8")).toBe(
      fileBeforeReload,
    );

    const modA2 = await import(pathToFileURL(extAPath).href);
    expect(modA2.seen.at(-1)?.reason).toBe("reload");
    expect(
      modA2.seen.at(-1)?.all.map((e: { customType: string; data: unknown }) => ({
        customType: e.customType,
        data: e.data,
      })),
    ).toEqual([
      { customType: "todo.v1", data: { task: "first", secret: "[redacted]" } },
      { customType: "meta.v1", data: { count: 1 } },
    ]);
    expect(modA2.seen.at(-1)?.todos).toHaveLength(1);

    await runtime1.shutdown("quit");

    // --- 3. Resume with only ext-a loaded (ext-b unloaded) ---
    const resumed = await resumeSession({
      locks,
      sessionId,
      builtNow: { systemPrompt: "base prompt", toolNames: ["read"], codingAgent: BUILD_INFO },
      builtNowNotices: [],
      redact,
    });
    if (!resumed.ok) throw new Error(`Resume failed: ${JSON.stringify(resumed.reason)}`);
    const opened = resumed.read.open();
    try {
      const runtime2 = await createStartupExtensionRuntime({
        mode: "interactive",
        sessionId,
        codingAgentHome: homeDir,
        repoRoot: workspace.workspace.repoRoot,
        cwd: workspace.workspace.repoRoot,
        noExtensions: true,
        cliExtensions: [extAPath],
        redact,
        cancelRun: async () => false,
      });
      if (runtime2.binding === undefined) throw new Error("expected binding");
      const prep2 = await runtime2.binding.prepare({
        workspace: workspace.workspace,
        baseTools: createBaseTools(),
      });
      if (!prep2.ok) throw new Error(prep2.message);

      const resumeNotices = runtime2.bindSession({
        entries: opened.extensionEntries ?? [],
        writeEntry: (entry) => opened.file?.saveExtensionEntry(entry),
        checkUnloaded: true,
      });
      // Exactly ONE notice listing deduplicated unloaded extension id `ext-b`.
      expect(resumeNotices).toHaveLength(1);
      expect(resumeNotices[0]).toContain("ext-b");
      expect(resumeNotices[0]).not.toContain("ext-a");

      await runtime2.dispatchSessionStart("resume");
      const modA3 = await import(pathToFileURL(extAPath).href);
      expect(modA3.seen.at(-1)?.reason).toBe("resume");
      expect(modA3.seen.at(-1)?.all.map((e: { customType: string }) => e.customType)).toEqual([
        "todo.v1",
        "meta.v1",
      ]);

      await runtime2.shutdown("quit");
    } finally {
      resumed.lock.release();
    }

    // Unloaded ext-b's entries remain untouched in the Session file and return when ext-b loads again.
    const rawAfterResume = await readFile(
      join(locks.folder, (await readdir(locks.folder))[0] ?? ""),
    );
    const parsedAfterResume = parseSavedSession(rawAfterResume);
    expect(
      parsedAfterResume?.extensionEntries.filter((entry) => entry.extension === "ext-b"),
    ).toHaveLength(2);
  });
});

describe("Headless Extension Entries — in-memory only, no Session file, events.jsonl unchanged", () => {
  it("supports appendEntry and getEntries in memory across hooks and tool execute without creating a Session file", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      const homeDir = join(directory, "home");
      const outputDir = join(directory, "out");
      const snapshotPath = join(directory, "entries-snapshot.json");
      const extPath = join(directory, "headless-entries.ts");
      const secret = "sk-headless-entry-secret";

      await writeFile(
        extPath,
        [
          "import { writeFileSync } from 'node:fs';",
          "import { Type } from '@coding-agent/coding-agent/extensions';",
          `const snapshotPath = ${JSON.stringify(snapshotPath)};`,
          "export default {",
          "  id: 'headless-state',",
          "  setup(api) {",
          "    api.on('session_start', (_ev, ctx) => {",
          "      if (ctx.session.getEntries().length !== 0) throw new Error('expected empty start');",
          `      api.appendEntry('boot.v1', { secret: ${JSON.stringify(secret)} });`,
          "    });",
          "    api.registerTool({",
          "      name: 'record_note',",
          "      description: 'Record a note in extension state',",
          "      parameters: Type.Object({ text: Type.String() }),",
          "      mutation: 'read_only',",
          "      async execute(prepared, ctx) {",
          "        api.appendEntry('note.v1', { text: prepared.input.text });",
          "        const notes = ctx.session.getEntries('note.v1');",
          "        return { isError: false, content: 'count=' + notes.length };",
          "      },",
          "    });",
          "    api.on('session_shutdown', (_ev, ctx) => {",
          "      writeFileSync(snapshotPath, JSON.stringify(ctx.session.getEntries()));",
          "    });",
          "  },",
          "};",
        ].join("\n"),
      );

      let stderr = "";
      let stdout = "";
      await withProvider(
        inOrder([
          googleTurn({
            functionCall: { id: "call-1", name: "record_note", args: { text: "remember me" } },
          }),
          googleTurn({ text: "All done." }),
        ]),
        async () => {
          const res = await runHeadless({
            args: {
              taskFile: NAMED_TASK_FILE,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir,
              profile: "default",
              repoRoot,
              extensions: [extPath],
            },
            cwd: directory,
            env: { GOOGLE_API_KEY: secret, CODING_AGENT_HOME: homeDir },
            signal: new AbortController().signal,
            stdout: (t) => {
              stdout += t;
            },
            stderr: (t) => {
              stderr += t;
            },
            launcher,
          });
          expect(res.exitCode).toBe(0);
          expect(stdout).toBe("All done.\n");
        },
      );

      // In-memory entries were visible to tool execute and session_shutdown, with secret redacted.
      const captured = JSON.parse(await readFile(snapshotPath, "utf8")) as Array<{
        customType: string;
        data: unknown;
        occurredAt: string;
      }>;
      expect(captured.map(({ customType, data }) => ({ customType, data }))).toEqual([
        { customType: "boot.v1", data: { secret: "[redacted]" } },
        { customType: "note.v1", data: { text: "remember me" } },
      ]);

      // No Session file created in CODING_AGENT_HOME/sessions/.
      const folder = sessionsFolder(homeDir, repoRoot);
      expect(await readdir(folder).catch(() => [])).toEqual([]);

      // events.jsonl has no extension_entry records and does not leak secrets.
      const eventsRaw = await readFile(join(outputDir, "events.jsonl"), "utf8");
      expect(eventsRaw).not.toContain("extension_entry");
      expect(eventsRaw).not.toContain(secret);
      expect(stderr).not.toContain(secret);
    });
  });
});
