/**
 * Internal module loader and id/replacement resolver backing `ExtensionRunner` (ADR 0011 §2, §6;
 * CDA-232). Cache graph collection and eviction live in `cache.ts`; runtime hook dispatch,
 * observer queues, and reload orchestration live in `ExtensionRunner` (CDA-236).
 */
import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectCandidateModuleGraph,
  type ExtensionCacheEvictionPlan,
  isDirectoryCandidate,
} from "./cache.ts";
import {
  type ExtensionSource,
  type PackageExtensionResource,
  type ResolvedExtensionCandidate,
  readExtensionPackageManifest,
} from "./discovery.ts";
import { errorMessage } from "./errors.ts";
import { registerExtensionHostPlugin } from "./host-plugin.ts";
import type { ExtensionDefinition, ExtensionFactory } from "./public.ts";
import {
  createStagingTransaction,
  type ExtensionRegistrations,
  type ExtensionTransaction,
} from "./staging.ts";
import { ExtensionTimeoutError, runWithTimeout } from "./timeout.ts";
import {
  createProjectExtensionTrustGate,
  type ExtensionTrustGate,
  type TrustSkipCode,
  UNTRUSTED_PROJECT,
} from "./trust.ts";

export { type ExtensionCacheEvictionPlan, evictExtensionCaches } from "./cache.ts";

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
  const entryName = basename(candidate.entryPath);
  if (
    isDirectoryCandidate(candidate) &&
    (candidate.packageJsonPath !== undefined ||
      entryName === "index.ts" ||
      entryName === "index.js")
  ) {
    return basename(candidate.rootDir);
  }
  return basename(candidate.entryPath, extname(candidate.entryPath));
}

const MAX_ID_SEGMENT = 64;

// ADR 0030 §4.2: `<packageName>` for a single-entry Package, else
// `<packageName>--<sanitized-relative-stem>`. The part after `@scope/` is kept within 64
// characters, with a hash of the whole id so that two long ids stay distinct.
export function derivePackageExtensionId(entry: PackageExtensionResource): string {
  const root = entry.canonicalPackageRoot;
  // A single-file `local` Package is its own root, so its name is the file's stem.
  const fileStem = basename(root) === entry.relativePath ? extname(root) : "";
  const name = entry.packageName ?? basename(root, fileStem);
  const stem = entry.relativePath.slice(0, -extname(entry.relativePath).length || undefined);
  const full =
    entry.offeredCount > 1 ? `${name}--${stem.replaceAll("\\", "/").replaceAll("/", ".")}` : name;
  const scope = /^@[a-z0-9._-]+\//.exec(full)?.[0] ?? "";
  const segment = full.slice(scope.length).replace(/[^a-zA-Z0-9._-]/g, "-");
  if (segment.length <= MAX_ID_SEGMENT) return `${scope}${segment}`;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  return `${scope}${segment.slice(0, MAX_ID_SEGMENT - hash.length - 1)}-${hash}`;
}

export interface BuiltinExtensionDescriptor {
  readonly id: string;
  readonly replaceable?: boolean;
  readonly setup: ExtensionFactory;
}

export interface LoadedExtension {
  readonly id: string;
  readonly source: ExtensionSource;
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageExtensionResource["origin"];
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
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageExtensionResource["origin"];
  readonly code: FailedExtensionCode;
  readonly path: string;
  readonly canonicalPath?: string;
  readonly message: string;
  readonly fatal: boolean;
}

export type ExtensionSkipCode = TrustSkipCode | "duplicate_extension_id";

export interface SkippedExtension {
  readonly source: ExtensionSource;
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageExtensionResource["origin"];
  readonly path: string;
  readonly reason: string;
  readonly code: ExtensionSkipCode;
}

export interface ExtensionTransactionFactoryParams {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly replaceable?: boolean;
}

export type ExtensionTransactionFactory = (
  params: ExtensionTransactionFactoryParams,
) => ExtensionTransaction;

export interface LoadExtensionsOptions {
  readonly candidates: readonly ResolvedExtensionCandidate[];
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly trustGate?: ExtensionTrustGate;
  readonly initTimeoutMs?: number;
  readonly createTransaction?: ExtensionTransactionFactory;
}

export interface LoadExtensionsResult {
  readonly loaded: readonly LoadedExtension[];
  readonly failed: readonly FailedExtension[];
  readonly skipped: readonly SkippedExtension[];
  readonly replacedBuiltins: readonly string[];
  readonly evictionPlan: ExtensionCacheEvictionPlan;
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
  readonly roots = new Set<string>();
  readonly modules = new Set<string>();
  readonly failedPaths = new Set<string>();
  private readonly createTransaction: ExtensionTransactionFactory;

  constructor(createTransaction?: ExtensionTransactionFactory) {
    this.createTransaction = createTransaction ?? ((params) => createStagingTransaction(params.id));
  }

  // Takes back a replacement that turned out not to happen, before the Built-in is set up.
  restoreBuiltin(id: string): void {
    this.replacedBuiltins.splice(this.replacedBuiltins.indexOf(id), 1);
  }

  recordFailure(params: {
    readonly source: ExtensionSource;
    readonly packageOrigin?: PackageExtensionResource["origin"];
    readonly code: FailedExtensionCode;
    readonly path: string;
    readonly canonicalPath?: string;
    readonly message: string;
    readonly fatal: boolean;
  }): void {
    this.failed.push(params);
    if (params.canonicalPath !== undefined) {
      this.failedPaths.add(params.canonicalPath);
    }
  }

  recordUserFailure(
    candidate: ResolvedExtensionCandidate,
    code: FailedExtensionCode,
    message: string,
  ): void {
    this.recordFailure({
      source: candidate.source,
      ...originOf(candidate),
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
    readonly replaceable?: boolean;
    readonly fatalOnFailure: boolean;
    readonly setup: ExtensionFactory;
    readonly replaces: readonly string[];
    readonly path: string;
    readonly entryPath?: string;
    readonly canonicalPath?: string;
    readonly rootDir?: string;
    readonly packageOrigin?: PackageExtensionResource["origin"];
    readonly failurePrefix: string;
    readonly initTimeoutMs: number;
  }): Promise<boolean> {
    const tx = this.createTransaction({
      id: params.id,
      source: params.source,
      ...(params.replaceable !== undefined ? { replaceable: params.replaceable } : {}),
    });
    try {
      await runWithTimeout(
        () => params.setup(tx.api),
        params.initTimeoutMs,
        `Extension "${params.id}" setup`,
      );
      const registrations = tx.commit();
      this.loaded.push({
        id: params.id,
        source: params.source,
        ...(params.packageOrigin === undefined ? {} : { packageOrigin: params.packageOrigin }),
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
        error instanceof ExtensionTimeoutError ? "setup_timeout" : "setup_failed";
      this.recordFailure({
        source: params.source,
        ...(params.packageOrigin === undefined ? {} : { packageOrigin: params.packageOrigin }),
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
      evictionPlan: {
        roots: [...this.roots],
        modules: [...this.modules],
        failedPaths: [...this.failedPaths],
      },
    };
  }
}

async function prepareUserExtensions(
  allowedCandidates: readonly ResolvedExtensionCandidate[],
  acc: LoadAccumulator,
): Promise<readonly PreparedUserExtension[]> {
  // Single first-wins duplicate-id rule across allowed, valid User Extensions:
  // the first valid extension with a given id owns that id for both `replaces` inspection
  // (ADR 0011 §2.2) and `setup()` execution (ADR 0011 §6.2).
  const claimedUserIds = new Set<string>();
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
    manifestReplaces = candidate.packageEntry?.replaces ?? manifestReplaces;

    // Collect static relative imports (bounded recursive graph) so relative helpers of
    // single-file extensions (including `../shared/*` and nested `./a -> ./b.mjs`) are tracked
    // for eviction and syntax-error recovery without touching unrelated or host modules.
    const moduleGraph = await collectCandidateModuleGraph(candidate);

    let mod: Record<string, unknown>;
    try {
      mod = await importExtensionModule(candidate.canonicalPath);
    } catch (error) {
      acc.recordUserFailure(
        candidate,
        "import_error",
        `Failed to import extension: ${errorMessage(error)}`,
      );
      for (const depPath of moduleGraph) {
        acc.failedPaths.add(depPath);
      }
      continue;
    }

    for (const depPath of moduleGraph) {
      acc.modules.add(depPath);
    }

    const validatedExport = validateDefaultExport(mod);
    if (!validatedExport.ok) {
      acc.recordUserFailure(candidate, "invalid_export", validatedExport.reason);
      continue;
    }

    const resolvedId =
      validatedExport.id !== undefined
        ? validatedExport.id
        : candidate.packageEntry !== undefined
          ? derivePackageExtensionId(candidate.packageEntry)
          : deriveDefaultExtensionId(candidate, packageName);
    const idCheck = validateExtensionId(resolvedId, "user-extension");
    if (!idCheck.ok) {
      acc.recordUserFailure(candidate, "invalid_id", idCheck.reason);
      continue;
    }

    if (claimedUserIds.has(resolvedId)) {
      const collisionMessage = `Duplicate extension id "${resolvedId}" already claimed by an earlier extension`;
      if (isExplicitCli(candidate)) {
        acc.recordUserFailure(candidate, "duplicate_extension_id", collisionMessage);
      } else {
        acc.skipped.push({
          source: candidate.source,
          ...originOf(candidate),
          path: candidate.entryPath,
          reason: collisionMessage,
          code: "duplicate_extension_id",
        });
      }
      continue;
    }

    claimedUserIds.add(resolvedId);
    // A Package replaces only what its Package Manifest declares (ADR 0030 §4.2).
    const combinedReplaces = [
      ...new Set([
        ...manifestReplaces,
        ...(candidate.packageEntry === undefined ? validatedExport.replaces : []),
      ]),
    ];
    prepared.push({
      id: resolvedId,
      candidate,
      replaces: combinedReplaces,
      setup: validatedExport.setup,
    });
  }

  return prepared;
}

function originOf(candidate: ResolvedExtensionCandidate) {
  return candidate.packageEntry === undefined
    ? {}
    : { packageOrigin: candidate.packageEntry.origin };
}

function builtinSetup(builtin: BuiltinExtensionDescriptor, initTimeoutMs: number) {
  return {
    id: builtin.id,
    source: "builtin" as const,
    replaceable: builtin.replaceable === true,
    fatalOnFailure: false,
    setup: builtin.setup,
    replaces: [],
    path: builtin.id,
    failurePrefix: `Built-in extension "${builtin.id}" setup failed`,
    initTimeoutMs,
  };
}

export async function loadExtensions(
  options: LoadExtensionsOptions,
): Promise<LoadExtensionsResult> {
  const {
    candidates,
    builtins = [],
    trustGate = createProjectExtensionTrustGate(UNTRUSTED_PROJECT),
    initTimeoutMs = DEFAULT_EXTENSION_INIT_TIMEOUT_MS,
    createTransaction,
  } = options;

  const acc = new LoadAccumulator(createTransaction);

  // 1. Evaluate ExtensionTrustGate before importing any User Extension module.
  const allowedCandidates: ResolvedExtensionCandidate[] = [];
  for (const candidate of candidates) {
    const decision = await trustGate.evaluate(candidate);
    if (!decision.allowed) {
      acc.skipped.push({
        source: candidate.source,
        ...originOf(candidate),
        path: candidate.entryPath,
        reason: decision.reason,
        code: decision.code,
      });
      continue;
    }
    allowedCandidates.push(candidate);
    if (isDirectoryCandidate(candidate)) {
      acc.roots.add(candidate.rootDir);
    }
    acc.modules.add(candidate.canonicalPath);
  }

  // Register Bun virtual module plugin before importing any User Extension.
  if (allowedCandidates.length > 0) {
    registerExtensionHostPlugin();
  }

  // 2. Import allowed User Extensions, validate exports & ids, enforce first-wins id uniqueness,
  // and collect `replaces` metadata before invoking Built-in Extension factories (ADR 0011 §2.2).
  const preparedUserExtensions = await prepareUserExtensions(allowedCandidates, acc);
  const requestedReplacements = new Set<string>();
  // Targets that only Packages ask to replace, which come back if none of their entries loads.
  const packageReplacements = new Set<string>();
  const userReplacements = new Set<string>();
  for (const userExt of preparedUserExtensions) {
    for (const target of userExt.replaces) {
      requestedReplacements.add(target);
      (userExt.candidate.source === "package" ? packageReplacements : userReplacements).add(target);
    }
  }

  // 3. Invoke Built-in Extensions FIRST in declared order (ADR 0011 §2.4), skipping any
  // `replaceable: true` built-in targeted by `replaces` (ADR 0011 §2.2).
  const claimedBuiltinIds = new Set<string>();
  for (const builtin of builtins) {
    const idCheck = validateExtensionId(builtin.id, "builtin");
    if (!idCheck.ok) {
      acc.recordFailure({
        source: "builtin",
        code: "invalid_id",
        path: builtin.id,
        message: idCheck.reason,
        fatal: false,
      });
      continue;
    }

    if (claimedBuiltinIds.has(builtin.id)) {
      acc.skipped.push({
        source: "builtin",
        path: builtin.id,
        reason: `Duplicate built-in extension id "${builtin.id}"`,
        code: "duplicate_extension_id",
      });
      continue;
    }
    claimedBuiltinIds.add(builtin.id);

    if (builtin.replaceable === true && requestedReplacements.has(builtin.id)) {
      acc.replacedBuiltins.push(builtin.id);
      continue;
    }

    await acc.executeTransactionalSetup(builtinSetup(builtin, initTimeoutMs));
  }

  // 4. Invoke allowed User Extensions SECOND in deterministic load order (user -> repo -> cli).
  for (const userExt of preparedUserExtensions) {
    const { candidate } = userExt;
    await acc.executeTransactionalSetup({
      id: userExt.id,
      source: candidate.source,
      ...originOf(candidate),
      fatalOnFailure: isExplicitCli(candidate),
      setup: userExt.setup,
      replaces: userExt.replaces,
      path: candidate.entryPath,
      entryPath: candidate.entryPath,
      canonicalPath: candidate.canonicalPath,
      rootDir: candidate.rootDir,
      ...originOf(candidate),
      failurePrefix: `Extension "${userExt.id}" setup failed`,
      initTimeoutMs,
    });
  }

  for (const builtin of builtins) {
    if (!acc.replacedBuiltins.includes(builtin.id)) continue;
    if (userReplacements.has(builtin.id) || !packageReplacements.has(builtin.id)) continue;
    const replaced = acc.loaded.some(
      (ext) => ext.source === "package" && ext.replaces.includes(builtin.id),
    );
    if (replaced) continue;
    acc.restoreBuiltin(builtin.id);
    await acc.executeTransactionalSetup(builtinSetup(builtin, initTimeoutMs));
  }

  return acc.toResult();
}
