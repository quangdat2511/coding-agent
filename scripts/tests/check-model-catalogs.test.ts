import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultProviders } from "@coding-agent/ai";
import {
  catalogProblems,
  checkModelCatalogs,
  DEFAULT_CATALOG_DIR,
} from "../check-model-catalogs.ts";

const entry = {
  id: "vendor/model",
  name: "Vendor: Model",
  provider: "openrouter",
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxOutputTokens: 1000,
  thinkingLevels: { off: "none", max: "high" },
};

function problemsOf(change: Record<string, unknown>): string[] {
  return catalogProblems("openrouter", [{ ...entry, ...change }]);
}

describe("the committed Model Catalog", () => {
  it("has one file for each built-in Model Provider", () => {
    const files = [...new Bun.Glob("*.models.json").scanSync(DEFAULT_CATALOG_DIR)].sort();

    expect(files).toEqual(
      defaultProviders()
        .map((provider) => `${provider.id}.models.json`)
        .sort(),
    );
  });

  it("passes the offline check", async () => {
    expect(await checkModelCatalogs()).toEqual([]);
  });
});

describe("catalogProblems", () => {
  it("accepts a full entry and an entry with only its identity", () => {
    expect(problemsOf({})).toEqual([]);
    expect(catalogProblems("openai", [{ id: "model", name: "Model", provider: "openai" }])).toEqual(
      [],
    );
  });

  it.each([
    ["not a list", {}],
    ["an empty list", []],
  ])("rejects a catalog that is %s", (_case, catalog) => {
    expect(catalogProblems("openrouter", catalog)).toEqual(["must be a non-empty array"]);
  });

  it("rejects an entry that is not an object", () => {
    expect(catalogProblems("openrouter", [null])).toEqual(["entry 0: must be an object"]);
  });

  it.each([
    ["a missing id", { id: undefined }, "id must be"],
    ["an id with a space around it", { id: " vendor/model" }, "id must be"],
    ["an empty name", { name: "" }, "name must be"],
    ["another provider", { provider: "openai" }, 'provider must be "openrouter"'],
    ["capabilities", { capabilities: {} }, "capabilities is not allowed"],
    ["promptCache", { promptCache: {} }, "promptCache is not allowed"],
    ["an unknown key", { input: ["text"] }, "input is not allowed"],
    ["a null cost", { cost: null }, "cost must be an object"],
    ["a partial cost", { cost: { input: 1, output: 2, cacheRead: 0 } }, "cost.cacheWrite must be"],
    ["a negative rate", { cost: { ...entry.cost, input: -1 } }, "cost.input must be"],
    [
      "an infinite rate",
      { cost: { ...entry.cost, output: Number.POSITIVE_INFINITY } },
      "cost.output must be",
    ],
    ["an extra rate", { cost: { ...entry.cost, image: 1 } }, "cost.image is not allowed"],
    ["a zero Context Window", { contextWindow: 0 }, "contextWindow"],
    ["an Output Limit above the Context Window", { maxOutputTokens: 1001 }, "maxOutputTokens"],
    ["no max Thinking Level", { thinkingLevels: { low: "low" } }, "thinkingLevels.max"],
  ])("rejects %s", (_case, change, message) => {
    expect(problemsOf(change).join("\n")).toContain(message);
  });

  it("rejects the same id twice within one Model Provider", () => {
    expect(catalogProblems("openrouter", [entry, entry])).toEqual(["vendor/model: duplicate id"]);
  });
});

describe("checkModelCatalogs", () => {
  async function inDirectory(files: Record<string, string>): Promise<string[]> {
    const directory = await mkdtemp(join(tmpdir(), "model-catalogs-"));
    try {
      for (const [name, content] of Object.entries(files)) {
        await writeFile(join(directory, name), content, "utf8");
      }
      return await checkModelCatalogs(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("names the file of each problem and checks every file", async () => {
    const problems = await inDirectory({
      "openai.models.json": "[",
      "openrouter.models.json": JSON.stringify([{ ...entry, capabilities: {} }]),
    });

    expect(problems).toHaveLength(2);
    expect(problems[0]).toStartWith("openai.models.json: ");
    expect(problems[1]).toBe("openrouter.models.json: vendor/model: capabilities is not allowed");
  });

  it("rejects a directory with no catalog", async () => {
    expect((await inDirectory({})).join()).toContain("no *.models.json file");
  });

  it("runs before the artifact build", async () => {
    const manifest = await Bun.file(join(import.meta.dir, "..", "..", "package.json")).json();

    expect(manifest.scripts["build:artifact"]).toStartWith("bun run check:model-catalogs && ");
  });
});
