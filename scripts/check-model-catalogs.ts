// Checks the committed Model Catalog files without a network request.
// `bun run build:artifact` runs it first, so a malformed catalog cannot ship.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
// Imported by path: "@coding-agent/ai" loads every catalog, so a broken one would stop this script.
import { checkComposedModel } from "../packages/ai/src/model-validation.ts";

const CATALOG_SUFFIX = ".models.json";

/** The built-in Model Providers, each of which must have a catalog. */
export const CATALOG_PROVIDERS: readonly string[] = [
  "anthropic",
  "google",
  "openai",
  "opencode",
  "openrouter",
  "xai",
];

export const DEFAULT_CATALOG_DIR = resolve(
  import.meta.dir,
  "..",
  "packages",
  "ai",
  "src",
  "providers",
);

// Model Capabilities and promptCache come from code (ADR 0006 §2), so they are not allowed here.
const ENTRY_KEYS: readonly string[] = [
  "id",
  "name",
  "provider",
  "cost",
  "contextWindow",
  "maxOutputTokens",
  "thinkingLevels",
];
const PROVIDERS_ASKED_FOR_REASONING: readonly string[] = ["anthropic", "google"];
const COST_KEYS: readonly string[] = ["input", "output", "cacheRead", "cacheWrite"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.trim() === value;
}

function costProblems(cost: unknown): string[] {
  if (!isObject(cost)) {
    return ["cost must be an object"];
  }
  const problems = Object.keys(cost)
    .filter((key) => !COST_KEYS.includes(key))
    .map((key) => `cost.${key} is not allowed`);
  for (const key of COST_KEYS) {
    const rate = cost[key];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
      problems.push(`cost.${key} must be a finite number of 0 or more`);
    }
  }
  return problems;
}

function entryProblems(provider: string, entry: Record<string, unknown>): string[] {
  const allowedKeys = PROVIDERS_ASKED_FOR_REASONING.includes(provider)
    ? [...ENTRY_KEYS, "readableReasoning"]
    : ENTRY_KEYS;
  const problems = Object.keys(entry)
    .filter((key) => !allowedKeys.includes(key))
    .map((key) => `${key} is not allowed`);
  if (!isNonEmptyTrimmedString(entry.id)) problems.push("id must be a non-empty trimmed string");
  // OpenRouter gives some names a space at the end, so a name only has to be non-blank.
  if (typeof entry.name !== "string" || entry.name.trim() === "") {
    problems.push("name must be a non-blank string");
  }
  if (entry.provider !== provider) problems.push(`provider must be "${provider}"`);
  if ("cost" in entry) problems.push(...costProblems(entry.cost));
  if (
    allowedKeys.includes("readableReasoning") &&
    "readableReasoning" in entry &&
    entry.readableReasoning !== true
  ) {
    problems.push("readableReasoning must be true or left out");
  }

  const check = checkComposedModel(entry);
  if (!check.ok) {
    problems.push(...check.problems.map(({ field, code }) => `${field.join(".")} (${code})`));
  } else if (
    provider === "opencode" &&
    isObject(entry.thinkingLevels) &&
    Object.hasOwn(entry.thinkingLevels, "off") &&
    entry.thinkingLevels.off !== "disabled"
  ) {
    problems.push('OpenCode Go thinkingLevels.off must be "disabled"');
  }
  return problems;
}

/** The problems of one Model Provider's catalog. An empty list means that it is valid. */
export function catalogProblems(provider: string, catalog: unknown): string[] {
  if (!Array.isArray(catalog) || catalog.length === 0) {
    return ["must be a non-empty array"];
  }
  const seen = new Set<string>();
  return catalog.flatMap((entry, index) => {
    if (!isObject(entry)) {
      return [`entry ${index}: must be an object`];
    }
    const { id } = entry;
    const problems = entryProblems(provider, entry);
    if (isNonEmptyTrimmedString(id)) {
      if (seen.has(id)) problems.push("duplicate id");
      seen.add(id);
    }
    const label = isNonEmptyTrimmedString(id) ? id : `entry ${index}`;
    return problems.map((problem) => `${label}: ${problem}`);
  });
}

async function fileProblems(directory: string, file: string): Promise<string[]> {
  let catalog: unknown;
  try {
    catalog = JSON.parse(await readFile(join(directory, file), "utf8"));
  } catch (error) {
    return [`${file}: ${error instanceof Error ? error.message : String(error)}`];
  }
  const provider = file.slice(0, -CATALOG_SUFFIX.length);
  return catalogProblems(provider, catalog).map((problem) => `${file}: ${problem}`);
}

export async function checkModelCatalogs(directory = DEFAULT_CATALOG_DIR): Promise<string[]> {
  // A missing catalog of a built-in Model Provider is read too, and reported as unreadable.
  const required = CATALOG_PROVIDERS.map((provider) => `${provider}${CATALOG_SUFFIX}`);
  const present = new Bun.Glob(`*${CATALOG_SUFFIX}`).scanSync(directory);
  const files = [...new Set([...required, ...present])].sort();
  const problems = await Promise.all(files.map((file) => fileProblems(directory, file)));
  return problems.flat();
}

if (import.meta.main) {
  const problems = await checkModelCatalogs();
  for (const problem of problems) {
    console.error(`check-model-catalogs: ${problem}`);
  }
  if (problems.length > 0) {
    process.exitCode = 1;
  } else {
    console.log("check-model-catalogs: every Model Catalog file is valid");
  }
}
