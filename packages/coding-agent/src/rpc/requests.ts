import { Errors, type XSchema } from "typebox/schema";
import { Settings } from "typebox/system";
import { type InputLine, MAX_LINE_BYTES } from "./lines.ts";
import schema from "./program-messages.schema.json";
import { RPC_PROTOCOL_VERSION, type RpcFailure, type RpcId, type RpcRequest } from "./protocol.ts";

const { definitions } = schema;

const SCHEMAS: ReadonlyMap<string, XSchema> = new Map(
  definitions.RpcRequest.anyOf.map((request) => [
    request.properties.method.const,
    { ...request, definitions } as XSchema,
  ]),
);

// An unknown field fails one of these first, and then `additionalProperties`, which has its name.
const FALSE_SCHEMAS: ReadonlySet<string> = new Set(["boolean", "not"]);

const UNREADABLE: Readonly<Record<Extract<InputLine, { problem: string }>["problem"], string>> = {
  too_long: `The line is longer than ${MAX_LINE_BYTES / (1024 * 1024)} MiB.`,
  not_utf8: "The line is not UTF-8.",
  unfinished: "The input ended in the middle of a line.",
};

const withoutId = (code: -32700 | -32600, message: string): RpcFailure => ({
  jsonrpc: "2.0",
  id: null,
  error: { code, message },
});

const isId = (id: unknown): id is RpcId =>
  typeof id === "string" || (typeof id === "number" && Math.abs(id) <= Number.MAX_SAFE_INTEGER);

function asksForAnotherVersion(message: object): boolean {
  const { method, params } = message as { readonly method?: unknown; readonly params?: unknown };
  if (method !== "initialize" || typeof params !== "object" || params === null) return false;
  const { protocolVersion } = params as { readonly protocolVersion?: unknown };
  return Number.isInteger(protocolVersion) && protocolVersion !== RPC_PROTOCOL_VERSION;
}

const MCP_SERVER_ANY_OF_SUFFIX = "/mcpServers/additionalProperties";

function valueAtPointer(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  let current: unknown = root;
  for (const segment of pointer.split("/").slice(1)) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function mcpServerBranchOf(entry: unknown): 0 | 1 | "invalid_type" | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  const hasCommand = Object.hasOwn(record, "command") && record.command !== undefined;
  const hasUrl = Object.hasOwn(record, "url") && record.url !== undefined;
  const type = Object.hasOwn(record, "type") ? record.type : undefined;
  if (hasCommand && hasUrl) return undefined;
  if (hasCommand || (type === "stdio" && !hasUrl)) return 0;
  if (hasUrl || ((type === "http" || type === "streamable-http") && !hasCommand)) return 1;
  if (type !== undefined && type !== "stdio" && type !== "http" && type !== "streamable-http") {
    return "invalid_type";
  }
  return undefined;
}

// Both shapes at once fit neither branch.
function runCancelBranchOf(params: unknown): 0 | 1 | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  if (!Object.hasOwn(params, "commandId")) return 0;
  return Object.hasOwn(params, "runId") ? undefined : 1;
}

function allErrors(expected: XSchema, message: unknown): ReturnType<typeof Errors>[1] {
  const { maxErrors } = Settings.Get();
  // TypeBox defaults maxErrors to 8, which truncates anyOf and additionalProperties errors.
  Settings.Set({ maxErrors: Number.MAX_SAFE_INTEGER });
  try {
    return Errors(expected, message)[1];
  } finally {
    Settings.Set({ maxErrors });
  }
}

function wrongField(id: RpcId, path: readonly string[], problem: string): RpcFailure {
  const field = path.join(".");
  const message = `The field "${field}" ${problem}.`;
  return { jsonrpc: "2.0", id, error: { code: -32602, message, data: { field } } };
}

export function readRequest(line: InputLine): RpcRequest | RpcFailure {
  if ("problem" in line) return withoutId(-32700, UNREADABLE[line.problem]);
  let message: unknown;
  try {
    message = JSON.parse(line.text);
  } catch {
    return withoutId(-32700, "The line is not JSON.");
  }
  if (Array.isArray(message)) return withoutId(-32600, "A batch is not supported.");
  if (typeof message !== "object" || message === null) {
    return withoutId(-32600, "A request is a JSON object.");
  }
  const { id, method } = message as { readonly id?: unknown; readonly method?: unknown };
  if (!isId(id))
    return withoutId(-32600, "A request needs an id: a string, or a number of at most 2^53 - 1.");
  if (method === undefined) return wrongField(id, ["method"], "is missing");
  if (typeof method !== "string") return wrongField(id, ["method"], "has a wrong value");
  const expected = SCHEMAS.get(method);
  if (expected === undefined) {
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "There is no such method." } };
  }
  // The fields of another version are not ours to check.
  if (asksForAnotherVersion(message)) return message as RpcRequest;
  const errors = allErrors(expected, message).filter(({ keyword }) => !FALSE_SCHEMAS.has(keyword));
  const anyOfError = errors.find(({ keyword }) => keyword === "anyOf");
  const first = errors[0];
  let error = first;
  if (
    anyOfError !== undefined &&
    first !== undefined &&
    (first.instancePath === anyOfError.instancePath ||
      first.instancePath.startsWith(`${anyOfError.instancePath}/`))
  ) {
    const value = valueAtPointer(message, anyOfError.instancePath);
    let branch: ReturnType<typeof mcpServerBranchOf>;
    if (anyOfError.schemaPath.endsWith(MCP_SERVER_ANY_OF_SUFFIX)) branch = mcpServerBranchOf(value);
    else if (method === "run.cancel") branch = runCancelBranchOf(value);
    if (branch === "invalid_type") {
      const path = anyOfError.instancePath.split("/").slice(1);
      return wrongField(id, [...path, "type"], "has a wrong value");
    }
    const branchPath = `${anyOfError.schemaPath}/anyOf/${branch}`;
    error =
      errors.find(
        ({ schemaPath }) => schemaPath === branchPath || schemaPath.startsWith(`${branchPath}/`),
      ) ?? anyOfError;
  }
  if (error === undefined) return message as RpcRequest;
  const path = error.instancePath.split("/").slice(1);
  switch (error.keyword) {
    case "required":
      return wrongField(
        id,
        [...path, ...error.params.requiredProperties.slice(0, 1)],
        "is missing",
      );
    case "additionalProperties":
      return wrongField(
        id,
        [...path, ...error.params.additionalProperties.slice(0, 1)],
        "is unknown",
      );
    default:
      return wrongField(id, path, "has a wrong value");
  }
}
