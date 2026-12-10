import { describe, expect, it } from "bun:test";
import {
  type CompactionSettings,
  compactionSettingsOf,
  DEFAULT_COMPACTION_SETTINGS,
} from "../../src/compaction/settings.ts";
import type { SettingsFile } from "../../src/settings-file.ts";

const PATH = "/home/ana/.coding-agent/settings.json";

const fileWith = (values: Record<string, unknown>): SettingsFile => ({
  path: PATH,
  values,
  problems: [],
});

const noFile = fileWith({});

const settingsOf = (values: Record<string, unknown>, env: Record<string, string> = {}) =>
  compactionSettingsOf(fileWith(values), env);

// it.each spreads an array element into the test's arguments, so an array value is wrapped once more.
describe("compactionSettingsOf", () => {
  it("gives the defaults with no file and no variable", () => {
    expect(compactionSettingsOf(noFile, {})).toEqual({
      settings: {
        enabled: true,
        contextWindow: 1_000_000,
        outputReserve: 16_384,
        keptMessagesBudget: 20_000,
      },
      problems: [],
    });
  });

  it("takes every valid value from the file", () => {
    const given: CompactionSettings = {
      enabled: false,
      contextWindow: 200_000,
      outputReserve: 8_192,
      keptMessagesBudget: 30_000,
    };
    expect(settingsOf({ compaction: given })).toEqual({ settings: given, problems: [] });
  });

  it("gives the default of each key that the file leaves out", () => {
    expect(settingsOf({ compaction: { contextWindow: 32_000 } })).toEqual({
      settings: { ...DEFAULT_COMPACTION_SETTINGS, contextWindow: 32_000 },
      problems: [],
    });
  });

  describe("CODING_AGENT_COMPACTION", () => {
    it.each(["false", "FALSE", "0", " False "])("%p beats enabled true in the file", (variable) => {
      const { settings, problems } = settingsOf(
        { compaction: { enabled: true } },
        { CODING_AGENT_COMPACTION: variable },
      );
      expect(settings.enabled).toBe(false);
      expect(problems).toEqual([]);
    });

    it.each(["true", "1", "TRUE"])("%p beats enabled false in the file", (variable) => {
      const { settings } = settingsOf(
        { compaction: { enabled: false } },
        { CODING_AGENT_COMPACTION: variable },
      );
      expect(settings.enabled).toBe(true);
    });

    it.each(["", "  "])("uses the file value when it is blank (%p)", (variable) => {
      const { settings, problems } = settingsOf(
        { compaction: { enabled: false } },
        { CODING_AGENT_COMPACTION: variable },
      );
      expect(settings.enabled).toBe(false);
      expect(problems).toEqual([]);
    });

    it("overrides only enabled", () => {
      const { settings } = settingsOf(
        { compaction: { contextWindow: 64_000 } },
        { CODING_AGENT_COMPACTION: "0" },
      );
      expect(settings).toEqual({
        ...DEFAULT_COMPACTION_SETTINGS,
        enabled: false,
        contextWindow: 64_000,
      });
    });

    it("is one problem without the value when it is invalid, and the file value applies", () => {
      const { settings, problems } = settingsOf(
        { compaction: { enabled: false } },
        { CODING_AGENT_COMPACTION: "fasle" },
      );
      expect(settings.enabled).toBe(false);
      expect(problems).toEqual([
        {
          notice: "Ignored CODING_AGENT_COMPACTION: it must be true, 1, false or 0.",
          refusal: "invalid configuration: CODING_AGENT_COMPACTION must be true, 1, false or 0",
        },
      ]);
    });

    it("falls back to the default when it is invalid and the file has no value", () => {
      const { settings, problems } = compactionSettingsOf(noFile, {
        CODING_AGENT_COMPACTION: "yes",
      });
      expect(settings.enabled).toBe(true);
      expect(problems).toHaveLength(1);
    });
  });

  describe("an invalid value in the file", () => {
    it.each([0, -1, 1.5, "16384", null, Number.MAX_SAFE_INTEGER + 1, true, {}, [[16_384]]])(
      "outputReserve %p is one problem without the value, and 16,384 applies",
      (value) => {
        const { settings, problems } = settingsOf({ compaction: { outputReserve: value } });
        expect(settings).toEqual(DEFAULT_COMPACTION_SETTINGS);
        expect(problems).toEqual([
          {
            notice:
              "Ignored compaction.outputReserve in settings.json: it must be a whole number above zero. Using 16,384.",
            refusal: `invalid configuration: compaction.outputReserve in ${PATH} must be a whole number above zero`,
          },
        ]);
      },
    );

    it("names each invalid number key, and keeps the valid ones", () => {
      const { settings, problems } = settingsOf({
        compaction: { contextWindow: "1m", outputReserve: 4_096, keptMessagesBudget: 0 },
      });
      expect(settings).toEqual({ ...DEFAULT_COMPACTION_SETTINGS, outputReserve: 4_096 });
      expect(problems.map(({ notice }) => notice)).toEqual([
        "Ignored compaction.contextWindow in settings.json: it must be a whole number above zero. Using 1,000,000.",
        "Ignored compaction.keptMessagesBudget in settings.json: it must be a whole number above zero. Using 20,000.",
      ]);
    });

    it.each(["true", 1, null])("enabled %p is one problem, and the default applies", (value) => {
      const { settings, problems } = settingsOf({ compaction: { enabled: value } });
      expect(settings.enabled).toBe(true);
      expect(problems).toEqual([
        {
          notice:
            "Ignored compaction.enabled in settings.json: it must be true or false. Using true.",
          refusal: `invalid configuration: compaction.enabled in ${PATH} must be true or false`,
        },
      ]);
    });

    it("names the value that a valid variable puts in place of an invalid enabled", () => {
      const { settings, problems } = settingsOf(
        { compaction: { enabled: "no" } },
        { CODING_AGENT_COMPACTION: "false" },
      );
      expect(settings.enabled).toBe(false);
      expect(problems.map(({ notice }) => notice)).toEqual([
        "Ignored compaction.enabled in settings.json: it must be true or false. Using false.",
      ]);
    });

    it.each([true, null, 42, "on", [[1, 2]]])(
      "compaction %p that is not an object is four problems",
      (value) => {
        const { settings, problems } = settingsOf({ compaction: value });
        expect(settings).toEqual(DEFAULT_COMPACTION_SETTINGS);
        expect(problems.map(({ refusal }) => refusal)).toEqual([
          `invalid configuration: compaction.enabled in ${PATH} must be true or false`,
          `invalid configuration: compaction.contextWindow in ${PATH} must be a whole number above zero`,
          `invalid configuration: compaction.outputReserve in ${PATH} must be a whole number above zero`,
          `invalid configuration: compaction.keptMessagesBudget in ${PATH} must be a whole number above zero`,
        ]);
      },
    );

    it("never shows the value in a problem", () => {
      const secret = "sk-test-credential-value";
      const { problems } = settingsOf(
        {
          compaction: {
            enabled: secret,
            contextWindow: secret,
            outputReserve: secret,
            keptMessagesBudget: secret,
          },
        },
        { CODING_AGENT_COMPACTION: secret },
      );
      expect(problems).toHaveLength(5);
      for (const { notice, refusal } of problems) {
        expect(notice).not.toContain(secret);
        expect(refusal).not.toContain(secret);
      }
    });
  });

  it("ignores unknown keys inside compaction and outside it", () => {
    expect(
      settingsOf({
        compaction: { enabled: false, reserveTokens: "bogus", future: { a: 1 } },
        cacheWarming: "bogus",
        unknown: [1],
      }),
    ).toEqual({ settings: { ...DEFAULT_COMPACTION_SETTINGS, enabled: false }, problems: [] });
  });

  it("gives no problem of its own for a file that had one: its values are then empty", () => {
    const broken: SettingsFile = {
      path: PATH,
      values: {},
      problems: [{ notice: "file notice", refusal: "file refusal" }],
    };
    expect(compactionSettingsOf(broken, {})).toEqual({
      settings: DEFAULT_COMPACTION_SETTINGS,
      problems: [],
    });
  });

  it("does not compare two settings", () => {
    const { settings, problems } = settingsOf({
      compaction: { contextWindow: 10, outputReserve: 1_000_000, keptMessagesBudget: 999_999 },
    });
    expect(settings).toEqual({
      enabled: true,
      contextWindow: 10,
      outputReserve: 1_000_000,
      keptMessagesBudget: 999_999,
    });
    expect(problems).toEqual([]);
  });
});
