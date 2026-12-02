// The name of a Worktree (ADR 0009 §6.3). Keep this module import-free: the command line checks a
// given name before any file or environment access.

export const MAX_WORKTREE_NAME_LENGTH = 40;

// Windows refuses these as file names whatever the extension, in any case.
const WINDOWS_DEVICE_NAMES: ReadonlySet<string> = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

// Why a given name cannot name a Worktree, or undefined when it can. Such a name is a valid folder
// name on Linux, macOS and Windows and a valid ref component, and no two names differ only in case.
export function worktreeNameProblem(name: string): string | undefined {
  if (name.length === 0 || name.length > MAX_WORKTREE_NAME_LENGTH) {
    return `must be 1 to ${MAX_WORKTREE_NAME_LENGTH} characters long`;
  }
  if (!NAME_PATTERN.test(name)) {
    return "must be lowercase letters, digits and -, and start and end with a letter or digit";
  }
  if (WINDOWS_DEVICE_NAMES.has(name)) return "is a Windows device name";
  return undefined;
}

// Short words, so a generated name stays easy to type: `<adjective>-<noun>-<4 hex>`.
export const WORKTREE_ADJECTIVES: readonly string[] = [
  "amber",
  "bold",
  "brave",
  "brisk",
  "calm",
  "clear",
  "cool",
  "crisp",
  "deft",
  "eager",
  "fair",
  "fast",
  "fresh",
  "glad",
  "keen",
  "kind",
  "light",
  "lucky",
  "mild",
  "neat",
  "noble",
  "proud",
  "quick",
  "quiet",
  "rapid",
  "sharp",
  "shy",
  "steady",
  "still",
  "swift",
  "warm",
  "wise",
];

export const WORKTREE_NOUNS: readonly string[] = [
  "ash",
  "bay",
  "birch",
  "brook",
  "cedar",
  "cliff",
  "cloud",
  "cove",
  "creek",
  "dune",
  "elm",
  "fern",
  "field",
  "fjord",
  "grove",
  "hill",
  "lake",
  "leaf",
  "maple",
  "marsh",
  "meadow",
  "moss",
  "oak",
  "peak",
  "pine",
  "reef",
  "ridge",
  "river",
  "shore",
  "stone",
  "vale",
  "willow",
];

// Fills the array with random bytes, as `crypto.getRandomValues` does. Tests pass fixed bytes.
export type RandomBytes = (bytes: Uint8Array) => Uint8Array;

const cryptoRandomBytes: RandomBytes = (bytes) => crypto.getRandomValues(bytes);

// A name such as `bold-oak-a3f2`. It always passes worktreeNameProblem.
export function generateWorktreeName(random: RandomBytes = cryptoRandomBytes): string {
  const [adjective = 0, noun = 0, high = 0, low = 0] = random(new Uint8Array(4));
  const hex = [high, low].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    WORKTREE_ADJECTIVES[adjective % WORKTREE_ADJECTIVES.length],
    WORKTREE_NOUNS[noun % WORKTREE_NOUNS.length],
    hex,
  ].join("-");
}
