import { appendFile, lstat, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AddOnlyRedactor, Redact } from "../diagnostics.ts";

export const DEFAULT_MCP_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MCP_LOG_MAX_FILES = 3;
export const MCP_LOG_FILE_NAME = "mcp.log" as const;

const LOG_DIR_MODE = 0o700;
const LOG_FILE_MODE = 0o600;

export interface McpLogNotificationParams {
  readonly level?: string;
  readonly logger?: string;
  readonly data?: unknown;
}

export interface McpLoggerOptions {
  readonly home: string;
  readonly redactor?: AddOnlyRedactor;
  readonly extraRedactors?: readonly Redact[];
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly now?: () => Date;
}

export interface McpLogger {
  readonly logPath: string;
  logStderr(serverName: string, chunk: string): void;
  logNotification(serverName: string, params: McpLogNotificationParams): void;
  logEvent(serverName: string, level: string, message: string): void;
  flush(): Promise<void>;
}

export function mcpLogFilePath(home: string): string {
  return join(home, "logs", MCP_LOG_FILE_NAME);
}

function serializeNotificationData(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function sanitizeLine(text: string): string {
  // Replace CR/LF inside a single formatted record so each log entry stays on one line.
  return text.replace(/\r\n|\r|\n/g, "\\n");
}

function applyRedactors(
  text: string,
  redactor: AddOnlyRedactor | undefined,
  extraRedactors: readonly Redact[],
): string {
  let out = redactor !== undefined ? redactor.redact(text) : text;
  for (const fn of extraRedactors) {
    out = fn(out);
  }
  return out;
}

async function rotateIfNeeded(
  filePath: string,
  incomingBytes: number,
  maxBytes: number,
  maxFiles: number,
): Promise<void> {
  let currentSize = 0;
  try {
    const info = await stat(filePath);
    currentSize = info.size;
  } catch {
    return;
  }
  if (currentSize === 0 || currentSize + incomingBytes <= maxBytes) {
    return;
  }

  if (maxFiles <= 0) {
    await rm(filePath, { force: true }).catch(() => undefined);
    return;
  }

  // Delete oldest backup if it exists, then shift .N-1 -> .N ... .1 -> .2, active -> .1
  await rm(`${filePath}.${maxFiles}`, { force: true }).catch(() => undefined);
  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    await rename(`${filePath}.${i}`, `${filePath}.${i + 1}`).catch(() => undefined);
  }
  await rename(filePath, `${filePath}.1`).catch(() => undefined);
}

export function createMcpLogger(options: McpLoggerOptions): McpLogger {
  const logPath = mcpLogFilePath(options.home);
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MCP_LOG_MAX_BYTES);
  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_MCP_LOG_MAX_FILES);
  const extraRedactors = options.extraRedactors ?? [];
  const now = options.now ?? (() => new Date());

  let writeChain: Promise<void> = Promise.resolve();

  const enqueueLine = (line: string): void => {
    const redacted = applyRedactors(line, options.redactor, extraRedactors);
    const record = `${redacted}\n`;
    const recordBytes = Buffer.byteLength(record, "utf8");

    writeChain = writeChain
      .then(async () => {
        await mkdir(dirname(logPath), { recursive: true, mode: LOG_DIR_MODE });
        // Refuse to write through a symlink at the log path.
        const existing = await lstat(logPath).catch(() => undefined);
        if (existing?.isSymbolicLink()) {
          return;
        }
        await rotateIfNeeded(logPath, recordBytes, maxBytes, maxFiles);
        await appendFile(logPath, record, { encoding: "utf8", mode: LOG_FILE_MODE });
      })
      .catch(() => {
        // Logging must never crash an MCP server or interactive Session.
      });
  };

  const formatTimestamp = (): string => now().toISOString();

  return {
    logPath,
    logStderr(serverName: string, chunk: string): void {
      if (chunk.length === 0) return;
      const lines = chunk.replace(/\r\n/g, "\n").split("\n");
      for (const rawLine of lines) {
        if (rawLine.length === 0) continue;
        enqueueLine(`${formatTimestamp()} [${serverName}] [stderr] ${sanitizeLine(rawLine)}`);
      }
    },
    logNotification(serverName: string, params: McpLogNotificationParams): void {
      const level = params.level ?? "info";
      const loggerTag =
        params.logger !== undefined && params.logger.length > 0 ? `:${params.logger}` : "";
      const body = serializeNotificationData(params.data);
      enqueueLine(
        `${formatTimestamp()} [${serverName}] [notification:${level}${loggerTag}] ${sanitizeLine(body)}`,
      );
    },
    logEvent(serverName: string, level: string, message: string): void {
      enqueueLine(`${formatTimestamp()} [${serverName}] [${level}] ${sanitizeLine(message)}`);
    },
    async flush(): Promise<void> {
      await writeChain;
    },
  };
}
