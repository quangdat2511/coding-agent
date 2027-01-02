import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { ChildProcess, ChildProcessLauncher } from "@coding-agent/tools";
import {
  BUG_REPORT_MAX_BYTES,
  BUG_REPORT_MAX_DIAGNOSTICS,
  BUG_REPORT_MAX_PACKAGES,
  DEBUG_LOG_MAX_BYTES,
  DEBUG_LOG_RETENTION,
  runStandaloneBugReport,
  summarizeSessionLog,
  writeBugReport,
  writeDebugLog,
} from "../src/bug-report.ts";
import { parseCommandLine } from "../src/command-line.ts";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import { mcpAuthStorePath, updateMcpAuthEntry } from "../src/mcp/auth-store.ts";
import { PackageManager } from "../src/packages/manager.ts";
import type { DiagnosticStoreSnapshot, ResourceDiagnostic } from "../src/resource-diagnostics.ts";
import { createSessionController } from "../src/session-controller.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { SettingsManager } from "../src/settings/manager.ts";
import { buildSlashCommandRegistry, formatHelpGroups } from "../src/slash-commands.ts";
import { DiskTrustStore } from "../src/trust/store.ts";
import { noModeBits } from "./support/platform.ts";
import { bunLikeShebang, runProcess } from "./support/process.ts";
import {
  headerLine,
  promptLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
  writeSessionLines,
} from "./support/session-file.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "cda540-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function emptyDiagnostics(): DiagnosticStoreSnapshot {
  return {
    resourceDiagnostics: [],
    runtimeDiagnostics: [],
    droppedResourceCount: 0,
    droppedRuntimeCount: 0,
  };
}

function makeDiag(overrides: Partial<ResourceDiagnostic> & { id: string }): ResourceDiagnostic {
  return {
    timestamp: 1_700_000_000_000,
    severity: "warning",
    phase: "startup",
    subsystem: "extension",
    message: "sample diagnostic",
    ...overrides,
  };
}

describe("slash commands: /debug and /bug-report", () => {
  it("lists both in /help and shadows extension commands and prompt templates with warnings", () => {
    const { registry, notices } = buildSlashCommandRegistry({
      extensionCommands: [
        { extensionId: "ext.one", name: "debug", description: "shadowed debug" },
        { extensionId: "ext.one", name: "bug-report", description: "shadowed bug-report" },
      ],
      promptTemplates: [
        { name: "debug", description: "shadowed prompt", origin: "user" },
        { name: "bug-report", description: "shadowed prompt", origin: "repo" },
      ],
    });

    const help = formatHelpGroups(registry.entries).join("\n");
    expect(help).toContain("/debug — Write a Debug Log for this computer");
    expect(help).toContain("/bug-report [path] — Write a redacted Bug Report to share");

    expect(
      notices.some((n) => n.code === "extension_shadowed_by_builtin" && n.name === "debug"),
    ).toBe(true);
    expect(
      notices.some((n) => n.code === "extension_shadowed_by_builtin" && n.name === "bug-report"),
    ).toBe(true);
    expect(notices.some((n) => n.code === "prompt_shadowed" && n.name === "debug")).toBe(true);
    expect(notices.some((n) => n.code === "prompt_shadowed" && n.name === "bug-report")).toBe(true);
  });

  it("refuses any argument to /debug and accepts optional path for /bug-report", () => {
    const { registry } = buildSlashCommandRegistry({});
    expect(registry.lookup("/debug")).toEqual({ kind: "builtin", name: "debug" });
    expect(registry.lookup("/debug extra")).toMatchObject({
      kind: "invalid_args",
      command: "debug",
    });
    expect(registry.lookup("/bug-report")).toEqual({ kind: "builtin", name: "bug-report" });
    expect(registry.lookup("/bug-report reports/out.md")).toEqual({
      kind: "builtin",
      name: "bug-report",
      path: "reports/out.md",
    });
  });
});

describe("command-line parsing: bug-report", () => {
  it("parses flags and rejects --worktree", () => {
    const cwd = makeTempDir();
    expect(parseCommandLine(["bug-report", "--help"], cwd)).toMatchObject({
      ok: true,
      command: "help",
    });
    expect(
      parseCommandLine(
        ["bug-report", "--output", "out.md", "--session", "abc123", "--repo-root", cwd],
        cwd,
      ),
    ).toEqual({
      ok: true,
      command: "bug-report",
      args: { output: "out.md", session: "abc123", repoRoot: cwd },
    });
    expect(parseCommandLine(["bug-report", "--worktree", "wt"], cwd).ok).toBe(false);
  });
});

describe("writeDebugLog and writeBugReport", () => {
  it("writes Debug Log with telemetry seam, schemaVersion 1, 0o600, and keeps newest 5", async () => {
    const home = makeTempDir();
    const repoRoot = join(makeTempDir(), "secret-project-name");
    mkdirSync(repoRoot, { recursive: true });
    const logsDir = join(home, "logs");
    mkdirSync(logsDir, { recursive: true });
    // Keep non-debug files untouched during retention.
    const crashPath = join(logsDir, "crash-20261201T000000000Z-1-aaaa.json");
    writeFileSync(
      crashPath,
      JSON.stringify({ schemaVersion: 1, timestamp: "2026-12-01T00:00:00.000Z" }),
    );

    const redact = createAddOnlyRedactor([{ reveal: () => "sk-super-secret-token" }]).redact;
    let lastPath = "";
    for (let i = 0; i < DEBUG_LOG_RETENTION + 3; i++) {
      const res = await writeDebugLog({
        home,
        repoRoot,
        env: { TERM: "xterm-256color", CODING_AGENT_VERIFICATION_COMMAND: "should-not-appear" },
        redact,
        entryPoint: "tui:/debug",
        diagnostics: {
          resourceDiagnostics: [
            makeDiag({ id: "d1", severity: "error", message: "boom sk-super-secret-token" }),
            makeDiag({ id: "d2", severity: "info", message: "info kept in debug log" }),
          ],
          runtimeDiagnostics: [],
          droppedResourceCount: 2,
          droppedRuntimeCount: 1,
        },
        now: () => new Date(Date.UTC(2026, 11, 30, 12, 0, i)),
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        lastPath = res.path;
        expect(res.counts).toEqual({ errors: 1, collisions: 0, warnings: 0 });
      }
    }

    const debugFiles = readdirSync(logsDir).filter((f) => /^debug-.*\.json$/.test(f));
    expect(debugFiles).toHaveLength(DEBUG_LOG_RETENTION);
    expect(existsSync(crashPath)).toBe(true);

    const text = readFileSync(lastPath, "utf8");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);
    expect(text).not.toContain("sk-super-secret-token");
    expect(text).not.toContain("should-not-appear");
    const parsed = JSON.parse(text);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.telemetry).toEqual({ localTraceEnabled: false });
    expect(parsed.diagnostics.droppedResourceCount).toBe(2);
    expect(parsed.diagnostics.droppedRuntimeCount).toBe(1);
    expect(parsed.diagnostics.entries.some((e: ResourceDiagnostic) => e.severity === "info")).toBe(
      true,
    );
    if (!noModeBits) {
      expect(statSync(lastPath).mode & 0o777).toBe(0o600);
    }
  });

  it("writes Bug Report stripping repo name, user, host, AI/extension runtime error text, and omits telemetry", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const repoRoot = join(cwd, "my-private-repo-xyz");
    mkdirSync(repoRoot, { recursive: true });
    const now = new Date("2026-12-30T12:00:00.000Z");

    const crashDir = join(home, "logs");
    mkdirSync(crashDir, { recursive: true });
    writeFileSync(
      join(crashDir, "crash-20261229T120000000Z-9-beef.json"),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-12-29T12:00:00.000Z",
        trigger: "uncaughtException",
        exitCode: 70,
        runtime: { repoRootBasename: "Other secret repo", version: "0.1.0" },
        error: {
          name: "Error",
          message:
            "boom ```triple``` token=abc123 Other secret repo sessions\\Other_secret_repo-a9f101644858",
          stack: `${"S".repeat(12000)}[truncated]`,
          cause: { message: `${"M".repeat(2048)}[truncated]` },
        },
      }),
    );

    const outPath = join(cwd, "nested", "report.md");
    const diagList: ResourceDiagnostic[] = [
      makeDiag({
        id: "ai-1",
        severity: "error",
        phase: "runtime",
        subsystem: "ai",
        code: "provider_response_failure",
        message: "PRIVATE_AI_ERROR_TEXT",
        ai: {
          type: "provider_response_failure",
          timestamp: 100,
          error: { message: "PRIVATE_AI_ERROR_TEXT", stack: "PRIVATE_AI_STACK", code: "ERR_BAD" },
          details: { provider: "openai", httpStatus: 429, requestId: "req-42" },
        },
      }),
      makeDiag({
        id: "ext-rt",
        severity: "error",
        phase: "runtime",
        subsystem: "extension",
        code: "tool_call",
        origin: "ext.demo",
        message: "PRIVATE_EXT_RUNTIME_TEXT",
      }),
      makeDiag({
        id: "projection",
        phase: "runtime",
        subsystem: "projection",
        code: "tool_renderer",
        origin: "ext.demo",
        message: "renderCall failed: PRIVATE_RENDER_TEXT",
      }),
      makeDiag({
        id: "info-1",
        severity: "info",
        phase: "startup",
        subsystem: "extension",
        message: "INFO_EXCLUDED_FROM_BUG_REPORT",
      }),
    ];
    // Add > 100 warnings to verify max-100 cap and exact omittedCount.
    for (let i = 0; i < BUG_REPORT_MAX_DIAGNOSTICS + 5; i++) {
      diagList.push(makeDiag({ id: `w-${i}`, timestamp: 1000 + i, message: `warn ${i}` }));
    }

    const res = await writeBugReport({
      home,
      repoRoot,
      cwd,
      outputPath: outPath,
      env: { TERM: "xterm", OPENAI_API_KEY: "sk-env-secret" },
      redact: createAddOnlyRedactor([{ reveal: () => "sk-env-secret" }]).redact,
      entryPoint: "tui:/bug-report",
      diagnostics: {
        resourceDiagnostics: diagList,
        runtimeDiagnostics: [],
        droppedResourceCount: 0,
        droppedRuntimeCount: 0,
      },
      now: () => now,
    });

    expect(res.ok).toBe(true);
    const md = readFileSync(outPath, "utf8");
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(BUG_REPORT_MAX_BYTES);
    expect(md).toContain("Review this file before sharing");
    expect(md).not.toContain("my-private-repo-xyz");
    expect(md).not.toContain("Other secret repo");
    expect(md).not.toContain("Other_secret_repo");
    expect(md).toContain("SSSS[truncated]");
    expect(md).toContain("MMMM[truncated]");
    expect(md).toContain("another repository");
    expect(md).not.toContain("PRIVATE_AI_ERROR_TEXT");
    expect(md).not.toContain("PRIVATE_AI_STACK");
    expect(md).not.toContain("PRIVATE_EXT_RUNTIME_TEXT");
    expect(md).not.toContain("INFO_EXCLUDED_FROM_BUG_REPORT");
    expect(md).not.toContain("telemetry");
    expect(md).toContain("req-42");
    expect(md).toContain("429");
    expect(md).toContain("token=[redacted]");
    expect(md).toContain("````json");
    expect(md).toContain("- omittedCount: 8");
    expect(md).toContain("tool_renderer");
    expect(md).not.toContain("PRIVATE_RENDER_TEXT");
    if (userInfo().username.length >= 2) {
      expect(md).not.toContain(`/home/${userInfo().username}/`);
    }
    if (hostname().length >= 2 && !md.toLowerCase().includes("localhost")) {
      expect(md).not.toContain(hostname());
    }

    // Never overwrite existing file.
    const dup = await writeBugReport({
      home,
      repoRoot,
      cwd,
      outputPath: outPath,
      env: {},
      redact: (t) => t,
      entryPoint: "tui:/bug-report",
      diagnostics: emptyDiagnostics(),
      now: () => now,
    });
    expect(dup).toEqual({ ok: false, reason: { code: "file_exists" } });

    // Reject non-.md path.
    const bad = await writeBugReport({
      home,
      repoRoot,
      cwd,
      outputPath: "report.txt",
      env: {},
      redact: (t) => t,
      entryPoint: "tui:/bug-report",
      diagnostics: emptyDiagnostics(),
      now: () => now,
    });
    expect(bad).toEqual({ ok: false, reason: { code: "invalid_path" } });
  });

  it("rejects a Crash Log timestamp containing free text before rendering Markdown", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    mkdirSync(join(home, "logs"));
    const secret = "PRIVATE_TOKEN";
    writeFileSync(
      join(home, "logs", "crash-test.json"),
      JSON.stringify({ schemaVersion: 1, timestamp: `2026-12-31 (${secret})` }),
    );
    const outputPath = join(cwd, "report.md");
    const result = await writeBugReport({
      home,
      repoRoot: cwd,
      cwd,
      outputPath,
      env: {},
      redact: createAddOnlyRedactor([{ reveal: () => secret }]).redact,
      entryPoint: "cli:bug-report",
      diagnostics: emptyDiagnostics(),
    });
    expect(result.ok).toBe(true);
    const report = readFileSync(outputPath, "utf8");
    expect(report).not.toContain(secret);
    expect(report).toContain("invalid_timestamp");
  });

  it("preserves numeric counts for tool names inherited from Object.prototype", async () => {
    const session = summarizeSessionLog(
      "session",
      ["__proto__", "constructor", "constructor"].map((name, sequence) => ({
        type: "tool_call_queued" as const,
        runId: "run",
        sequence,
        occurredAt: "2026-12-31T00:00:00.000Z",
        data: {
          modelTurnId: "turn",
          queueIndex: sequence,
          toolCall: { id: String(sequence), providerId: "p", name, arguments: "{}" },
        },
      })),
    );
    const result = await writeDebugLog({
      home: makeTempDir(),
      repoRoot: makeTempDir(),
      env: {},
      redact: (text) => text,
      entryPoint: "tui:/debug",
      diagnostics: emptyDiagnostics(),
      session,
    });
    if (!result.ok) throw new Error(result.reason.code);
    const log = JSON.parse(readFileSync(result.path, "utf8"));
    expect(Object.entries(log.session.toolCallsByName)).toEqual([
      ["__proto__", 1],
      ["constructor", 2],
    ]);
  });

  it("mentions Crash Log older than 7 days by timestamp only", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const crashDir = join(home, "logs");
    mkdirSync(crashDir, { recursive: true });
    writeFileSync(
      join(crashDir, "crash-20261201T000000000Z-1-abcd.json"),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
        error: { name: "Error", message: "OLD_CRASH_SECRET_TEXT" },
      }),
    );
    const outPath = join(cwd, "old.md");
    const res = await writeBugReport({
      home,
      repoRoot: cwd,
      cwd,
      outputPath: outPath,
      env: {},
      redact: (t) => t,
      entryPoint: "cli:bug-report",
      diagnostics: emptyDiagnostics(),
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });
    expect(res.ok).toBe(true);
    const md = readFileSync(outPath, "utf8");
    expect(md).toContain("older than 7 days");
    expect(md).toContain("2026-12-01T00:00:00.000Z");
    expect(md).not.toContain("OLD_CRASH_SECRET_TEXT");
  });

  it("returns write_failed cleanly on injected EBUSY/EPERM without throwing or blocking retries", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const busy = await writeDebugLog({
      home,
      repoRoot: cwd,
      env: {},
      redact: (t) => t,
      entryPoint: "tui:/debug",
      diagnostics: emptyDiagnostics(),
      createFile: () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    expect(busy).toEqual({ ok: false, reason: { code: "write_failed", errno: "EBUSY" } });

    const perm = await writeBugReport({
      home,
      repoRoot: cwd,
      cwd,
      outputPath: join(cwd, "perm.md"),
      env: {},
      redact: (t) => t,
      entryPoint: "tui:/bug-report",
      diagnostics: emptyDiagnostics(),
      createFile: () => {
        throw Object.assign(new Error("perm"), { code: "EPERM" });
      },
    });
    expect(perm).toEqual({ ok: false, reason: { code: "write_failed", errno: "EPERM" } });
  });
});

describe("SessionController debug.write and bugReport.write", () => {
  it("works without a saved Session file or selected model", async () => {
    const controller = createSessionController({
      session: { id: "sess-1", systemPrompt: "" },
      root: "/tmp/repo",
      limits: {
        maxModelTurns: 4,
        maxToolCalls: 4,
        maxDurationMs: 10_000,
        maxConsecutiveRecoverableFailures: 2,
        cancellationGraceMs: 1_000,
      },
      writeDebugLog: async (summary, tui) => {
        expect(tui).toEqual({
          sessionViewEntryCount: 0,
          activeOverlay: "none",
          inputMode: "prompt",
          activeRunState: "idle",
        });
        return {
          ok: true,
          path: `/tmp/${summary.sessionId}-debug.json`,
          counts: { errors: 1, collisions: 2, warnings: 3 },
        };
      },
      writeBugReport: async (summary, _tui, path) => ({
        ok: true,
        path: path ?? `/tmp/${summary.sessionId}-report.md`,
      }),
    });

    const d = await controller.act("debug.write", {});
    expect(d).toEqual({
      ok: true,
      path: "/tmp/sess-1-debug.json",
      counts: { errors: 1, collisions: 2, warnings: 3 },
    });

    const b = await controller.act("bugReport.write", { path: "custom.md" });
    expect(b).toEqual({ ok: true, path: "custom.md" });

    const s1 = await controller.act("session.submit", { text: "/debug", kind: "steer" });
    expect(s1).toEqual({
      ok: true,
      handled: true,
      debugLog: {
        path: "/tmp/sess-1-debug.json",
        counts: { errors: 1, collisions: 2, warnings: 3 },
      },
    });

    const s2 = await controller.act("session.submit", {
      text: "/bug-report out.md",
      kind: "steer",
    });
    expect(s2).toEqual({ ok: true, handled: true, bugReportPath: "out.md" });

    controller.stop();
    expect(await controller.act("debug.write", {})).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(await controller.act("bugReport.write", {})).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
  });
});

describe("runStandaloneBugReport", () => {
  it("seeds redaction read-only, respects trust store, handles unreadable files, and returns exit codes 0 | 1 | 2", async () => {
    const home = makeTempDir();
    // Match canonicalRepoRoot, including Windows short TEMP paths (see support/process.ts).
    const repoRoot = await realpath(makeTempDir());
    const cwd = makeTempDir();
    const credsPath = join(home, "credentials.json");
    writeFileSync(
      credsPath,
      JSON.stringify({
        version: 1,
        logins: { openai: { kind: "api_key", key: "sk-cred-file-secret" } },
      }),
      { mode: 0o600 },
    );
    if (!noModeBits) chmodSync(credsPath, 0o600);
    const credsBefore = readFileSync(credsPath, "utf8");

    await updateMcpAuthEntry(home, "server|https://example.com", () => ({
      tokens: {
        accessToken: "private-mcp-access",
        refreshToken: "private-mcp-refresh",
        tokenType: "Bearer",
      },
    }));
    const authBefore = readFileSync(mcpAuthStorePath(home), "utf8");
    // Put untrusted repo settings and verify they are not read.
    mkdirSync(join(repoRoot, ".coding-agent"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({ retry: { maxRetries: 99 } }),
    );
    // Damaged models file should degrade gracefully.
    writeFileSync(join(home, "models.json"), "{broken json");

    // Crash log containing credential secret and non-allow-listed fields.
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(
      join(home, "logs", "crash-20261229T000000000Z-1-1234.json"),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-12-29T00:00:00.000Z",
        runtime: {
          version: "0.1.0",
          unexpectedField: "DROP_ME_RUNTIME",
          flags: { profile: { secret: "DROP_NESTED" } },
        },
        error: {
          name: "Error",
          message: "leak sk-cred-file-secret private-mcp-access private-mcp-refresh",
          secretProp: "DROP_ME_ERR",
        },
      }),
    );

    const outPath = join(cwd, "standalone.md");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runStandaloneBugReport({
      args: { output: outPath, repoRoot },
      cwd,
      env: {
        CODING_AGENT_HOME: home,
        CODING_AGENT_OFFLINE: "1",
        CODING_AGENT_VERIFICATION_COMMAND: "DB_URL=private-db",
        CODING_AGENT_SECRET_TOKEN: "SHOULD_DROP",
      },
      initialCredentials: [],
      stdout: (t) => stdout.push(t),
      stderr: (t) => stderr.push(t),
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });

    expect(code).toBe(0);
    expect(stdout.join("").trim()).toBe(outPath);
    expect(readFileSync(credsPath, "utf8")).toBe(credsBefore);
    const md = readFileSync(outPath, "utf8");
    expect(md).not.toContain("sk-cred-file-secret");
    expect(md).not.toContain("DROP_ME_RUNTIME");
    expect(md).not.toContain("DROP_NESTED");
    expect(md).not.toContain("DROP_ME_ERR");
    expect(md).toContain("CODING_AGENT_OFFLINE");
    expect(md).not.toContain("private-db");
    expect(md).not.toContain("CODING_AGENT_VERIFICATION_COMMAND");
    expect(md).toContain("leak ");
    expect(md).not.toContain("private-mcp-");
    expect(readFileSync(mcpAuthStorePath(home), "utf8")).toBe(authBefore);
    expect(md).not.toContain("CODING_AGENT_SECRET_TOKEN");
    expect(md).not.toContain("SHOULD_DROP");
    expect(md).toContain(
      "Extension, Skill, MCP, and AI diagnostics are available only from /bug-report",
    );
    expect(md).toContain("not read");
    expect(md).not.toContain("## Session");
    expect(md).toContain("Omitted (pass --session <id>");

    // Existing file -> exit 2.
    const dupCode = await runStandaloneBugReport({
      args: { output: outPath, repoRoot },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
    });
    expect(dupCode).toBe(2);

    // Invalid path -> exit 2.
    const badCode = await runStandaloneBugReport({
      args: { output: join(cwd, "report.txt"), repoRoot },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
    });
    expect(badCode).toBe(2);

    // Missing --session -> exit 2.
    const missingSession = await runStandaloneBugReport({
      args: { output: join(cwd, "s.md"), session: "00000000", repoRoot },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
    });
    expect(missingSession).toBe(2);

    // Write failure -> exit 1.
    const failCode = await runStandaloneBugReport({
      args: { output: join(cwd, "fail.md"), repoRoot },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
      createFile: () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
    });
    expect(failCode).toBe(1);

    // Trust store allows repo settings when explicitly saved as trusted.
    const trustStore = new DiskTrustStore({ home });
    expect(await trustStore.save(repoRoot, "trusted")).toMatchObject({ ok: true });
    const manager = await SettingsManager.create({
      home,
      repoRoot,
      env: { CODING_AGENT_HOME: home },
      trustGate: { evaluate: () => ({ allowed: true }) },
    });
    expect(manager.getSnapshot().repoFile.exists).toBe(true);
    const trustedOut = join(cwd, "trusted.md");
    const trustedCode = await runStandaloneBugReport({
      args: { output: trustedOut, repoRoot },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });
    expect(trustedCode).toBe(0);
    expect(readFileSync(trustedOut, "utf8")).toContain("Repository Settings File: ok");
  });
});

it("uses the canonical root for trust and Session counts, even after a crash", async () => {
  const cwd = makeTempDir(),
    home = makeTempDir(),
    root = await realpath(makeTempDir());
  const alias = join(cwd, "alias");
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  expect(await new DiskTrustStore({ home }).save(root, "trusted")).toMatchObject({ ok: true });
  mkdirSync(join(root, ".coding-agent"));
  writeFileSync(join(root, ".coding-agent", "settings.json"), "{}");
  const file = await writeSessionLines(sessionsFolder(home, root), SAVED_SESSION_ID, [
    headerLine(SAVED_SESSION_ID, root),
    promptLine(),
    ...runLines("done", "private task", "11:00"),
    ...runLines("stopped", "private task", "11:01").slice(0, 1),
    recordLine("interrupted", {
      runId: "stopped",
      outcomeNote: { role: "user", content: "private note" },
      toolResults: [],
      workspaceChanged: false,
    }),
    ...runLines("open", "private task", "11:02").slice(0, 1),
  ]);
  const errors: string[] = [];
  const run = (output: string, repoRoot = alias) =>
    runStandaloneBugReport({
      args: { repoRoot, output, session: SAVED_SESSION_ID },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: (message) => errors.push(message),
    });
  const output = join(cwd, "valid.md")
    .replace(/^([a-z]):/i, "/$1")
    .replaceAll("\\", "/");
  const exitCode = await run(output);
  expect(errors).toEqual([]);
  expect(exitCode).toBe(0);
  const report = readFileSync(join(cwd, "valid.md"), "utf8");
  expect(report).toContain("Repository Settings File: ok");
  expect(report).toContain(SAVED_SESSION_ID);
  expect(report).toContain('Runs by outcome: {"succeeded":1,"interrupted":1,"open":1}');
  expect(report).not.toContain("private task");
  expect(await run("valid.md/child.md")).toBe(1);
  writeFileSync(file, "broken\n");
  expect(await run("damaged.md")).toBe(0);
  expect(readFileSync(join(cwd, "damaged.md"), "utf8")).toContain("unavailable (damaged)");
  expect(await run("missing.md", join(cwd, "missing"))).toBe(2);
});

it("drops oversized diagnostics and accounts for every omitted entry in both files", async () => {
  const home = makeTempDir(),
    cwd = makeTempDir();
  const diagnostics = {
    ...emptyDiagnostics(),
    resourceDiagnostics: Array.from({ length: 90 }, (_, i) =>
      makeDiag({ id: `large-${i}`, message: "界".repeat(5000) }),
    ),
  };
  const input = { home, cwd, repoRoot: cwd, env: {}, redact: (text: string) => text, diagnostics };
  const debug = await writeDebugLog({ ...input, entryPoint: "tui:/debug" });
  const report = await writeBugReport({ ...input, entryPoint: "tui:/bug-report" });
  if (!debug.ok || !report.ok) throw Error("write failed");
  const json = readFileSync(debug.path);
  expect(json.length).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);
  const d = JSON.parse(json.toString()).diagnostics;
  expect(d.omittedCount).toBeGreaterThan(0);
  expect(d.entries.length + d.omittedCount).toBe(90);
  const md = readFileSync(report.path);
  expect(md.length).toBeLessThanOrEqual(BUG_REPORT_MAX_BYTES);
  const omitted = Number(md.toString().match(/omittedCount: (\d+)/)?.[1]);
  expect(omitted).toBeGreaterThan(0);
  expect((md.toString().match(/large-/g) ?? []).length + omitted).toBe(90);
});

it("redacts custom provider credentials and usernames outside home directories in the CLI", async () => {
  const home = makeTempDir(),
    cwd = makeTempDir();
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({ providers: { openai: { apiKeyEnv: "WORK_OPENAI_KEY" } } }),
  );
  mkdirSync(join(home, "logs"));
  const username = userInfo().username;
  writeFileSync(
    join(home, "logs", "crash-test.json"),
    JSON.stringify({
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      error: { message: `custom-secret-sentinel /tmp/${username}/work` },
    }),
  );
  const result = await runProcess(
    [
      ...bunLikeShebang,
      join(import.meta.dir, "../src/cli.ts"),
      "bug-report",
      "--output",
      "report.md",
    ],
    {
      cwd,
      env: {
        USER: username,
        USERNAME: username,
        CODING_AGENT_HOME: home,
        WORK_OPENAI_KEY: "custom-secret-sentinel",
      },
    },
  );
  expect(result.exitCode).toBe(0);
  const md = readFileSync(join(cwd, "report.md"), "utf8");
  expect(md).not.toContain("custom-secret-sentinel");
  expect(md).toContain("/tmp/<USER>/work");
});

describe("Package Manager coverage: Debug Log (/debug)", () => {
  it("emits additive packages section with schemaVersion 1, local redaction, gitAvailable prior probe, and count-only Effective Settings", async () => {
    const home = makeTempDir("pkg-debug-home-");
    const repoRoot = makeTempDir("pkg-debug-repo-");
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        packages: [
          "npm:@acme/tools@1.2.3",
          "git:git.corp.internal/team/secret-repo@main",
          "./local-pkg",
        ],
      }),
    );
    const manager = await SettingsManager.create({ home, repoRoot, env: {} });
    const result = await writeDebugLog({
      home,
      repoRoot,
      env: { CODING_AGENT_OFFLINE: "1" },
      redact: (text) => text,
      entryPoint: "tui:/debug",
      diagnostics: emptyDiagnostics(),
      settings: {
        snapshot: manager.getSnapshot(),
        globalRaw: manager.getGlobalRaw(),
        repoRaw: manager.getRepoRaw(),
      },
      packages: {
        repositoryTrust: "untrusted",
        offline: true,
        gitAvailable: "unknown",
        inventory: [
          {
            canonicalIdentity: "npm:@acme/tools",
            scope: "global",
            sourceType: "npm",
            status: "pinned",
            pinned: true,
            filtered: false,
            counts: { extensions: 1, skills: 2, prompts: 0 },
          },
          {
            canonicalIdentity: "git:git.corp.internal/team/secret-repo",
            scope: "global",
            sourceType: "git",
            status: "installed",
            pinned: true,
            filtered: true,
            counts: { extensions: 0, skills: 1, prompts: 1 },
          },
          {
            canonicalIdentity: `local:${join(repoRoot, "tools", "my-pkg")}`,
            scope: "repository",
            sourceType: "local",
            status: "installed",
            pinned: false,
            filtered: false,
            counts: { extensions: 1, skills: 0, prompts: 0 },
          },
        ],
        lastResolve: {
          phase: "startup",
          attempted: 3,
          installed: 1,
          skippedOffline: 1,
          skippedUntrusted: 0,
          failed: 0,
          cancelled: false,
          durationMs: 42,
        },
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("write failed");
    const raw = readFileSync(result.path, "utf8");
    const payload = JSON.parse(raw);
    expect(payload.schemaVersion).toBe(1);
    expect(payload.packages).toEqual({
      repositoryTrust: "untrusted",
      offline: true,
      gitAvailable: "unknown",
      inventory: [
        {
          canonicalIdentity: "npm:@acme/tools",
          scope: "global",
          sourceType: "npm",
          status: "pinned",
          pinned: true,
          filtered: false,
          counts: { extensions: 1, skills: 2, prompts: 0 },
        },
        {
          canonicalIdentity: "git:git.corp.internal/team/secret-repo",
          scope: "global",
          sourceType: "git",
          status: "installed",
          pinned: true,
          filtered: true,
          counts: { extensions: 0, skills: 1, prompts: 1 },
        },
        {
          canonicalIdentity: `local:${join("<REPO>", "tools", "my-pkg")}`,
          scope: "repository",
          sourceType: "local",
          status: "installed",
          pinned: false,
          filtered: false,
          counts: { extensions: 1, skills: 0, prompts: 0 },
        },
      ],
      lastResolve: {
        phase: "startup",
        attempted: 3,
        installed: 1,
        skippedOffline: 1,
        skippedUntrusted: 0,
        failed: 0,
        cancelled: false,
        durationMs: 42,
      },
    });
    const packagesSetting = payload.effectiveSettings.entries.find(
      (entry: { key: string }) => entry.key === "packages",
    );
    expect(packagesSetting).toEqual({ key: "packages", source: "global", count: 3 });
    expect(raw).not.toContain("@1.2.3");
    expect(raw).not.toContain(repoRoot);
  });
});

describe("Package Manager coverage: TUI /bug-report", () => {
  it("applies Bug Report redaction, aggregate counts, 50-entry inventory cap with omitted count, omits subprocess stderr excerpts, and re-ingests Crash Log package fields", async () => {
    const home = makeTempDir("pkg-br-home-");
    const repoRoot = makeTempDir("pkg-br-repo-");
    const cwd = makeTempDir("pkg-br-cwd-");

    // Seed a Crash Log with package CLI fields and forbidden env vars.
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(
      join(home, "logs", "crash-20261231T000000000Z-1-abcd.json"),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        trigger: "mainCatch",
        exitCode: 70,
        runtime: {
          version: "0.1.0",
          subcommand: "packages",
          packageAction: "update",
          flags: {
            offline: true,
            temporaryPackageCount: 2,
            rawPackage: "npm:@secret/should-be-dropped",
          },
        },
        terminal: {
          stdinIsTTY: false,
          stdoutIsTTY: false,
          stderrIsTTY: false,
          env: {
            CODING_AGENT_OFFLINE: "1",
            BUN_INSTALL_CACHE_DIR: "/secret/cache",
            NPM_TOKEN: "npm_leaked",
            GIT_ASKPASS: "/secret/askpass",
          },
        },
        error: { name: "Error", message: "failed to fetch https://git.corp.internal/org/repo.git" },
      }),
    );

    const inventory = [
      {
        canonicalIdentity: "npm:@acme/public-pkg",
        scope: "global" as const,
        sourceType: "npm" as const,
        status: "installed" as const,
        pinned: false,
        filtered: false,
        counts: { extensions: 1, skills: 0, prompts: 0 },
      },
      {
        canonicalIdentity: "git:github.com/open/tool",
        scope: "global" as const,
        sourceType: "git" as const,
        status: "pinned" as const,
        pinned: true,
        filtered: false,
        counts: { extensions: 0, skills: 1, prompts: 0 },
      },
      {
        canonicalIdentity: "git:git.corp.internal/team/private-repo",
        scope: "repository" as const,
        sourceType: "git" as const,
        status: "installed" as const,
        pinned: false,
        filtered: true,
        counts: { extensions: 1, skills: 1, prompts: 0 },
      },
      {
        canonicalIdentity: `local:${join(repoRoot, "tools", "helper")}`,
        scope: "temporary" as const,
        sourceType: "local" as const,
        status: "installed" as const,
        pinned: false,
        filtered: false,
        counts: { extensions: 0, skills: 0, prompts: 1 },
      },
      ...Array.from({ length: 52 }, (_, i) => ({
        canonicalIdentity: `npm:@bulk/pkg-${i}`,
        scope: "global" as const,
        sourceType: "npm" as const,
        status: "installed" as const,
        pinned: false,
        filtered: false,
        counts: { extensions: 0, skills: 0, prompts: 0 },
      })),
    ];

    const diagnostics: DiagnosticStoreSnapshot = {
      ...emptyDiagnostics(),
      resourceDiagnostics: [
        makeDiag({
          id: "pkg-err-1",
          severity: "warning",
          phase: "startup",
          subsystem: "package",
          code: "operation_failed",
          origin: "git:git.corp.internal/team/private-repo",
          tool: "git",
          exitCode: 128,
          message: "fatal: repository 'https://git.corp.internal/team/private-repo' not found",
        }),
        makeDiag({
          id: "pkg-col-1",
          severity: "warning",
          phase: "startup",
          subsystem: "skill",
          code: "skill_collision",
          message: "duplicate skill",
          collision: {
            resourceType: "skill",
            name: "review",
            winnerSource: "package:git:github.com/open/tool",
            loserSource: "package:git:git.corp.internal/team/private-repo",
            resolution: "skipped",
          },
        }),
      ],
    };

    const result = await writeBugReport({
      home,
      repoRoot,
      cwd,
      outputPath: "tui-packages.md",
      env: {},
      redact: (text) => text,
      entryPoint: "tui:/bug-report",
      diagnostics,
      packages: {
        repositoryTrust: "trusted",
        offline: false,
        gitAvailable: true,
        inventory,
        lastResolve: {
          phase: "startup",
          attempted: 56,
          installed: 2,
          skippedOffline: 0,
          skippedUntrusted: 0,
          failed: 1,
          cancelled: false,
          durationMs: 120,
        },
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("write failed");
    const md = readFileSync(result.path, "utf8");

    expect(BUG_REPORT_MAX_PACKAGES).toBe(50);
    expect(md).toContain("## Packages");
    expect(md).toContain("- Repository trust: trusted");
    expect(md).toContain("- Offline: false");
    expect(md).toContain('"global":54');
    expect(md).toContain('"repository":1');
    expect(md).toContain('"temporary":1');
    expect(md).toContain("- Omitted inventory entries: 6");
    expect(md).toContain("npm:@acme/public-pkg");
    expect(md).toContain("git:github.com/open/tool");
    expect(md).toMatch(/git:<redacted-host>\/[0-9a-f]{8}/);
    expect(md).toContain(JSON.stringify(`local:${join("<REPO>", "tools", "helper")}`));
    expect(md).toContain("package:git:github.com/open/tool");
    expect(md).toMatch(/package:git:<redacted-host>\/[0-9a-f]{8}/);
    expect(md).not.toContain("git.corp.internal");
    expect(md).not.toContain("private-repo");
    // Subprocess stderr excerpt is omitted completely while structured fields remain.
    expect(md).toContain('"tool": "git"');
    expect(md).toContain('"exitCode": 128');
    expect(md).toContain('"messageOmitted": true');
    expect(md).not.toContain("fatal: repository");
    // Crash Log package allow-list fields preserved; raw/forbidden fields dropped.
    expect(md).toContain('"subcommand": "packages"');
    expect(md).toContain('"packageAction": "update"');
    expect(md).toContain('"offline": true');
    expect(md).toContain('"temporaryPackageCount": 2');
    expect(md).toContain('"CODING_AGENT_OFFLINE": "1"');
    expect(md).not.toContain("should-be-dropped");
    expect(md).not.toContain("npm_leaked");
    expect(md).not.toContain("/secret/cache");
    expect(md).not.toContain("/secret/askpass");
    expect(md).toContain("<redacted-url>");
  });
});

describe("Package Manager coverage: standalone coding-agent bug-report", () => {
  it("emits read-only Settings-only configuredCounts respecting Trust Store without leaking sources", async () => {
    const home = makeTempDir("pkg-cli-home-");
    const repoRoot = makeTempDir("pkg-cli-repo-");
    const cwd = makeTempDir("pkg-cli-cwd-");

    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        packages: [
          "npm:@acme/global-one@1.0.0",
          "git:git.corp.internal/org/global-repo",
          "./global-local",
        ],
      }),
    );
    mkdirSync(join(repoRoot, ".coding-agent"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({
        packages: ["npm:@acme/repo-one", "git:github.com/org/repo-two"],
      }),
    );

    // 1. Untrusted repository: only global packages are counted.
    const untrustedExit = await runStandaloneBugReport({
      args: { repoRoot, output: "untrusted.md" },
      cwd,
      env: { CODING_AGENT_HOME: home, CODING_AGENT_OFFLINE: "1" },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
    });
    expect(untrustedExit).toBe(0);
    const untrustedMd = readFileSync(join(cwd, "untrusted.md"), "utf8");
    expect(untrustedMd).toContain("## Packages");
    expect(untrustedMd).toContain("- Repository trust: untrusted");
    expect(untrustedMd).toContain("- Offline: true");
    expect(untrustedMd).toContain('Configured counts by scope: {"global":3,"repository":0}');
    expect(untrustedMd).toContain('Configured counts by source type: {"npm":1,"git":1,"local":1}');
    expect(untrustedMd).toContain(
      "Runtime package inventory and auto-install summaries are available only from /bug-report in the TUI.",
    );
    expect(untrustedMd).not.toContain("@acme/global-one");
    expect(untrustedMd).not.toContain("git.corp.internal");
    expect(untrustedMd).not.toContain("@acme/repo-one");

    // 2. Trusted repository: both global and repository packages are counted.
    const canonicalRepo = await realpath(repoRoot);
    await new DiskTrustStore({ home }).save(canonicalRepo, "trusted");
    const trustedExit = await runStandaloneBugReport({
      args: { repoRoot, output: "trusted.md" },
      cwd,
      env: { CODING_AGENT_HOME: home },
      initialCredentials: [],
      stdout: () => {},
      stderr: () => {},
    });
    expect(trustedExit).toBe(0);
    const trustedMd = readFileSync(join(cwd, "trusted.md"), "utf8");
    expect(trustedMd).toContain("- Repository trust: trusted");
    expect(trustedMd).toContain("- Offline: false");
    expect(trustedMd).toContain('Configured counts by scope: {"global":3,"repository":2}');
    expect(trustedMd).toContain('Configured counts by source type: {"npm":2,"git":2,"local":1}');
    expect(trustedMd).not.toContain("@acme/repo-one");
    expect(trustedMd).not.toContain("repo-two");
  });

  it("redacts private Git hosts in Bug Report diagnostic message, path, winnerPath, and loserPath without double hashing", async () => {
    const realHome = await realpath(makeTempDir("pkg-br-leak-real-home-"));
    const symlinkContainer = makeTempDir("pkg-br-leak-link-");
    const symlinkHome = join(symlinkContainer, "home-link");
    symlinkSync(realHome, symlinkHome, process.platform === "win32" ? "junction" : "dir");
    const repoRoot = makeTempDir("pkg-br-leak-repo-");
    const cwd = makeTempDir("pkg-br-leak-cwd-");

    const simpleIdentity = "git:git.corp.internal/team/secret-repo";
    const subgroupIdentity = "git:git.corp.internal/team/sub/nested-secret";
    const expectedSimpleHash = createHash("sha256")
      .update(simpleIdentity)
      .digest("hex")
      .slice(0, 8);
    const expectedSubgroupHash = createHash("sha256")
      .update(subgroupIdentity)
      .digest("hex")
      .slice(0, 8);

    // 1. Symlinked CODING_AGENT_HOME with realpath in diagnostic + GitLab subgroup path
    const privateRealHomeSubgroupSkill = join(
      realHome,
      "packages",
      "git",
      "git.corp.internal",
      "team",
      "sub",
      "nested-secret",
      "skills",
      "a",
      "SKILL.md",
    );
    // 2. Temporary --package store path (<CODING_AGENT_HOME>/tmp/packages/git/<hash16>/<host>/...)
    const privateTmpSkill = join(
      symlinkHome,
      "tmp",
      "packages",
      "git",
      "0123456789abcdef",
      "git.corp.internal",
      "team",
      "temp-secret",
      "skills",
      "b",
      "SKILL.md",
    );
    const privateRepoSkill = join(
      repoRoot,
      ".coding-agent",
      "packages",
      "git",
      "git.corp.internal",
      "team",
      "secret-repo",
      "skills",
      "a",
      "SKILL.md",
    );
    const publicGlobalSkill = join(
      symlinkHome,
      "packages",
      "git",
      "github.com",
      "open",
      "public-tool",
      "skills",
      "a",
      "SKILL.md",
    );

    const diagnostics: DiagnosticStoreSnapshot = {
      ...emptyDiagnostics(),
      resourceDiagnostics: [
        makeDiag({
          id: "pkg-offline-1",
          severity: "warning",
          phase: "startup",
          subsystem: "package",
          code: "offline_missing",
          origin: simpleIdentity,
          message: `Package ${simpleIdentity} is missing and cannot be auto-installed in offline mode.`,
        }),
        makeDiag({
          id: "pkg-offline-subgroup",
          severity: "warning",
          phase: "startup",
          subsystem: "package",
          code: "offline_missing",
          origin: subgroupIdentity,
          message: `Package ${subgroupIdentity} is missing.`,
        }),
        makeDiag({
          id: "pkg-col-path-1",
          severity: "warning",
          phase: "startup",
          subsystem: "skill",
          code: "skill_collision",
          path: privateRealHomeSubgroupSkill,
          message: `Duplicate skill at ${privateRealHomeSubgroupSkill} and ${privateTmpSkill}`,
          collision: {
            resourceType: "skill",
            name: "a",
            winnerPath: privateRepoSkill,
            loserPath: privateRealHomeSubgroupSkill,
            winnerSource: `package:${simpleIdentity}`,
            loserSource: `package:${subgroupIdentity}`,
            resolution: "skipped",
          },
        }),
        makeDiag({
          id: "pkg-col-public-1",
          severity: "warning",
          phase: "startup",
          subsystem: "skill",
          code: "skill_collision",
          path: publicGlobalSkill,
          message: `Public skill at ${publicGlobalSkill}`,
        }),
      ],
    };

    const result = await writeBugReport({
      home: symlinkHome,
      repoRoot,
      cwd,
      outputPath: "private-git-leak.md",
      env: {},
      redact: (text) => text,
      entryPoint: "tui:/bug-report",
      diagnostics,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("write failed");
    const md = readFileSync(result.path, "utf8");
    expect(md).not.toContain("git.corp.internal");
    expect(md).not.toContain("secret-repo");
    expect(md).not.toContain("nested-secret");
    expect(md).not.toContain("temp-secret");
    // Exact SHA-256 hash matches in both origin and message (no double hashing).
    expect(md).toContain(`"origin": "git:<redacted-host>/${expectedSimpleHash}"`);
    expect(md).toContain(
      `Package git:<redacted-host>/${expectedSimpleHash} is missing and cannot be auto-installed in offline mode.`,
    );
    expect(md).toContain(`"origin": "git:<redacted-host>/${expectedSubgroupHash}"`);
    expect(md).toContain(`Package git:<redacted-host>/${expectedSubgroupHash} is missing.`);
    expect(md).toContain(`"winnerSource": "package:git:<redacted-host>/${expectedSimpleHash}"`);
    expect(md).toContain(`"loserSource": "package:git:<redacted-host>/${expectedSubgroupHash}"`);
    // Store paths (symlinked CODING_AGENT_HOME realpath, tmp --package, and repo store) scrubbed.
    expect(md).toMatch(/<CODING_AGENT_HOME>(\\\\|\/)packages(\\\\|\/)git(\\\\|\/)<redacted-host>/);
    expect(md).toMatch(
      /<CODING_AGENT_HOME>(\\\\|\/)tmp(\\\\|\/)packages(\\\\|\/)git(\\\\|\/)0123456789abcdef(\\\\|\/)<redacted-host>/,
    );
    expect(md).toMatch(
      /<REPO>(\\\\|\/)\.coding-agent(\\\\|\/)packages(\\\\|\/)git(\\\\|\/)<redacted-host>/,
    );
    expect(md).toContain("github.com");
    expect(md).toContain("public-tool");
  });

  it("keeps PackageManager.gitAvailable unknown on spawn_failed and aborted, sets false on git_not_found, and true on exit", async () => {
    const home = makeTempDir("pkg-gitavail-home-");
    const repoRoot = makeTempDir("pkg-gitavail-repo-");
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ packages: ["git:github.com/org/demo"] }),
    );
    const settings = await SettingsManager.create({ home, repoRoot, env: {} });

    let mode: "eacces" | "aborted" | "enoent" | "nonzero" = "eacces";
    const launcher: ChildProcessLauncher = {
      launch: () => {
        if (mode === "eacces") {
          const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
          throw err;
        }
        if (mode === "enoent") {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          throw err;
        }
        return {
          pid: 12345,
          stdin: undefined,
          stdout: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          stderr: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          exited: Promise.resolve(128),
          kill: () => {},
        } as unknown as ChildProcess;
      },
      terminateAll: () => {},
    };

    const pm = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => false,
      env: {},
    });
    expect(pm.gitAvailable()).toBe("unknown");

    // 1. spawn_failed (EACCES) must leave gitAvailable as "unknown".
    mode = "eacces";
    await pm.resolve({ mode: "startup" });
    expect(pm.gitAvailable()).toBe("unknown");

    // 2. Pre-aborted signal must leave gitAvailable as "unknown".
    mode = "aborted";
    const aborted = new AbortController();
    aborted.abort();
    await pm.resolve({ mode: "startup", signal: aborted.signal });
    expect(pm.gitAvailable()).toBe("unknown");

    // 3. git_not_found (ENOENT) sets gitAvailable to false.
    mode = "enoent";
    await pm.resolve({ mode: "startup" });
    expect(pm.gitAvailable()).toBe(false);

    // 4. Process actually spawned and exited (even non-zero) sets gitAvailable to true.
    mode = "nonzero";
    await pm.resolve({ mode: "startup" });
    expect(pm.gitAvailable()).toBe(true);
  });
});
