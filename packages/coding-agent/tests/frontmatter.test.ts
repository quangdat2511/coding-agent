import { describe, expect, it } from "bun:test";
import { parseFrontmatter } from "../src/frontmatter.ts";

describe("parseFrontmatter", () => {
  it("parses --- delimited YAML frontmatter and trims the body", () => {
    const result = parseFrontmatter(
      "---\nname: pdf-tools\ndescription: Extract text from PDFs\n---\n\nBody line 1\nBody line 2\n",
    );
    expect(result).toEqual({
      hasFrontmatter: true,
      fields: { name: "pdf-tools", description: "Extract text from PDFs" },
      body: "Body line 1\nBody line 2",
    });
  });

  it("strips UTF-8 BOM and normalizes CRLF and CR line endings", () => {
    const crlf = parseFrontmatter(
      "\uFEFF---\r\ndescription: From Windows\r\n---\r\nLine 1\r\nLine 2\r\n",
    );
    expect(crlf).toEqual({
      hasFrontmatter: true,
      fields: { description: "From Windows" },
      body: "Line 1\nLine 2",
    });

    const cr = parseFrontmatter("---\rdescription: Classic Mac\r---\rLine A\rLine B\r");
    expect(cr).toEqual({
      hasFrontmatter: true,
      fields: { description: "Classic Mac" },
      body: "Line A\nLine B",
    });
  });

  it("treats missing or unclosed frontmatter as hasFrontmatter: false", () => {
    expect(parseFrontmatter("Plain markdown\r\nsecond line")).toEqual({
      hasFrontmatter: false,
      fields: {},
      body: "Plain markdown\nsecond line",
    });

    expect(parseFrontmatter("---\ndescription: unclosed\nbody")).toEqual({
      hasFrontmatter: false,
      fields: {},
      body: "---\ndescription: unclosed\nbody",
    });
  });

  it("accepts empty frontmatter as an empty mapping", () => {
    expect(parseFrontmatter("---\n\n---\nBody")).toEqual({
      hasFrontmatter: true,
      fields: {},
      body: "Body",
    });
  });

  it("throws on malformed YAML or non-mapping frontmatter with no unquoted-colon fallback", () => {
    expect(() => parseFrontmatter("---\ndescription: a: b: c\n---\nBody")).toThrow();
    expect(() => parseFrontmatter("---\n- item1\n- item2\n---\nBody")).toThrow(
      /mapping of keys to values/,
    );
    expect(() => parseFrontmatter("---\njust a scalar\n---\nBody")).toThrow(
      /mapping of keys to values/,
    );
  });
});
