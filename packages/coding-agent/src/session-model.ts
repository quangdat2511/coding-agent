import { homedir } from "node:os";
import { messageOf, type Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import { listModels, type ProviderDirectoryOwner } from "./provider-directory.ts";
import {
  type ModelId,
  type ModelProblem,
  type ModelSettings,
  resolveModelSettings,
} from "./run-config.ts";
import type { SavedModelIdentity } from "./saved-session.ts";
import { listSessions, type SessionListEntry } from "./session-list.ts";
import { type SessionLocks, shownPath } from "./session-lock.ts";
import { shownSessionName } from "./session-name.ts";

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
  | { readonly ok: false; readonly message: string };

export function checkModel(
  chosen: ChosenModel,
  owner: ProviderDirectoryOwner,
  redact: Redact,
): CheckedModel {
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

function checkDefault(
  configured: { readonly reference: string; readonly path: string },
  owner: ProviderDirectoryOwner,
): CheckedModel {
  const snapshot = owner.reader.snapshot();
  const subject = `defaultModel in ${configured.path}`;
  const reference = resolveModelReference(
    { providers: snapshot.providers.map(({ id }) => id), models: listModels(snapshot) },
    configured.reference,
  );
  if (!reference.ok) {
    const reason =
      reference.field === "--model" && reference.code === "ambiguous_model"
        ? "names more than one model"
        : "is not a known model";
    return { ok: false, message: `${subject} ${reason}` };
  }
  const { provider, id } = reference.model;
  const checked = resolveModelSettings({ provider, id }, owner);
  if (checked.ok) return checked;
  const modelSubject =
    checked.problem.code === "no_credential" ? `${provider}/${id} from ${subject}` : subject;
  return { ok: false, message: modelProblemMessage(modelSubject, checked.problem) };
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

// Lists the Repository Root's Sessions only when the opened Session gives no model, since that
// reads every Session file, and the starting checkout's only when the Repository
// Root's give none either. `startingLocks` is the starting checkout's root in a process started
// with `--worktree`.
export async function resolveSessionModel(
  opened: SessionFacts,
  locks: SessionLocks,
  owner: ProviderDirectoryOwner,
  redact: Redact,
  startingLocks?: SessionLocks,
  configured?: { readonly reference: string; readonly path: string },
): Promise<CheckedModel> {
  if (opened.model === undefined && configured !== undefined) {
    return checkDefault(configured, owner);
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
