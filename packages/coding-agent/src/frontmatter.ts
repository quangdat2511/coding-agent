// Shared YAML frontmatter parser used by Prompt Templates (ADR 0014 §4.3) and Skills
// (ADR 0015 §1.2).

export interface ParsedFrontmatter {
  readonly hasFrontmatter: boolean;
  readonly fields: Record<string, unknown>;
  readonly body: string;
}

// Splits optional `---` YAML frontmatter from the body: strips a leading UTF-8 BOM, normalizes
// `\r\n` and `\r` to `\n`, and trims the body after frontmatter. A file whose `---` never closes
// has no frontmatter (`hasFrontmatter: false`).
// Throws when the frontmatter is invalid YAML or not a mapping of keys to values (no custom
// unquoted-colon heuristic fallback).
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Matches Pi's delimiter splitting: the delimiters are prefixes, not whole `---` lines.
  const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  if (end === -1) {
    return { hasFrontmatter: false, fields: {}, body: text };
  }

  const yaml = text.slice(4, end);
  const body = text.slice(end + 4).trim();
  const parsed: unknown = yaml.trim() === "" ? null : Bun.YAML.parse(yaml);
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
    throw new Error("frontmatter must be a mapping of keys to values");
  }
  return {
    hasFrontmatter: true,
    fields: (parsed ?? {}) as Record<string, unknown>,
    body,
  };
}
