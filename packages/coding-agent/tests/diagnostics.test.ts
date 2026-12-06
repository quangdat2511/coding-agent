import { describe, expect, it } from "bun:test";
import { redactorOfAll } from "../src/diagnostics.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";

const credential = (value: string) => ({ reveal: () => value });

describe("redacting every credential", () => {
  it("replaces each one wherever it appears", () => {
    const redact = redactorOfAll([credential("sk-google"), credential("sk-ant")]);

    expect(redact("sk-ant then sk-google, sk-ant")).toBe("[redacted] then [redacted], [redacted]");
  });

  it("replaces a credential that contains another as a whole", () => {
    const redact = redactorOfAll([credential("sk-ant"), credential("sk-ant-long")]);

    expect(redact("key sk-ant-long")).toBe("key [redacted]");
  });

  it("leaves text alone when no credential is set", () => {
    expect(redactorOfAll([])("sk-ant")).toBe("sk-ant");
  });

  it("accepts a CredentialSnapshot iterable directly and redacts all captured secrets", () => {
    const snapshot = captureCredentialSnapshot({
      ANTHROPIC_API_KEY: "sk-ant",
      OPENROUTER_API_KEY: "sk-ant-openrouter",
      UNRELATED_SECRET: "keep-me",
    });

    const redact = redactorOfAll(snapshot);

    expect(redact("openrouter=sk-ant-openrouter anthropic=sk-ant other=keep-me")).toBe(
      "openrouter=[redacted] anthropic=[redacted] other=keep-me",
    );
  });
});
