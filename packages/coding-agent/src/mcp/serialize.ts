import type { ToolError, ToolOutcome } from "@coding-agent/agent-core";
import { boundToolOutput } from "@coding-agent/tools";
import { messageOf, type Redact } from "../diagnostics.ts";
import { isPlainObject } from "../settings/objects.ts";
import { mcpResultDetails } from "./render.ts";
import { redactedLine, shorten } from "./text.ts";

// Turns what an MCP Server returns into a text-only Tool Outcome (ADR 0021 §4.4). The order is
// always serialize, redact, bound: a secret that the cut divides would no longer match.

const ERROR_MESSAGE_LENGTH = 2_000;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const RESOURCE_NOT_FOUND = -32002;

const isText = (value: unknown): value is string => typeof value === "string";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

// The size the payload would decode to, from its length alone. The payload is never decoded, copied
// or searched, because a server can send one of any size.
function decodedSize(base64: unknown): string {
  if (!isText(base64)) return "unknown size";
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return formatByteSize(Math.max(0, Math.floor((base64.length * 3) / 4) - padding));
}

const metadata = (value: unknown, redact: Redact, fallback: string): string => {
  const line = isText(value) ? redactedLine(value, redact) : "";
  return line === "" ? fallback : line;
};

const optionalMimeType = (value: unknown, redact: Redact): string => {
  const mimeType = metadata(value, redact, "");
  return mimeType === "" ? "" : ` (${mimeType})`;
};

/** One item of `resources/read`, or the resource embedded in a tool result. */
export function serializeResourceContents(
  item: Readonly<Record<string, unknown>>,
  redact: Redact,
  { showMimeType }: { readonly showMimeType: boolean },
): string {
  const uri = metadata(item.uri, redact, "unknown URI");
  if (item.blob !== undefined) {
    const mimeType = metadata(item.mimeType, redact, "unknown type");
    return `[binary resource: ${uri}, ${mimeType}, ~${decodedSize(item.blob)} — binary content omitted]`;
  }
  const mimeType = showMimeType ? optionalMimeType(item.mimeType, redact) : "";
  return `[resource: ${uri}${mimeType}]\n${isText(item.text) ? item.text : "[no content]"}`;
}

function serializeBlock(block: unknown, redact: Redact): string {
  if (!isPlainObject(block)) return "[unsupported content block]";
  switch (block.type) {
    case "text":
      return isText(block.text) ? block.text : "";
    case "image":
    case "audio": {
      const mimeType = metadata(block.mimeType, redact, "unknown type");
      return `[${block.type}: ${mimeType}, ${decodedSize(block.data)} — binary content omitted]`;
    }
    case "resource_link": {
      const uri = metadata(block.uri, redact, "unknown URI");
      return `[resource_link: ${uri}${optionalMimeType(block.mimeType, redact)}]`;
    }
    case "resource":
      return serializeResourceContents(
        isPlainObject(block.resource) ? block.resource : {},
        redact,
        { showMimeType: false },
      );
    default:
      return `[unsupported content block: ${metadata(block.type, redact, "unknown type")}]`;
  }
}

/** Redacts and bounds `text` as a successful outcome. */
export function mcpSuccess(text: string, redact: Redact): ToolOutcome {
  const { content, truncated } = boundToolOutput(redact(text));
  return {
    isError: false,
    content,
    ...(truncated ? { truncated } : {}),
    details: mcpResultDetails(content, redact),
  };
}

/** Redacts and bounds `error` as a failed outcome, whose content is the message. */
export function mcpFailure(error: ToolError, redact: Redact): ToolOutcome {
  const { content, truncated } = boundToolOutput(redact(error.message));
  return {
    isError: true,
    content,
    error: { code: error.code, message: content },
    ...(truncated ? { truncated } : {}),
  };
}

export function serializeMcpToolResult(raw: unknown, redact: Redact): ToolOutcome {
  const result = isPlainObject(raw) ? raw : {};
  const { content, structuredContent, isError } = result;
  if (!Array.isArray(content) && structuredContent === undefined) {
    return mcpFailure(
      { code: "TOOL_INTERNAL_ERROR", message: "The MCP Server returned an invalid tool result" },
      redact,
    );
  }

  const blocks: readonly unknown[] = Array.isArray(content) ? content : [];
  const parts = blocks.map((block) => serializeBlock(block, redact)).filter((part) => part !== "");
  const hasText = blocks.some(
    (block) => isPlainObject(block) && block.type === "text" && isText(block.text) && block.text,
  );
  if (!hasText && structuredContent !== undefined) parts.push(JSON.stringify(structuredContent));
  const text = parts.length === 0 ? "[no content]" : parts.join("\n\n");

  return isError === true
    ? mcpFailure({ code: "TOOL_INTERNAL_ERROR", message: text }, redact)
    : mcpSuccess(text, redact);
}

const codeOf = (error: unknown): unknown => (isPlainObject(error) ? error.code : undefined);

export const isMethodNotFound = (error: unknown): boolean => codeOf(error) === METHOD_NOT_FOUND;

// Servers on the current protocol answer a missing resource with -32602 and `{ uri }` as the only
// data; older ones answer -32002. Any other -32602 means the parameters were invalid.
function isResourceNotFound(error: unknown): boolean {
  const code = codeOf(error);
  if (code === RESOURCE_NOT_FOUND) return true;
  if (code !== INVALID_PARAMS || !isPlainObject(error) || !isPlainObject(error.data)) return false;
  return isText(error.data.uri) && Object.keys(error.data).length === 1;
}

const hasName = (error: unknown, name: string): boolean =>
  isPlainObject(error) && error.name === name;

export interface McpErrorContext {
  // What failed, such as `tools/call on docs`. It starts the message.
  readonly action: string;
  readonly signal: AbortSignal;
  readonly redact: Redact;
  // Set for `resources/read`, the only request whose error can mean that a resource is missing.
  readonly readsResource?: boolean;
}

/** Maps a failed MCP request to one of Agent Core's error codes. */
export function mapMcpError(
  error: unknown,
  { action, signal, redact, readsResource = false }: McpErrorContext,
): ToolError {
  // Checked first: `@modelcontextprotocol/client` v2 rejects an aborted request with the same
  // REQUEST_TIMEOUT code as one that ran out of time.
  if (signal.aborted || hasName(error, "AbortError")) {
    return { code: "SIGNAL", message: `${action} was cancelled` };
  }
  if (codeOf(error) === "REQUEST_TIMEOUT" || hasName(error, "TimeoutError")) {
    return { code: "TIMEOUT", message: `${action} timed out` };
  }
  const detail = shorten(redactedLine(messageOf(error), redact), ERROR_MESSAGE_LENGTH);
  return {
    code: readsResource && isResourceNotFound(error) ? "NOT_FOUND" : "TOOL_INTERNAL_ERROR",
    message: `${action} failed: ${detail === "" ? "unknown error" : detail}`,
  };
}

export const mcpRequestFailure = (error: unknown, context: McpErrorContext): ToolOutcome =>
  mcpFailure(mapMcpError(error, context), context.redact);
