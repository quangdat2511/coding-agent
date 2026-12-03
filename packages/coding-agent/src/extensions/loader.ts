import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { TObject } from "typebox";
import {
  canonicalPathKey,
  type ExtensionSource,
  isPathWithin,
  type ResolvedExtensionCandidate,
} from "./discovery.ts";
import { registerExtensionHostPlugin } from "./host-plugin.ts";
import type {
  ExtensionAPI,
  ExtensionDefinition,
  ExtensionFactory,
  ExtensionShortcutOptions,
  ExtensionSystemPromptSection,
  ExtensionToolDefinition,
  ExtensionToolWrapper,
  JsonValue,
  WrappedToolBase,
} from "./public.ts";
import { createPreProjectTrustGate, type ExtensionTrustGate, type TrustSkipCode } from "./trust.ts";

export const DEFAULT_EXTENSION_INIT_TIMEOUT_MS = 10_000;
export const MAX_EXTENSION_ID_LENGTH = 128;
export const USER_EXTENSION_ID_PATTERN = /^(@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]{1,64}$/;
export const BUILTIN_EXTENSION_ID_PATTERN = /^builtin:[a-zA-Z0-9._-]{1,64}$/;
const SHORTCUT_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export type ExtensionIdValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function validateExtensionId(
  id: string,
  kind: "user" | "builtin",
): ExtensionIdValidationResult {
  if (kind === "user") {
    if (id.startsWith("builtin:")) {
      return {
        ok: false,
        reason:
          'User extension id cannot use reserved "builtin:" prefix; use replaces: ["builtin:..."] instead',
      };
    }
    if (id.length === 0 || id.length > MAX_EXTENSION_ID_LENGTH) {
      return {
        ok: false,
        reason: `Extension id "${id}" must be between 1 and ${MAX_EXTENSION_ID_LENGTH} characters`,
      };
    }
    if (!USER_EXTENSION_ID_PATTERN.test(id)) {
      return {
        ok: false,
        reason: `Invalid extension id "${id}": must match ${USER_EXTENSION_ID_PATTERN.source}`,
      };
    }
    return { ok: true };
  }

  if (
    id.length === 0 ||
    id.length > MAX_EXTENSION_ID_LENGTH ||
    !BUILTIN_EXTENSION_ID_PATTERN.test(id)
  ) {
    return {
      ok: false,
      reason: `Invalid built-in extension id "${id}": must match ${BUILTIN_EXTENSION_ID_PATTERN.source}`,
    };
  }
  return { ok: true };
}

export function deriveDefaultExtensionId(
  candidate: ResolvedExtensionCandidate,
  packageName?: string,
): string {
  if (packageName !== undefined && packageName.length > 0) {
    return packageName;
  }
  if (candidate.directoryName !== undefined && candidate.directoryName.length > 0) {
    return candidate.directoryName;
  }
  const entryName = basename(candidate.entryPath);
  if (
    candidate.packageJsonPath !== undefined ||
    entryName === "index.ts" ||
    entryName === "index.js"
  ) {
    return basename(candidate.rootDir);
  }
  return basename(candidate.entryPath, extname(candidate.entryPath));
}

export interface BuiltinExtensionDescriptor {
  readonly id: string;
  readonly replaceable?: boolean;
  readonly setup: ExtensionFactory;
}

export type ExtensionHookEventName =
  | "session_start"
  | "session_shutdown"
  | "input"
  | "tool_call"
  | "run_event";

export interface ExtensionHookRegistration {
  readonly event: ExtensionHookEventName;
  readonly handler: (...args: never[]) => unknown;
}

export interface ExtensionToolWrapperRegistration {
  readonly name: string;
  readonly wrapper: (base: WrappedToolBase) => ExtensionToolWrapper;
}

export interface ExtensionShortcutRegistration {
  readonly name: string;
  readonly options: ExtensionShortcutOptions;
}

export interface ExtensionEntryRegistration {
  readonly customType: string;
  readonly data: JsonValue;
}

export interface ExtensionRegistrations {
  readonly hooks: readonly ExtensionHookRegistration[];
  readonly tools: readonly ExtensionToolDefinition[];
  readonly toolWrappers: readonly ExtensionToolWrapperRegistration[];
  readonly unregisteredTools: readonly string[];
  readonly systemPromptSections: readonly ExtensionSystemPromptSection[];
  readonly shortcuts: readonly ExtensionShortcutRegistration[];
  readonly entries: readonly ExtensionEntryRegistration[];
}

export interface ExtensionTransaction {
  readonly api: ExtensionAPI;
  commit(): ExtensionRegistrations;
  rollback(): void;
  invalidate(): void;
}

export function createStagingTransaction(extensionId: string): ExtensionTransaction {
  let stale = false;
  const hooks: ExtensionHookRegistration[] = [];
  const tools: ExtensionToolDefinition[] = [];
  const registeredToolNames = new Set<string>();
  const toolWrappers: ExtensionToolWrapperRegistration[] = [];
  const unregisteredTools: string[] = [];
  const systemPromptSections: ExtensionSystemPromptSection[] = [];
  const registeredSectionIds = new Set<string>();
  const shortcuts: ExtensionShortcutRegistration[] = [];
  const registeredShortcutNames = new Set<string>();
  const entries: ExtensionEntryRegistration[] = [];

  function assertActive(): void {
    if (stale) {
      throw new Error(`Extension "${extensionId}" API handle is stale`);
    }
  }

  const api: ExtensionAPI = {
    on(event: ExtensionHookEventName, handler: (...args: never[]) => unknown) {
      assertActive();
      hooks.push({ event, handler });
    },
    registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>) {
      assertActive();
      if (registeredToolNames.has(definition.name)) {
        throw new Error(
          `Extension "${extensionId}" registered duplicate tool name "${definition.name}"`,
        );
      }
      registeredToolNames.add(definition.name);
      tools.push(definition as unknown as ExtensionToolDefinition);
    },
    wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper) {
      assertActive();
      toolWrappers.push({ name, wrapper });
    },
    unregisterTool(name: string) {
      assertActive();
      registeredToolNames.delete(name);
      unregisteredTools.push(name);
    },
    registerSystemPromptSection(section: ExtensionSystemPromptSection) {
      assertActive();
      if (registeredSectionIds.has(section.id)) {
        throw new Error(
          `Extension "${extensionId}" registered duplicate system prompt section "${section.id}"`,
        );
      }
      registeredSectionIds.add(section.id);
      systemPromptSections.push(section);
    },
    registerShortcut(name: string, options: ExtensionShortcutOptions) {
      assertActive();
      if (!SHORTCUT_NAME_PATTERN.test(name)) {
        throw new Error(
          `Extension "${extensionId}" registered invalid shortcut name "${name}": must match ${SHORTCUT_NAME_PATTERN.source}`,
        );
      }
      if (registeredShortcutNames.has(name)) {
        throw new Error(`Extension "${extensionId}" registered duplicate shortcut name "${name}"`);
      }
      registeredShortcutNames.add(name);
      shortcuts.push({ name, options });
    },
    appendEntry(customType: string, data: JsonValue) {
      assertActive();
      entries.push({ customType, data });
    },
  };

  return {
    api,
    commit(): ExtensionRegistrations {
      return {
        hooks: [...hooks],
        tools: [...tools],
        toolWrappers: [...toolWrappers],
        unregisteredTools: [...unregisteredTools],
        systemPromptSections: [...systemPromptSections],
        shortcuts: [...shortcuts],
        entries: [...entries],
      };
    },
    rollback(): void {
      stale = true;
      hooks.length = 0;
      tools.length = 0;
      registeredToolNames.clear();
      toolWrappers.length = 0;
      unregisteredTools.length = 0;
      systemPromptSections.length = 0;
      registeredSectionIds.clear();
      shortcuts.length = 0;
      registeredShortcutNames.clear();
      entries.length = 0;
    },
    invalidate(): void {
      stale = true;
    },
  };
}

export interface LoadedExtension {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly entryPath?: string;
  readonly canonicalPath?: string;
  readonly rootDir?: string;
  readonly replaces: readonly string[];
  readonly registrations: ExtensionRegistrations;
  invalidate(): void;
}

export interface FailedExtension {
  readonly source: ExtensionSource;
  readonly path: string;
  readonly canonicalPath?: string;
  readonly message: string;
  readonly fatal: boolean;
}

export type ExtensionSkipCode = TrustSkipCode | "duplicate_extension_id" | (string & {});

export interface SkippedExtension {
  readonly source: ExtensionSource;
  readonly path: string;
  readonly reason: string;
  readonly code?: ExtensionSkipCode;
}

export interface LoadExtensionsOptions {
  readonly candidates: readonly ResolvedExtensionCandidate[];
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly trustGate?: ExtensionTrustGate;
  readonly initTimeoutMs?: number;
  readonly createTransaction?: (meta: {
    readonly id: string;
    readonly source: ExtensionSource;
    readonly entryPath?: string;
  }) => ExtensionTransaction;
}

export interface LoadExtensionsResult {
  readonly loaded: readonly LoadedExtension[];
  readonly failed: readonly FailedExtension[];
  readonly skipped: readonly SkippedExtension[];
  readonly replacedBuiltins: readonly string[];
  readonly failedCanonicalPaths: readonly string[];
  readonly extensionRoots: readonly string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readPackageMetadata(packageJsonPath: string): Promise<{
  readonly name?: string;
  readonly replaces?: readonly string[];
  readonly error?: string;
}> {
  let raw: string;
  try {
    raw = await readFile(packageJsonPath, "utf8");
  } catch (error) {
    return { error: `Failed to read package.json: ${errorMessage(error)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `Invalid JSON in package.json: ${errorMessage(error)}` };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "package.json must contain a JSON object" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : undefined;

  const codingAgent = record.codingAgent;
  if (
    typeof codingAgent === "object" &&
    codingAgent !== null &&
    !Array.isArray(codingAgent) &&
    Object.hasOwn(codingAgent, "replaces")
  ) {
    const replaces = (codingAgent as Record<string, unknown>).replaces;
    if (replaces !== undefined) {
      if (
        !Array.isArray(replaces) ||
        !replaces.every((item) => typeof item === "string" && item.trim().length > 0)
      ) {
        return {
          error: 'package.json "codingAgent.replaces" must be an array of non-empty strings',
        };
      }
      return { name, replaces };
    }
  }

  return { name };
}

type ValidatedExport =
  | {
      readonly ok: true;
      readonly id?: string;
      readonly replaces: readonly string[];
      readonly setup: ExtensionFactory;
    }
  | { readonly ok: false; readonly reason: string };

function validateDefaultExport(mod: Record<string, unknown>): ValidatedExport {
  const exported = mod.default;
  if (typeof exported === "function") {
    return {
      ok: true,
      replaces: [],
      setup: exported as ExtensionFactory,
    };
  }

  if (typeof exported === "object" && exported !== null && !Array.isArray(exported)) {
    const def = exported as Partial<ExtensionDefinition> & Record<string, unknown>;
    if (typeof def.setup !== "function") {
      return {
        ok: false,
        reason: "Extension default export object must define a setup(api) function",
      };
    }
    if (def.id !== undefined && typeof def.id !== "string") {
      return {
        ok: false,
        reason: "Extension definition id must be a string",
      };
    }
    if (
      def.replaces !== undefined &&
      (!Array.isArray(def.replaces) ||
        !def.replaces.every((item) => typeof item === "string" && item.trim().length > 0))
    ) {
      return {
        ok: false,
        reason: "Extension definition replaces must be an array of non-empty strings",
      };
    }
    const setupFn = def.setup.bind(def) as ExtensionFactory;
    return {
      ok: true,
      id: def.id,
      replaces: def.replaces ?? [],
      setup: setupFn,
    };
  }

  return {
    ok: false,
    reason: "Extension module must have a default export function or ExtensionDefinition object",
  };
}

async function importExtensionModule(canonicalPath: string): Promise<Record<string, unknown>> {
  const specifier = pathToFileURL(canonicalPath).href;
  return (await import(specifier)) as Record<string, unknown>;
}

async function runSetupWithTimeout(
  setup: ExtensionFactory,
  api: ExtensionAPI,
  timeoutMs: number,
  extensionId: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const setupPromise = Promise.resolve().then(() => setup(api));
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Extension "${extensionId}" setup timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    await Promise.race([setupPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      // Swallow any late rejection from an abandoned setup promise after rollback.
      setupPromise.catch(() => {});
    }
  }
}

interface PreparedUserExtension {
  readonly id: string;
  readonly candidate: ResolvedExtensionCandidate;
  readonly replaces: readonly string[];
  readonly setup: ExtensionFactory;
}

export async function loadExtensions(
  options: LoadExtensionsOptions,
): Promise<LoadExtensionsResult> {
  const {
    candidates,
    builtins = [],
    trustGate = createPreProjectTrustGate(),
    initTimeoutMs = DEFAULT_EXTENSION_INIT_TIMEOUT_MS,
    createTransaction = (meta) => createStagingTransaction(meta.id),
  } = options;

  const loaded: LoadedExtension[] = [];
  const failed: FailedExtension[] = [];
  const skipped: SkippedExtension[] = [];
  const replacedBuiltins: string[] = [];
  const failedCanonicalPaths: string[] = [];
  const rootSet = new Set<string>();

  // 1. Evaluate ExtensionTrustGate before importing any User Extension module.
  const allowedCandidates: ResolvedExtensionCandidate[] = [];
  for (const candidate of candidates) {
    const decision = await trustGate.evaluate(candidate);
    if (!decision.allowed) {
      skipped.push({
        source: candidate.source,
        path: candidate.entryPath,
        reason: decision.reason,
        code: decision.code,
      });
      continue;
    }
    allowedCandidates.push(candidate);
    rootSet.add(candidate.rootDir);
  }

  // Register Bun virtual module plugin before importing any User Extension.
  if (allowedCandidates.length > 0) {
    registerExtensionHostPlugin();
  }

  // 2. Import allowed User Extensions, validate default exports & ids, and inspect replaces.
  const claimedUserIds = new Set<string>();
  const preparedUsers: PreparedUserExtension[] = [];

  function recordUserFailure(candidate: ResolvedExtensionCandidate, message: string): void {
    failed.push({
      source: candidate.source,
      path: candidate.entryPath,
      canonicalPath: candidate.canonicalPath,
      message,
      fatal: candidate.source === "cli",
    });
    failedCanonicalPaths.push(candidate.canonicalPath);
  }

  for (const candidate of allowedCandidates) {
    let packageName: string | undefined;
    let manifestReplaces: readonly string[] = [];
    if (candidate.packageJsonPath !== undefined) {
      const meta = await readPackageMetadata(candidate.packageJsonPath);
      if (meta.error !== undefined) {
        recordUserFailure(candidate, meta.error);
        continue;
      }
      packageName = meta.name;
      manifestReplaces = meta.replaces ?? [];
    }

    let mod: Record<string, unknown>;
    try {
      mod = await importExtensionModule(candidate.canonicalPath);
    } catch (error) {
      recordUserFailure(candidate, `Failed to import extension: ${errorMessage(error)}`);
      continue;
    }

    const validatedExport = validateDefaultExport(mod);
    if (!validatedExport.ok) {
      recordUserFailure(candidate, validatedExport.reason);
      continue;
    }

    const resolvedId =
      validatedExport.id !== undefined
        ? validatedExport.id
        : deriveDefaultExtensionId(candidate, packageName);
    const idCheck = validateExtensionId(resolvedId, "user");
    if (!idCheck.ok) {
      recordUserFailure(candidate, idCheck.reason);
      continue;
    }

    if (claimedUserIds.has(resolvedId)) {
      const collisionMessage = `Duplicate extension id "${resolvedId}" already claimed by an earlier extension`;
      if (candidate.source === "cli") {
        recordUserFailure(candidate, collisionMessage);
      } else {
        skipped.push({
          source: candidate.source,
          path: candidate.entryPath,
          reason: collisionMessage,
          code: "duplicate_extension_id",
        });
      }
      continue;
    }

    claimedUserIds.add(resolvedId);
    const combinedReplaces = [...new Set([...manifestReplaces, ...validatedExport.replaces])];
    preparedUsers.push({
      id: resolvedId,
      candidate,
      replaces: combinedReplaces,
      setup: validatedExport.setup,
    });
  }

  // 3. Collect replacement targets from allowed, valid User Extensions before invoking built-ins.
  const requestedReplacements = new Set<string>();
  for (const userExt of preparedUsers) {
    for (const target of userExt.replaces) {
      requestedReplacements.add(target);
    }
  }

  // 4. Invoke non-replaced Built-in Extensions first (deterministic load order).
  const claimedBuiltinIds = new Set<string>();
  for (const builtin of builtins) {
    const idCheck = validateExtensionId(builtin.id, "builtin");
    if (!idCheck.ok) {
      failed.push({
        source: "builtin",
        path: builtin.id,
        message: idCheck.reason,
        fatal: false,
      });
      continue;
    }

    if (claimedBuiltinIds.has(builtin.id)) {
      skipped.push({
        source: "builtin",
        path: builtin.id,
        reason: `Duplicate built-in extension id "${builtin.id}"`,
        code: "duplicate_extension_id",
      });
      continue;
    }
    claimedBuiltinIds.add(builtin.id);

    if (builtin.replaceable === true && requestedReplacements.has(builtin.id)) {
      replacedBuiltins.push(builtin.id);
      continue;
    }

    const tx = createTransaction({ id: builtin.id, source: "builtin" });
    try {
      await runSetupWithTimeout(builtin.setup, tx.api, initTimeoutMs, builtin.id);
      const registrations = tx.commit();
      loaded.push({
        id: builtin.id,
        source: "builtin",
        replaces: [],
        registrations,
        invalidate: () => tx.invalidate(),
      });
    } catch (error) {
      tx.rollback();
      failed.push({
        source: "builtin",
        path: builtin.id,
        message: `Built-in extension "${builtin.id}" setup failed: ${errorMessage(error)}`,
        fatal: false,
      });
    }
  }

  // 5. Invoke allowed User Extensions in deterministic load order (user -> repo -> cli).
  for (const userExt of preparedUsers) {
    const { candidate } = userExt;
    const tx = createTransaction({
      id: userExt.id,
      source: candidate.source,
      entryPath: candidate.entryPath,
    });
    try {
      await runSetupWithTimeout(userExt.setup, tx.api, initTimeoutMs, userExt.id);
      const registrations = tx.commit();
      loaded.push({
        id: userExt.id,
        source: candidate.source,
        entryPath: candidate.entryPath,
        canonicalPath: candidate.canonicalPath,
        rootDir: candidate.rootDir,
        replaces: userExt.replaces,
        registrations,
        invalidate: () => tx.invalidate(),
      });
    } catch (error) {
      tx.rollback();
      failed.push({
        source: candidate.source,
        path: candidate.entryPath,
        canonicalPath: candidate.canonicalPath,
        message: `Extension "${userExt.id}" setup failed: ${errorMessage(error)}`,
        fatal: candidate.source === "cli",
      });
      failedCanonicalPaths.push(candidate.canonicalPath);
    }
  }

  return {
    loaded,
    failed,
    skipped,
    replacedBuiltins,
    failedCanonicalPaths,
    extensionRoots: [...rootSet],
  };
}

/**
 * Evicts Bun's module cache across all extension root subtrees plus any previously failed
 * canonical paths so Extension Reload picks up edits and recovers from prior syntax errors
 * (ADR 0011 §2.7, CDA-220).
 */
export function evictExtensionCaches(
  roots: readonly string[],
  failedPaths: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const evicted = new Set<string>();
  const failedKeySet = new Set(failedPaths.map((p) => canonicalPathKey(p, platform)));

  for (const key of Object.keys(require.cache)) {
    const inRoot = roots.some((root) => isPathWithin(root, key, platform));
    const inFailed = failedKeySet.has(canonicalPathKey(key, platform));
    if (inRoot || inFailed) {
      delete require.cache[key];
      evicted.add(key);
    }
  }

  // Also explicitly delete every failed canonical path in case Bun stored an unenumerated failed entry.
  for (const failedPath of failedPaths) {
    delete require.cache[failedPath];
    evicted.add(failedPath);
  }

  return [...evicted];
}
