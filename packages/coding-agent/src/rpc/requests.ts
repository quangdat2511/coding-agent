import { Errors, type XSchema } from "typebox/schema";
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
  const errors = Errors(expected, message)[1].filter(({ keyword }) => !FALSE_SCHEMAS.has(keyword));
  const anyOfError = errors.find(({ keyword }) => keyword === "anyOf");
  const first = errors[0];
  // Reporting the first failed branch of an `anyOf` can blame the wrong field (e.g. missing
  // `command` on an HTTP entry with `type: "sse"`), so report the union field itself when the
  // first error sits inside that branch.
  const error =
    anyOfError !== undefined &&
    first !== undefined &&
    (first.instancePath === anyOfError.instancePath ||
      first.instancePath.startsWith(`${anyOfError.instancePath}/`))
      ? anyOfError
      : first;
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
