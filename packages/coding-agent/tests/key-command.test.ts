import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, PROVIDER_CREDENTIAL_ENV_VARS } from "@coding-agent/ai";
import { BUILD_INFO } from "../src/build-info.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { createAddOnlyRedactor, redactValue, shortCredentialNotice } from "../src/diagnostics.ts";
import { runHeadless } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import { createKeyCommandSource, executeKeyCommand } from "../src/key-command.ts";
import { createModelPort } from "../src/model-port.ts";
import { projectSessionLogEntry } from "../src/projection.ts";
import {
  createProviderDirectoryStartup,
  prepareDirectoryStartup,
  resolveDirectoryModel,
} from "../src/provider-directory.ts";
import { resumeSession } from "../src/resume-session.ts";
import { captureCredentialSnapshot, resolveModelSettings } from "../src/run-config.ts";
import { openRunFiles } from "../src/run-files.ts";
import { parseSavedSession } from "../src/saved-session.ts";
import { createSessionFile } from "../src/session-file.ts";
import { createSessionLocks } from "../src/session-lock.ts";
import { sessionFileName, sessionsFolder } from "../src/sessions-folder.ts";
import { awaitIdle, fakeTui, waitFor } from "./support/fake-tui.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "cda-360-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeKeyScript(dir: string, name: string, source: string): string {
  const filePath = join(dir, `${name}.ts`);
  writeFileSync(filePath, source, "utf8");
  return filePath;
}

function writeModelsFile(home: string, content: unknown): void {
  writeFileSync(join(home, "models.json"), JSON.stringify(content, null, 2), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Key Command execution limits and isolation", () => {
  test("never starts under auto-approve", async () => {
    const home = makeTempDir("cda360-home-");
    const marker = join(home, "ran.txt");
    const launched: string[][] = [];
    const fakeLauncher = {
      terminateAll() {},
      launch: (command: readonly string[]) => {
        launched.push([...command]);
        throw new Error("should not launch");
      },
    };

    await expect(
      executeKeyCommand({
        providerId: "custom-p",
        argv: ["touch", marker],
        launcher: fakeLauncher,
        cwd: home,
        approvalPolicy: "auto-approve",
      }),
    ).rejects.toThrow('The key command for "custom-p" (touch) cannot run under auto-approve.');
    expect(launched).toEqual([]);
  });

  test("runs directly without shell, in CODING_AGENT_HOME cwd, with closed stdin and scrubbed env", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const envVarName = "CUSTOM_SCRUBBED_SECRET_360";
    const launcherRes = createConfiguredChildLauncher([envVarName]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    const script = writeKeyScript(
      binDir,
      "inspect-key",
      `const stdin = await Bun.stdin.arrayBuffer();
console.log([
  "arg1=" + process.argv[2],
  "cwd=" + process.cwd(),
  "stdin=" + stdin.byteLength,
  "builtin=" + (process.env.OPENAI_API_KEY ?? "unset"),
  "custom=" + (process.env.CUSTOM_SCRUBBED_SECRET_360 ?? "unset"),
].join("|"));
`,
    );

    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCustom = process.env[envVarName];
    process.env.OPENAI_API_KEY = "leaked-openai-key";
    process.env[envVarName] = "leaked-custom-key";
    try {
      const result = await executeKeyCommand({
        providerId: "local-key",
        argv: [process.execPath, script, "$(echo INJECTED);$HOME"],
        launcher: launcherRes.launcher,
        cwd: home,
        approvalPolicy: "ask",
      });
      expect(result).toBe(
        `arg1=$(echo INJECTED);$HOME|cwd=${realpathSync(home)}|stdin=0|builtin=unset|custom=unset`,
      );
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCustom === undefined) delete process.env[envVarName];
      else process.env[envVarName] = prevCustom;
    }
  });

  test("enforces timeout and kills process, naming only provider and argv[0]", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    const script = writeKeyScript(
      binDir,
      "slow-key",
      `await Bun.sleep(5000);
console.log("too-late-secret");
`,
    );

    let message = "";
    try {
      await executeKeyCommand({
        providerId: "openai",
        argv: [process.execPath, script, "op://vault/SUPER_SECRET_VAULT_PATH"],
        launcher: launcherRes.launcher,
        cwd: home,
        timeoutMs: 50,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('"openai"');
    expect(message).toContain(process.execPath);
    expect(message).toContain("did not finish");
    expect(message).not.toContain(script);
    expect(message).not.toContain("SUPER_SECRET_VAULT_PATH");
    expect(message).not.toContain("too-late-secret");
  });

  test("accepts exactly 64 KiB stdout and rejects > 64 KiB stdout", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    const exact64K = writeKeyScript(
      binDir,
      "exact-64k",
      `process.stdout.write("a".repeat(64 * 1024));
`,
    );
    const over64K = writeKeyScript(
      binDir,
      "over-64k",
      `process.stdout.write("a".repeat(64 * 1024 + 1));
`,
    );

    const exactOut = await executeKeyCommand({
      providerId: "local",
      argv: [process.execPath, exact64K],
      launcher: launcherRes.launcher,
      cwd: home,
    });
    expect(exactOut.length).toBe(64 * 1024);

    await expect(
      executeKeyCommand({
        providerId: "local",
        argv: [process.execPath, over64K, "secret-arg"],
        launcher: launcherRes.launcher,
        cwd: home,
      }),
    ).rejects.toThrow(/exceeded the 64 KiB output limit/);
  });

  test("rejects invalid UTF-8, empty output, and nonzero exit; discards stderr; trims first line", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    const invalidUtf8 = writeKeyScript(
      binDir,
      "bad-utf8",
      `process.stdout.write(new Uint8Array([0xff, 0xfe, 0xfd]));
`,
    );
    const emptyOut = writeKeyScript(
      binDir,
      "empty-out",
      `process.stdout.write("   \\nignored-second-line\\n");
`,
    );
    const nonzeroOut = writeKeyScript(
      binDir,
      "nonzero-out",
      `console.log("stdout-secret");
console.error("stderr-secret-detail");
process.exit(7);
`,
    );
    const multiLine = writeKeyScript(
      binDir,
      "multiline",
      `console.error("stderr-noise");
process.stdout.write("  first-line-token  \\r\\nsecond-line\\n");
`,
    );

    await expect(
      executeKeyCommand({
        providerId: "p1",
        argv: [process.execPath, invalidUtf8],
        launcher: launcherRes.launcher,
        cwd: home,
      }),
    ).rejects.toThrow(/printed invalid UTF-8/);

    await expect(
      executeKeyCommand({
        providerId: "p1",
        argv: [process.execPath, emptyOut],
        launcher: launcherRes.launcher,
        cwd: home,
      }),
    ).rejects.toThrow(/printed no key/);

    let errMsg = "";
    try {
      await executeKeyCommand({
        providerId: "p1",
        argv: [process.execPath, nonzeroOut, "secret-arg-path"],
        launcher: launcherRes.launcher,
        cwd: home,
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toContain("exited with code 7");
    expect(errMsg).not.toContain("stdout-secret");
    expect(errMsg).not.toContain("stderr-secret-detail");
    expect(errMsg).not.toContain("secret-arg-path");

    const trimmed = await executeKeyCommand({
      providerId: "p1",
      argv: [process.execPath, multiLine],
      launcher: launcherRes.launcher,
      cwd: home,
    });
    expect(trimmed).toBe("first-line-token");
  });

  test("formats missing executable on PATH without exposing full argv", async () => {
    const home = makeTempDir("cda360-home-");
    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    let errMsg = "";
    try {
      await executeKeyCommand({
        providerId: "openai",
        argv: ["definitely-missing-binary-cda-360", "op://private/vault/item"],
        launcher: launcherRes.launcher,
        cwd: home,
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe(
      'The key command for "openai" (definitely-missing-binary-cda-360) was not found on PATH.',
    );
    expect(errMsg).not.toContain("op://private/vault/item");
  });
});

describe("Key Command single-flight, caching, redaction, and HTTP 401/403 invalidation", () => {
  test("deduplicates concurrent first requests, caches success, never caches failure, and issues one short-value notice", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const countFile = join(home, "invocations.txt");
    const modeFile = join(home, "mode.txt");
    writeFileSync(modeFile, "fail", "utf8");

    const script = writeKeyScript(
      binDir,
      "toggle-key",
      `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "x\\n");
if (readFileSync(${JSON.stringify(modeFile)}, "utf8") === "fail") process.exit(2);
await Bun.sleep(50);
console.log("short1");
`,
    );

    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    const redactor = createAddOnlyRedactor();
    const notices: string[] = [];
    const source = createKeyCommandSource({
      providerId: "local",
      argv: [process.execPath, script],
      launcher: launcherRes.launcher,
      cwd: home,
      redactor,
      onNotice: (msg) => notices.push(msg),
    });

    // Failure is never cached
    await expect(source.apiKeySource.resolve()).rejects.toThrow(/exited with code 2/);

    // Concurrent first requests after failure share one execution
    writeFileSync(modeFile, "ok", "utf8");
    const [r1, r2, r3] = await Promise.all([
      source.apiKeySource.resolve(),
      source.apiKeySource.resolve(),
      source.apiKeySource.resolve(),
    ]);
    expect(r1).toBe("short1");
    expect(r2).toBe("short1");
    expect(r3).toBe("short1");

    // 1 failed run + 1 concurrent successful run = 2 total invocations
    const lines = readFileSync(countFile, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);

    // Subsequent call uses process-memory cache without spawning
    expect(await source.apiKeySource.resolve()).toBe("short1");
    expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(2);

    // Short value (<8 chars) is redacted and triggers one notice
    expect(redactor.redact("leaked short1 token")).toBe("leaked [redacted] token");
    expect(notices).toEqual([shortCredentialNotice("local")]);
  });

  test("composition root: lazy execution, no fallback to OPENAI_API_KEY, 401/403 invalidation, later-turn recovery, and add-only redactor", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const countFile = join(home, "cmd-count.txt");
    const keyFile = join(home, "current-key.txt");
    writeFileSync(keyFile, "rotating-secret-v1", "utf8");

    const script = writeKeyScript(
      binDir,
      "get-openai-key",
      `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "run\\n");
process.stdout.write(readFileSync(${JSON.stringify(keyFile)}));
`,
    );

    const seenAuthHeaders: string[] = [];
    let httpMode: "401" | "500" | "200" = "500";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seenAuthHeaders.push(req.headers.get("authorization") ?? "");
        if (httpMode === "401") {
          return new Response(
            JSON.stringify({ error: { message: "invalid api key", type: "auth_error" } }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        if (httpMode === "500") {
          return new Response(
            JSON.stringify({ error: { message: "server error", type: "server_error" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          [
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4o",
              choices: [
                { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null },
              ],
            })}`,
            "",
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4o",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            })}`,
            "",
            "data: [DONE]",
            "",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      writeModelsFile(home, {
        providers: {
          openai: {
            baseUrl,
            apiKeyCommand: [process.execPath, script, "op://vault/openai"],
          },
        },
      });

      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;

      // Even with OPENAI_API_KEY in env, Models File apiKeyCommand takes precedence.
      const env: Record<string, string | undefined> = {
        CODING_AGENT_HOME: home,
        OPENAI_API_KEY: "ambient-openai-key-must-not-be-used",
      };
      const prepared = await prepareDirectoryStartup(env, home, undefined, undefined, {
        launcher: launcherRes.launcher,
        approvalPolicy: "ask",
      });

      // Lazy: startup, snapshot, and resolveModelSettings must NOT run the Key Command!
      const snap = prepared.startup.owner.reader.snapshot();
      const openaiSnap = snap.providers.find((p) => p.id === "openai");
      expect(openaiSnap?.credentialStatus).toEqual({
        state: "ready",
        source: "key_command",
        note: "key_command_not_run",
      });
      const resolved = resolveModelSettings(
        { provider: "openai", id: "gpt-4o" },
        prepared.startup.owner,
      );
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const port = createModelPort({
        model: resolved.value.model,
        bindModel: resolved.value.bindModel,
        sampling: resolved.value.sampling,
        transportRetryBound: 0,
      });
      // Still not run!
      expect(() => readFileSync(countFile, "utf8")).toThrow();

      const ctx: Context = {
        messages: [{ role: "user", content: "hello" }],
      };

      const request = async () => {
        const events = [];
        for await (const event of port.stream(ctx, {
          signal: new AbortController().signal,
          parallelToolCalls: false,
        })) {
          events.push(event);
        }
        return events;
      };

      // The first command succeeds even though the request receives HTTP 500.
      expect(await request()).toContainEqual(
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ httpStatus: 500 }),
        }),
      );
      const commandRan = prepared.startup.owner.reader.snapshot();
      expect(commandRan.revision).toBe(snap.revision + 1);
      expect(commandRan.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: { state: "ready", source: "key_command" },
        credentialLabel: "key command",
      });
      expect(
        commandRan.providers.find(({ id }) => id === "openai")?.credentialStatus.note,
      ).toBeUndefined();

      // HTTP 401 reuses the cached key, invalidates it, and fails without an automatic retry.
      httpMode = "401";
      expect(await request()).toContainEqual(
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ httpStatus: 401 }),
        }),
      );
      const failing = prepared.startup.owner.reader.snapshot();
      expect(failing.revision).toBe(commandRan.revision + 1);
      expect(failing.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: {
          state: "failing",
          source: "key_command",
          failure: { kind: "request_rejected", httpStatus: 401 },
        },
        credentialLabel: "⚠ last request rejected (401)",
      });
      expect(
        Object.isFrozen(failing.providers.find(({ id }) => id === "openai")?.credentialStatus),
      ).toBe(true);
      expect(JSON.stringify(failing)).not.toContain("rotating-secret");
      const subsequentSetup = await prepareDirectoryStartup(
        { CODING_AGENT_HOME: home, OPENAI_API_KEY: "new-ambient-key" },
        home,
        undefined,
        prepared.startup,
      );
      expect(subsequentSetup.startup.owner.reader.snapshot()).toBe(failing);
      expect(seenAuthHeaders).toEqual(["Bearer rotating-secret-v1", "Bearer rotating-secret-v1"]);
      expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(1);

      // Key Command rotates to v2. HTTP 500 keeps both the credential cache and the failing snapshot.
      writeFileSync(keyFile, "rotating-secret-v2", "utf8");
      httpMode = "500";
      expect(await request()).toContainEqual(
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ httpStatus: 500 }),
        }),
      );
      expect(prepared.startup.owner.reader.snapshot()).toBe(failing);
      expect(seenAuthHeaders).toEqual([
        "Bearer rotating-secret-v1",
        "Bearer rotating-secret-v1",
        "Bearer rotating-secret-v2",
      ]);
      expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(2);

      // HTTP 200 reuses v2 and clears failing.
      httpMode = "200";
      const recoveredEvents = await request();
      expect(recoveredEvents.some((event) => event.type === "turn_end")).toBe(true);
      const recovered = prepared.startup.owner.reader.snapshot();
      expect(recovered.revision).toBe(failing.revision + 1);
      expect(recovered.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: { state: "ready", source: "key_command" },
        credentialLabel: "key command",
      });
      expect(snap.providers.find(({ id }) => id === "openai")?.credentialStatus).toEqual({
        state: "ready",
        source: "key_command",
        note: "key_command_not_run",
      });
      expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(2);

      // Add-only redactor retains BOTH v1 and v2 across persisted Run Events and rendered TUI output!
      expect(prepared.redact("v1=rotating-secret-v1 v2=rotating-secret-v2")).toBe(
        "v1=[redacted] v2=[redacted]",
      );
      const runOutDir = makeTempDir("cda360-run-files-");
      const runFiles = await openRunFiles(
        runOutDir,
        {
          codingAgent: BUILD_INFO,
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: null,
          sampling: { maxOutputTokens: null, temperature: null },
          transportRetryBound: 0,
          approvalPolicy: "ask",
          profile: "default",
          repoRoot: home,
          limits: {
            maxModelTurns: 1,
            maxToolCalls: 1,
            maxDurationMs: 10_000,
            maxConsecutiveRecoverableFailures: 1,
            cancellationGraceMs: 1_000,
          },
          verification: { command: null },
          tools: [],
          systemPrompt: "echo rotating-secret-v1 and rotating-secret-v2",
          compaction: {
            enabled: false,
            contextWindow: 128_000,
            thresholdPercent: 75,
            outputReserve: 4_096,
            keptMessagesBudget: 32_000,
            toolResultPruning: false,
          },
        },
        prepared.redact,
      );
      const turnEndEvent = recoveredEvents.find((e) => e.type === "turn_end");
      expect(turnEndEvent).toBeDefined();
      if (turnEndEvent?.type !== "turn_end") return;
      const leakedEvent = {
        sequence: 1,
        occurredAt: new Date().toISOString(),
        runId: "run-1",
        type: "assistant_message_completed" as const,
        data: {
          messageId: "m1",
          outcome: "completed" as const,
          message: {
            ...turnEndEvent.message,
            content: [
              {
                type: "text" as const,
                text: "echo rotating-secret-v1 and rotating-secret-v2",
              },
            ],
          },
        },
      };
      await runFiles.logEvents(
        (async function* () {
          yield leakedEvent;
        })(),
      );
      await runFiles.close();
      const runJson = readFileSync(join(runOutDir, "run.json"), "utf8");
      const eventsLog = readFileSync(join(runOutDir, "events.jsonl"), "utf8");
      expect(runJson).not.toContain("rotating-secret-v1");
      expect(runJson).not.toContain("rotating-secret-v2");
      expect(eventsLog).not.toContain("rotating-secret-v1");
      expect(eventsLog).not.toContain("rotating-secret-v2");
      expect(eventsLog).toContain("[redacted]");

      const tuiState = projectSessionLogEntry(redactValue(leakedEvent, prepared.redact), {
        sessionView: [],
        session: {
          id: "s1",
          name: "test",
          root: home,
          gitBranch: null,
          model: { provider: "openai", id: "gpt-4o" },
        },
        queue: { items: [] },
      });
      expect(JSON.stringify(tuiState)).not.toContain("rotating-secret-v1");
      expect(JSON.stringify(tuiState)).not.toContain("rotating-secret-v2");
    } finally {
      server.stop(true);
    }
  });

  test("invalidates on HTTP 403 for messages (Anthropic) adapter as well", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const keyFile = join(home, "ant-key.txt");
    writeFileSync(keyFile, "ant-key-1", "utf8");
    const script = writeKeyScript(
      binDir,
      "get-ant-key",
      `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(keyFile)}));
`,
    );

    const seenKeys: string[] = [];
    let fail403 = true;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seenKeys.push(req.headers.get("x-api-key") ?? "");
        if (fail403) {
          return new Response(
            JSON.stringify({
              type: "error",
              error: { type: "permission_error", message: "forbidden" },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
            "",
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            "",
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
            "",
            "event: content_block_stop",
            'data: {"type":"content_block_stop","index":0}',
            "",
            "event: message_delta",
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
            "",
            "event: message_stop",
            'data: {"type":"message_stop"}',
            "",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      writeModelsFile(home, {
        providers: {
          "custom-msg": {
            variant: "messages",
            baseUrl: `http://127.0.0.1:${server.port}`,
            apiKeyCommand: [process.execPath, script],
            models: [{ id: "m", name: "M" }],
          },
        },
      });
      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;

      const prepared = await prepareDirectoryStartup(
        { CODING_AGENT_HOME: home },
        home,
        undefined,
        undefined,
        { launcher: launcherRes.launcher, approvalPolicy: "ask" },
      );
      const resolved = resolveDirectoryModel(prepared.startup.owner, "custom-msg", "m");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const binding = resolved.bindModel();
      expect(binding).toBeDefined();
      if (!binding) return;

      const events1 = [];
      for await (const ev of binding.stream(binding.model, {
        messages: [{ role: "user", content: "hi" }],
      })) {
        events1.push(ev);
      }
      expect(events1.some((e) => e.type === "error" && e.error.message.startsWith("403"))).toBe(
        true,
      );

      writeFileSync(keyFile, "ant-key-2", "utf8");
      fail403 = false;
      const events2 = [];
      for await (const ev of binding.stream(binding.model, {
        messages: [{ role: "user", content: "hi" }],
      })) {
        events2.push(ev);
      }
      expect(events2.some((e) => e.type === "turn_end")).toBe(true);
      expect(seenKeys).toEqual(["ant-key-1", "ant-key-2"]);
    } finally {
      server.stop(true);
    }
  });

  test("does not fall back to OPENAI_API_KEY when Key Command fails, and refuses Key Command under headless auto-approve", async () => {
    const home = makeTempDir("cda360-home-");
    const repo = makeTempDir("cda360-repo-");
    const outDir = makeTempDir("cda360-out-");
    const binDir = makeTempDir("cda360-bin-");
    const marker = join(home, "should-never-exist");
    const script = writeKeyScript(
      binDir,
      "fail-key",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
process.exit(9);
`,
    );

    writeModelsFile(home, {
      providers: {
        openai: {
          apiKeyCommand: [process.execPath, script],
        },
      },
    });

    const launcherRes = createConfiguredChildLauncher([]);
    expect(launcherRes.ok).toBe(true);
    if (!launcherRes.ok) return;

    // Headless auto-approve rejects Key Command at startup with exit 2 and never spawns it.
    let stderrText = "";
    const headlessResult = await runHeadless({
      args: {
        provider: "openai",
        model: "gpt-4o",
        taskFile: join(repo, "task.txt"),
        approvalPolicy: "auto-approve",
        outputDir: outDir,
        profile: "default",
        repoRoot: repo,
      },
      cwd: repo,
      env: {
        CODING_AGENT_HOME: home,
        OPENAI_API_KEY: "fallback-must-not-work",
      },
      stdout: () => {},
      stderr: (chunk) => {
        stderrText += chunk;
      },
      launcher: launcherRes.launcher,
      signal: new AbortController().signal,
    });
    expect(headlessResult.exitCode).toBe(2);
    expect(stderrText).toContain("key commands cannot run under auto-approve");
    expect(() => readFileSync(marker, "utf8")).toThrow();
  });

  test("preserves AI ProviderCredentials public contracts", () => {
    expect(PROVIDER_CREDENTIAL_ENV_VARS.length).toBeGreaterThan(0);
    const snap = captureCredentialSnapshot({ OPENAI_API_KEY: "test-key" });
    const startup = createProviderDirectoryStartup(snap);
    expect(startup.owner.reader.snapshot().revision).toBe(0);
  });

  test("redacts credentials split across streamed TUI delta chunks during interactive runs", async () => {
    const home = makeTempDir("cda360-home-");
    const repo = makeTempDir("cda360-repo-");
    const binDir = makeTempDir("cda360-bin-");
    const secret = "type";
    const script = writeKeyScript(
      binDir,
      "get-split-key",
      `console.log(${JSON.stringify(secret)});
`,
    );

    const server = Bun.serve({
      port: 0,
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            const chunks = [
              'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"credential: ty"},"finish_reason":null}]}\n\n',
              'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"pe is hidden"},"finish_reason":"stop"}]}\n\n',
              "data: [DONE]\n\n",
            ];
            for (const chunk of chunks) {
              controller.enqueue(enc.encode(chunk));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      writeModelsFile(home, {
        providers: {
          "custom-split": {
            variant: "chat_completions",
            baseUrl: `http://127.0.0.1:${server.port}`,
            apiKeyCommand: [process.execPath, script],
            models: [{ id: "m", name: "M" }],
          },
        },
      });

      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;

      const snapshots: string[] = [];
      const tui = fakeTui((model) => {
        snapshots.push(JSON.stringify(model.sessionView));
      });
      const ready = Promise.withResolvers<void>();
      const abort = new AbortController();

      const exitPromise = runInteractive({
        args: {
          model: { provider: "custom-split", id: "m" },
          approvalPolicy: "ask",
          repoRoot: repo,
        },
        cwd: repo,
        env: {
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
        },
        stdout: () => {},
        stderr: () => {},
        signal: abort.signal,
        isTerminal: true,
        launcher: launcherRes.launcher,
        render: tui.render,
        onReady: () => ready.resolve(),
      });

      await ready.promise;
      const submitted = await tui.act("session.submit", { text: "say hi", kind: "steer" });
      expect(submitted.ok).toBe(true);
      await waitFor(
        () => tui.latest().sessionView.some((e) => e.kind === "outcome"),
        "run outcome",
      );
      await awaitIdle(tui);
      const quit = await tui.act("app.quit", { discard: 0 });
      expect(quit.ok).toBe(true);
      expect(await exitPromise).toBe(0);

      expect(snapshots.length).toBeGreaterThan(0);
      for (const snapshot of snapshots) {
        expect(snapshot).not.toContain(secret);
      }
      const finalView = snapshots.at(-1) ?? "";
      expect(finalView).toContain("[redacted]");
      expect(tui.latest().sessionView).toContainEqual(
        expect.objectContaining({ kind: "notice", text: shortCredentialNotice("custom-split") }),
      );
    } finally {
      server.stop(true);
    }
  });

  test("stops on HTTP 401 with x-should-retry: true under default transport retry bound", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const script = writeKeyScript(
      binDir,
      "get-retry-key",
      `console.log("key-401");
`,
    );

    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount++;
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-should-retry": "true",
          },
        });
      },
    });

    try {
      writeModelsFile(home, {
        providers: {
          "custom-401": {
            variant: "chat_completions",
            baseUrl: `http://127.0.0.1:${server.port}`,
            apiKeyCommand: [process.execPath, script],
            models: [{ id: "m", name: "M" }],
          },
        },
      });
      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;

      const prepared = await prepareDirectoryStartup(
        { CODING_AGENT_HOME: home },
        home,
        undefined,
        undefined,
        { launcher: launcherRes.launcher, approvalPolicy: "ask" },
      );
      const resolved = resolveDirectoryModel(prepared.startup.owner, "custom-401", "m");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const modelPort = createModelPort({
        model: { provider: "custom-401", id: "m", name: "M" },
        bindModel: resolved.bindModel,
        sampling: { temperature: null, maxOutputTokens: null },
        transportRetryBound: 2,
      });

      const events = [];
      for await (const ev of modelPort.stream(
        { messages: [{ role: "user", content: "hi" }] },
        { signal: new AbortController().signal, parallelToolCalls: false },
      )) {
        events.push(ev);
      }
      expect(requestCount).toBe(1);
      expect(events.some((e) => e.type === "error")).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("Provider Directory shares a first Key Command across concurrent streams and rotates only on HTTP 403", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const keyFile = join(home, "google-key.txt");
    writeFileSync(keyFile, "google-key-1", "utf8");
    let keyCommandRuns = 0;
    const script = writeKeyScript(
      binDir,
      "get-google-key",
      `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(keyFile)}));
`,
    );

    let mode: "stream-403" | "http-403" | "ok" = "stream-403";
    const seenKeys: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seenKeys.push(req.headers.get("x-goog-api-key") ?? "");
        if (mode === "stream-403") {
          return new Response('data: {"error":{"code":403,"message":"app error 403"}}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (mode === "http-403") {
          return new Response(JSON.stringify({ error: { code: 403, message: "http forbidden" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          'data: {"candidates":[{"content":{"parts":[{"text":"ok"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      writeModelsFile(home, {
        providers: {
          google: {
            baseUrl: `http://127.0.0.1:${server.port}`,
            apiKeyCommand: [process.execPath, script],
          },
        },
      });
      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;
      const countingLauncher = {
        terminateAll() {},
        launch: (argv: readonly [string, ...string[]], opts: { cwd: string }) => {
          keyCommandRuns++;
          return launcherRes.launcher.launch(argv, opts);
        },
      };

      const prepared = await prepareDirectoryStartup(
        { CODING_AGENT_HOME: home },
        home,
        undefined,
        undefined,
        { launcher: countingLauncher, approvalPolicy: "ask" },
      );
      const resolved = resolveDirectoryModel(prepared.startup.owner, "google", "gemini-2.5-flash");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const binding = resolved.bindModel();
      expect(binding).toBeDefined();
      if (!binding) return;

      // Concurrent first requests share one command. In-stream 403 errors do not invalidate it.
      async function readErrorStatus(stream: ReturnType<NonNullable<typeof binding>["stream"]>) {
        for await (const event of stream) {
          if (event.type === "error") return event.error.httpStatus;
        }
        throw new Error("Expected a stream error");
      }
      const context: Context = { messages: [{ role: "user", content: "hi" }] };
      const first = binding.stream(binding.model, context);
      const second = binding.stream(binding.model, context);
      expect(await Promise.all([readErrorStatus(first), readErrorStatus(second)])).toEqual([
        undefined,
        undefined,
      ]);
      expect(keyCommandRuns).toBe(1);
      expect(seenKeys).toEqual(["google-key-1", "google-key-1"]);

      // Turn 2: HTTP 403 -> reuses cached key, then invalidates cache.
      writeFileSync(keyFile, "google-key-2", "utf8");
      mode = "http-403";
      const failedStream = binding.stream(binding.model, {
        messages: [{ role: "user", content: "hi" }],
      });
      await expect(failedStream.result()).rejects.toMatchObject({ httpStatus: 403 });
      expect(
        prepared.startup.owner.reader.snapshot().providers.find(({ id }) => id === "google"),
      ).toMatchObject({
        credentialStatus: {
          state: "failing",
          source: "key_command",
          failure: { kind: "request_rejected", httpStatus: 403 },
        },
        credentialLabel: "⚠ last request rejected (403)",
      });
      expect(seenKeys).toEqual(["google-key-1", "google-key-1", "google-key-1"]);
      expect(keyCommandRuns).toBe(1);

      // Turn 3: Re-runs Key Command and recovers with google-key-2.
      mode = "ok";
      const events3 = [];
      for await (const ev of binding.stream(binding.model, {
        messages: [{ role: "user", content: "hi" }],
      })) {
        events3.push(ev);
      }
      expect(events3.some((e) => e.type === "turn_end")).toBe(true);
      expect(keyCommandRuns).toBe(2);
      expect(seenKeys).toEqual(["google-key-1", "google-key-1", "google-key-1", "google-key-2"]);
    } finally {
      server.stop(true);
    }
  });

  test("preserves Session structural fields when redacting a short credential matching a required field", async () => {
    const home = makeTempDir("cda360-home-");
    const repo = makeTempDir("cda360-repo-");
    const folder = sessionsFolder(home, repo);
    mkdirSync(folder, { recursive: true });

    const redactor = createAddOnlyRedactor();
    redactor.add({ reveal: () => "header" });
    redactor.add({ reveal: () => "run_started" });
    redactor.add({ reveal: () => "cutPoint" });
    redactor.add({ reveal: () => "threshold" });
    redactor.add({ reveal: () => "CANCELLED" });
    redactor.add({ reveal: () => "approval-reason-secret" });

    const sessionId = crypto.randomUUID();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const file = createSessionFile({
      folder,
      createdAt,
      sessionId,
      repoRoot: repo,
      codingAgent: BUILD_INFO,
      toolNames: ["read"],
      systemPrompt: "prompt with header and run_started",
      redact: redactor.redact,
    });

    file.save({
      type: "run_started",
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-01-01T00:00:01.000Z",
      data: {
        task: { objective: "inspect header and run_started" },
        carriedMessages: 0,
      },
    });
    file.save({
      type: "model_turn_started",
      runId: "run-1",
      sequence: 2,
      occurredAt: "2026-01-01T00:00:01.500Z",
      data: {
        modelTurnId: "turn-1",
        index: 0,
        model: {
          provider: "custom-approval-reason-secret",
          id: "model-approval-reason-secret",
          name: "Example model",
        },
      },
    });
    file.save({
      type: "assistant_message_completed",
      runId: "run-1",
      sequence: 3,
      occurredAt: "2026-01-01T00:00:02.000Z",
      data: {
        messageId: "msg-1",
        outcome: "completed",
        message: {
          role: "assistant",
          model: "gpt-4o",
          finishReason: { reason: "end_turn", rawReason: "stop" },
          content: [{ type: "text", text: "leaked header and run_started" }],
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            raw: { "provider-cutPoint": "raw approval-reason-secret" },
          },
        },
      },
    });
    file.save({
      type: "compaction_completed",
      runId: "run-1",
      sequence: 4,
      occurredAt: "2026-01-01T00:00:03.000Z",
      data: {
        compactionId: "compaction-1",
        outcome: "completed",
        summary: { role: "user", content: "summary" },
        cutPoint: 1,
      },
    });
    file.save({
      type: "approval_resolved",
      runId: "run-1",
      sequence: 5,
      occurredAt: "2026-01-01T00:00:04.000Z",
      data: {
        approvalId: "approval-1",
        toolCallId: "call-1",
        status: "cancelled",
        decidedBy: "user",
        reason: "approval-reason-secret",
      },
    });

    file.save({
      type: "compaction_started",
      runId: "run-1",
      sequence: 6,
      occurredAt: "2026-01-01T00:00:05.000Z",
      data: { compactionId: "compaction-2", reason: "threshold" },
    });
    file.save({
      type: "tool_call_queued",
      runId: "run-1",
      sequence: 7,
      occurredAt: "2026-01-01T00:00:06.000Z",
      data: {
        modelTurnId: "turn-1",
        queueIndex: 0,
        toolCall: {
          id: "call-1",
          providerId: "provider-approval-reason-secret",
          name: "read-approval-reason-secret",
          arguments: "{}",
        },
      },
    });
    file.save({
      type: "tool_call_completed",
      runId: "run-1",
      sequence: 8,
      occurredAt: "2026-01-01T00:00:06.000Z",
      data: {
        toolCallId: "call-1",
        outcome: "skipped",
        reason: "CANCELLED",
        result: {
          toolCallId: "call-1",
          toolName: "read-approval-reason-secret",
          content: "CANCELLED",
          isError: true,
        },
      },
    });

    const raw = readFileSync(join(folder, sessionFileName(createdAt, sessionId)), "utf8");
    expect(raw).not.toContain("leaked header");
    expect(raw).toContain('"record":"header"');
    expect(raw).toContain('"type":"run_started"');
    expect(raw).toContain('"cutPoint":1');
    expect(raw).toContain('"provider-[redacted]":"raw [redacted]"');
    expect(raw).toContain('"reason":"threshold"');
    expect(raw).toContain('"reason":"CANCELLED"');
    expect(raw).toContain('"content":"[redacted]","isError":true');
    expect(raw).toContain('"reason":"[redacted]"');
    expect(raw).toContain('"model":{"provider":"custom-[redacted]","id":"model-[redacted]"');
    expect(raw).toContain('"providerId":"provider-[redacted]"');
    expect(raw).toContain('"toolName":"read-[redacted]"');
    expect(raw).not.toContain("approval-reason-secret");

    const parsed = parseSavedSession(Buffer.from(raw, "utf8"));
    expect(parsed).toBeDefined();
    expect(parsed?.condition).toBe("readable");

    const locks = createSessionLocks({ home, repoRoot: repo });
    const resumed = await resumeSession({
      locks,
      sessionId,
      builtNow: {
        codingAgent: BUILD_INFO,
        toolNames: ["read"],
        systemPrompt: "prompt with header and run_started",
      },
      builtNowNotices: [],
      redact: redactor.redact,
    });
    if (!resumed.ok) {
      throw new Error(`resumeSession failed: ${JSON.stringify(resumed)}`);
    }
    expect(resumed.ok).toBe(true);
    const opened = resumed.read.open();
    expect(opened.transcript?.length ?? 0).toBeGreaterThan(0);
    await resumed.lock.release();
  });

  test("under ask policy, failing Key Command does not fall back to OPENAI_API_KEY and recovers on next turn", async () => {
    const home = makeTempDir("cda360-home-");
    const binDir = makeTempDir("cda360-bin-");
    const keyFile = join(home, "ask-key.txt");
    const script = writeKeyScript(
      binDir,
      "ask-key-cmd",
      `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(keyFile)}));
`,
    );

    const seenAuthHeaders: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seenAuthHeaders.push(req.headers.get("authorization") ?? "");
        return new Response(
          [
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}',
            "",
            "data: [DONE]",
            "",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      writeModelsFile(home, {
        providers: {
          openai: {
            baseUrl: `http://127.0.0.1:${server.port}`,
            apiKeyCommand: [process.execPath, script],
          },
        },
      });
      const launcherRes = createConfiguredChildLauncher([]);
      expect(launcherRes.ok).toBe(true);
      if (!launcherRes.ok) return;

      const prepared = await prepareDirectoryStartup(
        {
          CODING_AGENT_HOME: home,
          OPENAI_API_KEY: "fallback-must-not-work",
        },
        home,
        undefined,
        undefined,
        { launcher: launcherRes.launcher, approvalPolicy: "ask" },
      );
      const resolved = resolveDirectoryModel(prepared.startup.owner, "openai", "gpt-4o");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const binding = resolved.bindModel();
      expect(binding).toBeDefined();
      if (!binding) return;

      // Turn 1: keyFile does not exist -> Key Command fails, 0 requests sent (no env fallback).
      const events1 = [];
      for await (const ev of binding.stream(binding.model, {
        messages: [{ role: "user", content: "turn 1" }],
      })) {
        events1.push(ev);
      }
      expect(events1.some((e) => e.type === "error")).toBe(true);
      const failing = prepared.startup.owner.reader.snapshot();
      const openai = failing.providers.find(({ id }) => id === "openai");
      expect(openai).toMatchObject({
        credentialStatus: {
          state: "failing",
          source: "key_command",
          failure: { kind: "key_command_failed" },
        },
        credentialLabel: "⚠ key command failed",
      });
      expect(JSON.stringify(failing)).not.toContain(keyFile);
      expect(seenAuthHeaders).toEqual([]);

      for (const [stdout, message] of [
        ["a".repeat(64 * 1024 + 1), "exceeded the 64 KiB output limit"],
        [new Uint8Array([0xff]), "printed invalid UTF-8"],
      ] as const) {
        writeFileSync(keyFile, stdout);
        const stream = binding.stream(binding.model, {
          messages: [{ role: "user", content: "check key limits" }],
        });
        await expect(stream.result()).rejects.toThrow(message);
        expect(prepared.startup.owner.reader.snapshot()).toBe(failing);
        expect(seenAuthHeaders).toEqual([]);
      }

      // Once the command returns a valid key, the next turn recovers.
      writeFileSync(keyFile, "recovered-ask-key", "utf8");
      const events2 = [];
      for await (const ev of binding.stream(binding.model, {
        messages: [{ role: "user", content: "turn 2" }],
      })) {
        events2.push(ev);
      }
      expect(events2.some((e) => e.type === "turn_end")).toBe(true);
      expect(seenAuthHeaders).toEqual(["Bearer recovered-ask-key"]);
    } finally {
      server.stop(true);
    }
  });
});
