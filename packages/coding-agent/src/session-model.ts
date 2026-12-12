import { homedir } from "node:os";
import { messageOf, type Redact } from "./diagnostics.ts";
import type { ProviderDirectoryOwner } from "./provider-directory.ts";
import {
  givenModelRefusal,
  type ModelId,
  type ModelSettings,
  resolveModelSettings,
} from "./run-config.ts";
import { listSessions, type SessionListEntry } from "./session-list.ts";
import { type SessionLocks, shownPath } from "./session-lock.ts";
import { shownSessionName } from "./session-name.ts";

export type ModelSource =
  | { readonly kind: "flags" }
  | { readonly kind: "session"; readonly id: string; readonly name?: string };

export type ChosenModel = ModelId & { readonly from: ModelSource };

type SessionFacts = Pick<SessionListEntry, "id" | "name" | "model">;

export interface ModelFacts {
  readonly given?: ModelId;
  // As its file was read under its lock. A new Session has no model.
  readonly opened?: SessionFacts;
  readonly listed: readonly SessionListEntry[];
  // In a Worktree opened with `--worktree`, the Sessions of the starting checkout's Repository
  // Root, searched when none of `listed` has a model (ADR 0009 §9.5).
  readonly startingCheckout?: readonly SessionListEntry[];
}

// The model of the newest Session with a Model Turn, by last activity.
function newestModel(listed: readonly SessionListEntry[]): ChosenModel | undefined {
  let newest: SessionListEntry | undefined;
  for (const entry of listed) {
    if (entry.model === undefined) continue;
    if (newest === undefined || entry.lastActivity > newest.lastActivity) newest = entry;
  }
  return newest?.model && { ...newest.model, from: fromSession(newest) };
}

const fromSession = ({ id, name }: SessionFacts): ModelSource =>
  name === undefined ? { kind: "session", id } : { kind: "session", id, name };

export function chooseModel({
  given,
  opened,
  listed,
  startingCheckout = [],
}: ModelFacts): ChosenModel | undefined {
  if (given !== undefined) return { ...given, from: { kind: "flags" } };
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
  const resolved = resolveModelSettings(chosen, owner);
  if (resolved.ok) return resolved;
  const { from } = chosen;
  if (from.kind === "flags") {
    return { ok: false, message: givenModelRefusal(chosen, resolved.problem).message };
  }
  // Redacted before the name is cut: a cut credential would no longer match.
  const session = shownSessionName({ id: from.id, name: redact(from.name ?? "") });
  const subject = `${chosen.provider}/${chosen.id}, the model of Session ${session},`;
  switch (resolved.problem.code) {
    case "unknown_model":
      return { ok: false, message: `${subject} is not a known model` };
    case "unusable_provider":
      return { ok: false, message: `${subject} has an unusable provider configuration` };
    case "no_credential":
      return {
        ok: false,
        message: `${subject} has no credential: set ${resolved.problem.variables.join(" or ")}`,
      };
    default: {
      const unhandled: never = resolved.problem;
      throw new Error(`Unhandled model problem: ${JSON.stringify(unhandled)}`);
    }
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

// Lists the Repository Root's Sessions only when neither the flags nor the opened Session give a
// model, since that reads every Session file, and the starting checkout's only when the Repository
// Root's give none either. `startingLocks` is the starting checkout's root in a process started
// with `--worktree`.
export async function resolveSessionModel(
  given: ModelId | undefined,
  opened: SessionFacts,
  locks: SessionLocks,
  owner: ProviderDirectoryOwner,
  redact: Redact,
  startingLocks?: SessionLocks,
): Promise<CheckedModel> {
  let facts: ModelFacts = { ...(given === undefined ? {} : { given }), opened, listed: [] };
  if (given === undefined && opened.model === undefined) {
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
  if (chosen === undefined) return { ok: false, message: "No model: pass --provider and --model" };
  return checkModel(chosen, owner, redact);
}
