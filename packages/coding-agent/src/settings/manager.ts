import { errnoOf } from "@coding-agent/tools";
import { PACKAGES_SETTING, type PackageEntry, type PackageSettings } from "../packages/settings.ts";
import { type EffectiveSettings, effectiveSettingsOf, SETTINGS_CATALOG } from "./catalog.ts";
import type {
  SettingKeyDescriptor,
  SettingScope,
  SettingsSectionDescriptor,
} from "./descriptors.ts";
import { DiskSettingsStorage } from "./disk-storage.ts";
import type { SettingsError } from "./errors.ts";
import {
  applyPatch,
  cloneSettings,
  DELETE,
  freezeSettings,
  isPlainObject,
  keySegments,
  mergeSettings,
  readPath,
  type SettingsObject,
} from "./objects.ts";
import {
  globalOnlyProblems,
  resolveSetting,
  type SettingResolution,
  type SettingsFileNames,
} from "./resolve.ts";
import {
  envSnapshotValueOf,
  type SettingEntry,
  type SettingsSnapshot,
  snapshotValueOf,
} from "./snapshot.ts";
import {
  InMemorySettingsStorage,
  type RepoSettingsFile,
  type SettingsRead,
  type SettingsStorage,
  SettingsStorageError,
} from "./storage.ts";
import {
  createProjectSettingsTrustGate,
  type SettingsTrustDecision,
  type SettingsTrustGate,
} from "./trust.ts";

export interface SettingsManagerOptions {
  // The sections whose keys the manager knows. Coding Agent passes none and gets the static
  // catalog of Stage 4 settings. Tests pass their own.
  readonly sections?: readonly SettingsSectionDescriptor[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly trustGate?: SettingsTrustGate;
}

export interface DiskSettingsManagerOptions extends SettingsManagerOptions {
  readonly home: string;
  readonly repoRoot: string;
}

export interface ReadOnlySettingsManagerOptions extends Omit<SettingsManagerOptions, "trustGate"> {
  readonly home: string;
}

export interface InMemorySettingsOptions extends SettingsManagerOptions {
  readonly global?: Readonly<SettingsObject>;
  readonly repo?: Readonly<SettingsObject>;
}

export type SettingsWriteErrorCode =
  | "read_only"
  | "unknown_key"
  | "invalid_value"
  | "global_only"
  | "repo_untrusted"
  | "repo_unavailable";

export class SettingsWriteError extends Error {
  constructor(
    readonly code: SettingsWriteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SettingsWriteError";
  }
}

// Hears the typed Effective Settings after each accepted change and each reload (ADR 0016 §5.1).
export type SettingsListener = (effective: EffectiveSettings) => void;

export interface SettingsWriteOutcome {
  readonly persisted: boolean;
}

export const GLOBAL_SETTINGS_LABEL = "settings.json";
export const REPO_SETTINGS_LABEL = ".coding-agent/settings.json";

interface GateFailure {
  readonly allowed: false;
  readonly code: "gate_failed";
  readonly reason: string;
}

type RepoState =
  | { readonly kind: "none" }
  | { readonly kind: "same_as_global" }
  | { readonly kind: "untrusted"; readonly reason: string }
  | { readonly kind: "trusted" };

type Parsed =
  | { readonly ok: true; readonly value: SettingsObject }
  | { readonly ok: false; readonly fault: string };

type LoadMode = "startup" | "reload";

type SettingsAccess = "read_write" | "read_only";

interface DirtyMark {
  readonly value: unknown;
  readonly sequence: number;
}

class UnparsableFile extends Error {
  constructor(readonly fault: string) {
    super(fault);
  }
}

const serialize = (value: Readonly<SettingsObject>): string =>
  `${JSON.stringify(value, null, 2)}\n`;

function parseSettingsText(text: string): Parsed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    // JSON.parse's message quotes the text near the error, which can be a secret.
    return { ok: false, fault: "is not valid JSON" };
  }
  return isPlainObject(parsed)
    ? { ok: true, value: parsed as SettingsObject }
    : { ok: false, fault: "is not a JSON object" };
}

function loadProblem(
  scope: SettingScope,
  mode: LoadMode,
  fault: string,
  files: SettingsFileNames,
): SettingsError {
  const { label, path } = files[scope];
  const message =
    mode === "reload"
      ? `Could not reload ${label}: it ${fault}. Keeping its last loaded values.`
      : scope === "global"
        ? `Ignored ${label}: it ${fault}. Using the default values.`
        : `Ignored ${label}: it ${fault}.`;
  return { kind: "file", scope, message, refusal: `invalid configuration: ${path} ${fault}` };
}

function faultOf(error: unknown, verb: "read" | "written"): string {
  if (error instanceof SettingsStorageError) return error.fault;
  const code = errnoOf(error);
  return code === undefined ? `cannot be ${verb}` : `cannot be ${verb} (${code})`;
}

export class SettingsManager {
  readonly #storage: SettingsStorage;
  readonly #sections: readonly SettingsSectionDescriptor[];
  readonly #keys: ReadonlyMap<string, SettingKeyDescriptor>;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #trustGate: SettingsTrustGate;
  readonly #readOnly: boolean;
  readonly #files: SettingsFileNames;
  readonly #tiers: { global: SettingsObject; repo: SettingsObject | undefined } = {
    global: {},
    repo: undefined,
  };
  // Each tier without the changes that are not in its file yet. A failed write goes back to it.
  readonly #saved: Record<SettingScope, SettingsObject> = { global: {}, repo: {} };
  #repoState: RepoState = { kind: "none" };
  #repoExists = false;
  readonly #loadErrors: Partial<Record<SettingScope, string>> = {};
  readonly #dirty: Record<SettingScope, Map<string, DirtyMark>> = {
    global: new Map(),
    repo: new Map(),
  };
  #sequence = 0;
  #resolutions = new Map<string, SettingResolution>();
  // Kept with the resolutions, because a reload changes one tier before the other.
  #sourceRaws = new Map<string, unknown>();
  // The problems of each key at the last resolution, kept after `drainErrors()` for the headless
  // check.
  #problems = new Map<string, readonly SettingsError[]>();
  #effective: Readonly<SettingsObject> = freezeSettings({});
  #typed:
    | { readonly from: Readonly<SettingsObject>; readonly settings: EffectiveSettings }
    | undefined;
  readonly #subscriptions = new Set<{ readonly listener: SettingsListener }>();
  #errors: SettingsError[] = [];
  #writeQueue: Promise<void> = Promise.resolve();
  // A queued write that has not started yet also persists the changes made after it was queued.
  readonly #queuedWrites: Partial<Record<SettingScope, Promise<SettingsWriteOutcome>>> = {};

  private constructor(
    storage: SettingsStorage,
    options: SettingsManagerOptions,
    access: SettingsAccess,
  ) {
    this.#storage = storage;
    this.#readOnly = access === "read_only";
    this.#sections = options.sections ?? SETTINGS_CATALOG;
    this.#keys = new Map(
      this.#sections.flatMap((section) => section.keys.map((key) => [key.key, key] as const)),
    );
    this.#env = options.env ?? process.env;
    // Without a gate, as in headless runs, the Repository Settings File never loads.
    this.#trustGate =
      options.trustGate ?? createProjectSettingsTrustGate({ isTrusted: () => false });
    this.#files = {
      global: { label: GLOBAL_SETTINGS_LABEL, path: storage.globalPath },
      repo: { label: REPO_SETTINGS_LABEL, path: storage.repo?.path ?? REPO_SETTINGS_LABEL },
    };
  }

  static async create(options: DiskSettingsManagerOptions): Promise<SettingsManager> {
    const storage = new DiskSettingsStorage({ home: options.home, repoRoot: options.repoRoot });
    return await SettingsManager.fromStorage(storage, options);
  }

  static async createReadOnly(options: ReadOnlySettingsManagerOptions): Promise<SettingsManager> {
    const storage = new DiskSettingsStorage({ home: options.home });
    const manager = new SettingsManager(storage, options, "read_only");
    await manager.#readAll("startup", 0);
    return manager;
  }

  static async inMemory(options: InMemorySettingsOptions): Promise<SettingsManager> {
    const storage = new InMemorySettingsStorage({
      ...(options.global === undefined ? {} : { global: serialize(options.global) }),
      ...(options.repo === undefined ? {} : { repo: serialize(options.repo) }),
    });
    return await SettingsManager.fromStorage(storage, options);
  }

  static async fromStorage(
    storage: SettingsStorage,
    options: SettingsManagerOptions,
  ): Promise<SettingsManager> {
    const manager = new SettingsManager(storage, options, "read_write");
    await manager.#readAll("startup", 0);
    return manager;
  }

  get(key: string): unknown {
    return this.inspect(key).value;
  }

  inspect(key: string): SettingResolution {
    const resolution = this.#resolutions.get(key);
    if (resolution === undefined) throw new Error(`${key} is not a known setting`);
    return resolution;
  }

  getEffective(): Readonly<SettingsObject> {
    return this.#effective;
  }

  // Effective Settings with a type for each key of the static catalog. A key that the manager does
  // not know reads as its default.
  getSettings(): EffectiveSettings {
    if (this.#typed?.from !== this.#effective) {
      this.#typed = { from: this.#effective, settings: effectiveSettingsOf(this.#effective) };
    }
    return this.#typed.settings;
  }

  getPackages(): PackageSettings {
    const resolution = this.#resolutions.get(PACKAGES_SETTING.key);
    const listOf = (value: unknown) => (value ?? []) as readonly PackageEntry[];
    return { global: listOf(resolution?.globalValue), repository: listOf(resolution?.repoValue) };
  }

  getSnapshot(): SettingsSnapshot {
    const { global, repo } = this.#files;
    const globalError = this.#loadErrors.global;
    const repoError = this.#loadErrors.repo;
    const state = this.#repoState;
    return freezeSettings({
      globalFile: {
        path: global.path,
        ...(globalError === undefined ? {} : { loadError: `${global.label} ${globalError}` }),
      },
      repoFile: {
        path: repo.path,
        // A Repository Settings File that is the Global Settings File is no second tier, so the
        // snapshot shows it as missing (ADR 0016 §1.3).
        exists: this.#repoExists && state.kind !== "same_as_global",
        trusted: state.kind === "trusted",
        ...(state.kind === "untrusted" ? { trustReason: state.reason } : {}),
        ...(repoError === undefined ? {} : { loadError: `${repo.label} ${repoError}` }),
      },
      entries: this.#sections.flatMap((section) =>
        section.keys.flatMap((descriptor) => {
          const entry = this.#entryOf(section, descriptor);
          return entry === undefined ? [] : [entry];
        }),
      ),
    });
  }

  // The refusal that ends a headless run with exit code 2 (ADR 0016 §2.5), or undefined when
  // nothing is wrong. The checks go in order: the Global Settings File as a whole, then each key
  // that headless runs use, in catalog order, so the `compaction` keys and
  // CODING_AGENT_COMPACTION come before the `retry` keys. Other keys and unknown keys play no
  // part. Like every settings text, the refusal names no value.
  getHeadlessRefusal(): string | undefined {
    const fault = this.#loadErrors.global;
    if (fault !== undefined) return loadProblem("global", "startup", fault, this.#files).refusal;
    for (const descriptor of this.#keys.values()) {
      if (!descriptor.headlessRelevant) continue;
      for (const problem of this.#problems.get(descriptor.key) ?? []) {
        if (problem.scope !== "repo" && problem.refusal !== undefined) return problem.refusal;
      }
    }
    return undefined;
  }

  getGlobalRaw(): Readonly<SettingsObject> {
    return freezeSettings(cloneSettings(this.#tiers.global));
  }

  getRepoRaw(): Readonly<SettingsObject> {
    const repo = this.#loadErrors.repo === undefined ? this.#tiers.repo : undefined;
    return freezeSettings(cloneSettings(repo ?? {}));
  }

  // The value of the file that gives a key's effective value, as written, before its check. Like the
  // effective value, it stays while a reload still reads the files, and when it cannot read one.
  getSourceRaw(key: string): unknown {
    return this.#sourceRaws.get(key);
  }

  set(key: string, value: unknown, scope: SettingScope): Promise<SettingsWriteOutcome> {
    const descriptor = this.#writable(key, scope);
    const validation = descriptor.validate(value, scope);
    if (!validation.ok) throw new SettingsWriteError("invalid_value", `${key} ${validation.rule}`);
    if (value === null || value === undefined) {
      throw new SettingsWriteError("invalid_value", `${key} must not be null`);
    }
    if (validation.ignored !== undefined) {
      throw new SettingsWriteError("invalid_value", `${key} has entries that are not valid`);
    }
    return this.#change(scope, key, validation.value);
  }

  unset(key: string, scope: SettingScope): Promise<SettingsWriteOutcome> {
    this.#writable(key, scope);
    return this.#change(scope, key, DELETE);
  }

  // Atomically reads the latest raw value of `key` from disk under the storage lock, applies
  // `mutate`, persists the updated file without altering unrelated keys or untouched malformed
  // entries, and refreshes in-memory state.
  updateKeyRaw(
    key: string,
    scope: SettingScope,
    mutate: (current: unknown) => unknown,
  ): Promise<SettingsWriteOutcome> {
    this.#writable(key, scope);
    return this.#enqueue(async () => {
      const { label } = this.#files[scope];
      const notSaved = (message: string): SettingsWriteOutcome => {
        if (!this.#errors.some((error) => error.message === message)) {
          this.#errors.push({ kind: "write", scope, message });
        }
        return { persisted: false };
      };
      if (scope === "repo" && this.#repoState.kind !== "trusted") {
        return notSaved(
          `Changes to ${label} are not saved: the Repository Settings File is not trusted.`,
        );
      }
      const loadError = this.#loadErrors[scope];
      if (loadError !== undefined) {
        return notSaved(`Changes to ${label} are not saved while it ${loadError}.`);
      }
      const segments = keySegments(key);
      let updated: SettingsObject | undefined;
      try {
        await this.#storage.update(scope, (current) => {
          const parsed: Parsed =
            current === undefined ? { ok: true, value: {} } : parseSettingsText(current);
          if (!parsed.ok) throw new UnparsableFile(parsed.fault);
          const currentValue = readPath(parsed.value, segments);
          const nextValue = mutate(currentValue);
          applyPatch(parsed.value, segments, nextValue);
          updated = cloneSettings(parsed.value);
          return serialize(parsed.value);
        });
      } catch (error) {
        if (error instanceof SettingsWriteError) throw error;
        if (!(error instanceof UnparsableFile)) {
          return notSaved(`Could not save ${label}: it ${faultOf(error, "written")}.`);
        }
        this.#loadErrors[scope] = error.fault;
        return notSaved(`Changes to ${label} are not saved while it ${error.fault}.`);
      }
      if (updated !== undefined) {
        this.#saved[scope] = cloneSettings(updated);
        this.#tiers[scope] = cloneSettings(updated);
        if (scope === "repo") this.#repoExists = true;
        this.#resolve();
        this.#notify();
      }
      return { persisted: true };
    });
  }

  async reload(): Promise<void> {
    const start = this.#sequence;
    await this.#enqueue(() => this.#readAll("reload", start));
  }

  async flush(): Promise<void> {
    for (;;) {
      const queue = this.#writeQueue;
      await queue;
      if (queue === this.#writeQueue) return;
    }
  }

  subscribe(listener: SettingsListener): () => void {
    const subscription = { listener };
    this.#subscriptions.add(subscription);
    return () => {
      this.#subscriptions.delete(subscription);
    };
  }

  drainErrors(): readonly SettingsError[] {
    const errors = this.#errors;
    this.#errors = [];
    return errors;
  }

  #entryOf(
    section: SettingsSectionDescriptor,
    descriptor: SettingKeyDescriptor,
  ): SettingEntry | undefined {
    const { ui } = descriptor;
    const resolution = this.#resolutions.get(descriptor.key);
    if (ui === "hidden" || resolution === undefined) return undefined;
    const envValue = envSnapshotValueOf(descriptor, resolution.envValue);
    return {
      key: descriptor.key,
      label: ui.label,
      section: section.title,
      description: ui.description,
      kind: ui.kind,
      ...(ui.options === undefined ? {} : { options: [...ui.options] }),
      ...(ui.min === undefined ? {} : { min: ui.min }),
      ...(ui.max === undefined ? {} : { max: ui.max }),
      ...(ui.clearable === undefined ? {} : { clearable: ui.clearable }),
      globalOnly: descriptor.globalOnly,
      applies: descriptor.applies,
      effectiveValue: snapshotValueOf(descriptor, resolution.value),
      effectiveSource: resolution.source,
      ...(resolution.envVar === undefined ? {} : { envVar: resolution.envVar }),
      ...(envValue === undefined ? {} : { envValue }),
      globalValue: snapshotValueOf(descriptor, resolution.globalValue),
      repoValue: snapshotValueOf(descriptor, resolution.repoValue),
      defaultValue: snapshotValueOf(descriptor, resolution.defaultValue),
      ...(ui.showListValues === undefined ? {} : { showListValues: ui.showListValues }),
      ...(ui.readOnlyReason === undefined ? {} : { readOnlyReason: ui.readOnlyReason }),
    };
  }

  #writable(key: string, scope: SettingScope): SettingKeyDescriptor {
    if (this.#readOnly) {
      throw new SettingsWriteError("read_only", "the settings cannot be changed in this run");
    }
    const descriptor = this.#keys.get(key);
    if (descriptor === undefined) {
      throw new SettingsWriteError("unknown_key", `${key} is not a known setting`);
    }
    if (scope === "global") return descriptor;
    if (descriptor.globalOnly) {
      throw new SettingsWriteError(
        "global_only",
        `${key} can only be set in the Global Settings File`,
      );
    }
    switch (this.#repoState.kind) {
      case "trusted":
        return descriptor;
      case "untrusted":
        throw new SettingsWriteError(
          "repo_untrusted",
          "the Repository Settings File is not trusted",
        );
      case "same_as_global":
        throw new SettingsWriteError(
          "repo_unavailable",
          "the Repository Settings File is the Global Settings File",
        );
      case "none":
        throw new SettingsWriteError("repo_unavailable", "there is no Repository Settings File");
    }
  }

  #change(scope: SettingScope, key: string, value: unknown): Promise<SettingsWriteOutcome> {
    const tier = this.#tiers[scope] ?? {};
    this.#tiers[scope] = tier;
    applyPatch(tier, keySegments(key), cloneSettings(value));
    this.#sequence += 1;
    this.#dirty[scope].set(key, { value: cloneSettings(value), sequence: this.#sequence });
    this.#resolve();
    this.#notify();
    return this.#write(scope);
  }

  #notify(): void {
    const settings = this.getSettings();
    for (const { listener } of this.#subscriptions) {
      try {
        listener(settings);
      } catch {}
    }
  }

  #write(scope: SettingScope): Promise<SettingsWriteOutcome> {
    const queued = this.#queuedWrites[scope];
    if (queued !== undefined) return queued;
    const write = this.#enqueue(async () => {
      delete this.#queuedWrites[scope];
      return await this.#persist(scope);
    });
    this.#queuedWrites[scope] = write;
    return write;
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(task);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #persist(scope: SettingScope): Promise<SettingsWriteOutcome> {
    const { label } = this.#files[scope];
    const notSaved = (message: string): SettingsWriteOutcome => {
      // Each change retries the write, so a file that stays broken would repeat its warning.
      if (!this.#errors.some((error) => error.message === message)) {
        this.#errors.push({ kind: "write", scope, message });
      }
      return { persisted: false };
    };
    if (scope === "repo" && this.#repoState.kind !== "trusted") {
      // A reload withdrew trust after the change was accepted.
      return notSaved(
        `Changes to ${label} are not saved: the Repository Settings File is not trusted.`,
      );
    }
    const marks = this.#dirty[scope];
    if (marks.size === 0) return { persisted: true };
    const loadError = this.#loadErrors[scope];
    if (loadError !== undefined) {
      return notSaved(`Changes to ${label} are not saved while it ${loadError}.`);
    }
    const attempted = this.#sequence;
    let written: ReadonlyMap<string, DirtyMark> = new Map();
    try {
      await this.#storage.update(scope, (current) => {
        const parsed: Parsed =
          current === undefined ? { ok: true, value: {} } : parseSettingsText(current);
        if (!parsed.ok) throw new UnparsableFile(parsed.fault);
        written = new Map(marks);
        for (const [key, mark] of written) applyPatch(parsed.value, keySegments(key), mark.value);
        return serialize(parsed.value);
      });
      for (const [key, mark] of written) {
        applyPatch(this.#saved[scope], keySegments(key), cloneSettings(mark.value));
        if (marks.get(key) === mark) marks.delete(key);
      }
      if (scope === "repo") this.#repoExists = true;
      return { persisted: true };
    } catch (error) {
      if (!(error instanceof UnparsableFile)) {
        this.#undo(scope, attempted);
        return notSaved(`Could not save ${label}: it ${faultOf(error, "written")}.`);
      }
      this.#loadErrors[scope] = error.fault;
      return notSaved(`Changes to ${label} are not saved while it ${error.fault}.`);
    }
  }

  // A change made after `upTo` stays, because a later write of its own is queued.
  #undo(scope: SettingScope, upTo: number): void {
    this.#restart(scope, this.#saved[scope], upTo);
    this.#resolve();
    this.#notify();
  }

  #restart(scope: SettingScope, saved: SettingsObject, upTo: number): void {
    const marks = this.#dirty[scope];
    const tier = cloneSettings(saved);
    for (const [key, mark] of marks) {
      if (mark.sequence > upTo) applyPatch(tier, keySegments(key), cloneSettings(mark.value));
      else marks.delete(key);
    }
    this.#saved[scope] = saved;
    this.#tiers[scope] = tier;
  }

  #resolve(): SettingsError[] {
    const tiers = { env: this.#env, ...this.#tiers };
    const problems =
      tiers.repo === undefined
        ? []
        : globalOnlyProblems(this.#keys.values(), tiers.repo, this.#files);
    const valid = { default: {}, global: {}, repo: {}, env: {} } satisfies Record<
      string,
      SettingsObject
    >;
    const resolutions: SettingResolution[] = [];
    const sourceRaws = new Map<string, unknown>();
    const keyProblems = new Map<string, readonly SettingsError[]>();
    for (const descriptor of this.#keys.values()) {
      const resolved = resolveSetting(descriptor, tiers, this.#files);
      const { resolution } = resolved;
      resolutions.push(resolution);
      keyProblems.set(descriptor.key, resolved.problems);
      if (descriptor.headlessRelevant || !this.#readOnly) problems.push(...resolved.problems);
      const segments = keySegments(descriptor.key);
      const { source } = resolution;
      if (source === "global" || source === "repo") {
        const raw = readPath(tiers[source] ?? {}, segments);
        sourceRaws.set(descriptor.key, structuredClone(raw));
      }
      const place = (tree: SettingsObject, value: unknown) => {
        if (value !== undefined) applyPatch(tree, segments, cloneSettings(value));
      };
      if (descriptor.combine !== undefined) {
        // The resolution keeps the written tiers for inspection. The tree gets the composed value.
        place(valid[resolution.source], resolution.value);
        continue;
      }
      place(valid.default, resolution.defaultValue);
      place(valid.global, resolution.globalValue);
      place(valid.repo, resolution.repoValue);
      place(valid.env, resolution.envValue);
    }
    const effective = freezeSettings(
      [valid.global, valid.repo, valid.env].reduce(mergeSettings, valid.default),
    );
    this.#effective = effective;
    this.#problems = keyProblems;
    this.#sourceRaws = sourceRaws;
    this.#resolutions = new Map(
      resolutions.map((resolution) => [
        resolution.key,
        { ...resolution, value: readPath(effective, keySegments(resolution.key)) },
      ]),
    );
    return problems;
  }

  async #readAll(mode: LoadMode, start: number): Promise<void> {
    await this.#loadScope("global", mode, start);
    await this.#loadRepo(mode, start);
    this.#errors.push(...this.#resolve());
    this.#notify();
  }

  async #loadScope(scope: SettingScope, mode: LoadMode, start: number): Promise<void> {
    const read = await this.#readFile(scope);
    if (!read.ok) {
      this.#loadErrors[scope] = read.fault;
      if (mode === "startup" || this.#tiers[scope] === undefined) this.#tiers[scope] = {};
      this.#errors.push(loadProblem(scope, mode, read.fault, this.#files));
      return;
    }
    delete this.#loadErrors[scope];
    this.#restart(scope, read.value, start);
  }

  async #loadRepo(mode: LoadMode, start: number): Promise<void> {
    // Both fields change together after every await, so a snapshot taken during a reload never
    // mixes the old trust state with a new `exists`.
    const { state, exists } = await this.#repoStateNow();
    this.#repoState = state;
    this.#repoExists = exists;
    if (this.#repoState.kind === "trusted") {
      await this.#loadScope("repo", mode, start);
      return;
    }
    this.#tiers.repo = undefined;
    this.#saved.repo = {};
    this.#dirty.repo.clear();
    delete this.#loadErrors.repo;
  }

  async #repoStateNow(): Promise<{ readonly state: RepoState; readonly exists: boolean }> {
    const repo = this.#storage.repo;
    if (repo === undefined) return { state: { kind: "none" }, exists: false };
    const status = await this.#storage.repoStatus();
    const { exists } = status;
    if (status.sameAsGlobal) return { state: { kind: "same_as_global" }, exists };
    const decision = await this.#evaluateTrust(repo);
    if (decision.allowed) return { state: { kind: "trusted" }, exists };
    if (status.exists) {
      this.#errors.push({
        kind: "untrusted",
        scope: "repo",
        message:
          decision.code === "untrusted_repo_settings"
            ? `Repository Settings File skipped (${repo.path}): this repository is not trusted (run /trust or pass --trust-project).`
            : `Repository Settings File skipped (${repo.path}): ${decision.reason}.`,
      });
    }
    return { state: { kind: "untrusted", reason: decision.reason }, exists };
  }

  async #evaluateTrust(repo: RepoSettingsFile): Promise<SettingsTrustDecision | GateFailure> {
    try {
      return await this.#trustGate.evaluate({ repoRoot: repo.root, settingsPath: repo.path });
    } catch {
      return { allowed: false, code: "gate_failed", reason: "the Settings Trust Gate failed" };
    }
  }

  async #readFile(scope: SettingScope): Promise<Parsed> {
    let read: SettingsRead;
    try {
      read = await this.#storage.read(scope);
    } catch (error) {
      return { ok: false, fault: faultOf(error, "read") };
    }
    if (read.kind === "missing") return { ok: true, value: {} };
    const parsed = parseSettingsText(read.text);
    return parsed.ok ? { ok: true, value: cloneSettings(parsed.value) } : parsed;
  }
}
