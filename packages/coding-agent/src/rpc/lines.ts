export type InputLine =
  | { readonly text: string }
  | { readonly problem: "too_long" | "not_utf8" | "unfinished" };

export interface ByteReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
}

const LF = 0x0a;
export const MAX_LINE_BYTES = 10 * 1024 * 1024;

function decoded(parts: readonly Uint8Array[]): InputLine {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)) };
  } catch {
    return { problem: "not_utf8" };
  }
}

export async function* readLines(reader: ByteReader): AsyncGenerator<InputLine> {
  let parts: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done || value === undefined) {
      if (bytes > 0 && bytes <= MAX_LINE_BYTES) yield { problem: "unfinished" };
      return;
    }
    let start = 0;
    while (start <= value.length) {
      const lineEnd = value.indexOf(LF, start);
      const part = value.subarray(start, lineEnd === -1 ? value.length : lineEnd);
      const wasWithinLimit = bytes <= MAX_LINE_BYTES;
      bytes += part.length;
      if (bytes <= MAX_LINE_BYTES) {
        parts.push(part);
      } else if (wasWithinLimit) {
        parts = [];
        yield { problem: "too_long" };
      }
      if (lineEnd === -1) break;
      if (bytes <= MAX_LINE_BYTES) yield decoded(parts);
      parts = [];
      bytes = 0;
      start = lineEnd + 1;
    }
  }
}
