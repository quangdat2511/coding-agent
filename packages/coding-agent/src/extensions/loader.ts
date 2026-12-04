/**
 * Internal module loader, id/replacement resolver, and Bun module-cache eviction helper backing
 * `ExtensionRunner` (ADR 0011 §2, §6; CDA-232). Runtime hook dispatch, observer queues, and
 * reload orchestration live in `ExtensionRunner` (CDA-236).
 */
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalPathKey,
  type ExtensionSource,
  errorMessage,
  isPathWithin,
  type ResolvedExtensionCandidate,
  readExtensionPackageManifest,
} from "./discovery.ts";
import { registerExtensionHostPlugin } from "./host-plugin.ts";
import type { ExtensionAPI, ExtensionDefinition, ExtensionFactory } from "./public.ts";
import { createStagingTransaction, type ExtensionRegistrations } from "./staging.ts";
import { createPreProjectTrustGate, type ExtensionTrustGate, type TrustSkipCode } from "./trust.ts";

export type { ExtensionRegistrations } from "./staging.ts";

export const DEFAULT_EXTENSION_INIT_TIMEOUT_MS = 10_000;
export const MAX_EXTENSION_ID_LENGTH = 128;
export const USER_EXTENSION_ID_PATTERN = /^(@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]{1,64}$/;
// ADR 0011 §6.2 reserves `builtin:<slug>` for Built-in Extensions; the slug mirrors the
// `[a-zA-Z0-9._-]{1,64}` character class of User Extension ids.
export const BUILTIN_EXTENSION_ID_PATTERN = /^builtin:[a-zA-Z0-9._-]{1,64}$/;

export type ExtensionIdKind = "user-extension" | "builtin";

export type ExtensionIdValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function validateExtensionId(
  id: string,
  kind: ExtensionIdKind,
): ExtensionIdValidationResult {
  if (kind === "user-extension") {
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
  const rootKey = canonicalPathKey(candidate.rootDir);
  const isDirectoryRoot =
    rootKey !== canonicalPathKey(candidate.canonicalPath) &&
    rootKey !== canonicalPathKey(candidate.entryPath);
  const entryName = basename(candidate.entryPath);
  if (
    isDirectoryRoot &&
    (candidate.packageJsonPath !== undefined ||
      entryName === "index.ts" ||
      entryName === "index.js")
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

export type FailedExtensionCode =
  | "manifest_error"
  | "import_error"
  | "invalid_export"
  | "invalid_id"
  | "duplicate_extension_id"
  | "setup_failed"
  | "setup_timeout";

export interface FailedExtension {
  readonly source: ExtensionSource;
  readonly code: FailedExtensionCode;
  readonly path: string;
  readonly canonicalPath?: string;
  readonly message: string;
  readonly fatal: boolean;
}

export type ExtensionSkipCode = TrustSkipCode | "duplicate_extension_id";

export interface SkippedExtension {
  readonly source: ExtensionSource;
  readonly path: string;
  readonly reason: string;
  readonly code: ExtensionSkipCode;
}

export interface LoadExtensionsOptions {
  readonly candidates: readonly ResolvedExtensionCandidate[];
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly trustGate?: ExtensionTrustGate;
  readonly initTimeoutMs?: number;
}

export interface LoadExtensionsResult {
  readonly loaded: readonly LoadedExtension[];
  readonly failed: readonly FailedExtension[];
  readonly skipped: readonly SkippedExtension[];
  readonly replacedBuiltins: readonly string[];
  readonly failedCanonicalPaths: readonly string[];
  readonly extensionRoots: readonly string[];
}

class SetupTimeoutError extends Error {
  constructor(extensionId: string, timeoutMs: number) {
    super(`Extension "${extensionId}" setup timed out after ${timeoutMs}ms`);
    this.name = "SetupTimeoutError";
  }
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
      reject(new SetupTimeoutError(extensionId, timeoutMs));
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

function isExplicitCli(candidate: ResolvedExtensionCandidate): boolean {
  return candidate.source === "cli" || candidate.explicitCli === true;
}

class LoadAccumulator {
  readonly loaded: LoadedExtension[] = [];
  readonly failed: FailedExtension[] = [];
  readonly skipped: SkippedExtension[] = [];
  readonly replacedBuiltins: string[] = [];
  readonly failedCanonicalPaths: string[] = [];
  readonly extensionRoots = new Set<string>();

  recordFailure(params: {
    readonly source: ExtensionSource;
    readonly code: FailedExtensionCode;
    readonly path: string;
    readonly canonicalPath?: string;
    readonly message: string;
    readonly fatal: boolean;
  }): void {
    this.failed.push(params);
    if (params.canonicalPath !== undefined) {
      this.failedCanonicalPaths.push(params.canonicalPath);
    }
  }

  recordUserFailure(
    candidate: ResolvedExtensionCandidate,
    code: FailedExtensionCode,
    message: string,
  ): void {
    this.recordFailure({
      source: candidate.source,
      code,
      path: candidate.entryPath,
      canonicalPath: candidate.canonicalPath,
      message,
      fatal: isExplicitCli(candidate),
    });
  }

  async executeTransactionalSetup(params: {
    readonly id: string;
    readonly source: ExtensionSource;
    readonly fatalOnFailure: boolean;
    readonly setup: ExtensionFactory;
    readonly replaces: readonly string[];
    readonly path: string;
    readonly entryPath?: string;
    readonly canonicalPath?: string;
    readonly rootDir?: string;
    readonly failurePrefix: string;
    readonly initTimeoutMs: number;
  }): Promise<boolean> {
    const tx = createStagingTransaction(params.id);
    try {
      await runSetupWithTimeout(params.setup, tx.api, params.initTimeoutMs, params.id);
      const registrations = tx.commit();
      this.loaded.push({
        id: params.id,
        source: params.source,
        entryPath: params.entryPath,
        canonicalPath: params.canonicalPath,
        rootDir: params.rootDir,
        replaces: params.replaces,
        registrations,
        invalidate: () => tx.invalidate(),
      });
      return true;
    } catch (error) {
      tx.rollback();
      const code: FailedExtensionCode =
        error instanceof SetupTimeoutError ? "setup_timeout" : "setup_failed";
      this.recordFailure({
        source: params.source,
        code,
        path: params.path,
        canonicalPath: params.canonicalPath,
        message: `${params.failurePrefix}: ${errorMessage(error)}`,
        fatal: params.fatalOnFailure,
      });
      return false;
    }
  }

  toResult(): LoadExtensionsResult {
    return {
      loaded: this.loaded,
      failed: this.failed,
      skipped: this.skipped,
      replacedBuiltins: this.replacedBuiltins,
      failedCanonicalPaths: this.failedCanonicalPaths,
      extensionRoots: [...this.extensionRoots],
    };
  }
}

async function prepareUserExtensions(
  allowedCandidates: readonly ResolvedExtensionCandidate[],
  acc: LoadAccumulator,
): Promise<readonly PreparedUserExtension[]> {
  const prepared: PreparedUserExtension[] = [];

  for (const candidate of allowedCandidates) {
    let packageName: string | undefined;
    let manifestReplaces: readonly string[] = [];
    if (candidate.packageJsonPath !== undefined) {
      const meta = await readExtensionPackageManifest(candidate.packageJsonPath);
      const manifestError = meta.error ?? meta.replacesError;
      if (manifestError !== undefined) {
        acc.recordUserFailure(candidate, "manifest_error", manifestError);
        continue;
      }
      packageName = meta.name;
      manifestReplaces = meta.replaces ?? [];
    }

    let mod: Record<string, unknown>;
    const cacheKeysBeforeImport = new Set(Object.keys(require.cache));
    try {
      mod = await importExtensionModule(candidate.canonicalPath);
    } catch (error) {
      acc.recordUserFailure(
        candidate,
        "import_error",
        `Failed to import extension: ${errorMessage(error)}`,
      );
      continue;
    } finally {
      // Record every newly loaded module in require.cache so relative imports of single-file
      // extensions are evicted on Extension Reload without evicting pre-existing adjacent modules.
      for (const key of Object.keys(require.cache)) {
        if (!cacheKeysBeforeImport.has(key)) {
          acc.extensionRoots.add(key);
        }
      }
    }

    const validatedExport = validateDefaultExport(mod);
    if (!validatedExport.ok) {
      acc.recordUserFailure(candidate, "invalid_export", validatedExport.reason);
      continue;
    }

    const resolvedId =
      validatedExport.id !== undefined
        ? validatedExport.id
        : deriveDefaultExtensionId(candidate, packageName);
    const idCheck = validateExtensionId(resolvedId, "user-extension");
    if (!idCheck.ok) {
      acc.recordUserFailure(candidate, "invalid_id", idCheck.reason);
      continue;
    }

    const combinedReplaces = [...new Set([...manifestReplaces, ...validatedExport.replaces])];
    prepared.push({
      id: resolvedId,
      candidate,
      replaces: combinedReplaces,
      setup: validatedExport.setup,
    });
  }

  return prepared;
}

export async function loadExtensions(
  options: LoadExtensionsOptions,
): Promise<LoadExtensionsResult> {
  const {
    candidates,
    builtins = [],
    trustGate = createPreProjectTrustGate(),
    initTimeoutMs = DEFAULT_EXTENSION_INIT_TIMEOUT_MS,
  } = options;

  const acc = new LoadAccumulator();

  // 1. Evaluate ExtensionTrustGate before importing any User Extension module.
  const allowedCandidates: ResolvedExtensionCandidate[] = [];
  for (const candidate of candidates) {
    const decision = await trustGate.evaluate(candidate);
    if (!decision.allowed) {
      acc.skipped.push({
        source: candidate.source,
        path: candidate.entryPath,
        reason: decision.reason,
        code: decision.code,
      });
      continue;
    }
    allowedCandidates.push(candidate);
    acc.extensionRoots.add(candidate.rootDir);
    // Also record canonicalPath directly so symlinked index.* entries pointing outside rootDir
    // are still evicted on Extension Reload.
    acc.extensionRoots.add(candidate.canonicalPath);
  }

  // Register Bun virtual module plugin before importing any User Extension.
  if (allowedCandidates.length > 0) {
    registerExtensionHostPlugin();
  }

  // 2. Import allowed User Extensions, validate exports & ids, and inspect replaces metadata.
  const preparedUserExtensions = await prepareUserExtensions(allowedCandidates, acc);

  // 3. Collect replacement targets from allowed, valid User Extensions before invoking built-ins.
  // Per ADR 0011 §2.2, `replaceable: true` Built-in Extensions are skipped before their factories
  // run to preserve deterministic load order (Built-in -> User -> Repo -> CLI), even if the
  // replacing User Extension later fails during its own setup.
  // Duplicate-id User Extensions (which will be skipped in step 5) do not contribute replacements.
  const requestedReplacements = new Set<string>();
  const seenIdsForReplaces = new Set<string>();
  for (const userExt of preparedUserExtensions) {
    if (seenIdsForReplaces.has(userExt.id)) continue;
    seenIdsForReplaces.add(userExt.id);
    for (const target of userExt.replaces) {
      requestedReplacements.add(target);
    }
  }

  // 4. Invoke non-replaced Built-in Extensions first (deterministic load order).
  const loadedBuiltinIds = new Set<string>();
  for (const builtin of builtins) {
    const idCheck = validateExtensionId(builtin.id, "builtin");
    if (!idCheck.ok) {
      acc.failed.push({
        source: "builtin",
        code: "invalid_id",
        path: builtin.id,
        message: idCheck.reason,
        fatal: false,
      });
      continue;
    }

    if (loadedBuiltinIds.has(builtin.id)) {
      acc.skipped.push({
        source: "builtin",
        path: builtin.id,
        reason: `Duplicate built-in extension id "${builtin.id}"`,
        code: "duplicate_extension_id",
      });
      continue;
    }

    if (builtin.replaceable === true && requestedReplacements.has(builtin.id)) {
      acc.replacedBuiltins.push(builtin.id);
      continue;
    }

    const committed = await acc.executeTransactionalSetup({
      id: builtin.id,
      source: "builtin",
      fatalOnFailure: false,
      setup: builtin.setup,
      replaces: [],
      path: builtin.id,
      failurePrefix: `Built-in extension "${builtin.id}" setup failed`,
      initTimeoutMs,
    });
    if (committed) {
      loadedBuiltinIds.add(builtin.id);
    }
  }

  // 5. Invoke allowed User Extensions in deterministic load order (user -> repo -> cli).
  // Per ADR 0011 §6.2, id uniqueness applies across loaded Extensions: an id is claimed only
  // after its setup transaction commits, so a failed/rolled-back extension does not block a
  // later extension with the same id.
  const loadedUserExtensionIds = new Set<string>();
  for (const userExt of preparedUserExtensions) {
    const { candidate } = userExt;
    if (loadedUserExtensionIds.has(userExt.id)) {
      const collisionMessage = `Duplicate extension id "${userExt.id}" already claimed by a loaded extension`;
      if (isExplicitCli(candidate)) {
        acc.recordUserFailure(candidate, "duplicate_extension_id", collisionMessage);
      } else {
        acc.skipped.push({
          source: candidate.source,
          path: candidate.entryPath,
          reason: collisionMessage,
          code: "duplicate_extension_id",
        });
      }
      continue;
    }

    const committed = await acc.executeTransactionalSetup({
      id: userExt.id,
      source: candidate.source,
      fatalOnFailure: isExplicitCli(candidate),
      setup: userExt.setup,
      replaces: userExt.replaces,
      path: candidate.entryPath,
      entryPath: candidate.entryPath,
      canonicalPath: candidate.canonicalPath,
      rootDir: candidate.rootDir,
      failurePrefix: `Extension "${userExt.id}" setup failed`,
      initTimeoutMs,
    });
    if (committed) {
      loadedUserExtensionIds.add(userExt.id);
    }
  }

  return acc.toResult();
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
