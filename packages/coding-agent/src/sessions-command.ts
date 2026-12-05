import { homedir } from "node:os";
import { errnoOf } from "@coding-agent/tools";
import { diagnostic, messageOf, redactorOfAll, redactValue } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { relativeTime } from "./relative-time.ts";
import { canonicalRepoRoot, providerCredentials } from "./run-config.ts";
import { SHORT_SESSION_ID_LENGTH } from "./session-id.ts";
import { listSessions, type SessionListEntry, type SessionStatus } from "./session-list.ts";
import { createSessionLocks, shownPath, shownPid } from "./session-lock.ts";
import type { SessionsArgs } from "./sessions-args.ts";
import { codingAgentHome } from "./sessions-folder.ts";

// `coding-agent sessions`: the Sessions of one Repository Root, newest first, as a table or as JSON.
// It lists them with the function `--continue` uses, with no Session Controller, and never takes or
// deletes a Session lock.

export interface PrintSessionsOptions {
  readonly args: SessionsArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly columns?: number;
}

export async function printSessions(options: PrintSessionsOptions): Promise<ExitCode> {
  const { args, cwd, env } = options;
  // Everything printed is redacted, as on the interactive path, which reads the same files.
  const redact = redactorOfAll(providerCredentials(env));
  const refuse = (message: string): ExitCode => {
    options.stderr(diagnostic(redact(message)));
    return 2;
  };
  const root = await canonicalRepoRoot(cwd, args.repoRoot);
  if (!root.ok) return refuse(root.message);
  const locks = createSessionLocks({
    home: codingAgentHome(env, cwd),
    repoRoot: root.value.canonical,
  });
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
const CONTROL_CHARACTERS = /\p{Cc}/gu;

export interface SessionsTableView {
  // The Repository Root as it is shown, such as ~/shop.
  readonly shownRoot: string;
  // Epoch ms, from which ACTIVE counts back.
  readonly now: number;
  // The width of the terminal that standard output is, to which each line's name is cut. Undefined
  // when standard output is no terminal, so that a pipe gets whole names.
  readonly columns?: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// `text`, or as much of its start as fits in `width` columns, followed by an ellipsis.
function cutToWidth(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let kept = "";
  let used = Bun.stringWidth(ELLIPSIS);
  for (const { segment } of graphemes.segment(text)) {
    used += Bun.stringWidth(segment);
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

function rowOf(entry: SessionListEntry, now: number): Row {
  const { id, lastActivity, codingTasks, model, status, name } = entry;
  return {
    cells: [
      id.slice(0, SHORT_SESSION_ID_LENGTH),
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
  return `${JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...listing }, null, 2)}\n`;
}

export function sessionsTable(
  sessions: readonly SessionListEntry[],
  view: SessionsTableView,
): string {
  if (sessions.length === 0) return `No Sessions in ${view.shownRoot}\n`;
  const rows = [HEADINGS, ...sessions.map((entry) => rowOf(entry, view.now))];
  const widths = HEADINGS.cells.map((_, column) =>
    Math.max(...rows.map(({ cells }) => cells[column]?.length ?? 0)),
  );
  const lines = rows.map(({ cells, name }) => {
    const start = cells.map((cell, column) => cell.padEnd(widths[column] ?? 0) + GAP).join("");
    const { columns } = view;
    return start + (columns === undefined ? name : cutToWidth(name, columns - start.length));
  });
  return `Sessions in ${view.shownRoot}\n${lines.join("\n")}\n`;
}
