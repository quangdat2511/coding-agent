import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOpenRouterCatalog,
  OPENROUTER_MODELS_URL,
  type OpenRouterModel,
  updateOpenRouterCatalog,
} from "../update-openrouter-models.ts";
// A few entries recorded from OpenRouter's model list, trimmed to the fields the script reads.
import recorded from "./fixtures/openrouter-models.json";

const catalog = buildOpenRouterCatalog(recorded.data);

function entry(id: string) {
  const found = catalog.find((item) => item.id === id);
  if (!found) {
    throw new Error(`no catalog entry for ${id}`);
  }
  return found;
}

function model(pricing: OpenRouterModel["pricing"]): OpenRouterModel {
  return { id: "vendor/model", name: "Vendor: Model", pricing };
}

describe("buildOpenRouterCatalog", () => {
  it("turns a normal model's per-token prices into a Model Cost per million tokens", () => {
    expect(entry("mistralai/pixtral-large-2502")).toEqual({
      id: "mistralai/pixtral-large-2502",
      name: "Mistral: Pixtral Large 2502",
      provider: "openrouter",
      cost: { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxOutputTokens: 102_400,
    });
  });

  it("gives a router priced -1 no Model Cost", () => {
    expect(entry("openrouter/fusion")).toEqual({
      id: "openrouter/fusion",
      name: "OpenRouter: Fusion",
      provider: "openrouter",
      contextWindow: 1_000_000,
    });
  });

  it("gives a free model an all-zero Model Cost", () => {
    expect(entry("google/gemma-4-31b-it:free").cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("prices cache reads and writes at the base tier and shortest retention", () => {
    // The recorded entry also has a long-prompt tier and a one-hour cache write rate.
    expect(entry("anthropic/claude-haiku-5.5").cost).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    });
  });

  it("takes the peak rate of a time-of-day schedule", () => {
    // The recorded base price of this model is the off-peak one, 0.15 / 0.60 / 0.003.
    expect(entry("deepseek/deepseek-v4.1-flash-1017").cost).toEqual({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.006,
      cacheWrite: 0,
    });
  });

  it("skips :batch variants", () => {
    expect(catalog.map((item) => item.id)).not.toContain("anthropic/claude-haiku-5.5:batch");
  });

  it("orders entries by id", () => {
    expect(catalog.map((item) => item.id)).toEqual([
      "anthropic/claude-haiku-5.5",
      "deepseek/deepseek-v4.1-flash-1017",
      "google/gemma-4-31b-it:free",
      "mistralai/pixtral-large-2502",
      "openrouter/fusion",
    ]);
  });

  it("gives no Model Cost when a time-of-day rate is unknown", () => {
    const pricing = {
      prompt: "0.000001",
      completion: "0.000002",
      overrides: [{ utc_start: 0, utc_end: 100, prompt: "-1" }],
    };

    expect(buildOpenRouterCatalog([model(pricing)])[0]?.cost).toBeUndefined();
  });

  it("gives no Model Cost when only a cache rate is unknown", () => {
    const pricing = { prompt: "0.000001", completion: "0.000002", input_cache_read: "-1" };

    expect(buildOpenRouterCatalog([model(pricing)])[0]?.cost).toBeUndefined();
  });

  it("rejects a price that is not a decimal string", () => {
    expect(() => buildOpenRouterCatalog([model({ prompt: "free", completion: "0" })])).toThrow(
      'vendor/model: invalid prompt price "free"',
    );
  });

  it("rejects a model with no prompt or completion price", () => {
    expect(() => buildOpenRouterCatalog([model({ prompt: "0.000001" })])).toThrow(
      "vendor/model: missing completion price",
    );
  });

  it("rejects a list that leaves the catalog empty", () => {
    expect(() => buildOpenRouterCatalog([])).toThrow("non-empty array");
  });
});

describe("Model metadata", () => {
  const priced = { prompt: "0.000001", completion: "0.000002" };

  it("takes the Context Window and the Output Limit from OpenRouter's list", () => {
    expect(entry("deepseek/deepseek-v4.1-flash-1017")).toMatchObject({
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
    });
  });

  it.each([
    ["absent", {}],
    ["null", { context_length: null, top_provider: { max_completion_tokens: null } }],
  ])("leaves a value out when it is %s", (_case, metadata) => {
    const [built] = buildOpenRouterCatalog([{ ...model(priced), ...metadata }]);

    expect(built).not.toHaveProperty("contextWindow");
    expect(built).not.toHaveProperty("maxOutputTokens");
  });

  it("infers no thinkingLevels from supported parameters", () => {
    expect(entry("deepseek/deepseek-v4.1-flash-1017")).not.toHaveProperty("thinkingLevels");
  });

  it("skips models with image output", () => {
    const ids = catalog.map((item) => item.id);

    expect(ids).not.toContain("google/gemini-2.5-flash-image");
    expect(ids).not.toContain("openrouter/auto");
  });

  it("gives the same catalog for the same list in any order", () => {
    expect(buildOpenRouterCatalog([...recorded.data].reverse())).toEqual(catalog);
  });

  it.each([
    ["a zero Context Window", { context_length: 0 }, "contextWindow"],
    ["a Context Window that is text", { context_length: "1000" }, "contextWindow"],
    [
      "a fractional Output Limit",
      { top_provider: { max_completion_tokens: 1.5 } },
      "maxOutputTokens",
    ],
    [
      "an Output Limit above the Context Window",
      { context_length: 10, top_provider: { max_completion_tokens: 11 } },
      "maxOutputTokens",
    ],
  ])("rejects %s", (_case, metadata, field) => {
    const malformed = { ...model(priced), ...metadata } as unknown as OpenRouterModel;

    expect(() => buildOpenRouterCatalog([malformed])).toThrow(`vendor/model: ${field} (`);
  });

  it.each([
    ["an empty id", { id: "" }, "id must be"],
    ["an id with a space around it", { id: " vendor/model" }, "id must be"],
    ["an empty name", { name: "" }, "name must be"],
    ["a blank name", { name: "   " }, "name must be"],
  ])("rejects a model with %s", (_case, identity, message) => {
    expect(() => buildOpenRouterCatalog([{ ...model(priced), ...identity }])).toThrow(message);
  });

  it("rejects a model that is listed twice", () => {
    expect(() => buildOpenRouterCatalog([model(priced), model(priced)])).toThrow(
      "vendor/model: duplicate id",
    );
  });
});

describe("curated thinkingLevels", () => {
  const levels = { off: "none", max: "xhigh" };

  it("adds them to the entry of that model and changes nothing else", () => {
    const id = "deepseek/deepseek-v4.1-flash-1017";
    const built = buildOpenRouterCatalog(recorded.data, { [`openrouter/${id}`]: levels });

    expect(built.find((item) => item.id === id)).toEqual({ ...entry(id), thinkingLevels: levels });
    expect(built.filter((item) => item.id !== id)).toEqual(
      catalog.filter((item) => item.id !== id),
    );
  });

  it("does not bring back a filtered or unlisted model", () => {
    const built = buildOpenRouterCatalog(recorded.data, {
      "openrouter/anthropic/claude-haiku-5.5:batch": levels,
      "openrouter/google/gemini-2.5-flash-image": levels,
      "openrouter/vendor/gone": levels,
    });

    expect(built).toEqual(catalog);
  });

  it.each([
    ["a key without the provider", { "vendor/model": levels }, "vendor/model"],
    ["no max level", { "openrouter/vendor/model": { low: "low" } }, "openrouter/vendor/model"],
    ["a price", { "openrouter/vendor/model": { cost: "0" } }, "openrouter/vendor/model"],
    ["null", { "openrouter/vendor/model": null }, "openrouter/vendor/model"],
    ["a list instead of an object", [], "curated thinkingLevels"],
    ["no model id", { "openrouter/": levels }, "openrouter/<model id>"],
    [
      "a space before the model id",
      { "openrouter/ vendor/model": levels },
      "openrouter/<model id>",
    ],
  ])("rejects curated input with %s", (_case, curated, message) => {
    expect(() => buildOpenRouterCatalog(recorded.data, curated)).toThrow(message);
  });
});

describe("updateOpenRouterCatalog", () => {
  async function withCatalogFile(
    run: (catalogPath: string, thinkingLevelsPath: string) => Promise<void>,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "openrouter-catalog-"));
    const catalogPath = join(dir, "openrouter.models.json");
    try {
      // A temporary curated file, so that an entry in the committed one changes no test.
      const thinkingLevelsPath = join(dir, "thinking-levels.json");
      await writeFile(catalogPath, "previous", "utf8");
      await writeFile(thinkingLevelsPath, "{}", "utf8");
      await run(catalogPath, thinkingLevelsPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("fetches the model list and rewrites the catalog", async () => {
    await withCatalogFile(async (catalogPath, thinkingLevelsPath) => {
      const requested: string[] = [];
      await updateOpenRouterCatalog({
        catalogPath,
        thinkingLevelsPath,
        fetchImpl: async (url) => {
          requested.push(url);
          return Response.json(recorded);
        },
      });

      expect(requested).toEqual([OPENROUTER_MODELS_URL]);
      const written = await readFile(catalogPath, "utf8");
      expect(JSON.parse(written)).toEqual(catalog);
      expect(written.endsWith("]\n")).toBe(true);
    });
  });

  it("adds the curated thinkingLevels from their file", async () => {
    await withCatalogFile(async (catalogPath, thinkingLevelsPath) => {
      const curated = { "openrouter/mistralai/pixtral-large-2502": { max: "high" } };
      await writeFile(thinkingLevelsPath, JSON.stringify(curated), "utf8");

      const written = await updateOpenRouterCatalog({
        catalogPath,
        thinkingLevelsPath,
        fetchImpl: async () => Response.json(recorded),
      });

      expect(written).toEqual(buildOpenRouterCatalog(recorded.data, curated));
    });
  });

  it("warns about a curated key that matches no catalog model", async () => {
    await withCatalogFile(async (catalogPath, thinkingLevelsPath) => {
      const curated = {
        "openrouter/mistralai/pixtral-large-2502": { max: "high" },
        "openrouter/vendor/typo": { max: "high" },
      };
      await writeFile(thinkingLevelsPath, JSON.stringify(curated), "utf8");
      const warnings: string[] = [];

      await updateOpenRouterCatalog({
        catalogPath,
        thinkingLevelsPath,
        fetchImpl: async () => Response.json(recorded),
        warn: (message) => warnings.push(message),
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("openrouter/vendor/typo");
    });
  });

  it("requests nothing when the curated file is not JSON", async () => {
    await withCatalogFile(async (catalogPath, thinkingLevelsPath) => {
      await writeFile(thinkingLevelsPath, "{", "utf8");
      let requests = 0;

      await expect(
        updateOpenRouterCatalog({
          catalogPath,
          thinkingLevelsPath,
          fetchImpl: async () => {
            requests += 1;
            return Response.json(recorded);
          },
        }),
      ).rejects.toThrow();
      expect(requests).toBe(0);
      expect(await readFile(catalogPath, "utf8")).toBe("previous");
    });
  });

  it.each([
    [
      "output modalities that are not a list",
      Response.json({
        data: [
          {
            id: "vendor/model",
            name: "Vendor: Model",
            pricing: { prompt: "0", completion: "0" },
            architecture: { output_modalities: "image" },
          },
        ],
      }),
      "Unexpected",
    ],
    ["an HTTP error", new Response("unavailable", { status: 503 }), "HTTP 503"],
    ["a payload with no model list", Response.json({ error: "nope" }), "Unexpected"],
    ["a malformed model", Response.json({ data: [{ id: "vendor/model" }] }), "Unexpected"],
    [
      "a model that the catalog check rejects",
      Response.json({
        data: [{ id: "", name: "", pricing: { prompt: "0", completion: "0" } }],
      }),
      "id must be",
    ],
  ])("leaves the catalog untouched on %s", async (_case, response, message) => {
    await withCatalogFile(async (catalogPath, thinkingLevelsPath) => {
      await expect(
        updateOpenRouterCatalog({
          catalogPath,
          thinkingLevelsPath,
          fetchImpl: async () => response,
        }),
      ).rejects.toThrow(message);
      expect(await readFile(catalogPath, "utf8")).toBe("previous");
    });
  });
});
