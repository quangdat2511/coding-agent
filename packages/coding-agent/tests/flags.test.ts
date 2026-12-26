import { describe, expect, it } from "bun:test";
import { fieldsOf, flagTable, readFlags } from "../src/flags.ts";

const flagOf = { provider: "--provider", repoRoot: "--repo-root" } as const;
const fieldOf = fieldsOf(flagOf);

describe("fieldsOf", () => {
  it("maps each flag to the field it sets", () => {
    expect([...fieldOf]).toEqual([
      ["--provider", "provider"],
      ["--repo-root", "repoRoot"],
    ]);
  });
});

describe("readFlags", () => {
  it("reads both spellings of a value into the field of its flag", () => {
    expect(readFlags(["--provider", "google", "--repo-root=/r"], fieldOf)).toEqual({
      raw: { provider: "google", repoRoot: "/r" },
    });
  });

  it.each([
    { tokens: ["--nope"], flag: "--nope", message: 'unknown flag "--nope"' },
    { tokens: ["word"], flag: undefined, message: 'unexpected argument "word"' },
    {
      tokens: ["--provider", "a", "--provider", "b"],
      flag: "--provider",
      message: "--provider was given more than once",
    },
    { tokens: ["--provider"], flag: "--provider", message: "--provider requires a value" },
    { tokens: ["--provider="], flag: "--provider", message: "--provider requires a value" },
  ])("refuses $tokens", ({ tokens, flag, message }) => {
    expect(readFlags(tokens, fieldOf)).toEqual({
      problem: flag === undefined ? { message } : { flag, message },
    });
  });

  it("reads a flag whose value is optional as empty when it stands alone", () => {
    const options = { optionalValue: new Set(["--repo-root"]) };

    expect(readFlags(["--repo-root"], fieldOf, options)).toEqual({ raw: { repoRoot: "" } });
    expect(readFlags(["--repo-root", "--provider", "g"], fieldOf, options)).toEqual({
      raw: { repoRoot: "", provider: "g" },
    });
    expect(readFlags(["--repo-root", "r"], fieldOf, options)).toEqual({ raw: { repoRoot: "r" } });
    expect(readFlags(["--repo-root="], fieldOf, options)).toEqual({
      problem: { flag: "--repo-root", message: "--repo-root requires a value" },
    });
  });
});

describe("repeatable flags", () => {
  const fields = fieldsOf({ ...flagOf, extension: "--extension" });
  const repeatable = new Set(["--extension"]);
  const read = (tokens: readonly string[]) => readFlags(tokens, fields, { repeatable });

  it("collects repeated occurrences in flag order across both value spellings", () => {
    expect(
      read(["--extension", "a.ts", "--provider", "google", "--extension=b.ts", "--extension", "c"]),
    ).toEqual({
      raw: { provider: "google" },
      repeated: { extension: ["a.ts", "b.ts", "c"] },
    });
  });

  it("returns empty repeated map when no repeatable flag is passed", () => {
    expect(read(["--provider", "google"])).toEqual({
      raw: { provider: "google" },
      repeated: {},
    });
  });

  it.each([
    { tokens: ["--extension"], flag: "--extension", message: "--extension requires a value" },
    { tokens: ["--extension="], flag: "--extension", message: "--extension requires a value" },
    { tokens: ["--extension", "  "], flag: "--extension", message: "--extension requires a value" },
  ])("refuses $tokens", ({ tokens, flag, message }) => {
    expect(read(tokens)).toEqual({ problem: { flag, message } });
  });
});

describe("a flag without a value", () => {
  const fields = new Map([
    ...fieldsOf({ ...flagOf, latest: "--latest" }),
    ["-l", "latest"] as const,
  ]);
  const valueless = new Set(["--latest", "-l"]);
  const read = (tokens: readonly string[]) => readFlags(tokens, fields, { valueless });

  it("reads as empty in its long and its short spelling, and takes nothing after it", () => {
    expect(read(["--latest"])).toEqual({ raw: { latest: "" } });
    expect(read(["-l", "--provider", "g"])).toEqual({ raw: { latest: "", provider: "g" } });
    expect(read(["--latest", "word"])).toEqual({
      problem: { message: 'unexpected argument "word"' },
    });
  });

  it.each([
    { tokens: ["--latest=yes"], flag: "--latest", message: "--latest takes no value" },
    { tokens: ["--latest="], flag: "--latest", message: "--latest takes no value" },
    { tokens: ["-l", "--latest"], flag: "--latest", message: "--latest was given more than once" },
    { tokens: ["-l=yes"], flag: "-l=yes", message: 'unknown flag "-l=yes"' },
  ])("refuses $tokens", ({ tokens, flag, message }) => {
    expect(read(tokens)).toEqual({ problem: { flag, message } });
  });
});

describe("a positional argument", () => {
  const read = (tokens: readonly string[]) =>
    readFlags(tokens, fieldOf, { positional: "sessionId" });

  it("is read from before, between or after the flags", () => {
    for (const tokens of [
      ["0b8f", "--provider", "g", "--repo-root=/r"],
      ["--provider", "g", "0b8f", "--repo-root", "/r"],
      ["--provider=g", "--repo-root", "/r", "0b8f"],
    ]) {
      expect(read(tokens)).toEqual({ raw: { sessionId: "0b8f", provider: "g", repoRoot: "/r" } });
    }
  });

  it.each([
    { tokens: ["0b8f", "word"], problem: { message: 'unexpected argument "word"' } },
    { tokens: ["-x"], problem: { flag: "-x", message: 'unknown flag "-x"' } },
  ])("refuses $tokens", ({ tokens, problem }) => {
    expect(read(tokens)).toEqual({ problem });
  });
});

describe("flagTable", () => {
  it("puts each flag on a line of its own and aligns the descriptions", () => {
    expect(
      flagTable([
        ["--a <x>", "first"],
        ["--longer-flag <y>", "second"],
      ]),
    ).toBe(["  --a <x>            first", "  --longer-flag <y>  second"].join("\n"));
  });
});
