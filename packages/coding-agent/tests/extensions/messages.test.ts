import { describe, expect, it } from "bun:test";
import { redactorOf } from "../../src/diagnostics.ts";
import {
  MAX_EXTENSION_MESSAGE_LINE_BYTES,
  prepareExtensionMessage,
} from "../../src/extensions/messages.ts";

const secret = "sk-live-secret-token-987654";
const redact = redactorOf({ reveal: () => secret });

describe("prepareExtensionMessage", () => {
  it("validates customType and returns a prepared record omitting undefined details", () => {
    const prepared = prepareExtensionMessage({
      extension: "my-ext",
      customType: "status_update.v1-ok",
      content: "Build finished",
      display: true,
      occurredAt: "2026-12-10T10:00:00.000Z",
      redact,
    });

    expect(prepared).toEqual({
      occurredAt: "2026-12-10T10:00:00.000Z",
      extension: "my-ext",
      customType: "status_update.v1-ok",
      content: "Build finished",
      display: true,
    });
    expect("details" in prepared).toBe(false);

    const badTypes = [
      "",
      "a".repeat(65),
      "has space",
      "has/slash",
      "has:colon",
      "bad$char",
      123 as unknown as string,
    ];
    for (const bad of badTypes) {
      expect(() =>
        prepareExtensionMessage({
          extension: "my-ext",
          customType: bad,
          content: "hi",
          display: true,
          occurredAt: "2026-12-10T10:00:00.000Z",
          redact,
        }),
      ).toThrow(/customType/);
    }
  });

  it("rejects non-JSON details synchronously", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const sparse = new Array(2);
    sparse[1] = "x";

    const invalidDetails: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      10n,
      () => {},
      Symbol("s"),
      circular,
      sparse,
      new Date(),
      new Map(),
      new Set(),
      { nested: undefined },
    ];

    for (const bad of invalidDetails) {
      expect(() =>
        prepareExtensionMessage({
          extension: "my-ext",
          customType: "note",
          content: "hello",
          display: false,
          details: bad as never,
          occurredAt: "2026-12-10T10:00:00.000Z",
          redact,
        }),
      ).toThrow(/JSON/);
    }
  });

  it("enforces the 64 KiB UTF-8 serialized JSONL line cap", () => {
    const base = {
      schemaVersion: 1,
      record: "extension_message",
      occurredAt: "2026-12-10T10:00:00.000Z",
      extension: "my-ext",
      customType: "big",
      content: "",
      display: true,
    };
    const overhead = Buffer.byteLength(`${JSON.stringify(base)}\n`, "utf8");
    const exactFit = "a".repeat(MAX_EXTENSION_MESSAGE_LINE_BYTES - overhead);

    expect(() =>
      prepareExtensionMessage({
        extension: "my-ext",
        customType: "big",
        content: exactFit,
        display: true,
        occurredAt: "2026-12-10T10:00:00.000Z",
        redact,
      }),
    ).not.toThrow();

    expect(() =>
      prepareExtensionMessage({
        extension: "my-ext",
        customType: "big",
        content: `${exactFit}a`,
        display: true,
        occurredAt: "2026-12-10T10:00:00.000Z",
        redact,
      }),
    ).toThrow(/65536/);

    // Multi-byte UTF-8 characters (4 bytes each) must be measured in UTF-8 bytes, not UTF-16 units.
    const emojiCount = Math.floor((MAX_EXTENSION_MESSAGE_LINE_BYTES - overhead) / 4) + 1;
    expect(() =>
      prepareExtensionMessage({
        extension: "my-ext",
        customType: "big",
        content: "😀".repeat(emojiCount),
        display: true,
        occurredAt: "2026-12-10T10:00:00.000Z",
        redact,
      }),
    ).toThrow(/65536/);
  });

  it("redacts credentials in both content and details (values and keys)", () => {
    const prepared = prepareExtensionMessage({
      extension: "my-ext",
      customType: "deploy",
      content: `Deployed with token ${secret}`,
      display: true,
      details: {
        token: secret,
        [`key_${secret}`]: [`nested ${secret}`],
      },
      occurredAt: "2026-12-10T10:00:00.000Z",
      redact,
    });

    expect(prepared.content).not.toContain(secret);
    expect(prepared.content).toContain("[redacted]");
    const serializedDetails = JSON.stringify(prepared.details);
    expect(serializedDetails).not.toContain(secret);
    expect(serializedDetails).toContain("[redacted]");
  });

  it("rejects empty extension, invalid occurredAt, post-redaction invalid customType, and empty or whitespace content", () => {
    expect(() =>
      prepareExtensionMessage({
        extension: "",
        customType: "note",
        content: "hello",
        display: true,
        occurredAt: "2026-12-10T10:00:00.000Z",
        redact,
      }),
    ).toThrow(/extension/);

    expect(() =>
      prepareExtensionMessage({
        extension: "my-ext",
        customType: "note",
        content: "hello",
        display: true,
        occurredAt: "not-a-date",
        redact,
      }),
    ).toThrow(/occurredAt/);

    expect(() =>
      prepareExtensionMessage({
        extension: "my-ext",
        customType: secret,
        content: "hello",
        display: true,
        occurredAt: "2026-12-10T10:00:00.000Z",
        redact,
      }),
    ).toThrow(/customType/);

    for (const empty of ["", "   \n\t  "]) {
      expect(() =>
        prepareExtensionMessage({
          extension: "my-ext",
          customType: "note",
          content: empty,
          display: true,
          occurredAt: "2026-12-10T10:00:00.000Z",
          redact,
        }),
      ).toThrow(/content/);
    }
  });
});
