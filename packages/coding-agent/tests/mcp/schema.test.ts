import { describe, expect, it } from "bun:test";
import { Value } from "typebox/value";
import { normalizeMcpTool } from "../../src/mcp/schema.ts";

const normalize = (inputSchema: unknown) =>
  normalizeMcpTool("docs", { name: "search", inputSchema });

function schemaOf(inputSchema: unknown): unknown {
  const result = normalize(inputSchema);
  if (!result.ok) throw new Error(result.reason);
  return result.schema;
}

const accepts = (inputSchema: unknown, value: unknown) =>
  Value.Check(schemaOf(inputSchema) as never, value);

describe("normalizeMcpTool: input schema", () => {
  it("defaults a missing or empty schema to an object without properties", () => {
    const empty = { type: "object", properties: {} };
    expect(schemaOf(undefined)).toEqual(empty);
    expect(schemaOf({})).toEqual(empty);
    expect(schemaOf({ $schema: "https://json-schema.org/draft/2020-12/schema" })).toEqual(empty);
  });

  it("strips $schema and $id keywords but keeps properties and values with those names", () => {
    expect(
      schemaOf({
        $schema: "http://json-schema.org/draft-07/schema#",
        $id: "https://example.com/root",
        type: "object",
        properties: {
          $id: { type: "string", $id: "inner" },
          kind: { const: { $id: "kept" }, default: { $schema: "kept" } },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        $id: { type: "string" },
        kind: { const: { $id: "kept" }, default: { $schema: "kept" } },
      },
    });
  });

  it("turns nullable into anyOf with null and drops it elsewhere", () => {
    const schema = {
      type: "object",
      nullable: true,
      properties: {
        a: { type: "string", enum: ["x"], nullable: true },
        b: { type: "number", nullable: false },
        nullable: { type: "boolean" },
      },
    };
    expect(schemaOf(schema)).toEqual({
      type: "object",
      properties: {
        a: { anyOf: [{ type: "string", enum: ["x"] }, { type: "null" }] },
        b: { type: "number" },
        nullable: { type: "boolean" },
      },
    });
    expect(accepts(schema, { a: null })).toBe(true);
    expect(accepts(schema, { a: "x" })).toBe(true);
    expect(accepts(schema, { a: "y" })).toBe(false);
  });

  it("converts boolean subschemas in every position except additionalProperties", () => {
    expect(
      schemaOf({
        type: "object",
        additionalProperties: false,
        properties: {
          any: true,
          never: false,
          list: { type: "array", items: true, contains: false },
          choice: { anyOf: [true, { type: "object", additionalProperties: true }] },
          rest: { type: "object", additionalProperties: { type: "array", items: false } },
        },
        $defs: { d: true },
      }),
    ).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        any: {},
        never: { not: {} },
        list: { type: "array", items: {}, contains: { not: {} } },
        choice: { anyOf: [{}, { type: "object", additionalProperties: true }] },
        rest: { type: "object", additionalProperties: { type: "array", items: { not: {} } } },
      },
      $defs: { d: {} },
    });
  });

  it("keeps a property named __proto__ and does not change the server's schema", () => {
    const schema = JSON.parse(
      '{"type":"object","$id":"x","properties":{"__proto__":{"type":"string"}}}',
    );
    const before = JSON.stringify(schema);
    expect(JSON.stringify(schemaOf(schema))).toBe(
      '{"type":"object","properties":{"__proto__":{"type":"string"}}}',
    );
    expect(JSON.stringify(schema)).toBe(before);
  });

  it("accepts local references, escaped pointers, anchors and recursive data", () => {
    const schema = {
      type: "object",
      properties: {
        child: { $ref: "#" },
        name: { $ref: "#/$defs/a~1b%20c" },
        tag: { $ref: "#tag" },
      },
      $defs: { "a/b c": { type: "string" }, t: { $anchor: "tag", type: "string" } },
    };
    expect(accepts(schema, { child: { child: { name: "x" } }, tag: "t" })).toBe(true);
    expect(accepts(schema, { child: { name: 1 } })).toBe(false);
  });

  it("keeps references that pass through a nullable node, and null out of the ones below it", () => {
    const schema = {
      type: "object",
      properties: {
        a: {
          type: "object",
          nullable: true,
          properties: {
            b: { type: "object", nullable: true, properties: { c: { type: "string" } } },
          },
        },
        wholeA: { $ref: "#/properties/a" },
        c: { $ref: "#/properties/a/properties/b/properties/c" },
      },
    };
    expect(accepts(schema, { a: null, wholeA: null, c: "x" })).toBe(true);
    expect(accepts(schema, { wholeA: { b: null } })).toBe(true);
    expect(accepts(schema, { c: 1 })).toBe(false);
    expect(accepts(schema, { c: null })).toBe(false);
  });

  it.each([
    ["$anchor", { $ref: "#label" }],
    ["$dynamicAnchor", { $ref: "#label" }],
    ["$dynamicAnchor", { $dynamicRef: "#label" }],
  ])("lets a reference to the %s of a nullable node accept null: %j", (keyword, byName) => {
    const schema = {
      type: "object",
      properties: { byName, byPointer: { $ref: "#/$defs/label" } },
      $defs: { label: { [keyword]: "label", type: "string", nullable: true } },
    };
    for (const property of ["byName", "byPointer"]) {
      expect(accepts(schema, { [property]: null })).toBe(true);
      expect(accepts(schema, { [property]: "x" })).toBe(true);
      expect(accepts(schema, { [property]: 1 })).toBe(false);
    }
  });

  it("normalizes the subschemas of draft-07 dependencies and keeps its property lists", () => {
    expect(
      schemaOf({
        type: "object",
        dependencies: { a: ["b"], c: { properties: { d: { type: "string", nullable: true } } } },
      }),
    ).toEqual({
      type: "object",
      dependencies: {
        a: ["b"],
        c: { properties: { d: { anyOf: [{ type: "string" }, { type: "null" }] } } },
      },
    });
  });

  const deep = () => {
    let schema: unknown = { type: "string" };
    for (let depth = 0; depth < 200_000; depth += 1) schema = { not: schema };
    return { type: "object", properties: { deep: schema } };
  };
  const refTo = (target: unknown, $ref = "#/$defs/a") => ({
    type: "object",
    properties: { a: { $ref } },
    $defs: { a: target },
  });
  it.each([
    ["a schema that is not an object", "nope"],
    ["a root that is not an object schema", { type: "string" }],
    ["a root without a type", { properties: { a: { type: "string" } } }],
    ["an unknown type", { type: "object", properties: { a: { type: "text" } } }],
    ["a malformed keyword", { type: "object", properties: [] }],
    ["a pattern that does not compile", { type: "object", properties: { a: { pattern: "[" } } }],
    [
      "a patternProperties key that does not compile",
      { type: "object", patternProperties: { "[": {} } },
    ],
    ["a reference to itself", refTo({ $ref: "#/$defs/a" })],
    ["a reference cycle through allOf", refTo({ allOf: [{ $ref: "#/$defs/a" }] })],
    ["a dangling reference", refTo({}, "#/$defs/missing")],
    ["a remote reference", refTo({}, "https://example.com/schema.json")],
    ["a reference that is not a string", { type: "object", properties: { a: { $ref: 1 } } }],
    [
      "a bad pattern below dependencies",
      { type: "object", dependencies: { a: { properties: { b: { pattern: "[" } } } } },
    ],
    ["a cycle through dependencies", refTo({ dependencies: { b: { $ref: "#/$defs/a" } } })],
    ["a schema nested too deep to check", deep()],
  ])("rejects %s", (_name, inputSchema) => {
    expect(normalize(inputSchema)).toEqual({ ok: false, reason: expect.any(String) });
  });
});

describe("normalizeMcpTool: description", () => {
  const descriptionOf = (fields: { title?: string; description?: string }) => {
    const result = normalizeMcpTool("docs", { name: "search.v2", ...fields });
    return result.ok ? result.description : undefined;
  };

  it("falls back from the description to the title, then to the tool and server name", () => {
    expect(descriptionOf({ description: "Finds pages.", title: "Search" })).toBe("Finds pages.");
    expect(descriptionOf({ description: " \n", title: "Search" })).toBe("Search");
    expect(descriptionOf({ title: " " })).toBe("MCP tool search.v2 from docs");
    expect(descriptionOf({})).toBe("MCP tool search.v2 from docs");
  });
});
