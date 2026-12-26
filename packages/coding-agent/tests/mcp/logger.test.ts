import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddOnlyRedactor, redactorOf } from "../../src/diagnostics.ts";
import { createMcpLogger, mcpLogFilePath } from "../../src/mcp/logger.ts";

describe("mcp/logger", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "coding-agent-mcp-logger-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("writes stderr and notifications/message entries outside repo under CODING_AGENT_HOME", async () => {
    const logger = createMcpLogger({ home });
    expect(logger.logPath).toBe(mcpLogFilePath(home));

    logger.logStderr("github", "server starting up\nsecond line\n");
    logger.logNotification("github", {
      level: "warning",
      logger: "rate-limit",
      data: { remaining: 5, note: "almost empty" },
    });
    await logger.flush();

    const content = await readFile(logger.logPath, "utf8");
    expect(content).toContain("[github] [stderr] server starting up");
    expect(content).toContain("[github] [stderr] second line");
    expect(content).toContain("[github] [notification:warning:rate-limit]");
    expect(content).toContain('"remaining":5');
  });

  test("redacts secrets from both AddOnlyRedactor and extra provider redactors", async () => {
    const addOnly = createAddOnlyRedactor([{ reveal: () => "mcp-secret-token-12345" }]);
    const providerRedact = redactorOf({ reveal: () => "sk-provider-secret-99999" });

    const logger = createMcpLogger({
      home,
      redactor: addOnly,
      extraRedactors: [providerRedact],
    });

    logger.logStderr("demo", "leaked mcp-secret-token-12345 and sk-provider-secret-99999\n");
    logger.logNotification("demo", {
      level: "info",
      data: { token: "mcp-secret-token-12345", llmKey: "sk-provider-secret-99999" },
    });
    await logger.flush();

    const content = await readFile(logger.logPath, "utf8");
    expect(content).not.toContain("mcp-secret-token-12345");
    expect(content).not.toContain("sk-provider-secret-99999");
    expect(content).toContain("[redacted]");
  });

  test("rotates log files when maxBytes is exceeded and keeps at most maxFiles backups", async () => {
    const logger = createMcpLogger({
      home,
      maxBytes: 120,
      maxFiles: 2,
    });

    for (let i = 0; i < 8; i += 1) {
      logger.logStderr("srv", `entry-${i}-${"x".repeat(60)}\n`);
    }
    await logger.flush();

    const active = await readFile(logger.logPath, "utf8");
    const backup1 = await readFile(`${logger.logPath}.1`, "utf8");
    const backup2 = await readFile(`${logger.logPath}.2`, "utf8");
    expect(active.length).toBeGreaterThan(0);
    expect(backup1.length).toBeGreaterThan(0);
    expect(backup2.length).toBeGreaterThan(0);

    // .3 should not exist because maxFiles is 2
    await expect(stat(`${logger.logPath}.3`)).rejects.toThrow();
  });

  test("never throws when home path is unwritable", async () => {
    const filePath = join(home, "not-a-dir");
    await Bun.write(filePath, "blocker");
    const logger = createMcpLogger({ home: filePath });

    logger.logStderr("srv", "hello\n");
    await expect(logger.flush()).resolves.toBeUndefined();
  });
});
