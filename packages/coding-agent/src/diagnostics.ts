// Helpers for the text that Coding Agent prints and shows, shared by both entry points.

// One line of Coding Agent's own diagnostics on standard error.
export const diagnostic = (message: string): string => `coding-agent: ${message}\n`;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type Redact = (text: string) => string;

// A provider error or a file the model read can carry the credential into what is printed or shown.
export function redactorOf(credential: { reveal(): string }): Redact {
  return (text) => {
    const secret = credential.reveal();
    // An opaque JSON signature can carry the credential as an escaped string.
    const escaped = JSON.stringify(secret).slice(1, -1);
    const sanitized = escaped === secret ? text : text.replaceAll(escaped, "[redacted]");
    return sanitized.replaceAll(secret, "[redacted]");
  };
}

// Replaces each of the credentials, the longest first, so that one inside another goes whole.
export function redactorOfAll(credentials: Iterable<{ reveal(): string }>): Redact {
  const longestFirst = Array.from(credentials)
    .filter((credential) => credential.reveal().length > 0)
    .toSorted((a, b) => b.reveal().length - a.reveal().length);
  if (longestFirst.length === 0) return (text) => text;
  return (text) =>
    longestFirst.reduce((redacted, credential) => redactorOf(credential)(redacted), text);
}

// Flag diagnostics can contain JSON-quoted values as well as unquoted text.
export function redactorOfFlagDiagnostics(credentials: Iterable<{ reveal(): string }>): Redact {
  const literals = [...credentials];
  const escaped = literals
    .map((credential) => credential.reveal())
    .map((value) => JSON.stringify(value).slice(1, -1))
    .map((value) => ({ reveal: () => value }));
  return redactorOfAll([...literals, ...escaped]);
}

// Replaces the credential through `redact` in every string and property name of `value` (ADR 0009
// §4.4): a provider error or a Tool Result can carry it as either. It returns `value` itself when
// nothing changed, so a value that carries no credential goes on as it came.
export function redactValue<T>(value: T, redact: Redact): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => redactValue(item, redact));
    return (items.every((item, index) => item === value[index]) ? value : items) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(
    ([name, item]) => [redact(name), redactValue(item, redact)] as const,
  );
  const original = Object.entries(value);
  const unchanged = entries.every(
    ([name, item], index) => name === original[index]?.[0] && item === original[index]?.[1],
  );
  return (unchanged ? value : Object.fromEntries(entries)) as T;
}
