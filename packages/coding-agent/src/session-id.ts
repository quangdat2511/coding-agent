// The Session id that `--session` takes: never a path, but a Session id or its start, matched
// against the ids in Session file names alone. Keep this module import-free: the command line
// checks a given id before any file or environment access.

const MIN_SESSION_ID_LENGTH = 4;
// Enough to tell a Session apart in practice, as the listing shows ids.
export const SHORT_SESSION_ID_LENGTH = 8;

const SESSION_ID_PATTERN = /^[0-9a-f-]+$/i;

// Why `given` cannot name a Session, or undefined when it can.
export function sessionIdProblem(given: string): string | undefined {
  if (!SESSION_ID_PATTERN.test(given)) return "must be a Session id or its start: hex digits and -";
  if (given.length < MIN_SESSION_ID_LENGTH) {
    return `must be at least ${MIN_SESSION_ID_LENGTH} characters long`;
  }
  return undefined;
}

// A Session file, known by its name alone.
export interface SessionRef {
  // The `<id>` of its `<time>_<id>.jsonl` name.
  readonly id: string;
  readonly path: string;
}

export type SessionLookup =
  | { readonly kind: "found"; readonly ref: SessionRef }
  | { readonly kind: "ambiguous"; readonly refs: readonly SessionRef[] }
  // With a root flag: none in that root, but these under other roots.
  | { readonly kind: "elsewhere"; readonly refs: readonly SessionRef[] }
  | { readonly kind: "none" };

export interface SessionScopes {
  readonly thisRoot: readonly SessionRef[];
  readonly otherRoots: () => readonly SessionRef[];
  readonly anyRoot: boolean;
}

type Match = Exclude<SessionLookup, { readonly kind: "elsewhere" }>;

// A full id wins over the longer ids it starts. Both match without case.
export function matchSessionId(given: string, refs: readonly SessionRef[]): Match {
  const wanted = given.toLowerCase();
  const full = refs.filter(({ id }) => id.toLowerCase() === wanted);
  const matched =
    full.length > 0 ? full : refs.filter(({ id }) => id.toLowerCase().startsWith(wanted));
  const [ref, ...others] = matched;
  if (ref === undefined) return { kind: "none" };
  return others.length === 0 ? { kind: "found", ref } : { kind: "ambiguous", refs: matched };
}

// The shortest start of `id`, no shorter than SHORT_SESSION_ID_LENGTH, that none of `ids` starts
// with, matched without case, or the whole id when every shorter start is taken.
export function shortSessionId(id: string, ids: readonly string[]): string {
  const own = id.toLowerCase();
  const others = ids.map((other) => other.toLowerCase()).filter((other) => other !== own);
  for (let length = SHORT_SESSION_ID_LENGTH; length < id.length; length++) {
    const start = own.slice(0, length);
    if (!others.some((other) => other.startsWith(start))) return id.slice(0, length);
  }
  return id;
}

// This root first, and the other roots only when nothing matches here, so a match is judged within
// the scope it was found in: a prefix here wins over a full id under another root.
export function lookUpSessionId(given: string, scopes: SessionScopes): SessionLookup {
  const here = matchSessionId(given, scopes.thisRoot);
  if (here.kind !== "none") return here;
  const elsewhere = matchSessionId(given, scopes.otherRoots());
  if (scopes.anyRoot || elsewhere.kind === "none") return elsewhere;
  return { kind: "elsewhere", refs: elsewhere.kind === "found" ? [elsewhere.ref] : elsewhere.refs };
}
