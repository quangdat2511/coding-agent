import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import {
  isSavedIn,
  parseSavedSession,
  type SavedSession,
  savedSelectionOf,
} from "./saved-session.ts";
import type { SessionHolder, SessionLocks } from "./session-lock.ts";
import { sessionIdOf } from "./sessions-folder.ts";

export type SessionStatus =
  | { readonly kind: "current" }
  | { readonly kind: "damaged" }
  | { readonly kind: "newer" }
  | ({ readonly kind: "openElsewhere" } & SessionHolder)
  | { readonly kind: "interrupted" }
  | { readonly kind: "free" };

export interface SessionListEntry {
  readonly id: string;
  // Absent for a newer file.
  readonly name?: string;
  readonly lastActivity: number;
  // Absent for a damaged or newer file.
  readonly codingTasks?: number;
  // Coding Tasks that opened no Agent Run. Absent when there is none.
  readonly notStartedTasks?: number;
  // The saved selection (ADR 0009 §4.11). Absent without one or a Model Turn.
  readonly model?: { readonly provider: string; readonly id: string };
  readonly status: SessionStatus;
}

async function orWhenMissing<T, U>(reading: Promise<T>, missing: U): Promise<T | U> {
  try {
    return await reading;
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return missing;
    throw error;
  }
}

function statusOf(id: string, saved: SavedSession, locks: SessionLocks): SessionStatus {
  const held = locks.holderOf(id);
  if (held === "this_process") return { kind: "current" };
  if (saved.condition !== "readable") return { kind: saved.condition };
  if (held !== undefined) return { kind: "openElsewhere", ...held };
  return { kind: saved.openRunIds.length > 0 ? "interrupted" : "free" };
}

async function entryOf(
  id: string,
  path: string,
  locks: SessionLocks,
): Promise<SessionListEntry | undefined> {
  const bytes = await orWhenMissing(readFile(path), undefined);
  const saved = bytes === undefined ? undefined : parseSavedSession(bytes);
  if (saved === undefined || !isSavedIn(saved, locks.repoRoot)) return undefined;
  const status = statusOf(id, saved, locks);
  if (saved.condition === "newer") {
    const found = await orWhenMissing(stat(path), undefined);
    return found && { id, lastActivity: Math.trunc(found.mtimeMs), status };
  }
  const selected = savedSelectionOf(saved);
  const model = selected && { provider: selected.provider, id: selected.id };
  return {
    id,
    name: saved.name,
    lastActivity: saved.lastActivity,
    ...(saved.condition === "damaged"
      ? {}
      : {
          codingTasks: saved.events.filter(({ type }) => type === "run_started").length,
          ...(saved.notStartedTasks > 0 ? { notStartedTasks: saved.notStartedTasks } : {}),
        }),
    ...(model === undefined ? {} : { model }),
    status,
  };
}

export async function listSessions(locks: SessionLocks): Promise<readonly SessionListEntry[]> {
  const entries: SessionListEntry[] = [];
  for (const name of await orWhenMissing(readdir(locks.folder), [])) {
    const id = sessionIdOf(name);
    if (id === undefined) continue;
    const entry = await entryOf(id, join(locks.folder, name), locks);
    if (entry !== undefined) entries.push(entry);
  }
  return entries.sort((a, b) => b.lastActivity - a.lastActivity);
}
