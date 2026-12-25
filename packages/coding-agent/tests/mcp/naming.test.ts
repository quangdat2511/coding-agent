import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  allocateMcpToolNames,
  MAX_COLLISION_ATTEMPTS,
  type McpToolIdentity,
} from "../../src/mcp/naming.ts";

const noForeignTools = () => false;

function namesOf(tools: readonly McpToolIdentity[], isForeignTool = noForeignTools) {
  return allocateMcpToolNames(tools, isForeignTool).allocated.map(({ name }) => name);
}

const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

describe("allocateMcpToolNames", () => {
  it("replaces every character outside [A-Za-z0-9_], one underscore per character", () => {
    expect(
      namesOf([
        { server: "my-docs", rawName: "search.pages/v2" },
        { server: "my-docs", rawName: "tìm 🔍" },
      ]),
    ).toEqual(["mcp__my_docs__search_pages_v2", "mcp__my_docs__t_m__"]);
  });

  it("allocates in sorted (server, raw name) order whatever order the tools arrive in", () => {
    const tools = [
      { server: "b", rawName: "z" },
      { server: "a", rawName: "y" },
      { server: "b", rawName: "Z" },
      { server: "a", rawName: "x" },
    ];
    const expected = ["mcp__a__x", "mcp__a__y", "mcp__b__Z", "mcp__b__z"];
    expect(namesOf(tools)).toEqual(expected);
    expect(namesOf([...tools].reverse())).toEqual(expected);
  });

  it("gives the later of two colliding identities a SHA-256 suffix, in either arrival order", () => {
    // `-` sorts before `_`, so server "a-b" keeps the plain name.
    // printf 'a_b\0x' | shasum -a 256
    const tools = [
      { server: "a_b", rawName: "x" },
      { server: "a-b", rawName: "x" },
    ];
    for (const arrival of [tools, [...tools].reverse()]) {
      expect(allocateMcpToolNames(arrival, noForeignTools)).toEqual({
        allocated: [
          { server: "a-b", rawName: "x", name: "mcp__a_b__x" },
          { server: "a_b", rawName: "x", name: "mcp__a_b__x_bbd0c890" },
        ],
        skipped: [],
      });
    }
  });

  it("truncates a name over 64 characters and appends the suffix within the limit", () => {
    // printf 'docs\0ttt…' | shasum -a 256
    const [name] = namesOf([{ server: "docs", rawName: "t".repeat(80) }]);
    expect(name).toBe(`mcp__docs__${"t".repeat(44)}_83b8614f`);
    expect(name).toHaveLength(64);
    // Exactly 64 characters is not an overflow.
    expect(namesOf([{ server: "docs", rawName: "t".repeat(53) }])).toEqual([
      `mcp__docs__${"t".repeat(53)}`,
    ]);
  });

  it("salts the hash with the attempt number when a suffixed name is taken as well", () => {
    const taken = `mcp__a_b__x_${sha8("a_b\0x")}`;
    const names = namesOf([
      { server: "a-b", rawName: "x" },
      // This plain name sorts before server "a_b" and occupies its first suffixed candidate.
      { server: "a-b", rawName: `x_${sha8("a_b\0x")}` },
      { server: "a_b", rawName: "x" },
    ]);
    expect(names).toEqual(["mcp__a_b__x", taken, `mcp__a_b__x_${sha8("a_b\x00x\x001")}`]);
  });

  it("skips a tool with a warning once MAX_COLLISION_ATTEMPTS suffixed names are taken", () => {
    const attempts = Array.from({ length: MAX_COLLISION_ATTEMPTS }, (_, attempt) =>
      sha8(attempt === 0 ? "a_b\0x" : `a_b\x00x\x00${attempt}`),
    );
    const occupied = attempts.map((hash) => ({ server: "a-b", rawName: `x_${hash}` }));
    const { allocated, skipped } = allocateMcpToolNames(
      [{ server: "a-b", rawName: "x" }, ...occupied, { server: "a_b", rawName: "x" }],
      noForeignTools,
    );
    expect(allocated).toHaveLength(MAX_COLLISION_ATTEMPTS + 1);
    expect(skipped).toEqual([
      { server: "a_b", rawName: "x", reason: expect.stringContaining("no free tool name") },
    ]);
  });

  it("skips only the tool whose name belongs to core or another Extension", () => {
    const { allocated, skipped } = allocateMcpToolNames(
      [
        { server: "docs", rawName: "read" },
        { server: "docs", rawName: "search" },
      ],
      (name) => name === "mcp__docs__read",
    );
    expect(allocated.map(({ name }) => name)).toEqual(["mcp__docs__search"]);
    expect(skipped).toEqual([
      { server: "docs", rawName: "read", reason: expect.stringContaining("mcp__docs__read") },
    ]);
  });

  it("registers a tool a server lists twice only once", () => {
    const { allocated, skipped } = allocateMcpToolNames(
      [
        { server: "docs", rawName: "read" },
        { server: "docs", rawName: "read" },
      ],
      noForeignTools,
    );
    expect(allocated).toHaveLength(1);
    expect(skipped).toEqual([
      { server: "docs", rawName: "read", reason: expect.stringContaining("more than once") },
    ]);
  });
});
