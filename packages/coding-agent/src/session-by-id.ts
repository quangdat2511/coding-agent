import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf, type Redact } from "./diagnostics.ts";
import { type AgentRunFlags, agentRunFlagOf } from "./flags.ts";
import type { SessionRequest } from "./interactive-args.ts";
import { relativeTime } from "./relative-time.ts";
import { type PickedSession, resumeRefusalReason, resumeRefusedMessage } from "./resume-session.ts";
import {
  type ResolveRunConfigContext,
  resolveWorkspaceSettings,
  type WorkspaceSettings,
} from "./run-config.ts";
import { parseSavedSession, type SavedSession } from "./saved-session.ts";
import type { Reply, ResumeRefusal } from "./session-controller.ts";
import {
  lookUpSessionId,
  matchSessionId,
  type SessionLookup,
  type SessionRef,
  shortSessionId,
} from "./session-id.ts";
import { createSessionLocks, lockPathOf, shownPath } from "./session-lock.ts";
import { quotedSessionName, shownSessionName } from "./session-name.ts";
import {
  sameRepoRoot,
  sessionIdOf,
  sessionsFolder,
  sessionsFolderName,
} from "./sessions-folder.ts";
import { WORKTREE_BRANCH_PREFIX } from "./worktree.ts";
import { worktreeOfRoot } from "./worktree-removal.ts";

export interface SessionPickContext extends ResolveRunConfigContext {
  // CODING_AGENT_HOME.
  readonly home: string;
  readonly redact: Redact;
  readonly parentId?: string;
}

export type PickedById =
  | { readonly ok: true; readonly settings: WorkspaceSettings; readonly picked: PickedSession }
  | { readonly ok: false; readonly message: string };

const refusal = (message: string) => ({ ok: false, message }) as const;

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return [];
    throw error;
  }
}

// The Session files in `folder`, known by their names alone.
function refsIn(folder: string): SessionRef[] {
  return namesIn(folder).flatMap((name) => {
    const id = sessionIdOf(name);
    return id === undefined ? [] : [{ id, path: join(folder, name) }];
  });
}

// The Session files of every folder under `sessions` but `except`. A folder that cannot be read is
// passed over, so one root's problem never hides another root's Sessions.
function refsUnder(sessions: string, except: string | undefined): SessionRef[] {
  return namesIn(sessions).flatMap((folder) => {
    if (folder === except) return [];
    try {
      return refsIn(join(sessions, folder));
    } catch {
      return [];
    }
  });
}

function readRef({ path }: SessionRef): Reply<{ readonly saved: SavedSession }, ResumeRefusal> {
  try {
    const saved = parseSavedSession(readFileSync(path));
    // A file with no header is no Session's, though its name says otherwise.
    return saved === undefined ? { ok: false, reason: { code: "damaged" } } : { ok: true, saved };
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return { ok: false, reason: { code: "not_found" } };
    return { ok: false, reason: { code: "failed", message: messageOf(error) } };
  }
}

const MAX_CANDIDATES = 5;

interface Candidate {
  readonly id: string;
  // In epoch ms.
  readonly lastActivity?: number;
  readonly root?: string;
  readonly name?: string;
}

function mtimeOf(path: string): number | undefined {
  try {
    return Math.trunc(statSync(path).mtimeMs);
  } catch {
    return undefined;
  }
}

function candidateOf(ref: SessionRef, redact: Redact): Candidate {
  const read = readRef(ref);
  if (!read.ok) return { id: ref.id, lastActivity: mtimeOf(ref.path) };
  const { condition, repoRoot: root, name, lastActivity } = read.saved;
  // A newer file has no name this build can read, and is placed by its mtime, as the list does.
  if (condition === "newer") return { id: ref.id, lastActivity: mtimeOf(ref.path), root };
  return { id: ref.id, lastActivity, root, name: redact(name) };
}

// A row for each of the newest candidates: the short id, told apart from every id in `ids`, the
// name, the Repository Root and the last activity.
function candidateRows(
  refs: readonly SessionRef[],
  ids: readonly string[],
  redact: Redact,
): string {
  const candidates = refs
    .map((ref) => candidateOf(ref, redact))
    .sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
  const now = Date.now();
  const rows = candidates
    .slice(0, MAX_CANDIDATES)
    .map(
      ({ id, lastActivity, root, name }) =>
        [
          shortSessionId(id, ids),
          name ? quotedSessionName(name) : "-",
          root === undefined ? "-" : shownPath(root, homedir()),
          lastActivity === undefined ? "-" : relativeTime(lastActivity, now),
        ] as const,
    );
  // Measured in terminal columns, not string length, so that a wide name keeps the rows in line.
  const width = (column: 0 | 1 | 2) => Math.max(...rows.map((row) => Bun.stringWidth(row[column])));
  const pad = (text: string, to: number) => text + " ".repeat(to - Bun.stringWidth(text));
  const [idWidth, nameWidth, rootWidth] = [width(0), width(1), width(2)];
  const lines = rows.map(
    ([id, name, root, age]) =>
      `  ${pad(id, idWidth)}  ${pad(name, nameWidth)}  ${pad(root, rootWidth)}  ${age}`,
  );
  const more = candidates.length - rows.length;
  return [...lines, ...(more > 0 ? [`  and ${more} more`] : [])].join("\n");
}

const ambiguousMessage = (
  given: string,
  refs: readonly SessionRef[],
  ids: readonly string[],
  redact: Redact,
): string =>
  `Session ${given} is ambiguous. The candidates are:\n${candidateRows(refs, ids, redact)}`;

// Redacted before a message cuts it: a cut credential would no longer match. A newer Session has no
// name this build can read.
function subjectOf({ id }: SessionRef, saved: SavedSession | undefined, redact: Redact): string {
  const name = saved === undefined || saved.condition === "newer" ? "" : redact(saved.name);
  return `Session ${shownSessionName({ id, name })}`;
}

// The refusal of a Session whose Repository Root is gone, with the way back when that root lay in
// a Worktree (ADR 0009 §6.10). The branch is not checked: `<folder>` holds a hash that cannot be
// mapped back to a repository. `given` is the id as the person gave it, which found this Session
// among every root's, so it also finds it among the Worktree's alone.
async function withWorktreeHint(
  message: string,
  root: string,
  given: string,
  home: string,
): Promise<string> {
  if (existsSync(root)) return message;
  const worktree = await worktreeOfRoot(home, root);
  if (worktree === undefined) return message;
  const { name } = worktree;
  return (
    `${message}. If branch ${WORKTREE_BRANCH_PREFIX}${name} still exists, run ` +
    `coding-agent --worktree ${name} --session ${given} in its repository`
  );
}

// The Session `--session` found, opened in its header's Repository Root, which is checked as
// `--repo-root` would be. A damaged, newer or held Session is refused here, before the TUI.
async function pickFound(
  ref: SessionRef,
  given: string,
  here: WorkspaceSettings | undefined,
  { home, env, redact, parentId }: SessionPickContext,
): Promise<PickedById> {
  const read = readRef(ref);
  const saved = read.ok ? read.saved : undefined;
  const subject = subjectOf(ref, saved, redact);
  const lockPath = lockPathOf(dirname(ref.path), ref.id);
  const refusalMessage = (reason: ResumeRefusal) => resumeRefusedMessage(subject, reason, lockPath);
  if (!read.ok) return refusal(refusalMessage(read.reason));
  const root = read.saved.repoRoot;
  if (read.saved.condition !== "readable" || root === undefined) {
    const code = read.saved.condition === "newer" ? "newer" : "damaged";
    return refusal(refusalMessage({ code }));
  }

  const settings =
    here !== undefined && sameRepoRoot(root, here.repoRoot)
      ? ({ ok: true, value: here } as const)
      : await resolveWorkspaceSettings(
          { repoRoot: root },
          { cwd: root, env },
          `${subject} cannot be opened: its Repository Root ${shownPath(root, homedir())}`,
        );
  if (!settings.ok) return refusal(await withWorktreeHint(settings.message, root, given, home));
  const locks = createSessionLocks({
    home,
    repoRoot: settings.value.repoRoot,
    ...(parentId === undefined ? {} : { parentId }),
  });
  const holder = locks.holderOf(ref.id);
  if (holder !== undefined && holder !== "this_process") {
    return refusal(refusalMessage({ code: "held", ...holder }));
  }
  return { ok: true, settings: settings.value, picked: { id: ref.id, locks, refusalMessage } };
}

export type FoundSession =
  | { readonly ok: true; readonly path: string; readonly subject: string }
  | { readonly ok: false; readonly message: string };

// Takes and judges no lock, and finds a damaged or newer Session file too.
export function findSavedSession(
  given: string,
  {
    home,
    repoRoot,
    redact,
  }: { readonly home: string; readonly repoRoot: string; readonly redact: Redact },
): FoundSession {
  const shownRoot = shownPath(repoRoot, homedir());
  const none = refusal(`No Session with that id in ${shownRoot}`);
  let refs: readonly SessionRef[];
  try {
    refs = refsIn(sessionsFolder(home, repoRoot));
  } catch (error) {
    return refusal(`The Sessions of ${shownRoot} cannot be read: ${messageOf(error)}`);
  }
  const match = matchSessionId(given, refs);
  if (match.kind === "none") return none;
  if (match.kind === "ambiguous") {
    const ids = refs.map(({ id }) => id);
    return refusal(ambiguousMessage(given, match.refs, ids, redact));
  }
  const { ref } = match;
  const read = readRef(ref);
  const saved = read.ok ? read.saved : undefined;
  const subject = subjectOf(ref, saved, redact);
  if (!read.ok && (read.reason.code === "not_found" || read.reason.code === "failed")) {
    return refusal(`${subject} ${resumeRefusalReason(read.reason)}`);
  }
  const savedRoot = saved?.repoRoot;
  if (savedRoot !== undefined && !sameRepoRoot(savedRoot, repoRoot)) return none;
  return { ok: true, path: ref.path, subject };
}

// The line printed once the TUI closes, when the Session has a file in `folder`: its name and the
// command that opens it again. The short id is told apart from every root's, so that the command
// opens the Session from any folder, or is the whole id when the Sessions cannot be listed.
export function resumeLine(
  home: string,
  folder: string,
  session: { readonly id: string; readonly name: string },
): string | undefined {
  let saved: boolean;
  try {
    saved = refsIn(folder).some(({ id }) => id === session.id);
  } catch {
    saved = false;
  }
  if (!saved) return undefined;
  let shortId = session.id;
  try {
    const ids = refsUnder(join(home, "sessions"), undefined).map(({ id }) => id);
    shortId = shortSessionId(session.id, ids);
  } catch {}
  return `Session ${shownSessionName(session)} saved. Resume: coding-agent --session ${shortId}`;
}

// `--session <id>`: this Repository Root's Sessions first, then, with no root flag, every other
// root's. Without a root flag, a working directory that is no usable Repository Root, or whose
// Sessions cannot be read, has no Sessions of its own, so the Session can still be opened from any
// folder.
export async function pickSessionById(
  { id: given, anyRoot }: SessionRequest,
  flags: Pick<AgentRunFlags, "repoRoot">,
  context: SessionPickContext,
): Promise<PickedById> {
  const resolved = await resolveWorkspaceSettings(flags, context);
  if (!resolved.ok && (!anyRoot || resolved.field !== agentRunFlagOf.repoRoot)) return resolved;
  const here = resolved.ok ? resolved.value : undefined;
  const shownRoot = here && shownPath(here.repoRoot, homedir());
  const sessions = join(context.home, "sessions");
  const folder = here && sessionsFolderName(here.repoRoot);

  let refs: readonly SessionRef[] = [];
  if (folder !== undefined) {
    try {
      refs = refsIn(join(sessions, folder));
    } catch (error) {
      // Without a root flag, this root's unreadable folder is passed over, as another root's is.
      if (!anyRoot) {
        return refusal(`The Sessions of ${shownRoot} cannot be read: ${messageOf(error)}`);
      }
    }
  }
  const scope = anyRoot || shownRoot === undefined ? "any Repository Root" : shownRoot;
  let others: readonly SessionRef[] | undefined;
  const otherRoots = () => {
    others ??= refsUnder(sessions, folder);
    return others;
  };
  let found: SessionLookup;
  // Every root's ids, which a listed short id is told apart from, so that it opens from any folder.
  let ids: readonly string[] = [];
  try {
    found = lookUpSessionId(given, { thisRoot: refs, otherRoots, anyRoot });
    if (found.kind === "ambiguous" || found.kind === "elsewhere") {
      ids = [...refs, ...otherRoots()].map(({ id }) => id);
    }
  } catch (error) {
    const shownSessions = shownPath(sessions, homedir());
    return refusal(`The Sessions under ${shownSessions} cannot be read: ${messageOf(error)}`);
  }

  switch (found.kind) {
    case "found":
      return pickFound(found.ref, given, here, context);
    case "none":
      return refusal(`No Session ${given} in ${scope}`);
    case "ambiguous":
      return refusal(ambiguousMessage(given, found.refs, ids, context.redact));
    case "elsewhere":
      return refusal(
        `No Session ${given} in ${scope}. Found in other Repository Roots:\n` +
          candidateRows(found.refs, ids, context.redact),
      );
    default: {
      const unhandled: never = found;
      throw new Error(`Unhandled lookup: ${JSON.stringify(unhandled)}`);
    }
  }
}
