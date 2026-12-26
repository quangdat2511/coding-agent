import { describe, expect, it, spyOn } from "bun:test";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { mapMcpError, serializeMcpToolResult } from "../../src/mcp/serialize.ts";

const SECRET = "tok_0123456789abcdef";
const { redact } = createAddOnlyRedactor([{ reveal: () => SECRET }]);
const LIMIT = 40_960;

const contentOf = (raw: unknown) => serializeMcpToolResult(raw, redact).content;

describe("serializeMcpToolResult: blocks", () => {
  it("joins text blocks with a blank line", () => {
    expect(
      serializeMcpToolResult(
        {
          content: [
            { type: "text", text: "one" },
            { type: "text", text: "two\n" },
          ],
        },
        redact,
      ),
    ).toMatchObject({ isError: false, content: "one\n\ntwo\n" });
  });

  it("describes binary blocks, links and embedded resources in block order", () => {
    expect(
      contentOf({
        content: [
          // 8 characters with 2 padding: 4 bytes. 2,048 characters: 1,536 bytes.
          { type: "image", mimeType: "image/png", data: "AAAAAA==" },
          { type: "audio", mimeType: "audio/wav", data: "A".repeat(2_048) },
          { type: "resource_link", uri: "file:///a.md", name: "a", mimeType: "text/markdown" },
          { type: "resource_link", uri: "file:///b", name: "b" },
          { type: "resource", resource: { uri: "file:///c.txt", text: "inline" } },
          {
            type: "resource",
            resource: { uri: "file:///d.bin", mimeType: "application/zip", blob: "AAAA" },
          },
          { type: "hologram", data: "AAAA" },
        ],
      }),
    ).toBe(
      [
        "[image: image/png, 4 B — binary content omitted]",
        "[audio: audio/wav, 1.5 KiB — binary content omitted]",
        "[resource_link: file:///a.md (text/markdown)]",
        "[resource_link: file:///b]",
        "[resource: file:///c.txt]\ninline",
        "[binary resource: file:///d.bin, application/zip, ~3 B — binary content omitted]",
        "[unsupported content block: hologram]",
      ].join("\n\n"),
    );
  });

  it("uses structuredContent as JSON only when no block has text", () => {
    const structuredContent = { total: 2, items: ["a"] };
    expect(contentOf({ content: [], structuredContent })).toBe('{"total":2,"items":["a"]}');
    expect(contentOf({ content: [{ type: "text", text: "" }], structuredContent })).toBe(
      '{"total":2,"items":["a"]}',
    );
    expect(contentOf({ content: [{ type: "text", text: "2 items" }], structuredContent })).toBe(
      "2 items",
    );
    expect(
      contentOf({
        content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
        structuredContent,
      }),
    ).toBe('[image: image/png, 3 B — binary content omitted]\n\n{"total":2,"items":["a"]}');
  });

  it("says so when the result is empty, and refuses a malformed one", () => {
    expect(serializeMcpToolResult({ content: [] }, redact)).toMatchObject({
      isError: false,
      content: "[no content]",
    });
    for (const raw of [undefined, "text", {}, { content: "text" }]) {
      expect(serializeMcpToolResult(raw, redact)).toMatchObject({
        isError: true,
        error: { code: "TOOL_INTERNAL_ERROR" },
      });
    }
  });

  it("maps isError to TOOL_INTERNAL_ERROR with the redacted server text", () => {
    expect(
      serializeMcpToolResult(
        { isError: true, content: [{ type: "text", text: `bad token ${SECRET}\nretry` }] },
        redact,
      ),
    ).toEqual({
      isError: true,
      content: "bad token [redacted]\nretry",
      error: { code: "TOOL_INTERNAL_ERROR", message: "bad token [redacted]\nretry" },
    });
  });
});

describe("serializeMcpToolResult: budgets", () => {
  it("never reads the Base64 payload of a binary block", () => {
    // Not Base64 at all: decoding it would fail or change the reported size.
    const payload = "!".repeat(8 * 1024 * 1024);
    const from = spyOn(Buffer, "from");
    const decode = spyOn(globalThis, "atob");
    try {
      expect(
        contentOf({
          content: [
            { type: "image", mimeType: "image/png", data: payload },
            { type: "audio", mimeType: "audio/wav", data: payload },
            { type: "resource", resource: { uri: "x://y", blob: payload } },
          ],
        }),
      ).toBe(
        [
          "[image: image/png, 6.0 MiB — binary content omitted]",
          "[audio: audio/wav, 6.0 MiB — binary content omitted]",
          "[binary resource: x://y, unknown type, ~6.0 MiB — binary content omitted]",
        ].join("\n\n"),
      );
      expect(decode).not.toHaveBeenCalled();
      for (const [value] of from.mock.calls as unknown[][]) {
        expect(String(value).length).toBeLessThan(1_000);
      }
    } finally {
      from.mockRestore();
      decode.mockRestore();
    }
  });

  it("bounds the output at 40,960 UTF-8 bytes, marker included", () => {
    const outcome = serializeMcpToolResult(
      { content: [{ type: "text", text: "é".repeat(LIMIT) }] },
      redact,
    );
    expect(outcome.truncated).toBe(true);
    expect(Buffer.byteLength(outcome.content)).toBeLessThanOrEqual(LIMIT);
    expect(outcome.content).toContain("[...output truncated...]");
    expect(outcome.content).not.toContain("\ufffd");
  });

  it.each([
    ["success", false],
    ["error", true],
  ] as const)("redacts a secret that straddles either cut of a truncated %s", (_name, isError) => {
    // The cuts keep 20,467 bytes of each end. Every offset puts the secret across one of them.
    const cut = 20_467;
    for (let offset = 1; offset < SECRET.length; offset += 1) {
      const head = "h".repeat(cut - offset) + SECRET + "m".repeat(LIMIT);
      const tail = "m".repeat(LIMIT) + SECRET + "t".repeat(cut - offset);
      for (const text of [head, tail]) {
        const outcome = serializeMcpToolResult(
          { isError, content: [{ type: "text", text }] },
          redact,
        );
        expect(outcome.truncated).toBe(true);
        expect(outcome.content).not.toContain(SECRET.slice(0, 4));
        expect(outcome.content).not.toContain(SECRET.slice(-4));
        if (outcome.isError) expect(outcome.error.message).toBe(outcome.content);
      }
    }
  });

  it("keeps secrets out of the details that the Session saves", () => {
    // A control character splits the second one, and the preview drops control characters.
    const text = `a ${SECRET}\nb ${SECRET.slice(0, 8)}\u0007${SECRET.slice(8)}`;
    const outcome = serializeMcpToolResult({ content: [{ type: "text", text }] }, redact);
    expect(outcome).toMatchObject({
      details: { lines: ["a [redacted]", "b [redacted]"], omittedLines: 0 },
    });
  });

  it("redacts block metadata and secrets escaped inside structuredContent", () => {
    const quoted = 'pa"ss\\word';
    const redactor = createAddOnlyRedactor([{ reveal: () => SECRET }, { reveal: () => quoted }]);
    const { content } = serializeMcpToolResult(
      {
        content: [
          { type: "resource_link", uri: `https://h/?t=${SECRET}`, mimeType: `x/${SECRET}` },
          { type: "image", mimeType: SECRET, data: "AAAA" },
          { type: SECRET },
        ],
        structuredContent: { [SECRET]: quoted },
      },
      redactor.redact,
    );
    expect(content).toBe(
      [
        "[resource_link: https://h/?t=[redacted] (x/[redacted])]",
        "[image: [redacted], 3 B — binary content omitted]",
        "[unsupported content block: [redacted]]",
        '{"[redacted]":"[redacted]"}',
      ].join("\n\n"),
    );
  });
});

describe("mapMcpError", () => {
  const live = new AbortController().signal;
  const failure = (fields: object, message = "boom") => Object.assign(new Error(message), fields);
  const codeOf = (error: unknown, signal = live) =>
    mapMcpError(error, { action: "tools/call on docs", signal, redact }).code;

  it("maps the SDK's request timeout and a TimeoutError to TIMEOUT", () => {
    expect(codeOf(failure({ code: "REQUEST_TIMEOUT" }))).toBe("TIMEOUT");
    expect(codeOf(new DOMException("late", "TimeoutError"))).toBe("TIMEOUT");
  });

  it("maps an abort to SIGNAL, although the SDK reports it as a request timeout", () => {
    expect(codeOf(new DOMException("stop", "AbortError"))).toBe("SIGNAL");
    expect(codeOf(failure({ code: "REQUEST_TIMEOUT" }), AbortSignal.abort())).toBe("SIGNAL");
  });

  it("maps both forms of a missing resource to NOT_FOUND, only for a resource read", () => {
    const readCodeOf = (error: unknown) =>
      mapMcpError(error, { action: "read", signal: live, redact, readsResource: true }).code;
    for (const fields of [{ code: -32002 }, { code: -32602, data: { uri: "file:///a" } }]) {
      expect(readCodeOf(failure(fields))).toBe("NOT_FOUND");
      expect(codeOf(failure(fields))).toBe("TOOL_INTERNAL_ERROR");
    }
    expect(readCodeOf(failure({ code: -32602, data: { uri: "file:///a", more: 1 } }))).toBe(
      "TOOL_INTERNAL_ERROR",
    );
  });

  it("maps every other failure to TOOL_INTERNAL_ERROR with one redacted line", () => {
    expect(
      mapMcpError(failure({ code: -32603 }, `no access\nwith ${SECRET}`), {
        action: "tools/call on docs",
        signal: live,
        redact,
      }),
    ).toEqual({
      code: "TOOL_INTERNAL_ERROR",
      message: "tools/call on docs failed: no access with [redacted]",
    });
    expect(codeOf(failure({ code: -32602 }))).toBe("TOOL_INTERNAL_ERROR");
    expect(codeOf(failure({ code: "CONNECTION_CLOSED" }))).toBe("TOOL_INTERNAL_ERROR");
    expect(codeOf("text")).toBe("TOOL_INTERNAL_ERROR");
    expect(codeOf(undefined)).toBe("TOOL_INTERNAL_ERROR");
  });
});
