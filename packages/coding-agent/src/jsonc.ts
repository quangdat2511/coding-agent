// Strict JSONC parser for the Models File (CDA-254, CDA-256).
// Supports `//` line comments, `/* ... */` block comments, and trailing commas before `}` or `]`,
// all strictly outside strings. Tracks 1-based line and column positions for every node and object
// key, and rejects duplicate keys in any object at the second key's position.

export interface Position {
  readonly line: number;
  readonly column: number;
}

export interface JsoncProperty {
  readonly key: string;
  readonly keyPosition: Position;
  readonly value: JsoncNode;
}

export type JsoncNode =
  | {
      readonly type: "object";
      readonly position: Position;
      readonly properties: readonly JsoncProperty[];
    }
  | {
      readonly type: "array";
      readonly position: Position;
      readonly items: readonly JsoncNode[];
    }
  | { readonly type: "string"; readonly position: Position; readonly value: string }
  | { readonly type: "number"; readonly position: Position; readonly value: number }
  | { readonly type: "boolean"; readonly position: Position; readonly value: boolean }
  | { readonly type: "null"; readonly position: Position };

export type JsoncError =
  | { readonly code: "syntax"; readonly position: Position; readonly reason: string }
  | { readonly code: "duplicate_key"; readonly position: Position; readonly key: string };

export type JsoncParseResult =
  | { readonly ok: true; readonly root: JsoncNode }
  | { readonly ok: false; readonly error: JsoncError };

const MAX_NESTING_DEPTH = 128;

class ParseFailure extends Error {
  constructor(readonly error: JsoncError) {
    super(error.code);
  }
}

export function parseJsonc(input: string, { strict = false } = {}): JsoncParseResult {
  // Strip a single leading UTF-8 BOM (U+FEFF); a second BOM is invalid JSONC.
  const text = !strict && input.startsWith("\uFEFF") ? input.slice(1) : input;
  const length = text.length;
  let index = 0;
  let line = 1;
  let column = 1;
  let depth = 0;

  const pos = (): Position => ({ line, column });

  function failSyntax(reason: string, at: Position = pos()): never {
    throw new ParseFailure({ code: "syntax", position: at, reason });
  }

  const peek = (): string | undefined => (index < length ? text[index] : undefined);

  const advance = (): string => {
    const ch = text[index] ?? "";
    index++;
    if (ch === "\r") {
      if (index < length && text[index] === "\n") {
        index++;
      }
      line++;
      column = 1;
    } else if (ch === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
    return ch;
  };

  function skipTrivia(): void {
    while (index < length) {
      const ch = text[index];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
        continue;
      }
      if (!strict && ch === "/" && index + 1 < length) {
        const next = text[index + 1];
        if (next === "/") {
          advance();
          advance();
          while (index < length && text[index] !== "\n" && text[index] !== "\r") {
            advance();
          }
          continue;
        }
        if (next === "*") {
          const start = pos();
          advance();
          advance();
          let closed = false;
          while (index < length) {
            if (text[index] === "*" && index + 1 < length && text[index + 1] === "/") {
              advance();
              advance();
              closed = true;
              break;
            }
            advance();
          }
          if (!closed) {
            failSyntax("unterminated block comment", start);
          }
          continue;
        }
      }
      break;
    }
  }

  function parseString(): { readonly value: string; readonly position: Position } {
    const start = pos();
    if (peek() !== '"') failSyntax("expected string", start);
    advance();
    let result = "";
    while (index < length) {
      const ch = text[index];
      if (ch === undefined) break;
      if (ch === '"') {
        advance();
        return { value: result, position: start };
      }
      if (ch === "\\") {
        const escapePos = pos();
        advance();
        const esc = text[index];
        if (esc === undefined) failSyntax("unterminated string escape", escapePos);
        switch (esc) {
          case '"':
            advance();
            result += '"';
            break;
          case "\\":
            advance();
            result += "\\";
            break;
          case "/":
            advance();
            result += "/";
            break;
          case "b":
            advance();
            result += "\b";
            break;
          case "f":
            advance();
            result += "\f";
            break;
          case "n":
            advance();
            result += "\n";
            break;
          case "r":
            advance();
            result += "\r";
            break;
          case "t":
            advance();
            result += "\t";
            break;
          case "u": {
            advance();
            const hex = text.slice(index, index + 4);
            if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
              failSyntax("invalid unicode escape", escapePos);
            }
            for (let i = 0; i < 4; i++) advance();
            result += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          default:
            failSyntax("invalid escape sequence", escapePos);
        }
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        failSyntax("unescaped control character in string", pos());
      }
      advance();
      result += ch;
    }
    failSyntax("unterminated string", start);
  }

  function parseNumber(): JsoncNode {
    const start = pos();
    const startIndex = index;
    if (peek() === "-") advance();
    const first = peek();
    if (first === undefined || first < "0" || first > "9") {
      failSyntax("invalid number", start);
    }
    if (first === "0") {
      advance();
    } else {
      while (true) {
        const digit = peek();
        if (digit === undefined || digit < "0" || digit > "9") break;
        advance();
      }
    }
    if (peek() === ".") {
      advance();
      const fracFirst = peek();
      if (fracFirst === undefined || fracFirst < "0" || fracFirst > "9") {
        failSyntax("invalid number", start);
      }
      while (true) {
        const digit = peek();
        if (digit === undefined || digit < "0" || digit > "9") break;
        advance();
      }
    }
    if (peek() === "e" || peek() === "E") {
      advance();
      if (peek() === "+" || peek() === "-") advance();
      const expFirst = peek();
      if (expFirst === undefined || expFirst < "0" || expFirst > "9") {
        failSyntax("invalid number", start);
      }
      while (true) {
        const digit = peek();
        if (digit === undefined || digit < "0" || digit > "9") break;
        advance();
      }
    }
    // A valid number token can overflow. Field validation decides its allowed range.
    return { type: "number", position: start, value: Number(text.slice(startIndex, index)) };
  }

  function parseLiteral(literal: string, node: JsoncNode): JsoncNode {
    const start = pos();
    if (!text.startsWith(literal, index)) {
      failSyntax("unexpected token", start);
    }
    for (let i = 0; i < literal.length; i++) advance();
    return node;
  }

  function parseObject(): JsoncNode {
    const start = pos();
    depth++;
    if (depth > MAX_NESTING_DEPTH) failSyntax("nesting depth exceeded", start);
    advance(); // '{'
    skipTrivia();
    const properties: JsoncProperty[] = [];
    const seen = new Set<string>();
    if (peek() === "}") {
      advance();
      depth--;
      return { type: "object", position: start, properties };
    }
    while (true) {
      skipTrivia();
      if (peek() !== '"') failSyntax("expected property name", pos());
      const { value: key, position: keyPosition } = parseString();
      if (seen.has(key)) {
        throw new ParseFailure({ code: "duplicate_key", position: keyPosition, key });
      }
      seen.add(key);
      skipTrivia();
      if (peek() !== ":") failSyntax("expected ':'", pos());
      advance();
      skipTrivia();
      const value = parseValue();
      properties.push({ key, keyPosition, value });
      skipTrivia();
      const next = peek();
      if (next === ",") {
        advance();
        skipTrivia();
        if (!strict && peek() === "}") {
          advance();
          depth--;
          return { type: "object", position: start, properties };
        }
        continue;
      }
      if (next === "}") {
        advance();
        depth--;
        return { type: "object", position: start, properties };
      }
      failSyntax("expected ',' or '}'", pos());
    }
  }

  function parseArray(): JsoncNode {
    const start = pos();
    depth++;
    if (depth > MAX_NESTING_DEPTH) failSyntax("nesting depth exceeded", start);
    advance(); // '['
    skipTrivia();
    const items: JsoncNode[] = [];
    if (peek() === "]") {
      advance();
      depth--;
      return { type: "array", position: start, items };
    }
    while (true) {
      skipTrivia();
      items.push(parseValue());
      skipTrivia();
      const next = peek();
      if (next === ",") {
        advance();
        skipTrivia();
        if (!strict && peek() === "]") {
          advance();
          depth--;
          return { type: "array", position: start, items };
        }
        continue;
      }
      if (next === "]") {
        advance();
        depth--;
        return { type: "array", position: start, items };
      }
      failSyntax("expected ',' or ']'", pos());
    }
  }

  function parseValue(): JsoncNode {
    skipTrivia();
    const ch = peek();
    if (ch === undefined) failSyntax("unexpected end of input", pos());
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') {
      const { value, position } = parseString();
      return { type: "string", position, value };
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (ch === "t") return parseLiteral("true", { type: "boolean", position: pos(), value: true });
    if (ch === "f")
      return parseLiteral("false", { type: "boolean", position: pos(), value: false });
    if (ch === "n") return parseLiteral("null", { type: "null", position: pos() });
    failSyntax("unexpected token", pos());
  }

  try {
    skipTrivia();
    if (index >= length) {
      return { ok: false, error: { code: "syntax", position: pos(), reason: "empty input" } };
    }
    const root = parseValue();
    skipTrivia();
    if (index < length) {
      return {
        ok: false,
        error: { code: "syntax", position: pos(), reason: "unexpected trailing content" },
      };
    }
    return { ok: true, root };
  } catch (error) {
    if (error instanceof ParseFailure) {
      return { ok: false, error: error.error };
    }
    throw error;
  }
}
