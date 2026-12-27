import { createHash } from "node:crypto";
import type { ToolMutation } from "@coding-agent/agent-core";
import { isPlainObject } from "../settings/objects.ts";
import type { McpToolIdentity } from "./naming.ts";

// The identity an Approval is bound to (ADR 0021 §4.6).

function canonicalString(text: string): string {
  // RFC 8785 §3.2.2.2 has no form for a lone surrogate.
  if (!text.isWellFormed()) throw new Error("the text holds a lone surrogate");
  return JSON.stringify(text);
}

/**
 * The RFC 8785 (JCS) form of a JSON value: the same text whatever order the object keys came in.
 * ECMAScript already writes strings and numbers the way the RFC asks, and its default sort compares
 * UTF-16 code units. Throws for a value that has no canonical form.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return canonicalString(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => `${canonicalString(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new Error("the value is not JSON");
}

export interface McpToolFingerprintInput extends McpToolIdentity {
  // The normalized schema, which is the one that validates the arguments.
  readonly schema: unknown;
  readonly description: string;
  readonly mutation: ToolMutation;
}

export function fingerprintMcpTool({
  server,
  rawName,
  schema,
  description,
  mutation,
}: McpToolFingerprintInput): string {
  return createHash("sha256")
    .update(canonicalJson({ server, rawName, schema, description, mutation }))
    .digest("hex");
}
