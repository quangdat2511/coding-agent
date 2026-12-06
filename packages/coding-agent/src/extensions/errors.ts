export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function extractErrorFirstLine(text: string, fallback = "internal error"): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine.length > 0 ? firstLine : fallback;
}

export function sanitizeErrorMessage(
  error: unknown,
  redact: (text: string) => string,
  fallback = "internal error",
): string {
  // Redact before slicing the first line so secrets spanning or following newlines are scrubbed.
  const redacted = redact(errorMessage(error));
  return extractErrorFirstLine(redacted, fallback);
}
