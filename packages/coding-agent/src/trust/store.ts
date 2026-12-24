import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import { canonicalPathKey } from "../extensions/path-key.ts";
import { type JsoncNode, parseJsonc } from "../jsonc.ts";
import { type SettingsLockOptions, withSettingsLock } from "../settings/lock.ts";
import { existingRealFile, unlessMissing } from "../settings/real-file.ts";
import { type ReplaceFileOptions, replaceFile } from "../settings/replace-file.ts";
import { SettingsStorageError } from "../settings/storage.ts";

// The Trust Store of ADR 0020 §3: the person's saved Project Trust decisions, one for each
// Repository Root, in `<CODING_AGENT_HOME>/trust.json`.

export const TRUST_STORE_FILE_NAME = "trust.json";
const VERSION = 1;
const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;

export type SavedTrustDecision = "trusted" | "untrusted";

export interface SavedTrust {
  readonly decision: SavedTrustDecision;
  // An ISO 8601 time, as `Date.prototype.toISOString` writes it.
  readonly decidedAt: string;
}

export type TrustStoreRead =
  // A missing file reads as loaded with no roots.
  | { readonly kind: "loaded"; readonly roots: ReadonlyMap<string, SavedTrust> }
  // A damaged, unreadable or newer file. `problem` names the file and never shows its text.
  | { readonly kind: "unusable"; readonly problem: string };

export type TrustStoreSave =
  | { readonly ok: true; readonly saved: SavedTrust }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string };

export interface TrustStore {
  readonly path: string;
  read(): Promise<TrustStoreRead>;
  save(repoRoot: string, decision: SavedTrustDecision): Promise<TrustStoreSave>;
}

export interface DiskTrustStoreOptions {
  readonly home: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => Date;
  readonly lock?: SettingsLockOptions;
  readonly replace?: ReplaceFileOptions;
}

// The key of a Repository Root: its resolved path through `canonicalPathKey`, so it is lower case
// on Windows. Only an exact key matches, so a decision for a folder never covers a folder inside it.
export function trustKeyOf(repoRoot: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === "win32" ? win32 : posix;
  // A Git Bash path such as /d/work becomes D:\work before it is resolved.
  const resolved = pathImpl.resolve(normalizeWindowsShellPath(repoRoot, platform));
  return canonicalPathKey(resolved, platform);
}

// The key of an entry read from the file. An absolute path in another spelling, such as
// "d:/work/acme-shop" on Windows, reads as `trustKeyOf` writes it. Any other key stays as it is and
// matches no Repository Root, because resolving it would depend on the working folder.
function storedKeyOf(key: string, platform: NodeJS.Platform): string {
  const pathImpl = platform === "win32" ? win32 : posix;
  return pathImpl.isAbsolute(normalizeWindowsShellPath(key, platform))
    ? trustKeyOf(key, platform)
    : key;
}

type Parsed =
  | { readonly ok: true; readonly roots: ReadonlyMap<string, SavedTrust> }
  | { readonly ok: false; readonly reason: string };

function objectFields(node: JsoncNode | undefined): Map<string, JsoncNode> | undefined {
  if (node?.type !== "object") return undefined;
  return new Map(node.properties.map(({ key, value }) => [key, value]));
}

function isIsoTime(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function parseEntry(node: JsoncNode): SavedTrust | undefined {
  const fields = objectFields(node);
  if (fields?.size !== 2) return undefined;
  const decision = fields.get("decision");
  const decidedAt = fields.get("decidedAt");
  if (decision?.type !== "string" || decidedAt?.type !== "string") return undefined;
  if (decision.value !== "trusted" && decision.value !== "untrusted") return undefined;
  if (!isIsoTime(decidedAt.value)) return undefined;
  return { decision: decision.value, decidedAt: decidedAt.value };
}

// The reasons are value-free: they say what is wrong and never quote the file.
function parseTrustStore(text: string, platform: NodeJS.Platform): Parsed {
  const parsed = parseJsonc(text, { strict: true });
  if (!parsed.ok) {
    const reason =
      parsed.error.code === "duplicate_key" ? "has a duplicate key" : "is not valid JSON";
    return { ok: false, reason };
  }
  const root = objectFields(parsed.root);
  const version = root?.get("version");
  if (
    version?.type === "number" &&
    Number.isSafeInteger(version.value) &&
    version.value > VERSION
  ) {
    return { ok: false, reason: "was written by a newer Coding Agent" };
  }
  const entries = objectFields(root?.get("roots"));
  if (root?.size !== 2 || version?.type !== "number" || version.value !== VERSION || !entries) {
    return { ok: false, reason: "has an invalid Trust Store schema" };
  }
  const roots = new Map<string, SavedTrust>();
  for (const [key, node] of entries) {
    const entry = parseEntry(node);
    if (entry === undefined) return { ok: false, reason: "has an invalid Trust Store entry" };
    // Two spellings of one root can hold opposite decisions, so neither one wins.
    const rootKey = storedKeyOf(key, platform);
    if (roots.has(rootKey)) return { ok: false, reason: "has a duplicate key" };
    roots.set(rootKey, entry);
  }
  return { ok: true, roots };
}

// Refuses a byte that is not UTF-8. Reading it as U+FFFD would let a save write over the real bytes.
const utf8 = new TextDecoder("utf-8", { fatal: true });

type FileText =
  | { readonly ok: true; readonly text: string | undefined }
  | { readonly ok: false; readonly reason: string };

async function readText(path: string): Promise<FileText> {
  let bytes: Uint8Array | undefined;
  try {
    const file = await existingRealFile(path);
    bytes = file === undefined ? undefined : await unlessMissing(readFile(file));
  } catch (error) {
    const reason = error instanceof SettingsStorageError ? error.fault : "cannot be read";
    return { ok: false, reason };
  }
  if (bytes === undefined) return { ok: true, text: undefined };
  try {
    return { ok: true, text: utf8.decode(bytes) };
  } catch {
    return { ok: false, reason: "is not valid UTF-8" };
  }
}

function serialize(roots: ReadonlyMap<string, SavedTrust>): string {
  const entries = Object.fromEntries(
    [...roots].map(([key, { decision, decidedAt }]) => [key, { decision, decidedAt }]),
  );
  return `${JSON.stringify({ version: VERSION, roots: entries }, null, 2)}\n`;
}

export class DiskTrustStore implements TrustStore {
  readonly path: string;
  readonly #home: string;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => Date;
  readonly #lock: SettingsLockOptions;
  readonly #replace: ReplaceFileOptions;

  constructor(options: DiskTrustStoreOptions) {
    this.#home = options.home;
    this.path = join(options.home, TRUST_STORE_FILE_NAME);
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => new Date());
    this.#lock = options.lock ?? {};
    this.#replace = { platform: this.#platform, ...options.replace };
  }

  async read(): Promise<TrustStoreRead> {
    const found = await readText(this.path);
    if (!found.ok) return this.#unusable(found.reason);
    if (found.text === undefined) return { kind: "loaded", roots: new Map() };
    const parsed = parseTrustStore(found.text, this.#platform);
    return parsed.ok ? { kind: "loaded", roots: parsed.roots } : this.#unusable(parsed.reason);
  }

  // Reads the file again under the lock, so a decision that another process saved meanwhile stays.
  // A file that cannot be used is never overwritten.
  async save(repoRoot: string, decision: SavedTrustDecision): Promise<TrustStoreSave> {
    const saved: SavedTrust = { decision, decidedAt: this.#now().toISOString() };
    try {
      await mkdir(this.#home, { recursive: true, mode: FOLDER_MODE });
      // The real path, so the lock, the temporary file and the rename land beside a link's target.
      const target =
        (await existingRealFile(this.path)) ??
        join(await realpath(this.#home), TRUST_STORE_FILE_NAME);
      const refusal = await withSettingsLock(
        target,
        async (): Promise<string | undefined> => {
          const found = await readText(target);
          if (!found.ok) return found.reason;
          let roots = new Map<string, SavedTrust>();
          if (found.text !== undefined) {
            const parsed = parseTrustStore(found.text, this.#platform);
            if (!parsed.ok) return parsed.reason;
            roots = new Map(parsed.roots);
          }
          roots.set(trustKeyOf(repoRoot, this.#platform), saved);
          await replaceFile(target, serialize(roots), FILE_MODE, this.#replace);
          return undefined;
        },
        { platform: this.#platform, ...this.#lock },
      );
      if (refusal !== undefined) return this.#writeFailed(refusal);
    } catch (error) {
      const reason = error instanceof SettingsStorageError ? error.fault : "cannot be written";
      return this.#writeFailed(reason);
    }
    return { ok: true, saved };
  }

  #unusable(reason: string): TrustStoreRead {
    return {
      kind: "unusable",
      problem:
        `Ignored ${this.path}: it ${reason}. No saved Project Trust decision is used, and the ` +
        "file is left unchanged.",
    };
  }

  #writeFailed(reason: string): TrustStoreSave {
    return {
      ok: false,
      code: "write_failed",
      message: `Could not save the Project Trust decision to ${this.path}: it ${reason}.`,
    };
  }
}

// A Trust Store held in memory, for tests and for code that must not touch the disk.
export class InMemoryTrustStore implements TrustStore {
  readonly path: string;
  readonly #roots = new Map<string, SavedTrust>();
  readonly #platform: NodeJS.Platform;
  readonly #now: () => Date;
  #problem: string | undefined;
  #writeFailure: string | undefined;

  constructor(
    options: {
      readonly path?: string;
      readonly platform?: NodeJS.Platform;
      readonly now?: () => Date;
    } = {},
  ) {
    this.path = options.path ?? TRUST_STORE_FILE_NAME;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => new Date());
  }

  set(repoRoot: string, saved: SavedTrust): void {
    this.#roots.set(trustKeyOf(repoRoot, this.#platform), saved);
  }

  // Makes every read report `problem` and every save fail, as a damaged file does.
  damage(problem: string | undefined): void {
    this.#problem = problem;
  }

  failWrites(message: string | undefined): void {
    this.#writeFailure = message;
  }

  async read(): Promise<TrustStoreRead> {
    if (this.#problem !== undefined) return { kind: "unusable", problem: this.#problem };
    return { kind: "loaded", roots: new Map(this.#roots) };
  }

  async save(repoRoot: string, decision: SavedTrustDecision): Promise<TrustStoreSave> {
    const failure = this.#writeFailure ?? this.#problem;
    if (failure !== undefined) return { ok: false, code: "write_failed", message: failure };
    const saved: SavedTrust = { decision, decidedAt: this.#now().toISOString() };
    this.#roots.set(trustKeyOf(repoRoot, this.#platform), saved);
    return { ok: true, saved };
  }
}
