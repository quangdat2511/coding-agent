import { describe, expect, it } from "bun:test";
import { canonicalJson, fingerprintMcpTool } from "../../src/mcp/fingerprint.ts";

describe("canonicalJson (RFC 8785)", () => {
  it("matches the RFC's sample for literals, numbers and strings (§3.2.2)", () => {
    const input = JSON.parse(String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`);
    // Joined because Bun's transpiler rewrites a non-ASCII character inside String.raw.
    expect(canonicalJson(input)).toBe(
      [
        '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"',
        "\u20ac",
        String.raw`$\u000f\nA'B\"\\\\\"/"}`,
      ].join(""),
    );
  });

  it("sorts property names by UTF-16 code unit, as the RFC's sample does (§3.2.3)", () => {
    const input = JSON.parse(String.raw`{
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis"
    }`);
    expect(Object.values(JSON.parse(canonicalJson(input)))).toEqual([
      // JSON.parse moves the integer key first; the text below checks the real order.
      "One",
      "Carriage Return",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
    expect(canonicalJson(input).startsWith(String.raw`{"\r":"Carriage Return","1":"One",`)).toBe(
      true,
    );
  });

  it("does not depend on key order at any depth, but keeps array order", () => {
    expect(canonicalJson({ b: [{ y: 1, x: 2 }], a: null })).toBe(
      canonicalJson({ a: null, b: [{ x: 2, y: 1 }] }),
    );
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [undefined], ["\ud800"], [{ "\udc00": 1 }]])(
    "refuses %p, which has no canonical form",
    (value) => {
      expect(() => canonicalJson(value)).toThrow();
    },
  );
});

describe("fingerprintMcpTool", () => {
  const tool = {
    server: "docs",
    rawName: "search",
    schema: { type: "object", properties: { b: { type: "number" }, a: { type: "string" } } },
    description: "Search",
    mutation: "mutating",
  } as const;

  it("is the SHA-256 of the canonical JSON of the five bound fields", () => {
    // printf '{"description":"Search","mutation":"mutating",…}' | shasum -a 256
    expect(fingerprintMcpTool(tool)).toBe(
      "9636bf996581f8857db07d561ac5bd0b16511c409541549e30e20d7501be894f",
    );
  });

  it("is the same for a reordered schema and differs when any field changes", () => {
    const fingerprint = fingerprintMcpTool(tool);
    const { a, b } = tool.schema.properties;
    expect(fingerprintMcpTool({ ...tool, schema: { properties: { a, b }, type: "object" } })).toBe(
      fingerprint,
    );
    for (const change of [
      { server: "docs2" },
      { rawName: "search2" },
      { schema: { type: "object", properties: { a } } },
      { description: "Search." },
      { mutation: "read_only" as const },
    ]) {
      expect(fingerprintMcpTool({ ...tool, ...change })).not.toBe(fingerprint);
    }
  });
});
