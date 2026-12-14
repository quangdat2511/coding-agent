// Fetches OpenRouter's public model list and rewrites
// packages/ai/src/providers/openrouter.models.json, with each model's Model Cost and metadata.
// Run by hand in a PR — never in CI, and never by the runtime.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Model, ModelCost } from "@coding-agent/ai";
// Imported by path: "@coding-agent/ai" loads every catalog, including the one this script rewrites.
import { checkComposedModel } from "../packages/ai/src/model-validation.ts";
import { catalogProblems } from "./check-model-catalogs.ts";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** USD per single token, as decimal strings. `-1` marks a router, whose price is unknown. */
export interface OpenRouterRates {
  readonly prompt?: string;
  readonly completion?: string;
  readonly input_cache_read?: string;
  readonly input_cache_write?: string;
}

/** Rates that replace the base ones, either on a UTC schedule or from a prompt length. */
export interface OpenRouterOverride extends OpenRouterRates {
  readonly utc_days?: readonly string[];
  readonly utc_start?: number;
  readonly utc_end?: number;
  readonly min_prompt_tokens?: number;
}

export interface OpenRouterPricing extends OpenRouterRates {
  readonly overrides?: readonly OpenRouterOverride[];
}

export interface OpenRouterModel {
  readonly id: string;
  readonly name: string;
  readonly pricing: OpenRouterPricing;
  readonly context_length?: number | null;
  readonly top_provider?: { readonly max_completion_tokens?: number | null } | null;
  readonly architecture?: { readonly output_modalities?: readonly string[] } | null;
}

export type OpenRouterCatalogEntry = Pick<
  Model,
  "id" | "name" | "provider" | "cost" | "contextWindow" | "maxOutputTokens" | "thinkingLevels"
>;

/** Verified thinkingLevels, keyed by `openrouter/<model id>`. */
type CuratedThinkingLevels = Readonly<Record<string, NonNullable<Model["thinkingLevels"]>>>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const RATE_FIELDS = ["prompt", "completion", "input_cache_read", "input_cache_write"] as const;
type RateField = (typeof RATE_FIELDS)[number];

const UNKNOWN_PRICE = "-1";
const PRICE_RE = /^\d+(\.\d+)?$/;
const FETCH_TIMEOUT_MS = 30_000;

const repoRoot = resolve(import.meta.dir, "..");
export const DEFAULT_CATALOG_PATH = join(
  repoRoot,
  "packages",
  "ai",
  "src",
  "providers",
  "openrouter.models.json",
);
export const DEFAULT_THINKING_LEVELS_PATH = join(
  repoRoot,
  "scripts",
  "openrouter-thinking-levels.json",
);

function isTimeOfDay(override: OpenRouterOverride): boolean {
  const scheduled =
    override.utc_days !== undefined ||
    override.utc_start !== undefined ||
    override.utc_end !== undefined;
  return scheduled && override.min_prompt_tokens === undefined;
}

function perMillionTokens(modelId: string, field: RateField, price: string): number {
  if (!PRICE_RE.test(price)) {
    throw new Error(`${modelId}: invalid ${field} price "${price}"`);
  }
  // Shifting the exponent rounds once; `Number(price) * 1e6` gives 0.09999999999999999.
  return Number(`${price}e6`);
}

/**
 * Model Cost has one rate per token type, so a time-of-day schedule is recorded at its
 * peak, which no hour of the day exceeds. Prompt-length tiers are left out, so a long
 * prompt can cost more than these rates give.
 */
function toModelCost(modelId: string, pricing: OpenRouterPricing): ModelCost | undefined {
  for (const field of ["prompt", "completion"] as const) {
    if (pricing[field] === undefined) {
      throw new Error(`${modelId}: missing ${field} price`);
    }
  }

  const rateSets = [pricing, ...(pricing.overrides ?? []).filter(isTimeOfDay)];
  if (rateSets.some((rates) => RATE_FIELDS.some((field) => rates[field] === UNKNOWN_PRICE))) {
    return undefined;
  }

  // A missing cache rate means the Model Provider makes no separate charge, so it is 0.
  const peak = (field: RateField): number =>
    Math.max(
      0,
      ...rateSets.map((rates) => {
        const price = rates[field];
        return price === undefined ? 0 : perMillionTokens(modelId, field, price);
      }),
    );

  return {
    input: peak("prompt"),
    output: peak("completion"),
    cacheRead: peak("input_cache_read"),
    cacheWrite: peak("input_cache_write"),
  };
}

/** The curated input can only declare thinkingLevels, so it cannot change a price or identity. */
function toCuratedThinkingLevels(input: unknown): CuratedThinkingLevels {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("The curated thinkingLevels input must be an object");
  }
  for (const [key, thinkingLevels] of Object.entries(input)) {
    const modelId = key.startsWith("openrouter/") ? key.slice("openrouter/".length) : "";
    if (modelId === "" || modelId.trim() !== modelId) {
      throw new Error(`${key}: a curated thinkingLevels key must be openrouter/<model id>`);
    }
    if (!checkComposedModel({ thinkingLevels }).ok) {
      throw new Error(`${key}: invalid curated thinkingLevels`);
    }
  }
  return input as CuratedThinkingLevels;
}

function toCatalogEntry(
  model: OpenRouterModel,
  thinkingLevels: Model["thinkingLevels"],
): OpenRouterCatalogEntry {
  const cost = toModelCost(model.id, model.pricing);
  // A value that OpenRouter does not give stays out of the entry: it is unknown.
  const contextWindow = model.context_length ?? undefined;
  const maxOutputTokens = model.top_provider?.max_completion_tokens ?? undefined;
  return {
    id: model.id,
    name: model.name,
    provider: "openrouter",
    ...(cost !== undefined ? { cost } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
  };
}

/** Builds the OpenRouter catalog from OpenRouter's model list. Pure: no network, no files. */
export function buildOpenRouterCatalog(
  models: readonly OpenRouterModel[],
  curatedThinkingLevels: unknown = {},
): OpenRouterCatalogEntry[] {
  const curated = toCuratedThinkingLevels(curatedThinkingLevels);
  const catalog = models
    // Every catalog model is a chat model, so image-output models are left out (CDA-265).
    .filter(
      (model) =>
        !model.id.endsWith(":batch") && !model.architecture?.output_modalities?.includes("image"),
    )
    .map((model) => toCatalogEntry(model, curated[`openrouter/${model.id}`]))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  // The same check as for the committed files, so that no run writes a catalog that fails it.
  const problems = catalogProblems("openrouter", catalog);
  if (problems.length > 0) {
    throw new Error(`Invalid OpenRouter catalog: ${problems.join("; ")}`);
  }
  return catalog;
}

function isOpenRouterModel(value: unknown): value is OpenRouterModel {
  const model = value as Partial<OpenRouterModel> | null;
  const modalities = model?.architecture?.output_modalities;
  return (
    (modalities === undefined || Array.isArray(modalities)) &&
    typeof model?.id === "string" &&
    typeof model.name === "string" &&
    typeof model.pricing === "object" &&
    model.pricing !== null
  );
}

export async function fetchOpenRouterModels(
  fetchImpl: FetchFn = fetch,
): Promise<OpenRouterModel[]> {
  const response = await fetchImpl(OPENROUTER_MODELS_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`OpenRouter returned HTTP ${response.status} for ${OPENROUTER_MODELS_URL}`);
  }

  const body = (await response.json()) as { data?: unknown } | null;
  const data = body?.data;
  if (!Array.isArray(data) || !data.every(isOpenRouterModel)) {
    throw new Error(`Unexpected model list payload from ${OPENROUTER_MODELS_URL}`);
  }
  return data;
}

export async function updateOpenRouterCatalog(
  options: {
    readonly catalogPath?: string;
    readonly thinkingLevelsPath?: string;
    readonly fetchImpl?: FetchFn;
    readonly warn?: (message: string) => void;
  } = {},
): Promise<OpenRouterCatalogEntry[]> {
  const thinkingLevelsPath = options.thinkingLevelsPath ?? DEFAULT_THINKING_LEVELS_PATH;
  const curated: unknown = JSON.parse(await readFile(thinkingLevelsPath, "utf8"));
  const models = await fetchOpenRouterModels(options.fetchImpl);
  const catalog = buildOpenRouterCatalog(models, curated);
  // Not an error: a model that OpenRouter stops listing must not block the update.
  const listed = new Set(catalog.map((entry) => `openrouter/${entry.id}`));
  const warn = options.warn ?? console.warn;
  for (const key of Object.keys(curated as CuratedThinkingLevels)) {
    if (!listed.has(key)) warn(`update-openrouter-models: ${key} matches no catalog model`);
  }
  const targetPath = options.catalogPath ?? DEFAULT_CATALOG_PATH;
  await writeFile(targetPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return catalog;
}

if (import.meta.main) {
  try {
    const catalog = await updateOpenRouterCatalog();
    const priced = catalog.filter((model) => model.cost !== undefined).length;
    console.log(
      `Updated ${DEFAULT_CATALOG_PATH}: ${catalog.length} models, ${priced} with a Model Cost`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`update-openrouter-models: ${message}`);
    process.exit(1);
  }
}
