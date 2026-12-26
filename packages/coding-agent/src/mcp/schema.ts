import type { TObject } from "typebox";
import { messageOf } from "../diagnostics.ts";
import { isValidTypeBoxObjectSchema } from "../extensions/tools.ts";
import { isPlainObject } from "../settings/objects.ts";

// Makes the tool definition an MCP Server lists fit for Schema Validation (ADR 0021 §4.2).

// The fields of a `tools/list` entry that Coding Agent reads. A server controls all of them.
export interface McpAdvertisedTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: McpToolAnnotations;
}

export interface McpToolAnnotations {
  readonly destructiveHint?: boolean;
  readonly openWorldHint?: boolean;
}

export type NormalizedMcpTool =
  | { readonly ok: true; readonly schema: TObject; readonly description: string }
  | { readonly ok: false; readonly reason: string };

type SchemaNode = Readonly<Record<string, unknown>>;

interface NormalizedSchema {
  readonly root: SchemaNode;
  // Every subschema of the result. A reference may only point at one of them.
  readonly nodes: ReadonlySet<SchemaNode>;
  // The `anyOf` nodes that stand for a nullable one.
  readonly nullableNodes: ReadonlySet<SchemaNode>;
}

// The keywords whose value holds subschemas. Every other value, such as `const` or `default`, is
// data and stays as it is. `additionalProperties` is handled apart because it may stay a boolean.
const SINGLE_KEYWORDS = [
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "additionalItems",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;
const LIST_KEYWORDS = ["prefixItems", "allOf", "anyOf", "oneOf"] as const;
const MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
  "$defs",
  "definitions",
] as const;

const KEYWORD_SHAPES: ReadonlyMap<string, "single" | "list" | "map"> = new Map([
  ...SINGLE_KEYWORDS.map((keyword) => [keyword, "single"] as const),
  ...LIST_KEYWORDS.map((keyword) => [keyword, "list"] as const),
  ...MAP_KEYWORDS.map((keyword) => [keyword, "map"] as const),
]);

const REMOVED_KEYWORDS: ReadonlySet<string> = new Set(["$schema", "$id", "nullable"]);

// The keywords that name a subschema, so that a reference can use the name instead of a pointer.
const ANCHOR_KEYWORDS: ReadonlySet<string> = new Set(["$anchor", "$dynamicAnchor"]);

class InvalidSchemaError extends Error {}

function normalizeSchema(inputSchema: unknown): NormalizedSchema {
  const nodes = new Set<SchemaNode>();
  const nullableNodes = new Set<SchemaNode>();
  const add = (node: SchemaNode): SchemaNode => {
    nodes.add(node);
    return node;
  };

  const normalizeValue = (keyword: string, value: unknown): unknown => {
    if (keyword === "additionalProperties") {
      return typeof value === "boolean" ? value : normalizeNode(value);
    }
    const shape =
      keyword === "items" && Array.isArray(value) ? "list" : KEYWORD_SHAPES.get(keyword);
    if (shape === "single" || (keyword === "items" && shape === undefined)) {
      return normalizeNode(value);
    }
    if (shape === "list" && Array.isArray(value)) return value.map((item) => normalizeNode(item));
    if (shape === "map" && isPlainObject(value)) {
      // Object.fromEntries keeps a property named `__proto__`, which an assignment would lose.
      return Object.fromEntries(
        Object.entries(value).map(([name, item]) => [
          name,
          // Draft-07 `dependencies` holds lists of property names beside subschemas.
          keyword === "dependencies" && Array.isArray(item) ? item : normalizeNode(item),
        ]),
      );
    }
    if (shape !== undefined) throw new InvalidSchemaError(`"${keyword}" is malformed`);
    return value;
  };

  const withoutRemovedKeywords = (node: SchemaNode): SchemaNode =>
    add(
      Object.fromEntries(
        Object.entries(node)
          .filter(([keyword]) => !REMOVED_KEYWORDS.has(keyword))
          .map(([keyword, value]) => [keyword, normalizeValue(keyword, value)]),
      ),
    );

  const normalizeNode = (node: unknown): SchemaNode => {
    if (node === true) return add({});
    if (node === false) return add({ not: add({}) });
    if (!isPlainObject(node)) throw new InvalidSchemaError("a subschema is not an object");
    if (node.nullable !== true) return withoutRemovedKeywords(node);
    // The name moves to the `anyOf`: left on its first branch, a reference to it would refuse null.
    const entries = Object.entries(node);
    const anchors = entries.filter(([keyword]) => ANCHOR_KEYWORDS.has(keyword));
    const rest = entries.filter(([keyword]) => !ANCHOR_KEYWORDS.has(keyword));
    const nullable = add({
      ...Object.fromEntries(anchors),
      anyOf: [withoutRemovedKeywords(Object.fromEntries(rest)), add({ type: "null" })],
    });
    nullableNodes.add(nullable);
    return nullable;
  };

  if (inputSchema !== undefined && !isPlainObject(inputSchema)) {
    throw new InvalidSchemaError("it is not an object");
  }
  // The arguments of a call are always an object, so `nullable` means nothing on the root.
  const root = withoutRemovedKeywords(inputSchema ?? {});
  if (Object.keys(root).length > 0) return { root, nodes, nullableNodes };
  return { root: { type: "object", properties: {} }, nodes, nullableNodes };
}

// The path of `pointer` in the normalized schema. The server wrote it for the original, where a
// nullable node was not yet the first branch of an `anyOf`.
function resolvePointer(
  root: SchemaNode,
  pointer: string,
  nullableNodes: ReadonlySet<SchemaNode>,
): { readonly target: unknown; readonly pointer: string } | undefined {
  let target: unknown = root;
  const path: string[] = [];
  const descend = (token: string): boolean => {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof target !== "object" || target === null || !Object.hasOwn(target, key)) return false;
    target = (target as Record<string, unknown>)[key];
    path.push(token);
    return true;
  };
  for (const token of pointer.split("/").slice(1)) {
    if (nullableNodes.has(target as SchemaNode) && !(descend("anyOf") && descend("0"))) {
      return undefined;
    }
    if (!descend(token)) return undefined;
  }
  return { target, pointer: path.map((token) => `/${token}`).join("") };
}

// isValidTypeBoxObjectSchema evaluates the schema against `{}` only, so a pattern or a reference
// below a property would first fail while a call is validated, and then on every call.
function assertPatternsCompile(nodes: ReadonlySet<SchemaNode>): void {
  for (const node of nodes) {
    const keys = isPlainObject(node.patternProperties) ? Object.keys(node.patternProperties) : [];
    for (const pattern of [node.pattern, ...keys]) {
      if (pattern === undefined) continue;
      if (typeof pattern !== "string") throw new InvalidSchemaError('"pattern" is malformed');
      try {
        // The flag TypeBox compiles patterns with.
        new RegExp(pattern, "u");
      } catch {
        throw new InvalidSchemaError("a pattern is not a valid regular expression");
      }
    }
  }
}

// Points each reference at the normalized place of its target, and refuses the schema when one has
// no target or only leads back to itself.
function resolveReferences({ root, nodes, nullableNodes }: NormalizedSchema): void {
  const anchors = new Map<unknown, SchemaNode>();
  for (const node of nodes) {
    for (const anchor of [node.$anchor, node.$dynamicAnchor]) {
      if (anchor !== undefined) anchors.set(anchor, node);
    }
  }

  const follow = (node: SchemaNode, keyword: string): SchemaNode => {
    const reference = node[keyword];
    if (typeof reference !== "string" || !reference.startsWith("#")) {
      throw new InvalidSchemaError("a $ref points outside the schema");
    }
    let fragment: string;
    try {
      fragment = decodeURIComponent(reference.slice(1));
    } catch {
      throw new InvalidSchemaError("a $ref is malformed");
    }
    const isPointer = fragment === "" || fragment.startsWith("/");
    const resolved = isPointer ? resolvePointer(root, fragment, nullableNodes) : undefined;
    const target = isPointer ? resolved?.target : anchors.get(fragment);
    if (target === undefined || !nodes.has(target as SchemaNode)) {
      throw new InvalidSchemaError("a $ref does not resolve to a subschema");
    }
    if (resolved !== undefined && resolved.pointer !== fragment) {
      // The node is this module's own copy, never the server's object.
      (node as Record<string, unknown>)[keyword] =
        `#${encodeURI(resolved.pointer).replaceAll("#", "%23")}`;
    }
    return target as SchemaNode;
  };

  // The subschemas that apply to the same value as `node`. A cycle among them never consumes any of
  // the value, so evaluating it would not end; recursion through a property or an item does.
  const appliedInPlace = (node: SchemaNode): SchemaNode[] => [
    ...["$ref", "$dynamicRef", "$recursiveRef"]
      .filter((keyword) => node[keyword] !== undefined)
      .map((keyword) => follow(node, keyword)),
    ...[node.not, node.if, node.then, node.else, node.allOf, node.anyOf, node.oneOf]
      .flat()
      .filter((child) => child !== undefined)
      .map((child) => child as SchemaNode),
    ...[node.dependentSchemas, node.dependencies]
      .flatMap((map) => (isPlainObject(map) ? Object.values(map) : []))
      .filter(isPlainObject),
  ];

  const state = new Map<SchemaNode, "visiting" | "done">();
  const visit = (node: SchemaNode): void => {
    if (state.get(node) === "done") return;
    if (state.get(node) === "visiting") throw new InvalidSchemaError("a $ref refers to itself");
    state.set(node, "visiting");
    appliedInPlace(node).forEach(visit);
    state.set(node, "done");
  };
  nodes.forEach(visit);
}

function descriptionOf(server: string, tool: McpAdvertisedTool): string {
  for (const text of [tool.description, tool.title]) {
    if (typeof text === "string" && text.trim() !== "") return text;
  }
  return `MCP tool ${tool.name} from ${server}`;
}

/**
 * Normalizes one listed tool, or refuses it when its schema could not validate a call. A refused
 * tool must be skipped: there is no permissive fallback schema.
 */
export function normalizeMcpTool(server: string, tool: McpAdvertisedTool): NormalizedMcpTool {
  try {
    const normalized = normalizeSchema(tool.inputSchema);
    assertPatternsCompile(normalized.nodes);
    resolveReferences(normalized);
    const { root } = normalized;
    if (!isValidTypeBoxObjectSchema(root)) {
      throw new InvalidSchemaError("it is not a valid object schema");
    }
    return { ok: true, schema: root, description: descriptionOf(server, tool) };
  } catch (error) {
    // A RangeError comes from a schema nested deeper than the stack allows.
    const detail = error instanceof RangeError ? "it is nested too deep" : messageOf(error);
    return { ok: false, reason: `invalid input schema: ${detail}` };
  }
}
