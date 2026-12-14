// Checks the committed Model Catalog files without a network request.
// `bun run build:artifact` runs it first, so a malformed catalog cannot ship.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkComposedModel } from "@coding-agent/ai";

const CATALOG_SUFFIX = ".models.json";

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
const COST_KEYS: readonly string[] = ["input", "output", "cacheRead", "cacheWrite"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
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
  const problems = Object.keys(entry)
    .filter((key) => !ENTRY_KEYS.includes(key))
    .map((key) => `${key} is not allowed`);
  if (!isText(entry.id)) problems.push("id must be a non-empty trimmed string");
  if (typeof entry.name !== "string" || entry.name === "") {
    problems.push("name must be a non-empty string");
  }
  if (entry.provider !== provider) problems.push(`provider must be "${provider}"`);
  if ("cost" in entry) problems.push(...costProblems(entry.cost));

  const check = checkComposedModel(entry);
  if (!check.ok) {
    problems.push(...check.problems.map(({ field, code }) => `${field.join(".")} (${code})`));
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
    if (isText(id)) {
      if (seen.has(id)) problems.push("duplicate id");
      seen.add(id);
    }
    const label = isText(id) ? id : `entry ${index}`;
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
  const files = [...new Bun.Glob(`*${CATALOG_SUFFIX}`).scanSync(directory)].sort();
  if (files.length === 0) {
    return [`no *${CATALOG_SUFFIX} file in ${directory}`];
  }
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
