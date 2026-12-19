import { describe, expect, it } from "bun:test";
import { SettingsManager } from "../../src/settings/manager.ts";

const compactionWith = async (variable: string) => {
  const manager = await SettingsManager.inMemory({
    global: { compaction: { enabled: false } },
    env: { CODING_AGENT_COMPACTION: variable },
  });
  const { value, source } = manager.inspect("compaction.enabled");
  return { value, source, problems: manager.drainErrors().length };
};

describe("a boolean environment variable", () => {
  it.each([
    ["true", true],
    ["TRUE", true],
    ["True", true],
    ["1", true],
    ["false", false],
    ["FALSE", false],
    ["0", false],
    [" false\n", false],
  ])("takes %j as %p", async (variable, value) => {
    expect(await compactionWith(variable)).toEqual({ value, source: "env", problems: 0 });
  });

  it.each(["", "   ", "\t"])("counts %j as unset", async (variable) => {
    expect(await compactionWith(variable)).toEqual({ value: false, source: "global", problems: 0 });
  });

  it.each(["fasle", "yes", "no", "on", "off", "2", "-1", "01", "t", "true false"])(
    "refuses %j",
    async (variable) => {
      expect(await compactionWith(variable)).toEqual({
        value: false,
        source: "global",
        problems: 1,
      });
    },
  );
});
