import type { JsonValue } from "@coding-agent/agent-core";
import type { Redact } from "../diagnostics.ts";
import type {
  ExtensionStyledLine,
  ExtensionToolRenderResultOptions,
} from "../extensions/public.ts";
import { MAX_RENDER_RESULT_LINES } from "../projection.ts";
import { counted, oneLine, redactedExactLine, redactedLine, shorten } from "./text.ts";

// How MCP tool calls, results and progress appear in the Full-screen TUI (ADR 0021 §7.3).

const ARGUMENTS_LENGTH = 120;
const PROGRESS_MESSAGE_LENGTH = 120;

// Agent Core drops details over 40 KiB, and these repeat text the Session already saves.
const PREVIEW_LENGTH = 8_000;
const PREVIEW_LINE_LENGTH = 400;
// The status line and the line that counts the rest take two.
const PREVIEW_LINES = MAX_RENDER_RESULT_LINES - 2;

export const mcpLabel = (server: string, tool: string): string => `mcp:${server}/${oneLine(tool)}`;

export const formatArguments = (args: unknown, redact: Redact): string => {
  const text = JSON.stringify(args) ?? "";
  return text === "{}" ? "" : redactedExactLine(text, redact);
};

export function renderMcpCall(label: string, args: unknown, redact: Redact): string {
  return `${redact(label)} ${shorten(formatArguments(args, redact), ARGUMENTS_LENGTH)}`.trim();
}

/** The part of a result's content that `renderMcpResult` shows. The Session saves it. */
export function mcpResultDetails(
  content: string,
  redact: Redact,
): Readonly<Record<string, JsonValue>> {
  // Redacted here as well, because dropping a control character can join a secret that it split.
  const text = redact(content.replace(/\t/g, "  ").replace(/[^\P{Cc}\n]/gu, ""));
  const all = text.trimEnd().split("\n");
  const lines: string[] = [];
  let length = 0;
  for (const raw of all.slice(0, PREVIEW_LINES)) {
    const line = shorten(raw, PREVIEW_LINE_LENGTH);
    length += line.length;
    if (length > PREVIEW_LENGTH) break;
    lines.push(line);
  }
  return { lines, omittedLines: all.length - lines.length };
}

/**
 * A failed call has no details, since a failed Tool Outcome carries none, so its line gives only
 * the status. Details read from a saved Session can have any shape.
 */
export function renderMcpResult(
  label: string,
  details: Readonly<Record<string, JsonValue>> | undefined,
  { isError }: ExtensionToolRenderResultOptions,
): readonly ExtensionStyledLine[] {
  const status: ExtensionStyledLine = isError
    ? [{ text: `${label} failed`, tone: "error" }]
    : [{ text: `${label} done`, tone: "accent" }];
  const lines = Array.isArray(details?.lines) ? details.lines : [];
  const omitted = details?.omittedLines;
  return [
    status,
    ...lines
      .filter((line) => typeof line === "string")
      .slice(0, PREVIEW_LINES)
      .map((text) => [{ text }]),
    ...(typeof omitted === "number" && omitted > 0
      ? [[{ text: `… ${counted(omitted, "more line")}`, tone: "meta" as const }]]
      : []),
  ];
}

// The params of `notifications/progress`, which the server controls.
export interface McpProgress {
  readonly message?: unknown;
  readonly progress?: unknown;
  readonly total?: unknown;
}

// `ctx.ui` can only write the working message, so whoever wires the tracker supplies the read.
export interface WorkingMessagePort {
  current(): string | undefined;
  set(text: string | undefined): void;
}

export interface McpProgressOperation {
  update(progress: McpProgress): void;
  // Safe to call more than once.
  end(): void;
}

export interface McpProgressTracker {
  begin(server: string, tool: string): McpProgressOperation;
}

/** Sends a request and shows its progress until it settles. */
export async function withMcpProgress(
  tracker: McpProgressTracker | undefined,
  { server, tool }: { readonly server: string; readonly tool: string },
  send: (onProgress: (progress: McpProgress) => void) => Promise<unknown>,
): Promise<unknown> {
  const operation = tracker?.begin(server, tool);
  try {
    return await send((progress) => operation?.update(progress));
  } finally {
    operation?.end();
  }
}

function percentOf({ progress, total }: McpProgress): string {
  if (typeof progress !== "number" || typeof total !== "number" || !(total > 0)) return "";
  const percent = Math.round((progress / total) * 100);
  return Number.isFinite(percent) ? ` (${Math.min(100, Math.max(0, percent))}%)` : "";
}

/** Shows the progress of the running MCP requests as the one working message all Extensions share. */
export function createMcpProgressTracker({
  workingMessage,
  redact,
}: {
  readonly workingMessage: WorkingMessagePort;
  readonly redact: Redact;
}): McpProgressTracker {
  // Operations that reported progress, by operation id, the most recently updated one last.
  const activeProgress = new Map<number, string>();
  let nextOperationId = 0;
  let lastSet: string | undefined;

  const show = (): void => {
    // Another Extension's message stays until that Extension or the end of the Agent Run clears it.
    const current = workingMessage.current();
    if (current !== undefined && current !== lastSet) return;
    const latest = [...activeProgress.values()].at(-1);
    const others = activeProgress.size - 1;
    lastSet = latest === undefined || others === 0 ? latest : `${latest} (+${others} more)`;
    workingMessage.set(lastSet);
  };

  // An Extension Reload makes the UI handle throw. Progress is cosmetic, so that must not turn a
  // finished tool call into a failed one.
  const ignoreStaleUi = (action: () => void): void => {
    try {
      action();
    } catch {}
  };

  return {
    begin(server, tool) {
      const operationId = nextOperationId;
      nextOperationId += 1;
      let ended = false;
      return {
        update(progress) {
          if (ended) return;
          const message =
            typeof progress.message === "string"
              ? shorten(redactedLine(progress.message, redact), PROGRESS_MESSAGE_LENGTH)
              : "";
          const name = `MCP ${server}/${redactedLine(tool, redact)}`;
          // Deleted first, so that the operation moves to the end of the map's order.
          activeProgress.delete(operationId);
          activeProgress.set(
            operationId,
            `${name}${message === "" ? "" : `: ${message}`}${percentOf(progress)}`,
          );
          ignoreStaleUi(show);
        },
        end() {
          ended = true;
          if (!activeProgress.delete(operationId)) return;
          // The Agent Run's end may have cleared the message, and then it stays clear.
          ignoreStaleUi(() => {
            if (workingMessage.current() !== undefined) show();
          });
        },
      };
    },
  };
}
