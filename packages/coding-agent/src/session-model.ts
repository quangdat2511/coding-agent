import { homedir } from "node:os";
import type { ThinkingLevel } from "@coding-agent/ai";
import { messageOf, type Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import type { ScopedModel } from "./model-settings.ts";
import { findModel, modelInventoryOf, type ProviderDirectoryOwner } from "./provider-directory.ts";
import {
  type ModelId,
  type ModelProblem,
  type ModelSettings,
  resolveModelSettings,
  type SelectedModel,
} from "./run-config.ts";
import type { SavedModelIdentity } from "./saved-session.ts";
import { listSessions, type SessionListEntry } from "./session-list.ts";
import { type SessionLocks, shownPath } from "./session-lock.ts";
import type { ModelSelectionRefusal } from "./session-model-list.ts";
import { shownSessionName } from "./session-name.ts";

export function scopedThinkingLevelOf(
  model: ModelId & { readonly name?: string },
  entries: readonly ScopedModel[],
  owner: ProviderDirectoryOwner,
): ThinkingLevel | undefined {
  const known = modelInventoryOf(owner.reader.snapshot());
  // A temporarily retained selection can outlive its registration. Its last known metadata
  // still identifies it in Scoped Models when choosing the opening level for another Session.
  const inventory = known.models.some(
    ({ provider, id }) => provider === model.provider && id === model.id,
  )
    ? known
    : {
        providers: known.providers.includes(model.provider)
          ? known.providers
          : [...known.providers, model.provider],
        models: [...known.models, { ...model, name: model.name ?? model.id }],
      };
  for (const entry of entries) {
    const found = resolveModelReference(inventory, entry.model);
    if (found.ok && found.model.provider === model.provider && found.model.id === model.id) {
      return entry.thinkingLevel;
    }
  }
  return undefined;
}

type ModelSource = { readonly id: string; readonly name?: string };

export type ChosenModel = SavedModelIdentity & { readonly from: ModelSource };

type SessionFacts = Pick<SessionListEntry, "id" | "name" | "model">;

export interface ModelFacts {
  // As its file was read under its lock. A new Session has no model.
  readonly opened?: SessionFacts;
  readonly listed: readonly SessionListEntry[];
  // In a Worktree opened with `--worktree`, the Sessions of the starting checkout's Repository
  // Root, searched when none of `listed` has a model (ADR 0009 §9.5).
  readonly startingCheckout?: readonly SessionListEntry[];
}

// The saved selection of the most recently active Session that has one.
function newestModel(listed: readonly SessionListEntry[]): ChosenModel | undefined {
  let newest: SessionListEntry | undefined;
  for (const entry of listed) {
    if (entry.model === undefined) continue;
    if (newest === undefined || entry.lastActivity > newest.lastActivity) newest = entry;
  }
  return newest?.model && { ...newest.model, from: fromSession(newest) };
}

const fromSession = ({ id, name }: SessionFacts): ModelSource =>
  name === undefined ? { id } : { id, name };

export function chooseModel({
  opened,
  listed,
  startingCheckout = [],
}: ModelFacts): ChosenModel | undefined {
  if (opened?.model !== undefined) return { ...opened.model, from: fromSession(opened) };
  return newestModel(listed) ?? newestModel(startingCheckout);
}

export type CheckedModel =
  | { readonly ok: true; readonly value: ModelSettings }
  | { readonly ok: false; readonly message: string; readonly code?: ModelSelectionRefusal["code"] };

export type CheckedSelection =
  | { readonly ok: true; readonly value: SelectedModel }
  | Extract<CheckedModel, { readonly ok: false }>;

export const isVirtualModel = (owner: ProviderDirectoryOwner, { provider, id }: ModelId): boolean =>
  findModel(owner.reader.snapshot(), provider, id)?.kind === "virtual";

export function checkModel(
  chosen: ChosenModel,
  owner: ProviderDirectoryOwner,
  redact: Redact,
): CheckedSelection {
  if (chosen.kind === "virtual" && isVirtualModel(owner, chosen)) {
    return { ok: true, value: { virtual: { provider: chosen.provider, id: chosen.id } } };
  }
  const resolved = chosen.kind === "virtual" ? undefined : resolveModelSettings(chosen, owner);
  if (resolved?.ok) return resolved;
  const { from } = chosen;
  // Redacted before the name is cut: a cut credential would no longer match.
  const session = shownSessionName({ id: from.id, name: redact(from.name ?? "") });
  const subject = `${chosen.provider}/${chosen.id}, the model of Session ${session},`;
  return {
    ok: false,
    message:
      resolved === undefined
        ? `${subject} is a Virtual Model that is no longer registered`
        : modelProblemMessage(subject, resolved.problem),
  };
}

export function modelProblemMessage(subject: string, problem: ModelProblem): string {
  switch (problem.code) {
    case "unknown_model":
      return `${subject} is not a known model`;
    case "unusable_provider":
      return `${subject} has an unusable provider configuration${problem.message === undefined ? "" : `: ${problem.message}`}`;
    case "no_credential":
      return `${subject} has no credential${problem.variables === undefined ? "" : `: set ${problem.variables.join(" or ")}`}`;
  }
}

async function listedIn(
  locks: SessionLocks,
): Promise<
  | { readonly ok: true; readonly value: readonly SessionListEntry[] }
  | { readonly ok: false; readonly message: string }
> {
  try {
    return { ok: true, value: await listSessions(locks) };
  } catch (error) {
    const root = shownPath(locks.repoRoot, homedir());
    return { ok: false, message: `The Sessions of ${root} cannot be read: ${messageOf(error)}` };
  }
}

export interface DefaultModel {
  readonly reference: string;
  readonly file: string;
}

// An unresolved reference is never shown: it can be a credential pasted into the wrong key.
function checkDefaultModel(
  { reference, file }: DefaultModel,
  owner: ProviderDirectoryOwner,
): CheckedSelection {
  const subject = `defaultModel in ${file}`;
  const found = resolveModelReference(modelInventoryOf(owner.reader.snapshot()), reference);
  if (!found.ok) {
    const problem =
      found.code === "ambiguous" ? "names more than one model" : "is not a known model";
    return { ok: false, message: `${subject} ${problem}` };
  }
  const { provider, id, kind } = found.model;
  if (kind === "virtual") return { ok: true, value: { virtual: { provider, id } } };
  const checked = resolveModelSettings({ provider, id }, owner);
  if (checked.ok) return checked;
  switch (checked.problem.code) {
    case "no_credential":
      return {
        ok: false,
        message: modelProblemMessage(`${provider}/${id} from ${subject}`, checked.problem),
      };
    case "unusable_provider":
      return { ok: false, message: modelProblemMessage(subject, { code: "unusable_provider" }) };
    default:
      return { ok: false, message: modelProblemMessage(subject, checked.problem) };
  }
}

export interface SessionModelSources {
  readonly opened: SessionFacts;
  readonly locks: SessionLocks;
  // Set in a process started with `--worktree`.
  readonly startingLocks?: SessionLocks;
  readonly defaultModel?: DefaultModel;
  readonly owner: ProviderDirectoryOwner;
  readonly redact: Redact;
}

// Lists the Repository Root's Sessions only when the opened Session gives no model, since that
// reads every Session file, and the starting checkout's only when the Repository
// Root's give none either. A configured `defaultModel` comes before both (ADR 0009 §9.5).
export async function resolveSessionModel({
  opened,
  locks,
  startingLocks,
  defaultModel,
  owner,
  redact,
}: SessionModelSources): Promise<CheckedSelection> {
  if (opened.model === undefined && defaultModel !== undefined) {
    return checkDefaultModel(defaultModel, owner);
  }
  let facts: ModelFacts = { opened, listed: [] };
  if (opened.model === undefined) {
    const here = await listedIn(locks);
    if (!here.ok) return here;
    facts = { ...facts, listed: here.value };
    if (startingLocks !== undefined && newestModel(here.value) === undefined) {
      const starting = await listedIn(startingLocks);
      if (!starting.ok) return starting;
      facts = { ...facts, startingCheckout: starting.value };
    }
  }
  const chosen = chooseModel(facts);
  if (chosen === undefined) return { ok: false, message: "No model: pass --model" };
  return checkModel(chosen, owner, redact);
}
