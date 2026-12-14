import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { modelSettingsOf } from "../src/model-settings.ts";
import {
  parseBooleanVariable,
  type ReadSettingsText,
  readSettingsFile,
} from "../src/settings-file.ts";
import { withTemporaryDirectory } from "./support/process.ts";

// A value that a text about the file must never show.
const VALUE = "sk-pasted-by-mistake";

const NOT_JSON_NOTICE = "Ignored settings.json: it is not valid JSON. Using the default values.";

// Reads the Settings File of a temporary CODING_AGENT_HOME that holds `text`, or no file.
async function readWith(text: string | undefined) {
  return await withTemporaryDirectory(async (home) => {
    if (text !== undefined) await Bun.write(join(home, "settings.json"), text);
    return { home, read: await readSettingsFile(home) };
  });
}

// A file system whose read fails with `code`, as a file without read permission does.
const failingRead =
  (code: string | undefined): ReadSettingsText =>
  async (path) => {
    throw Object.assign(new Error(`${code ?? "failed"}: open '${path}'`), { code });
  };

describe("the Settings File", () => {
  it("counts a missing file as an empty object, with no problem", async () => {
    const { home, read } = await readWith(undefined);
    expect(read).toEqual({ path: join(home, "settings.json"), values: {}, problems: [] });
  });

  it("counts a missing CODING_AGENT_HOME as a missing file", async () => {
    const read = await withTemporaryDirectory((directory) =>
      readSettingsFile(join(directory, "no-home")),
    );
    expect(read.values).toEqual({});
    expect(read.problems).toEqual([]);
  });

  it("counts a file in place of CODING_AGENT_HOME as a missing file", async () => {
    const read = await readSettingsFile("/home", failingRead("ENOTDIR"));
    expect(read.values).toEqual({});
    expect(read.problems).toEqual([]);
  });

  it("reads an empty object, with no problem", async () => {
    const { read } = await readWith("{}");
    expect(read.values).toEqual({});
    expect(read.problems).toEqual([]);
  });

  it("returns the object with every key, so each feature reads its own", async () => {
    const { read } = await readWith(
      JSON.stringify({ compaction: { enabled: false }, cacheWarming: "idle", unknown: [1] }),
    );
    expect(read.values).toEqual({
      compaction: { enabled: false },
      cacheWarming: "idle",
      unknown: [1],
    });
    expect(read.problems).toEqual([]);
  });

  it("reads a file that starts with a byte order mark", async () => {
    const { read } = await readWith('\uFEFF{"cacheWarming": "off"}');
    expect(read.values).toEqual({ cacheWarming: "off" });
    expect(read.problems).toEqual([]);
  });

  it("reads only <CODING_AGENT_HOME>/settings.json, once", async () => {
    const paths: string[] = [];
    const read = await readSettingsFile(join("agent", "home"), async (path) => {
      paths.push(path);
      return "{}";
    });
    expect(paths).toEqual([join("agent", "home", "settings.json")]);
    expect(read.path).toBe(join("agent", "home", "settings.json"));
  });

  it.each([
    ["text that is not JSON", `{"compaction": ${VALUE}}`],
    ["an empty file", ""],
    ["a cut object", '{"compaction": {"enabled": true'],
  ])("gives one problem, without the value, for %s", async (_name, text) => {
    const { home, read } = await readWith(text);
    const path = join(home, "settings.json");
    expect(read).toEqual({
      path,
      values: {},
      problems: [
        { notice: NOT_JSON_NOTICE, refusal: `invalid configuration: ${path} is not valid JSON` },
      ],
    });
    expect(JSON.stringify(read.problems)).not.toContain(VALUE);
  });

  it.each([
    ["an array", "[]"],
    ["a string", JSON.stringify(VALUE)],
    ["a number", "16384"],
    ["null", "null"],
  ])("gives one problem, without the value, when the file holds %s", async (_name, text) => {
    const { home, read } = await readWith(text);
    const path = join(home, "settings.json");
    expect(read.values).toEqual({});
    expect(read.problems).toEqual([
      {
        notice: "Ignored settings.json: it is not a JSON object. Using the default values.",
        refusal: `invalid configuration: ${path} is not a JSON object`,
      },
    ]);
    expect(JSON.stringify(read.problems)).not.toContain(VALUE);
  });

  it("gives one problem with the error code when the file cannot be read", async () => {
    const read = await readSettingsFile("home", failingRead("EACCES"));
    const path = join("home", "settings.json");
    expect(read).toEqual({
      path,
      values: {},
      problems: [
        {
          notice: "Ignored settings.json: it cannot be read (EACCES). Using the default values.",
          refusal: `invalid configuration: ${path} cannot be read (EACCES)`,
        },
      ],
    });
  });

  it("gives one problem without a code when the read fails without one", async () => {
    const read = await readSettingsFile("home", failingRead(undefined));
    expect(read.values).toEqual({});
    expect(read.problems.map(({ notice }) => notice)).toEqual([
      "Ignored settings.json: it cannot be read. Using the default values.",
    ]);
  });

  it("gives one problem when settings.json is a folder", async () => {
    const read = await withTemporaryDirectory(async (home) => {
      await mkdir(join(home, "settings.json"));
      return await readSettingsFile(home);
    });
    expect(read.values).toEqual({});
    expect(read.problems.map(({ notice }) => notice)).toEqual([
      "Ignored settings.json: it cannot be read (EISDIR). Using the default values.",
    ]);
  });
});

describe("interactive model settings", () => {
  it("retains literal Model References in order, including duplicates and their separate levels", async () => {
    const { read } = await readWith(
      JSON.stringify({
        scopedModels: [
          "custom/demo:high",
          "openrouter/org/model:free",
          { model: "custom/demo:high", thinkingLevel: "low" },
          "openai/*",
          { model: "Future/Model:default" },
        ],
        defaultThinkingLevel: "medium",
      }),
    );

    const settings = modelSettingsOf(read);

    expect(settings.scopedModels).toStrictEqual([
      { model: "custom/demo:high" },
      { model: "openrouter/org/model:free" },
      { model: "custom/demo:high", thinkingLevel: "low" },
      { model: "Future/Model:default" },
    ]);
    expect(settings.defaultThinkingLevel).toBe("medium");
    expect(settings.startupNotices).toEqual([expect.stringContaining("ignored entry 4 ")]);
  });
});

describe("a boolean environment variable", () => {
  it.each([
    ["true", true],
    ["TRUE", true],
    ["True", true],
    ["1", true],
    ["false", false],
    ["FALSE", false],
    ["False", false],
    ["0", false],
    [" false\n", false],
  ])("takes %j as %p", (text, value) => {
    expect(parseBooleanVariable(text)).toEqual({ ok: true, value });
  });

  it.each([undefined, "", "   ", "\t"])("counts %j as unset", (text) => {
    expect(parseBooleanVariable(text)).toEqual({ ok: true, value: undefined });
  });

  it.each(["fasle", "yes", "no", "on", "off", "2", "-1", "01", "t", "true false"])(
    "refuses %j",
    (text) => {
      expect(parseBooleanVariable(text)).toEqual({ ok: false });
    },
  );
});
