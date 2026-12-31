import type { ThinkingLevel } from "@coding-agent/ai";
import type { Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import type { ScopedModel } from "./model-settings.ts";
import {
  findModel,
  listAvailableModels,
  modelInventoryOf,
  type ProviderDirectorySnapshot,
} from "./provider-directory.ts";
import type { ModelId } from "./run-config.ts";
import { modelUnavailable } from "./session-model-list.ts";

// The Scoped Models of the Effective Settings against one Provider Directory snapshot (ADR 0009
// §9.5). Every entry stays, in file order, so one that cannot be used now can be used again after
// an Extension Reload or a sign-in. An entry that named a model keeps naming that model, even while
// its Model Provider is gone. Nothing here reads a file or the environment.

export interface ScopedSkipReason {
  readonly code: "unknown" | "ambiguous" | "missing" | "blocked" | "duplicate";
  readonly message: string;
}

// A model to look up among the entries. A Virtual Model has no other metadata.
export type ScopedModelId = ModelId & { readonly name?: string };

const UNKNOWN: ScopedSkipReason = { code: "unknown", message: "not a known model" };

export type ScopedEntry = {
  // The entry's own text, redacted.
  readonly reference: string;
  // 1-based, in the Settings File's array.
  readonly position: number;
  readonly thinkingLevel?: ThinkingLevel;
} & (
  | { readonly cycles: true; readonly model: ModelId }
  | { readonly cycles: false; readonly model?: ModelId; readonly reason: ScopedSkipReason }
);

export interface ScopedModelsSource {
  readonly scopedModels: readonly ScopedModel[];
  // The position of each of them in the Settings File, where an ignored entry counts too.
  readonly positions: readonly number[];
  readonly snapshot: ProviderDirectorySnapshot;
}

export interface ScopedModels {
  // The entries as they resolve now.
  entries(): readonly ScopedEntry[];
  // The level of the first entry that names the model, if it has one. A Session can keep a model
  // whose Model Provider is gone, so an entry can name that model here and still not cycle.
  thinkingLevelOf(model: ScopedModelId): ThinkingLevel | undefined;
  // From here until `endReload`, an entry keeps the model it names now, and what it resolves to
  // meanwhile is not kept, because the Model Providers of the Extensions come and go. What it
  // resolves to at `endReload` is kept.
  beginReload(): void;
  endReload(): void;
}

export function createScopedModels(read: () => ScopedModelsSource, redact: Redact): ScopedModels {
  // The model that each entry's text named last, for the texts of the current entries only.
  let named: ReadonlyMap<string, ModelId> = new Map();
  let reloading = false;
  // Every use of the entries goes through here, so whichever comes first settles what they name.
  function resolve(kept?: ScopedModelId): readonly ScopedEntry[] {
    const source = read();
    const resolved = resolveScopedModels(source, redact, named, kept);
    if (!reloading) {
      named = new Map(
        resolved.flatMap(({ model }, index) => {
          const text = source.scopedModels[index]?.model;
          return model === undefined || text === undefined ? [] : [[text, model] as const];
        }),
      );
    }
    return resolved;
  }
  return {
    entries: () => resolve(),
    thinkingLevelOf: (kept) =>
      resolve(kept).find(({ model }) => model?.provider === kept.provider && model.id === kept.id)
        ?.thinkingLevel,
    beginReload() {
      resolve();
      reloading = true;
    },
    endReload() {
      reloading = false;
      resolve();
    },
  };
}

function inventoryWith(
  known: ReturnType<typeof modelInventoryOf>,
  kept: ScopedModelId | undefined,
) {
  if (
    kept === undefined ||
    known.models.some(({ provider, id }) => provider === kept.provider && id === kept.id)
  ) {
    return known;
  }
  const { providers, models } = known;
  return {
    providers: providers.includes(kept.provider) ? providers : [...providers, kept.provider],
    models: [...models, { ...kept, name: kept.name ?? kept.id }],
  };
}

export function resolveScopedModels(
  { scopedModels, positions, snapshot }: ScopedModelsSource,
  redact: Redact,
  named: ReadonlyMap<string, ModelId> = new Map(),
  // A model that a text can name although it is not registered now.
  kept?: ScopedModelId,
): readonly ScopedEntry[] {
  if (scopedModels.length === 0) return [];
  const inventory = inventoryWith(modelInventoryOf(snapshot), kept);
  const available = new Set(listAvailableModels(snapshot));
  const firstPositions = new Map<string, number>();
  return scopedModels.map(({ model: text, thinkingLevel }, index): ScopedEntry => {
    const position = positions[index] ?? index + 1;
    const entry = {
      reference: redact(text),
      position,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    };
    let model = named.get(text);
    if (model === undefined) {
      const found = resolveModelReference(inventory, text);
      if (!found.ok) {
        const reason: ScopedSkipReason =
          found.code === "ambiguous"
            ? { code: "ambiguous", message: "names more than one model" }
            : UNKNOWN;
        return { ...entry, cycles: false, reason };
      }
      model = { provider: found.model.provider, id: found.model.id };
    }
    const reference = `${model.provider}/${model.id}`;
    // The first entry of a model keeps its position and level, even while it cannot be used.
    const first = firstPositions.get(reference);
    if (first !== undefined) {
      const reason: ScopedSkipReason = { code: "duplicate", message: `repeats entry ${first}` };
      return { ...entry, cycles: false, model, reason };
    }
    firstPositions.set(reference, position);
    const known = findModel(snapshot, model.provider, model.id);
    if (known === undefined) return { ...entry, cycles: false, model, reason: UNKNOWN };
    if (available.has(known)) return { ...entry, cycles: true, model };
    const providerId = model.provider;
    const provider = snapshot.providers.find(({ id }) => id === providerId);
    const blocked = provider?.configuration.usable === false;
    const message = modelUnavailable(reference, blocked, provider?.credentialLabel ?? "");
    const reason: ScopedSkipReason = {
      code: blocked ? "blocked" : "missing",
      message: redact(message),
    };
    return { ...entry, cycles: false, model, reason };
  });
}

export type CycleDirection = "next" | "previous";

export type NextScopedModel =
  | { readonly ok: true; readonly model: ModelId }
  | { readonly ok: false; readonly code: "no_scoped_models" | "no_other_scoped_model" };

const cycleSet = (entries: readonly ScopedEntry[]): readonly ModelId[] =>
  entries.flatMap((entry) => (entry.cycles ? [entry.model] : []));

const positionIn = (models: readonly ModelId[], current: ModelId | undefined): number =>
  models.findIndex(({ provider, id }) => provider === current?.provider && id === current.id);

// Where the Session's selection stands among the entries that the cycle moves through.
export interface ScopeSummary {
  // 1-based among the usable entries, or null while the selection is none of them.
  readonly position: number | null;
  readonly usable: number;
  readonly skipped: number;
}

export function scopeSummaryOf(
  entries: readonly ScopedEntry[],
  current: ModelId | undefined,
): ScopeSummary | undefined {
  if (entries.length === 0) return undefined;
  const models = cycleSet(entries);
  const at = positionIn(models, current);
  return {
    position: at < 0 ? null : at + 1,
    usable: models.length,
    skipped: entries.length - models.length,
  };
}

export function nextScopedModel(
  entries: readonly ScopedEntry[],
  current: ModelId | undefined,
  direction: CycleDirection,
): NextScopedModel {
  const models = cycleSet(entries);
  const at = positionIn(models, current);
  // From outside the set, `next` enters at the first model and `previous` at the last.
  const index = direction === "next" ? at + 1 : (at < 0 ? models.length : at) - 1;
  const model = models.at(index % models.length);
  if (model === undefined) return { ok: false, code: "no_scoped_models" };
  if (at >= 0 && models.length === 1) return { ok: false, code: "no_other_scoped_model" };
  return { ok: true, model };
}

// One notice for the problems of the file's entries and of their resolution. It names an entry by
// its position, never its text, which can be a credential pasted into the wrong key. A provider
// with no credential or a blocked configuration is explained elsewhere.
export function scopedModelsNotice(
  fileProblems: readonly string[],
  entries: readonly ScopedEntry[],
  // The Settings File that the entries come from.
  file: string,
): string | undefined {
  const skipped = entries.flatMap((entry) =>
    entry.cycles || entry.reason.code === "missing" || entry.reason.code === "blocked"
      ? []
      : [`entry ${entry.position} (${entry.reason.message})`],
  );
  if (skipped.length === 0) return fileProblems.length === 0 ? undefined : fileProblems.join(" ");
  const list = `${skipped.join(", ")} in ${file}.`;
  return fileProblems.length === 0
    ? `Scoped models: skipped ${list}`
    : `${fileProblems.join(" ")} Skipped ${list}`;
}
