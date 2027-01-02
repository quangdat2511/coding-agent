import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { type ComposedSession, openSession } from "../src/open-session.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";

// Opening a Session runs real git commands, which take seconds on Windows.
setDefaultTimeout(30_000);

const secret = "sk-test-credential-value";
let repoRoot: string;
let home: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-trace-repo-")));
  home = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-trace-home-")));
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

async function opened(env: Record<string, string> = {}): Promise<ComposedSession> {
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  const session = await openSession({
    args: {
      model: { provider: "google", id: READ_ONLY_RUN.model },
      repoRoot,
      approvalPolicy: "ask",
      noMcp: true,
    },
    hasUI: true,
    cwd: repoRoot,
    env: {
      CODING_AGENT_HOME: home,
      GOOGLE_API_KEY: secret,
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(home, "cache"),
      ...env,
    },
    userHome: home,
    signal: new AbortController().signal,
    launcher: created.launcher,
    onProgress: () => {},
    prepareAgentRuns: scriptedAgent().prepare,
  });
  if (!session.ok) throw new Error(`${session.code}: ${session.message}`);
  return session;
}

// `/name` writes to the Session file, and each such write is one Telemetry Span.
async function saveSomething({ controller }: ComposedSession, name = "traced"): Promise<void> {
  const reply = await controller.act("session.submit", { text: `/name ${name}`, kind: "followUp" });
  if (!reply.ok) throw new Error(JSON.stringify(reply));
}

async function debugTelemetry({ controller }: ComposedSession) {
  const reply = await controller.act("debug.write", {});
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  const text = readFileSync(reply.path, "utf8");
  expect(text).not.toContain("coding_agent.session.write");
  return JSON.parse(text).telemetry;
}

const traces = () =>
  existsSync(join(home, "logs"))
    ? readdirSync(join(home, "logs")).filter((name) => name.startsWith("telemetry-"))
    : [];

async function withSession(
  env: Record<string, string>,
  check: (session: ComposedSession) => Promise<void>,
): Promise<void> {
  const session = await opened(env);
  try {
    await check(session);
  } finally {
    await session.close();
  }
}

describe("a Local Telemetry Trace of a Session", () => {
  it("is off by default", () =>
    withSession({}, async (session) => {
      await saveSomething(session);
      expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: false });
      expect(traces()).toEqual([]);
    }));

  it("is written with CODING_AGENT_TELEMETRY_TRACE=1, and /debug names its scrubbed path", () =>
    withSession({ CODING_AGENT_TELEMETRY_TRACE: "1" }, async (session) => {
      expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: true });
      await saveSomething(session);
      const [name = ""] = traces();
      expect(traces()).toHaveLength(1);
      expect(await debugTelemetry(session)).toEqual({
        localTraceEnabled: true,
        activeTracePath: join("<CODING_AGENT_HOME>", "logs", name),
      });
      const text = readFileSync(join(home, "logs", name), "utf8");
      expect(text).toContain('"name":"coding_agent.session.write"');
      expect(text).not.toContain(secret);

      const out = join(repoRoot, "report.md");
      expect(await session.controller.act("bugReport.write", { path: out })).toMatchObject({
        ok: true,
      });
      const report = readFileSync(out, "utf8");
      expect(report).toContain("enableLocalTelemetryTrace");
      expect(report).not.toContain("activeTracePath");
      expect(report).not.toContain("localTraceEnabled");
      expect(report).not.toContain(name);
    }));

  it("follows enableLocalTelemetryTrace when /settings changes it", () =>
    withSession({}, async (session) => {
      const set = (value: boolean) =>
        session.controller.act("settings.update", {
          key: "enableLocalTelemetryTrace",
          scope: "global",
          value,
        });
      const lines = () =>
        readFileSync(join(home, "logs", traces()[0] ?? ""), "utf8")
          .trimEnd()
          .split("\n").length;
      expect(await set(true)).toMatchObject({ ok: true });
      await saveSomething(session, "one");
      const before = lines();
      expect(await set(false)).toMatchObject({ ok: true });
      await saveSomething(session, "two");
      expect(lines()).toBe(before);
      expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: false });
    }));

  it("goes to CODING_AGENT_TELEMETRY_FILE, resolved against the working directory", async () => {
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ enableLocalTelemetryTrace: false }),
    );
    await withSession({ CODING_AGENT_TELEMETRY_FILE: "mine.jsonl" }, async (session) => {
      await saveSomething(session);
      expect(readFileSync(join(repoRoot, "mine.jsonl"), "utf8")).toContain("coding_agent.");
      expect(traces()).toEqual([]);
      expect(await debugTelemetry(session)).toEqual({
        localTraceEnabled: true,
        activeTracePath: join("<REPO>", "mine.jsonl"),
      });
    });
  });

  it("stays off with CODING_AGENT_TELEMETRY_TRACE=0, whatever else turns it on", async () => {
    writeFileSync(join(home, "settings.json"), JSON.stringify({ enableLocalTelemetryTrace: true }));
    const env = { CODING_AGENT_TELEMETRY_FILE: "mine.jsonl", CODING_AGENT_TELEMETRY_TRACE: "0" };
    await withSession(env, async (session) => {
      await saveSomething(session);
      expect(existsSync(join(repoRoot, "mine.jsonl"))).toBe(false);
      expect(traces()).toEqual([]);
      expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: false });
    });
  });

  for (const given of ["existing/", "existing/."]) {
    it(`refuses ${given}, which names a folder, and leaves the file existing as it is`, async () => {
      const existing = join(repoRoot, "existing");
      writeFileSync(existing, "keep me\n");
      await withSession({ CODING_AGENT_TELEMETRY_FILE: given }, async (session) => {
        await saveSomething(session, "one");
        await saveSomething(session, "two");
        expect(readFileSync(existing, "utf8")).toBe("keep me\n");
        expect(
          session.diagnosticStore.all().filter(({ code }) => code === "telemetry_file_unusable"),
        ).toHaveLength(1);
        expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: true });
      });
    });
  }

  it("records a value-free diagnostic for an unusable path and writes nothing", () =>
    withSession({ CODING_AGENT_TELEMETRY_FILE: "private-name/trace.jsonl" }, async (session) => {
      await saveSomething(session, "one");
      await saveSomething(session, "two");
      const found = session.diagnosticStore
        .all()
        .filter(({ code }) => code === "telemetry_file_unusable");
      expect(found).toHaveLength(1);
      expect(found[0]?.message).toContain("CODING_AGENT_TELEMETRY_FILE");
      expect(JSON.stringify(found)).not.toContain("private-name");
      expect(traces()).toEqual([]);
      expect(await debugTelemetry(session)).toEqual({ localTraceEnabled: true });
    }));
});
