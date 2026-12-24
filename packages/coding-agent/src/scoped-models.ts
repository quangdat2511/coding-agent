import type { ThinkingLevel } from "@coding-agent/ai";
import type { Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import type { ScopedModel } from "./model-settings.ts";
import {
  listAvailableModels,
  modelInventoryOf,
  type ProviderDirectorySnapshot,
} from "./provider-directory.ts";
import type { ModelId } from "./run-config.ts";
import { modelUnavailable } from "./session-model-list.ts";

// The Scoped Models of the Effective Settings against one Provider Directory snapshot (ADR 0009
// §9.5). Every entry stays, in file order, so one that cannot be used now can be used again after
// an Extension Reload or a sign-in. Nothing here reads a file or the environment.

interface SkipReason {
  readonly code: "unknown" | "ambiguous" | "missing" | "blocked" | "duplicate";
  readonly message: string;
}

export type ScopedEntry = {
  // The entry's own text, redacted.
  readonly reference: string;
  // 1-based, in the Settings File's array.
  readonly position: number;
  readonly thinkingLevel?: ThinkingLevel;
} & (
  | { readonly cycles: true; readonly model: ModelId }
  | { readonly cycles: false; readonly model?: ModelId; readonly reason: SkipReason }
);

export function resolveScopedModels(
  scopedModels: readonly ScopedModel[],
  // The position of each of them in the Settings File, where an ignored entry counts too.
  positions: readonly number[],
  snapshot: ProviderDirectorySnapshot,
  redact: Redact,
): readonly ScopedEntry[] {
  const inventory = modelInventoryOf(snapshot);
  const available = new Set(listAvailableModels(snapshot));
  const firstPositions = new Map<string, number>();
  return scopedModels.map(({ model: text, thinkingLevel }, index): ScopedEntry => {
    const position = positions[index] ?? index + 1;
    const entry = {
      reference: redact(text),
      position,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    };
    const found = resolveModelReference(inventory, text);
    if (!found.ok) {
      const reason: SkipReason =
        found.code === "ambiguous"
          ? { code: "ambiguous", message: "names more than one model" }
          : { code: "unknown", message: "not a known model" };
      return { ...entry, cycles: false, reason };
    }
    const model = { provider: found.model.provider, id: found.model.id };
    const reference = `${model.provider}/${model.id}`;
    // The first entry of a model keeps its position and level, even while it cannot be used.
    const first = firstPositions.get(reference);
    if (first !== undefined) {
      const reason: SkipReason = { code: "duplicate", message: `repeats entry ${first}` };
      return { ...entry, cycles: false, model, reason };
    }
    firstPositions.set(reference, position);
    if (available.has(found.model)) return { ...entry, cycles: true, model };
    const provider = snapshot.providers.find(({ id }) => id === model.provider);
    const blocked = provider?.configuration.usable === false;
    const message = modelUnavailable(reference, blocked, provider?.credentialLabel ?? "");
    const reason: SkipReason = { code: blocked ? "blocked" : "missing", message: redact(message) };
    return { ...entry, cycles: false, model, reason };
  });
}

export type CycleDirection = "next" | "previous";

export type NextScopedModel =
  | { readonly ok: true; readonly model: ModelId }
  | { readonly ok: false; readonly code: "no_scoped_models" | "no_other_scoped_model" };

export function nextScopedModel(
  entries: readonly ScopedEntry[],
  current: ModelId,
  direction: CycleDirection,
): NextScopedModel {
  const models = entries.flatMap((entry) => (entry.cycles ? [entry.model] : []));
  const at = models.findIndex(
    ({ provider, id }) => provider === current.provider && id === current.id,
  );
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
