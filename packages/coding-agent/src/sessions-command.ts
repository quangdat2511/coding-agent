import { homedir } from "node:os";
import { errnoOf } from "@coding-agent/tools";
import { diagnostic, messageOf, redactorOfAll, redactValue } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { relativeTime } from "./relative-time.ts";
import { type CredentialSnapshot, canonicalRepoRoot, providerCredentials } from "./run-config.ts";
import { shortSessionId } from "./session-id.ts";
import { listSessions, type SessionListEntry, type SessionStatus } from "./session-list.ts";
import { createSessionLocks, shownPath, shownPid } from "./session-lock.ts";
import type { SessionsArgs } from "./sessions-args.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { findWorktreeRoot, type Git } from "./worktree.ts";

// `coding-agent sessions`: the Sessions of one Repository Root, newest first, as a table or as JSON.
// It lists them with the function `--continue` uses, with no Session Controller, and never takes or
// deletes a Session lock. With `--worktree <name>`, the root is the one that name gives inside the
// Worktree, which it neither creates nor recreates (ADR 0009 §9.6).

export interface PrintSessionsOptions {
  readonly args: SessionsArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials?: CredentialSnapshot;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly columns?: number;
  // Runs git, which only `--worktree <name>` needs, to find the repository's Worktree folder. It
  // must start git as the interactive path does (§6.12).
  readonly git?: Git;
}

export async function printSessions(options: PrintSessionsOptions): Promise<ExitCode> {
  const { args, cwd, env } = options;
  // Everything printed is redacted, as on the interactive path, which reads the same files.
  const redact = redactorOfAll(options.credentials ?? providerCredentials(env));
  const refuse = (message: string): ExitCode => {
    options.stderr(diagnostic(redact(message)));
    return 2;
  };
  const root = await canonicalRepoRoot(cwd, args.repoRoot);
  if (!root.ok) return refuse(root.message);
  const home = codingAgentHome(env, cwd);
  let repoRoot = root.value.canonical;
  if (args.worktree !== undefined) {
    if (options.git === undefined) throw new Error("--worktree needs a way to run git");
    const found = await findWorktreeRoot({
      git: options.git,
      home,
      repoRoot,
      name: args.worktree,
    });
    if (!found.ok) return refuse(found.message);
    repoRoot = found.sessionRoot;
  }
  const locks = createSessionLocks({ home, repoRoot });
  let sessions: readonly SessionListEntry[];
  try {
    sessions = await listSessions(locks);
  } catch (error) {
    // Only a file system error is the folder's. Any other is an internal error, which exits 70.
    if (errnoOf(error) === undefined) throw error;
    const shownRoot = shownPath(locks.repoRoot, homedir());
    return refuse(`The Sessions of ${shownRoot} cannot be read: ${messageOf(error)}`);
  }
  // Redacted before the table cuts a name: a cut credential would no longer match.
  const listing = redactValue({ root: locks.repoRoot, sessions }, redact);
  options.stdout(
    args.json
      ? sessionsJson(listing)
      : sessionsTable(listing.sessions, {
          shownRoot: shownPath(listing.root, homedir()),
          now: Date.now(),
          columns: options.columns,
        }),
  );
  return 0;
}

const GAP = "  ";
const NONE = "-";
const ELLIPSIS = "…";
// The control characters, and the bidirectional controls, which would reorder the rest of the line.
export const CONTROL_CHARACTERS = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
// The fewest columns a name keeps: on a narrower terminal the line wraps rather than lose the name.
const MIN_NAME_WIDTH = 20;

export interface SessionsTableView {
  // The Repository Root as it is shown, such as ~/shop.
  readonly shownRoot: string;
  // Epoch ms, from which ACTIVE counts back.
  readonly now: number;
  // The width of the terminal that standard output is, to which each line's name is cut, though
  // never below MIN_NAME_WIDTH. Undefined when standard output is no terminal, so that a pipe gets
  // whole names.
  readonly columns?: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The columns `text` takes on a terminal: a wide character takes two.
const widthOf = (text: string): number => Bun.stringWidth(text);

// `text` followed by spaces up to `width` columns.
export const padTo = (text: string, width: number): string =>
  text + " ".repeat(Math.max(width - widthOf(text), 0));

// `text`, or as much of its start as fits in `width` columns, followed by an ellipsis.
function cutToWidth(text: string, width: number): string {
  if (widthOf(text) <= width) return text;
  let kept = "";
  let used = widthOf(ELLIPSIS);
  for (const { segment } of graphemes.segment(text)) {
    used += widthOf(segment);
    if (used > width) break;
    kept += segment;
  }
  return `${kept}${ELLIPSIS}`;
}

interface Row {
  readonly cells: readonly string[];
  readonly name: string;
}

const HEADINGS: Row = { cells: ["ID", "ACTIVE", "TASKS", "MODEL", "STATUS"], name: "NAME" };

// Empty for a free Session. `current` never appears, since this process holds no Session.
function statusWords(status: SessionStatus): string {
  switch (status.kind) {
    case "free":
      return "";
    case "current":
    case "damaged":
    case "newer":
    case "interrupted":
      return status.kind;
    case "openElsewhere":
      return status.pid === undefined ? "open elsewhere" : `open elsewhere (${shownPid(status)})`;
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled Session status: ${JSON.stringify(unhandled)}`);
    }
  }
}

// `ids` are the ids of every listed Session. `--session` looks in this root first, so a start of the
// id that none of them shares opens this Session.
function rowOf(entry: SessionListEntry, ids: readonly string[], now: number): Row {
  const { id, lastActivity, codingTasks, model, status, name } = entry;
  return {
    cells: [
      shortSessionId(id, ids),
      relativeTime(lastActivity, now),
      codingTasks === undefined ? NONE : String(codingTasks),
      model === undefined ? NONE : `${model.provider}/${model.id}`,
      statusWords(status),
    ],
    // The first line of a Coding Task names a Session until the model does, with any control
    // character it had besides whitespace.
    name: name?.replace(CONTROL_CHARACTERS, "") || NONE,
  };
}

export interface SessionsListing {
  // The canonical Repository Root.
  readonly root: string;
  // Newest first.
  readonly sessions: readonly SessionListEntry[];
}

// Numbered on its own, as each file Coding Agent writes is.
const JSON_SCHEMA_VERSION = 1;

export function sessionsJson(listing: SessionsListing): string {
  const sessions = listing.sessions.map((entry) => {
    const { model } = entry;
    return model === undefined
      ? entry
      : { ...entry, model: { provider: model.provider, id: model.id } };
  });
  return `${JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...listing, sessions }, null, 2)}\n`;
}

export function sessionsTable(
  sessions: readonly SessionListEntry[],
  view: SessionsTableView,
): string {
  if (sessions.length === 0) return `No Sessions in ${view.shownRoot}\n`;
  const ids = sessions.map(({ id }) => id);
  const rows = [HEADINGS, ...sessions.map((entry) => rowOf(entry, ids, view.now))];
  const widths = HEADINGS.cells.map((_, column) =>
    Math.max(...rows.map(({ cells }) => widthOf(cells[column] ?? ""))),
  );
  const lines = rows.map(({ cells, name }) => {
    const start = cells.map((cell, column) => padTo(cell, widths[column] ?? 0) + GAP).join("");
    const { columns } = view;
    if (columns === undefined) return start + name;
    return start + cutToWidth(name, Math.max(columns - widthOf(start), MIN_NAME_WIDTH));
  });
  return `Sessions in ${view.shownRoot}\n${lines.join("\n")}\n`;
}
