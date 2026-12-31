import { constants, type Stats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  ANTHROPIC_MESSAGES_CAPABILITIES,
  type ComposedModelProblem,
  CUSTOM_CHAT_COMPLETIONS_CAPABILITIES,
  type CustomProviderVariant,
  checkComposedModel,
  defaultProviders,
  GOOGLE_GENERATE_CONTENT_CAPABILITIES,
  type Model,
  type ModelCapabilities,
  type ModelCost,
  OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
  OPENCODE_GO_CHAT_COMPLETIONS_CAPABILITIES,
  OPENROUTER_CHAT_COMPLETIONS_CAPABILITIES,
  PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER,
  type PromptCacheLifetime,
  type Provider,
  type ThinkingLevel,
  withModelOverrides,
  XAI_CHAT_COMPLETIONS_CAPABILITIES,
} from "@coding-agent/ai";
import { errnoOf } from "@coding-agent/tools";
import { hasNonDirectoryAncestor, readAtMost } from "./files.ts";
import type { ProviderId } from "./flags.ts";
import { type JsoncNode, type JsoncProperty, type Position, parseJsonc } from "./jsonc.ts";
import { editDistanceWithinTwo, suggestModelsWithinProvider } from "./model-reference.ts";

export const MODELS_FILE_NAME = "models.json";
export const MAX_MODELS_FILE_BYTES = 1024 * 1024;
export const MAX_REPORTED_PROBLEMS = 5;

const OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const BUILT_IN_PROVIDER_IDS = Object.keys(PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER) as ProviderId[];
const BUILT_IN_PROVIDER_SET = new Set<string>(BUILT_IN_PROVIDER_IDS);

const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_PROVIDER_ID_LENGTH = 64;

export function isCustomProviderId(id: string): boolean {
  return id.length <= MAX_PROVIDER_ID_LENGTH && CUSTOM_PROVIDER_ID_RE.test(id);
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const TRIMMED_NON_EMPTY_RE = /^\S(?:[^\r\n\t\u2028\u2029]*\S)?$/;
export const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const ALWAYS_RESERVED_ENV_VARS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  "LANG",
]);

const WINDOWS_RESERVED_ENV_VARS = new Set(["USERPROFILE", "SYSTEMROOT", "COMSPEC", "PATHEXT"]);

const ROOT_ALLOWED_KEYS = ["$schema", "providers"] as const;
const BUILT_IN_ALLOWED_KEYS = [
  "baseUrl",
  "headers",
  "apiKeyEnv",
  "apiKeyCommand",
  "models",
  "modelOverrides",
] as const;
const CUSTOM_ALLOWED_KEYS = [
  "variant",
  "name",
  "baseUrl",
  "headers",
  "apiKeyEnv",
  "apiKeyCommand",
  "models",
] as const;
const MODEL_ALLOWED_KEYS = [
  "id",
  "name",
  "contextWindow",
  "maxOutputTokens",
  "thinkingLevels",
  "cost",
  "promptCache",
  "capabilities",
] as const;
const OVERRIDE_ALLOWED_KEYS = [
  "name",
  "contextWindow",
  "maxOutputTokens",
  "thinkingLevels",
  "cost",
  "promptCache",
  "capabilities",
] as const;
const COST_REQUIRED_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const PROMPT_CACHE_ALLOWED_KEYS = ["short", "long"] as const;
const THINKING_LEVEL_KEYS = ["off", "low", "medium", "high", "max"] as const;
const CAPABILITY_ALLOWED_KEYS = [
  "parallelToolCallControl",
  "cancellation",
  "toolArgumentDelivery",
  "usageTiming",
  "serverSideTools",
  "promptCacheKey",
  "longCacheRetention",
  "cacheControlBreakpoints",
] as const;

const BUILT_IN_DEFAULT_CAPABILITIES: Readonly<Record<ProviderId, ModelCapabilities>> = {
  anthropic: ANTHROPIC_MESSAGES_CAPABILITIES,
  google: GOOGLE_GENERATE_CONTENT_CAPABILITIES,
  openai: OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
  opencode: OPENCODE_GO_CHAT_COMPLETIONS_CAPABILITIES,
  openrouter: OPENROUTER_CHAT_COMPLETIONS_CAPABILITIES,
  xai: XAI_CHAT_COMPLETIONS_CAPABILITIES,
};

const SENSITIVE_BUILT_IN_KEYS = new Set([
  "apiKey",
  "apiKeyEnv",
  "apiKeyCommand",
  "baseUrl",
  "headers",
]);

export type ModelsFileProblemCode =
  | "unknown_key"
  | "not_allowed_here"
  | "missing_key"
  | "invalid_value"
  | "credential"
  | "duplicate_model"
  | "catalog_model"
  | "unknown_model"
  | "composed_model";

export type ModelsFileErrorCode =
  | "io_error"
  | "too_large"
  | "invalid_utf8"
  | "syntax_error"
  | "duplicate_key"
  | "invalid_root";

export interface ModelsFileProblem {
  readonly code: ModelsFileProblemCode;
  readonly path: string;
  readonly position: Position;
  readonly message: string;
  readonly providerId?: string;
}

export type DeclaredCredential =
  | { readonly kind: "env"; readonly variable: string }
  | { readonly kind: "command"; readonly argv: readonly [string, ...string[]] };

export interface ModelsFileModelDeclaration {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly thinkingLevels?: Partial<Record<ThinkingLevel, string>>;
  readonly cost?: ModelCost;
  readonly promptCache?: PromptCacheLifetime;
  readonly capabilities?: Partial<ModelCapabilities>;
}

export type ModelsFileModelOverride = Omit<ModelsFileModelDeclaration, "id">;

export interface BuiltInProviderDeclaration {
  readonly id: ProviderId;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credential?: DeclaredCredential;
  readonly addedModels: readonly Model[];
  readonly overriddenModels: ReadonlyMap<string, Model>;
}

export interface CustomProviderDeclaration {
  readonly id: string;
  readonly name: string;
  readonly variant: CustomProviderVariant;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credential?: DeclaredCredential;
  readonly models: readonly Model[];
}

export type ModelsFileResult =
  | {
      readonly status: "missing";
      readonly path: string;
      readonly scrubEnvVars: readonly string[];
    }
  | {
      readonly status: "file_error";
      readonly path: string;
      readonly code: ModelsFileErrorCode;
      readonly position?: Position;
      readonly notice: string;
      readonly refusal: string;
      readonly scrubEnvVars: readonly string[];
    }
  | {
      readonly status: "declaration_error";
      readonly path: string;
      readonly problems: readonly ModelsFileProblem[];
      readonly reservedProviderIds: readonly string[];
      readonly blockedBuiltInProviders: readonly ProviderId[];
      readonly scrubEnvVars: readonly string[];
      readonly notice: string;
      readonly refusals: readonly string[];
    }
  | {
      readonly status: "loaded";
      readonly path: string;
      readonly builtInOverrides: ReadonlyMap<ProviderId, BuiltInProviderDeclaration>;
      readonly customProviders: readonly CustomProviderDeclaration[];
      readonly scrubEnvVars: readonly string[];
      readonly keyCommandProviders: readonly string[];
    };

export interface ReadModelsFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly catalogProviders?: readonly Provider[];
}

export function isReservedApiKeyEnv(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    const upper = name.toUpperCase();
    return (
      ALWAYS_RESERVED_ENV_VARS.has(upper) ||
      WINDOWS_RESERVED_ENV_VARS.has(upper) ||
      upper.startsWith("LC_") ||
      upper.startsWith("CODING_AGENT_")
    );
  }
  return (
    ALWAYS_RESERVED_ENV_VARS.has(name) || name.startsWith("LC_") || name.startsWith("CODING_AGENT_")
  );
}

export function mergeHeadersCaseInsensitively(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (base === undefined && override === undefined) return undefined;
  const byLower = new Map<string, { name: string; value: string }>();
  if (base !== undefined) {
    for (const [name, value] of Object.entries(base)) {
      byLower.set(name.toLowerCase(), { name, value });
    }
  }
  if (override !== undefined) {
    for (const [name, value] of Object.entries(override)) {
      byLower.set(name.toLowerCase(), { name, value });
    }
  }
  const merged: Record<string, string> = {};
  for (const { name, value } of byLower.values()) {
    Object.defineProperty(merged, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return merged;
}

export function formatBlockedProviderRefusal(providerId: string): string {
  return `${providerId} is not usable: ${MODELS_FILE_NAME} sets its credential or endpoint, but the file was ignored. Fix ${MODELS_FILE_NAME} and restart.`;
}

export function formatAutoApproveKeyCommandRefusal(path: string, providerId: string): string {
  return `invalid configuration: ${path} declares a key command for ${JSON.stringify(providerId)}; key commands cannot run under auto-approve. Use apiKeyEnv instead.`;
}

function formatProviderPath(id: string): string {
  return CUSTOM_PROVIDER_ID_RE.test(id) ? `providers.${id}` : `providers[${JSON.stringify(id)}]`;
}

function suggestAllowedKey(key: string, allowed: readonly string[]): string | undefined {
  const matches = allowed.filter((candidate) => editDistanceWithinTwo(key, candidate));
  matches.sort();
  return matches[0];
}

function formatUnknownKeyMessage(key: string, allowed: readonly string[]): string {
  if (key === "maxTokens") return `"maxTokens" is not allowed; use "maxOutputTokens"`;
  if (key === "thinkingLevelMap") return `"thinkingLevelMap" is not allowed; use "thinkingLevels"`;
  if (key === "type") return `"type" is not allowed; every model is a chat model`;
  const suggestion = suggestAllowedKey(key, allowed);
  if (suggestion !== undefined) {
    return `${JSON.stringify(key)} is not allowed; did you mean ${JSON.stringify(suggestion)}?`;
  }
  return `${JSON.stringify(key)} is not allowed`;
}

function unfitModelsFile(found: Stats): { code: ModelsFileErrorCode; reason: string } | undefined {
  if (found.isDirectory()) return { code: "io_error", reason: "is a directory" };
  if (!found.isFile()) return { code: "io_error", reason: "is not a regular file" };
  if (found.size > MAX_MODELS_FILE_BYTES) {
    return { code: "too_large", reason: "is larger than 1 MiB" };
  }
  return undefined;
}

function makeFileError(
  path: string,
  code: ModelsFileErrorCode,
  noticeBody: string,
  refusalBody: string,
  position?: Position,
): ModelsFileResult {
  return {
    status: "file_error",
    path,
    code,
    ...(position === undefined ? {} : { position }),
    notice: `Ignored ${MODELS_FILE_NAME}: ${noticeBody}. Using the built-in models only.`,
    refusal: `invalid configuration: ${path} ${refusalBody}`,
    scrubEnvVars: [],
  };
}

function formatProviderList(ids: readonly string[]): string {
  const first = ids[0] ?? "";
  if (ids.length <= 1) return first;
  if (ids.length === 2) return `${first} and ${ids[1] ?? ""}`;
  return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1] ?? ""}`;
}

function formatDeclarationNotice(
  problems: readonly ModelsFileProblem[],
  blockedBuiltIns: readonly ProviderId[],
): string {
  const count = problems.length;
  const header = `Ignored ${MODELS_FILE_NAME}: it has ${count} ${count === 1 ? "problem" : "problems"}. Using the built-in models only.`;
  const blockedSentence =
    blockedBuiltIns.length === 0
      ? ""
      : ` ${formatProviderList(blockedBuiltIns)} ${blockedBuiltIns.length === 1 ? "is" : "are"} not usable: ${MODELS_FILE_NAME} sets ${blockedBuiltIns.length === 1 ? "its" : "their"} credential or endpoint.`;
  const lines = problems
    .slice(0, MAX_REPORTED_PROBLEMS)
    .map((p) => `${p.position.line}:${p.position.column} ${p.path}: ${p.message}`);
  const remaining = count - MAX_REPORTED_PROBLEMS;
  if (remaining > 0) {
    lines.push(`…and ${remaining} more ${remaining === 1 ? "problem" : "problems"}`);
  }
  return `${header}${blockedSentence}\n${lines.join("\n")}`;
}

function formatDeclarationRefusals(
  path: string,
  problems: readonly ModelsFileProblem[],
): readonly string[] {
  return problems.slice(0, MAX_REPORTED_PROBLEMS).map((problem, index) => {
    const { position, path: keyPath, message } = problem;
    const remaining = problems.length - MAX_REPORTED_PROBLEMS;
    const summary =
      index === MAX_REPORTED_PROBLEMS - 1 && remaining > 0
        ? ` (…and ${remaining} more ${remaining === 1 ? "problem" : "problems"})`
        : "";
    return `invalid configuration: ${path}:${position.line}:${position.column}: ${keyPath}: ${message}${summary}`;
  });
}

function isPositiveSafeInteger(node: JsoncNode): node is Extract<JsoncNode, { type: "number" }> {
  return node.type === "number" && Number.isSafeInteger(node.value) && node.value >= 1;
}

function isNonNegativeNumber(node: JsoncNode): node is Extract<JsoncNode, { type: "number" }> {
  return node.type === "number" && Number.isFinite(node.value) && node.value >= 0;
}

export function parseHttpUrl(raw: string): string | undefined {
  if (!TRIMMED_NON_EMPTY_RE.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return raw.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function describeComposedProblem(problem: ComposedModelProblem, isOverride: boolean): string {
  switch (problem.code) {
    case "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW":
      return isOverride
        ? "maxOutputTokens is larger than contextWindow after this override"
        : "maxOutputTokens is larger than contextWindow";
    case "INVALID_CONTEXT_WINDOW":
      return "contextWindow must be a positive safe integer";
    case "INVALID_OUTPUT_LIMIT":
      return "maxOutputTokens must be a positive safe integer";
    case "THINKING_LEVEL_MAX_REQUIRED":
      return 'thinkingLevels must include "max"';
    case "INVALID_THINKING_LEVELS":
      return "thinkingLevels must be a non-empty object of valid thinking levels";
    case "INVALID_THINKING_LEVEL_VALUE":
      return `thinkingLevels.${problem.field[1]} must be a non-empty trimmed string`;
  }
}

interface ParsedModelEntry {
  readonly declaration: ModelsFileModelDeclaration;
  readonly position: Position;
  readonly path: string;
}

interface ParsedOverrideEntry {
  readonly modelId: string;
  readonly override: ModelsFileModelOverride;
  readonly position: Position;
  readonly path: string;
}

interface ParsedProviderEntry {
  readonly id: string;
  readonly isBuiltIn: boolean;
  readonly variant?: CustomProviderVariant;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credential?: DeclaredCredential;
  readonly models: readonly ParsedModelEntry[];
  readonly overrides: readonly ParsedOverrideEntry[];
}

function unfitFileError(path: string, found: Stats): ModelsFileResult | undefined {
  const unfit = unfitModelsFile(found);
  if (unfit === undefined) return undefined;
  return unfit.code === "too_large"
    ? makeFileError(path, "too_large", `it ${unfit.reason}`, unfit.reason)
    : makeFileError(path, "io_error", `it cannot be read (it ${unfit.reason})`, unfit.reason);
}

function modelsFileIoError(path: string, error: unknown): ModelsFileResult {
  const code = errnoOf(error);
  const detail = code === undefined ? "cannot be read" : `cannot be read (${code})`;
  return makeFileError(path, "io_error", `it ${detail}`, detail);
}

async function checkMissingModelsFile(path: string): Promise<ModelsFileResult> {
  try {
    if (await hasNonDirectoryAncestor(path)) {
      const reason = "cannot be read (a parent path is not a directory)";
      return makeFileError(path, "io_error", `it ${reason}`, reason);
    }
  } catch (error) {
    return modelsFileIoError(path, error);
  }
  return { status: "missing", path, scrubEnvVars: [] };
}

export async function readModelsFile(
  home: string,
  options: ReadModelsFileOptions = {},
): Promise<ModelsFileResult> {
  const platform = options.platform ?? process.platform;
  const path = join(home, MODELS_FILE_NAME);
  let bytes: Uint8Array;
  try {
    const preError = unfitFileError(path, await stat(path));
    if (preError !== undefined) return preError;
    const handle = await open(path, OPEN_FLAGS);
    try {
      const postError = unfitFileError(path, await handle.stat());
      if (postError !== undefined) return postError;
      bytes = await readAtMost(handle, MAX_MODELS_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return checkMissingModelsFile(path);
    return modelsFileIoError(path, error);
  }

  if (bytes.byteLength > MAX_MODELS_FILE_BYTES) {
    return makeFileError(path, "too_large", "it is larger than 1 MiB", "is larger than 1 MiB");
  }

  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return makeFileError(path, "invalid_utf8", "it is not valid UTF-8", "is not valid UTF-8");
  }

  const parsed = parseJsonc(text);
  if (!parsed.ok) {
    if (parsed.error.code === "duplicate_key") {
      const { key, position } = parsed.error;
      return makeFileError(
        path,
        "duplicate_key",
        `duplicate key ${JSON.stringify(key)} (line ${position.line}, column ${position.column})`,
        `has duplicate key ${JSON.stringify(key)} (line ${position.line}, column ${position.column})`,
        position,
      );
    }
    const { position } = parsed.error;
    return makeFileError(
      path,
      "syntax_error",
      `it is not valid JSONC (line ${position.line}, column ${position.column})`,
      `is not valid JSONC (line ${position.line}, column ${position.column})`,
      position,
    );
  }

  return validateModelsFileAst(path, parsed.root, platform, options.catalogProviders);
}

export function validateModelsFileAst(
  path: string,
  root: JsoncNode,
  platform: NodeJS.Platform = process.platform,
  catalogProviders?: readonly Provider[],
): ModelsFileResult {
  if (root.type !== "object") {
    return makeFileError(
      path,
      "invalid_root",
      "it must be a JSON object",
      "must be a JSON object",
      root.position,
    );
  }

  let providersNode: Extract<JsoncNode, { type: "object" }> | undefined;
  for (const prop of root.properties) {
    if (prop.key === "$schema") {
      if (prop.value.type !== "string") {
        return makeFileError(
          path,
          "invalid_root",
          '"$schema" must be a string',
          '"$schema" must be a string',
          prop.value.position,
        );
      }
      continue;
    }
    if (prop.key === "providers") {
      if (prop.value.type !== "object") {
        return makeFileError(
          path,
          "invalid_root",
          '"providers" must be an object',
          '"providers" must be an object',
          prop.value.position,
        );
      }
      providersNode = prop.value;
      continue;
    }
    const suggestion = suggestAllowedKey(prop.key, ROOT_ALLOWED_KEYS);
    const hint = suggestion === undefined ? "" : `; did you mean ${JSON.stringify(suggestion)}?`;
    return makeFileError(
      path,
      "invalid_root",
      `the key ${JSON.stringify(prop.key)} is not allowed at the top level${hint}`,
      `has unknown top-level key ${JSON.stringify(prop.key)}${hint}`,
      prop.keyPosition,
    );
  }

  if (providersNode === undefined || providersNode.properties.length === 0) {
    return {
      status: "loaded",
      path,
      builtInOverrides: new Map(),
      customProviders: [],
      scrubEnvVars: [],
      keyCommandProviders: [],
    };
  }

  const catalogByProvider = new Map<string, Provider>();
  for (const provider of catalogProviders ?? defaultProviders()) {
    catalogByProvider.set(provider.id, provider);
  }

  const problems: ModelsFileProblem[] = [];
  const scrubEnvVarSet = new Set<string>();
  const sensitiveBuiltIns: ProviderId[] = [];
  const parsedEntries: ParsedProviderEntry[] = [];

  const addProblem = (
    code: ModelsFileProblemCode,
    problemPath: string,
    position: Position,
    message: string,
    providerId?: string,
  ): void => {
    problems.push({
      code,
      path: problemPath,
      position,
      message,
      ...(providerId === undefined ? {} : { providerId }),
    });
  };

  for (const providerProp of providersNode.properties) {
    const providerId = providerProp.key;
    const providerPath = formatProviderPath(providerId);
    const isBuiltIn = BUILT_IN_PROVIDER_SET.has(providerId);

    if (!isBuiltIn) {
      if (!isCustomProviderId(providerId)) {
        addProblem(
          "invalid_value",
          providerPath,
          providerProp.keyPosition,
          "provider id must match ^[a-z0-9][a-z0-9_-]*$ and be at most 64 characters",
          providerId,
        );
      }
    }

    if (providerProp.value.type !== "object") {
      addProblem(
        "invalid_value",
        providerPath,
        providerProp.value.position,
        "provider entry must be an object",
        providerId,
      );
      continue;
    }

    const entryProps = providerProp.value.properties;

    // Collect scrub candidates and sensitive built-in markers even when errors occur.
    if (isBuiltIn) {
      if (entryProps.some((prop) => SENSITIVE_BUILT_IN_KEYS.has(prop.key))) {
        sensitiveBuiltIns.push(providerId as ProviderId);
      }
    }
    for (const prop of entryProps) {
      if (prop.key === "apiKeyEnv" && prop.value.type === "string") {
        const candidate = prop.value.value;
        if (ENV_VAR_NAME_RE.test(candidate) && !isReservedApiKeyEnv(candidate, platform)) {
          scrubEnvVarSet.add(candidate);
        }
      }
    }

    if (isBuiltIn && entryProps.length === 0) {
      addProblem(
        "invalid_value",
        providerPath,
        providerProp.value.position,
        `built-in provider ${JSON.stringify(providerId)} cannot be empty`,
        providerId,
      );
      continue;
    }

    const parsedEntry = validateProviderEntry(
      providerId,
      providerPath,
      isBuiltIn,
      providerProp.value,
      platform,
      catalogByProvider.get(providerId),
      addProblem,
    );
    if (parsedEntry !== undefined) {
      parsedEntries.push(parsedEntry);
    }
  }

  const scrubEnvVars = [...scrubEnvVarSet];

  const declarationError = (): ModelsFileResult => {
    problems.sort(
      (a, b) => a.position.line - b.position.line || a.position.column - b.position.column,
    );
    return {
      status: "declaration_error",
      path,
      problems,
      reservedProviderIds: providersNode.properties
        .map(({ key }) => key)
        .filter(isCustomProviderId),
      blockedBuiltInProviders: sensitiveBuiltIns,
      scrubEnvVars,
      notice: formatDeclarationNotice(problems, sensitiveBuiltIns),
      refusals: formatDeclarationRefusals(path, problems),
    };
  };

  if (problems.length > 0) return declarationError();

  // Step 4: Compose and run cross-field checks via checkComposedModel.
  const builtInOverrides = new Map<ProviderId, BuiltInProviderDeclaration>();
  const customProviders: CustomProviderDeclaration[] = [];
  const keyCommandProviders: string[] = [];

  for (const entry of parsedEntries) {
    if (entry.credential?.kind === "command") {
      keyCommandProviders.push(entry.id);
    }
    if (entry.isBuiltIn) {
      const builtInId = entry.id as ProviderId;
      const catalogProvider = catalogByProvider.get(builtInId);
      const defaultCaps = BUILT_IN_DEFAULT_CAPABILITIES[builtInId];
      const catalogModelsById = new Map<string, Model>();
      for (const model of catalogProvider?.getModels() ?? []) {
        catalogModelsById.set(model.id, model);
      }

      const addedModels: Model[] = [];
      for (const added of entry.models) {
        const composed = composeNewModel(builtInId, added.declaration, defaultCaps);
        const check = checkComposedModel(composed);
        if (!check.ok) {
          for (const problem of check.problems) {
            addProblem(
              "composed_model",
              added.path,
              added.position,
              describeComposedProblem(problem, false),
              builtInId,
            );
          }
          continue;
        }
        addedModels.push(composed);
      }

      const overriddenModels = new Map<string, Model>();
      for (const ov of entry.overrides) {
        const baseModel = catalogModelsById.get(ov.modelId);
        if (baseModel === undefined) continue;
        const composed = composeOverrideModel(baseModel, ov.override, defaultCaps);
        const check = checkComposedModel(composed);
        if (!check.ok) {
          for (const problem of check.problems) {
            addProblem(
              "composed_model",
              ov.path,
              ov.position,
              describeComposedProblem(problem, true),
              builtInId,
            );
          }
          continue;
        }
        overriddenModels.set(ov.modelId, composed);
      }

      builtInOverrides.set(builtInId, {
        id: builtInId,
        ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
        ...(entry.headers === undefined ? {} : { headers: entry.headers }),
        ...(entry.credential === undefined ? {} : { credential: entry.credential }),
        addedModels,
        overriddenModels,
      });
    } else {
      const variant = entry.variant;
      const baseUrl = entry.baseUrl;
      if (variant === undefined || baseUrl === undefined) continue;
      const defaultCaps =
        variant === "messages"
          ? ANTHROPIC_MESSAGES_CAPABILITIES
          : CUSTOM_CHAT_COMPLETIONS_CAPABILITIES;
      const models: Model[] = [];
      for (const added of entry.models) {
        const composed = composeNewModel(entry.id, added.declaration, defaultCaps);
        const check = checkComposedModel(composed);
        if (!check.ok) {
          for (const problem of check.problems) {
            addProblem(
              "composed_model",
              added.path,
              added.position,
              describeComposedProblem(problem, false),
              entry.id,
            );
          }
          continue;
        }
        models.push(composed);
      }
      customProviders.push({
        id: entry.id,
        name: entry.name ?? entry.id,
        variant,
        baseUrl,
        ...(entry.headers === undefined ? {} : { headers: entry.headers }),
        ...(entry.credential === undefined ? {} : { credential: entry.credential }),
        models,
      });
    }
  }

  if (problems.length > 0) return declarationError();

  return {
    status: "loaded",
    path,
    builtInOverrides,
    customProviders,
    scrubEnvVars,
    keyCommandProviders,
  };
}

function composeNewModel(
  providerId: string,
  decl: ModelsFileModelDeclaration,
  defaultCapabilities: ModelCapabilities,
): Model {
  const capabilities = decl.capabilities
    ? withModelOverrides(defaultCapabilities, decl.capabilities)
    : defaultCapabilities;
  return {
    id: decl.id,
    name: decl.name ?? decl.id,
    provider: providerId,
    capabilities,
    ...(decl.contextWindow === undefined ? {} : { contextWindow: decl.contextWindow }),
    ...(decl.maxOutputTokens === undefined ? {} : { maxOutputTokens: decl.maxOutputTokens }),
    ...(decl.thinkingLevels === undefined ? {} : { thinkingLevels: { ...decl.thinkingLevels } }),
    ...(decl.cost === undefined ? {} : { cost: { ...decl.cost } }),
    ...(decl.promptCache === undefined ? {} : { promptCache: { ...decl.promptCache } }),
  };
}

function composeOverrideModel(
  base: Model,
  override: ModelsFileModelOverride,
  defaultCapabilities: ModelCapabilities,
): Model {
  const baseCaps = base.capabilities ?? defaultCapabilities;
  const capabilities = override.capabilities
    ? withModelOverrides(baseCaps, override.capabilities)
    : baseCaps;
  const promptCache =
    override.promptCache === undefined
      ? base.promptCache
      : { ...base.promptCache, ...override.promptCache };
  const contextWindow = override.contextWindow ?? base.contextWindow;
  const maxOutputTokens = override.maxOutputTokens ?? base.maxOutputTokens;
  const thinkingLevels =
    override.thinkingLevels !== undefined ? { ...override.thinkingLevels } : base.thinkingLevels;
  const cost = override.cost !== undefined ? { ...override.cost } : base.cost;
  return {
    id: base.id,
    name: override.name ?? base.name,
    provider: base.provider,
    capabilities,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
    ...(base.readableReasoning === undefined ? {} : { readableReasoning: base.readableReasoning }),
    ...(cost === undefined ? {} : { cost }),
    ...(promptCache === undefined ? {} : { promptCache }),
  };
}

type AddProblem = (
  code: ModelsFileProblemCode,
  path: string,
  position: Position,
  message: string,
  providerId?: string,
) => void;

function validateProviderEntry(
  providerId: string,
  providerPath: string,
  isBuiltIn: boolean,
  node: Extract<JsoncNode, { type: "object" }>,
  platform: NodeJS.Platform,
  catalogProvider: Provider | undefined,
  addProblem: AddProblem,
): ParsedProviderEntry | undefined {
  const allowedKeys = isBuiltIn ? BUILT_IN_ALLOWED_KEYS : CUSTOM_ALLOWED_KEYS;
  const byKey = new Map<string, JsoncProperty>();

  for (const prop of node.properties) {
    byKey.set(prop.key, prop);
    if (prop.key === "apiKey") {
      addProblem(
        "credential",
        providerPath,
        prop.keyPosition,
        '"apiKey" is not allowed; use "apiKeyEnv" or "apiKeyCommand"',
        providerId,
      );
      continue;
    }
    if (prop.key === "id") {
      addProblem(
        "not_allowed_here",
        providerPath,
        prop.keyPosition,
        '"id" is not allowed inside a provider entry; the provider id is the object key',
        providerId,
      );
      continue;
    }
    if (isBuiltIn && prop.key === "variant") {
      addProblem(
        "not_allowed_here",
        providerPath,
        prop.keyPosition,
        '"variant" is not allowed on a built-in provider; use another id to declare your own provider',
        providerId,
      );
      continue;
    }
    if (isBuiltIn && prop.key === "name") {
      addProblem(
        "not_allowed_here",
        providerPath,
        prop.keyPosition,
        '"name" is not allowed on a built-in provider',
        providerId,
      );
      continue;
    }
    if (!isBuiltIn && prop.key === "modelOverrides") {
      addProblem(
        "not_allowed_here",
        providerPath,
        prop.keyPosition,
        '"modelOverrides" is not allowed on a custom provider; edit "models" instead',
        providerId,
      );
      continue;
    }
    if (!(allowedKeys as readonly string[]).includes(prop.key)) {
      addProblem(
        "unknown_key",
        providerPath,
        prop.keyPosition,
        formatUnknownKeyMessage(prop.key, allowedKeys),
        providerId,
      );
    }
  }

  let variant: CustomProviderVariant | undefined;
  let name: string | undefined;
  let baseUrl: string | undefined;
  let headers: Record<string, string> | undefined;
  let credential: DeclaredCredential | undefined;
  const models: ParsedModelEntry[] = [];
  const overrides: ParsedOverrideEntry[] = [];

  // Custom Provider required keys
  if (!isBuiltIn) {
    const variantProp = byKey.get("variant");
    if (variantProp === undefined) {
      const builtInSuggestion = suggestAllowedKey(providerId, BUILT_IN_PROVIDER_IDS);
      const hint =
        builtInSuggestion === undefined
          ? ""
          : `; did you mean the built-in provider ${JSON.stringify(builtInSuggestion)}?`;
      addProblem(
        "missing_key",
        providerPath,
        node.position,
        `"variant" is missing${hint}`,
        providerId,
      );
    } else if (
      variantProp.value.type !== "string" ||
      (variantProp.value.value !== "chat_completions" && variantProp.value.value !== "messages")
    ) {
      addProblem(
        "invalid_value",
        `${providerPath}.variant`,
        variantProp.value.position,
        '"variant" must be "chat_completions" or "messages"',
        providerId,
      );
    } else {
      variant = variantProp.value.value;
    }

    const nameProp = byKey.get("name");
    if (nameProp !== undefined) {
      if (nameProp.value.type !== "string" || nameProp.value.value.trim().length === 0) {
        addProblem(
          "invalid_value",
          `${providerPath}.name`,
          nameProp.value.position,
          '"name" must be a non-empty string',
          providerId,
        );
      } else {
        name = nameProp.value.value;
      }
    }

    const baseUrlProp = byKey.get("baseUrl");
    if (baseUrlProp === undefined) {
      addProblem(
        "missing_key",
        providerPath,
        node.position,
        '"baseUrl" is missing; custom providers require an http or https baseUrl',
        providerId,
      );
    } else {
      baseUrl = validateBaseUrl(baseUrlProp, `${providerPath}.baseUrl`, providerId, addProblem);
    }

    const modelsProp = byKey.get("models");
    if (modelsProp === undefined) {
      addProblem(
        "missing_key",
        providerPath,
        node.position,
        '"models" is missing; custom providers require at least one model',
        providerId,
      );
    }
  } else {
    const baseUrlProp = byKey.get("baseUrl");
    if (baseUrlProp !== undefined) {
      baseUrl = validateBaseUrl(baseUrlProp, `${providerPath}.baseUrl`, providerId, addProblem);
    }
  }

  // Headers
  const headersProp = byKey.get("headers");
  if (headersProp !== undefined) {
    headers = validateHeaders(headersProp, `${providerPath}.headers`, providerId, addProblem);
  }

  // Credentials (apiKeyEnv / apiKeyCommand)
  const envProp = byKey.get("apiKeyEnv");
  const cmdProp = byKey.get("apiKeyCommand");
  if (envProp !== undefined && cmdProp !== undefined) {
    addProblem(
      "credential",
      providerPath,
      cmdProp.keyPosition,
      'cannot set both "apiKeyEnv" and "apiKeyCommand"',
      providerId,
    );
  }
  if (envProp !== undefined) {
    const validEnv = validateApiKeyEnv(
      envProp,
      `${providerPath}.apiKeyEnv`,
      providerId,
      platform,
      addProblem,
    );
    if (validEnv !== undefined && cmdProp === undefined) {
      credential = { kind: "env", variable: validEnv };
    }
  }
  if (cmdProp !== undefined) {
    const validCmd = validateApiKeyCommand(
      cmdProp,
      `${providerPath}.apiKeyCommand`,
      providerId,
      addProblem,
    );
    if (validCmd !== undefined && envProp === undefined) {
      credential = { kind: "command", argv: validCmd };
    }
  }

  // Models array
  const catalogModels = catalogProvider?.getModels() ?? [];
  const catalogModelIds = new Set(catalogModels.map((m) => m.id));

  const modelsProp = byKey.get("models");
  if (modelsProp !== undefined) {
    if (modelsProp.value.type !== "array") {
      addProblem(
        "invalid_value",
        `${providerPath}.models`,
        modelsProp.value.position,
        '"models" must be an array',
        providerId,
      );
    } else if (!isBuiltIn && modelsProp.value.items.length === 0) {
      addProblem(
        "invalid_value",
        `${providerPath}.models`,
        modelsProp.value.position,
        '"models" must contain at least one model',
        providerId,
      );
    } else {
      const seenModelIds = new Set<string>();
      for (const [index, item] of modelsProp.value.items.entries()) {
        const itemPath = `${providerPath}.models[${index}]`;
        const parsedModel = validateModelObject(item, itemPath, providerId, false, addProblem);
        if (parsedModel === undefined || parsedModel.id === undefined) continue;
        const modelId = parsedModel.id;
        if (seenModelIds.has(modelId)) {
          addProblem(
            "duplicate_model",
            `${itemPath}.id`,
            item.position,
            "model id is declared more than once",
            providerId,
          );
          continue;
        }
        seenModelIds.add(modelId);
        if (isBuiltIn && catalogModelIds.has(modelId)) {
          addProblem(
            "catalog_model",
            `${itemPath}.id`,
            item.position,
            "model id is already in the Model Catalog; change it under modelOverrides",
            providerId,
          );
          continue;
        }
        models.push({
          declaration: parsedModel as ModelsFileModelDeclaration,
          position: item.position,
          path: itemPath,
        });
      }
    }
  }

  // modelOverrides (built-in only)
  const overridesProp = byKey.get("modelOverrides");
  if (isBuiltIn && overridesProp !== undefined) {
    if (overridesProp.value.type !== "object") {
      addProblem(
        "invalid_value",
        `${providerPath}.modelOverrides`,
        overridesProp.value.position,
        '"modelOverrides" must be an object keyed by model id',
        providerId,
      );
    } else {
      for (const ovProp of overridesProp.value.properties) {
        const modelId = ovProp.key;
        const ovPath = `${providerPath}.modelOverrides[${JSON.stringify(modelId)}]`;
        if (!catalogModelIds.has(modelId)) {
          const suggestions = suggestModelsWithinProvider(catalogModels, providerId, modelId);
          const hint =
            suggestions.length === 0
              ? ""
              : `; did you mean ${suggestions.map((s) => JSON.stringify(s)).join(" or ")}?`;
          addProblem(
            "unknown_model",
            ovPath,
            ovProp.keyPosition,
            `${providerId} has no model ${JSON.stringify(modelId)} in this version${hint}`,
            providerId,
          );
        }
        const parsedOverride = validateModelObject(
          ovProp.value,
          ovPath,
          providerId,
          true,
          addProblem,
        );
        if (parsedOverride !== undefined && catalogModelIds.has(modelId)) {
          overrides.push({
            modelId,
            override: parsedOverride,
            position: ovProp.keyPosition,
            path: ovPath,
          });
        }
      }
    }
  }

  return {
    id: providerId,
    isBuiltIn,
    ...(variant === undefined ? {} : { variant }),
    ...(name === undefined ? {} : { name }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(headers === undefined ? {} : { headers }),
    ...(credential === undefined ? {} : { credential }),
    models,
    overrides,
  };
}

function validateBaseUrl(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): string | undefined {
  if (prop.value.type !== "string") {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"baseUrl" must be an http or https URL string',
      providerId,
    );
    return undefined;
  }
  const normalized = parseHttpUrl(prop.value.value);
  if (normalized === undefined) {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"baseUrl" must be a valid http or https URL',
      providerId,
    );
    return undefined;
  }
  return normalized;
}

export function isHttpHeaderValue(value: string): boolean {
  // Fetch may trim surrounding whitespace before checking the value.
  if (/[\r\n]/.test(value)) return false;
  try {
    new Headers({ "x-validation": value });
    return true;
  } catch {
    return false;
  }
}

function validateHeaders(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): Record<string, string> | undefined {
  if (prop.value.type !== "object") {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"headers" must be an object mapping header names to strings',
      providerId,
    );
    return undefined;
  }
  const byLower = new Map<string, { name: string; value: string }>();
  for (const headerProp of prop.value.properties) {
    if (!HTTP_HEADER_NAME_RE.test(headerProp.key)) {
      addProblem(
        "invalid_value",
        `${fieldPath}[${JSON.stringify(headerProp.key)}]`,
        headerProp.keyPosition,
        "header name must be a valid HTTP header name",
        providerId,
      );
      continue;
    }
    if (headerProp.value.type !== "string") {
      addProblem(
        "invalid_value",
        `${fieldPath}[${JSON.stringify(headerProp.key)}]`,
        headerProp.value.position,
        "header value must be a string",
        providerId,
      );
      continue;
    }
    if (!isHttpHeaderValue(headerProp.value.value)) {
      addProblem(
        "invalid_value",
        `${fieldPath}[${JSON.stringify(headerProp.key)}]`,
        headerProp.value.position,
        "header value must be a valid HTTP header value",
        providerId,
      );
      continue;
    }
    byLower.set(headerProp.key.toLowerCase(), {
      name: headerProp.key,
      value: headerProp.value.value,
    });
  }
  const result: Record<string, string> = {};
  for (const { name, value } of byLower.values()) {
    Object.defineProperty(result, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function validateApiKeyEnv(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  platform: NodeJS.Platform,
  addProblem: AddProblem,
): string | undefined {
  if (prop.value.type !== "string") {
    addProblem(
      "credential",
      fieldPath,
      prop.value.position,
      '"apiKeyEnv" must be an environment variable name string',
      providerId,
    );
    return undefined;
  }
  const name = prop.value.value;
  if (name.startsWith("$") || name.startsWith("!")) {
    addProblem(
      "credential",
      fieldPath,
      prop.value.position,
      '"apiKeyEnv" must be a plain environment variable name without prefix syntax',
      providerId,
    );
    return undefined;
  }
  if (!ENV_VAR_NAME_RE.test(name)) {
    addProblem(
      "credential",
      fieldPath,
      prop.value.position,
      '"apiKeyEnv" must match ^[A-Za-z_][A-Za-z0-9_]*$',
      providerId,
    );
    return undefined;
  }
  if (isReservedApiKeyEnv(name, platform)) {
    addProblem(
      "credential",
      fieldPath,
      prop.value.position,
      '"apiKeyEnv" cannot name a reserved environment variable',
      providerId,
    );
    return undefined;
  }
  return name;
}

function validateApiKeyCommand(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): readonly [string, ...string[]] | undefined {
  if (prop.value.type !== "array" || prop.value.items.length === 0) {
    addProblem(
      "credential",
      fieldPath,
      prop.value.position,
      '"apiKeyCommand" must be a non-empty array of non-empty strings',
      providerId,
    );
    return undefined;
  }
  const argv: string[] = [];
  let ok = true;
  for (const [index, item] of prop.value.items.entries()) {
    if (
      item.type !== "string" ||
      item.value.length === 0 ||
      (index === 0 && item.value.trim().length === 0)
    ) {
      addProblem(
        "credential",
        `${fieldPath}[${index}]`,
        item.position,
        '"apiKeyCommand" elements must be non-empty strings',
        providerId,
      );
      ok = false;
      continue;
    }
    argv.push(item.value);
  }
  if (!ok || argv.length === 0) return undefined;
  return argv as [string, ...string[]];
}

function validateModelObject(
  node: JsoncNode,
  modelPath: string,
  providerId: string,
  isOverride: boolean,
  addProblem: AddProblem,
): Partial<ModelsFileModelDeclaration> | undefined {
  if (node.type !== "object") {
    addProblem(
      "invalid_value",
      modelPath,
      node.position,
      isOverride ? "model override must be an object" : "model declaration must be an object",
      providerId,
    );
    return undefined;
  }

  const allowedKeys = isOverride ? OVERRIDE_ALLOWED_KEYS : MODEL_ALLOWED_KEYS;
  const byKey = new Map<string, JsoncProperty>();

  for (const prop of node.properties) {
    byKey.set(prop.key, prop);
    if (prop.key === "provider") {
      addProblem(
        "not_allowed_here",
        modelPath,
        prop.keyPosition,
        '"provider" is not allowed on a model declaration',
        providerId,
      );
      continue;
    }
    if (isOverride && prop.key === "id") {
      addProblem(
        "not_allowed_here",
        modelPath,
        prop.keyPosition,
        '"id" is not allowed inside a model override; the model id is the object key',
        providerId,
      );
      continue;
    }
    if (!(allowedKeys as readonly string[]).includes(prop.key)) {
      addProblem(
        "unknown_key",
        modelPath,
        prop.keyPosition,
        formatUnknownKeyMessage(prop.key, allowedKeys),
        providerId,
      );
    }
  }

  let id: string | undefined;
  if (!isOverride) {
    const idProp = byKey.get("id");
    if (idProp === undefined) {
      addProblem("missing_key", modelPath, node.position, '"id" is missing', providerId);
    } else if (idProp.value.type !== "string" || !TRIMMED_NON_EMPTY_RE.test(idProp.value.value)) {
      addProblem(
        "invalid_value",
        `${modelPath}.id`,
        idProp.value.position,
        '"id" must be a non-empty trimmed string',
        providerId,
      );
    } else {
      id = idProp.value.value;
    }
  }

  let name: string | undefined;
  const nameProp = byKey.get("name");
  if (nameProp !== undefined) {
    if (nameProp.value.type !== "string" || nameProp.value.value.trim().length === 0) {
      addProblem(
        "invalid_value",
        `${modelPath}.name`,
        nameProp.value.position,
        '"name" must be a non-empty string',
        providerId,
      );
    } else {
      name = nameProp.value.value;
    }
  }

  let contextWindow: number | undefined;
  const cwProp = byKey.get("contextWindow");
  if (cwProp !== undefined) {
    if (!isPositiveSafeInteger(cwProp.value)) {
      addProblem(
        "invalid_value",
        `${modelPath}.contextWindow`,
        cwProp.value.position,
        '"contextWindow" must be a positive safe integer',
        providerId,
      );
    } else {
      contextWindow = cwProp.value.value;
    }
  }

  let maxOutputTokens: number | undefined;
  const maxOutProp = byKey.get("maxOutputTokens");
  if (maxOutProp !== undefined) {
    if (!isPositiveSafeInteger(maxOutProp.value)) {
      addProblem(
        "invalid_value",
        `${modelPath}.maxOutputTokens`,
        maxOutProp.value.position,
        '"maxOutputTokens" must be a positive safe integer',
        providerId,
      );
    } else {
      maxOutputTokens = maxOutProp.value.value;
    }
  }

  const thinkingLevelsProp = byKey.get("thinkingLevels");
  const thinkingLevels =
    thinkingLevelsProp === undefined
      ? undefined
      : validateThinkingLevels(
          thinkingLevelsProp,
          `${modelPath}.thinkingLevels`,
          providerId,
          addProblem,
        );

  const costProp = byKey.get("cost");
  const cost =
    costProp === undefined
      ? undefined
      : validateCost(costProp, `${modelPath}.cost`, providerId, addProblem);

  const promptCacheProp = byKey.get("promptCache");
  const promptCache =
    promptCacheProp === undefined
      ? undefined
      : validatePromptCache(promptCacheProp, `${modelPath}.promptCache`, providerId, addProblem);

  const capabilitiesProp = byKey.get("capabilities");
  const capabilities =
    capabilitiesProp === undefined
      ? undefined
      : validateCapabilities(capabilitiesProp, `${modelPath}.capabilities`, providerId, addProblem);

  return {
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
    ...(cost === undefined ? {} : { cost }),
    ...(promptCache === undefined ? {} : { promptCache }),
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}

function validateThinkingLevels(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): Partial<Record<ThinkingLevel, string>> | undefined {
  if (prop.value.type !== "object" || prop.value.properties.length === 0) {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"thinkingLevels" must be a non-empty object of thinking levels',
      providerId,
    );
    return undefined;
  }
  const result: Partial<Record<ThinkingLevel, string>> = {};
  let hasMaxKey = false;
  for (const levelProp of prop.value.properties) {
    if (levelProp.key === "max") hasMaxKey = true;
    if (!(THINKING_LEVEL_KEYS as readonly string[]).includes(levelProp.key)) {
      addProblem(
        "unknown_key",
        fieldPath,
        levelProp.keyPosition,
        formatUnknownKeyMessage(levelProp.key, THINKING_LEVEL_KEYS),
        providerId,
      );
      continue;
    }
    if (levelProp.value.type !== "string" || !TRIMMED_NON_EMPTY_RE.test(levelProp.value.value)) {
      addProblem(
        "invalid_value",
        `${fieldPath}.${levelProp.key}`,
        levelProp.value.position,
        "thinking level value must be a non-empty trimmed string",
        providerId,
      );
      continue;
    }
    result[levelProp.key as ThinkingLevel] = levelProp.value.value;
  }
  if (!hasMaxKey) {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"thinkingLevels" must include "max"',
      providerId,
    );
    return undefined;
  }
  return Object.hasOwn(result, "max") ? result : undefined;
}

function validateCost(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): ModelCost | undefined {
  if (prop.value.type !== "object") {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"cost" must be an object with input, output, cacheRead, and cacheWrite',
      providerId,
    );
    return undefined;
  }
  const byKey = new Map<string, JsoncProperty>();
  for (const rateProp of prop.value.properties) {
    byKey.set(rateProp.key, rateProp);
    if (!(COST_REQUIRED_KEYS as readonly string[]).includes(rateProp.key)) {
      addProblem(
        "unknown_key",
        fieldPath,
        rateProp.keyPosition,
        formatUnknownKeyMessage(rateProp.key, COST_REQUIRED_KEYS),
        providerId,
      );
    }
  }
  const rates: Partial<Record<(typeof COST_REQUIRED_KEYS)[number], number>> = {};
  for (const key of COST_REQUIRED_KEYS) {
    const rateProp = byKey.get(key);
    if (rateProp === undefined) {
      addProblem(
        "missing_key",
        fieldPath,
        prop.value.position,
        `${JSON.stringify(key)} is required in "cost"`,
        providerId,
      );
      continue;
    }
    if (!isNonNegativeNumber(rateProp.value)) {
      addProblem(
        "invalid_value",
        `${fieldPath}.${key}`,
        rateProp.value.position,
        `${JSON.stringify(key)} must be a non-negative number`,
        providerId,
      );
      continue;
    }
    rates[key] = rateProp.value.value;
  }
  if (
    rates.input === undefined ||
    rates.output === undefined ||
    rates.cacheRead === undefined ||
    rates.cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead,
    cacheWrite: rates.cacheWrite,
  };
}

function validatePromptCache(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): PromptCacheLifetime | undefined {
  if (prop.value.type !== "object") {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"promptCache" must be an object with optional "short" and "long" numbers',
      providerId,
    );
    return undefined;
  }
  let short: number | undefined;
  let long: number | undefined;
  for (const entry of prop.value.properties) {
    if (!(PROMPT_CACHE_ALLOWED_KEYS as readonly string[]).includes(entry.key)) {
      addProblem(
        "unknown_key",
        fieldPath,
        entry.keyPosition,
        formatUnknownKeyMessage(entry.key, PROMPT_CACHE_ALLOWED_KEYS),
        providerId,
      );
      continue;
    }
    if (!isNonNegativeNumber(entry.value)) {
      addProblem(
        "invalid_value",
        `${fieldPath}.${entry.key}`,
        entry.value.position,
        `${JSON.stringify(entry.key)} must be a non-negative number`,
        providerId,
      );
      continue;
    }
    if (entry.key === "short") short = entry.value.value;
    else long = entry.value.value;
  }
  return {
    ...(short === undefined ? {} : { short }),
    ...(long === undefined ? {} : { long }),
  };
}

function validateCapabilities(
  prop: JsoncProperty,
  fieldPath: string,
  providerId: string,
  addProblem: AddProblem,
): Partial<ModelCapabilities> | undefined {
  if (prop.value.type !== "object") {
    addProblem(
      "invalid_value",
      fieldPath,
      prop.value.position,
      '"capabilities" must be an object',
      providerId,
    );
    return undefined;
  }
  const result: {
    parallelToolCallControl?: boolean;
    cancellation?: "client_abort_only" | "native_in_flight";
    toolArgumentDelivery?: "streamed" | "whole";
    usageTiming?: "incremental" | "final";
    serverSideTools?: boolean;
    promptCacheKey?: boolean;
    longCacheRetention?: boolean;
    cacheControlBreakpoints?: boolean;
  } = {};

  for (const capProp of prop.value.properties) {
    if (!(CAPABILITY_ALLOWED_KEYS as readonly string[]).includes(capProp.key)) {
      addProblem(
        "unknown_key",
        fieldPath,
        capProp.keyPosition,
        formatUnknownKeyMessage(capProp.key, CAPABILITY_ALLOWED_KEYS),
        providerId,
      );
      continue;
    }
    const capPath = `${fieldPath}.${capProp.key}`;
    switch (capProp.key) {
      case "parallelToolCallControl":
      case "serverSideTools":
      case "promptCacheKey":
      case "longCacheRetention":
      case "cacheControlBreakpoints":
        if (capProp.value.type !== "boolean") {
          addProblem(
            "invalid_value",
            capPath,
            capProp.value.position,
            `${JSON.stringify(capProp.key)} must be a boolean`,
            providerId,
          );
        } else {
          result[capProp.key] = capProp.value.value;
        }
        break;
      case "cancellation":
        if (
          capProp.value.type !== "string" ||
          (capProp.value.value !== "client_abort_only" &&
            capProp.value.value !== "native_in_flight")
        ) {
          addProblem(
            "invalid_value",
            capPath,
            capProp.value.position,
            '"cancellation" must be "client_abort_only" or "native_in_flight"',
            providerId,
          );
        } else {
          result.cancellation = capProp.value.value;
        }
        break;
      case "toolArgumentDelivery":
        if (
          capProp.value.type !== "string" ||
          (capProp.value.value !== "streamed" && capProp.value.value !== "whole")
        ) {
          addProblem(
            "invalid_value",
            capPath,
            capProp.value.position,
            '"toolArgumentDelivery" must be "streamed" or "whole"',
            providerId,
          );
        } else {
          result.toolArgumentDelivery = capProp.value.value;
        }
        break;
      case "usageTiming":
        if (
          capProp.value.type !== "string" ||
          (capProp.value.value !== "incremental" && capProp.value.value !== "final")
        ) {
          addProblem(
            "invalid_value",
            capPath,
            capProp.value.position,
            '"usageTiming" must be "incremental" or "final"',
            providerId,
          );
        } else {
          result.usageTiming = capProp.value.value;
        }
        break;
    }
  }
  return result;
}
