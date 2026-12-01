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
    });
  });

  it("gives a router priced -1 no Model Cost", () => {
    expect(entry("openrouter/auto")).toEqual({
      id: "openrouter/auto",
      name: "Auto Router",
      provider: "openrouter",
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
      "openrouter/auto",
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
    expect(() => buildOpenRouterCatalog([])).toThrow("no models");
  });
});

describe("updateOpenRouterCatalog", () => {
  async function withCatalogFile(run: (catalogPath: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "openrouter-catalog-"));
    const catalogPath = join(dir, "openrouter.models.json");
    try {
      await writeFile(catalogPath, "previous", "utf8");
      await run(catalogPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("fetches the model list and rewrites the catalog", async () => {
    await withCatalogFile(async (catalogPath) => {
      const requested: string[] = [];
      await updateOpenRouterCatalog({
        catalogPath,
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

  it.each([
    ["an HTTP error", new Response("unavailable", { status: 503 }), "HTTP 503"],
    ["a payload with no model list", Response.json({ error: "nope" }), "Unexpected"],
    ["a malformed model", Response.json({ data: [{ id: "vendor/model" }] }), "Unexpected"],
  ])("leaves the catalog untouched on %s", async (_case, response, message) => {
    await withCatalogFile(async (catalogPath) => {
      await expect(
        updateOpenRouterCatalog({ catalogPath, fetchImpl: async () => response }),
      ).rejects.toThrow(message);
      expect(await readFile(catalogPath, "utf8")).toBe("previous");
    });
  });
});
