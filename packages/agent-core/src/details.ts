import type { JsonValue } from "./json.ts";

const MAX_DETAILS_BYTES = 40_960;
const utf8Encoder = new TextEncoder();

interface ByteBudget {
  bytes: number;
}

// Adds a conservative lower bound on serialized UTF-8 bytes and returns false once the 40 KiB
// budget is exceeded, stopping traversal early on huge or deeply shared DAG payloads.
const chargeBytes = (budget: ByteBudget, minBytes: number): boolean => {
  budget.bytes += minBytes;
  return budget.bytes <= MAX_DETAILS_BYTES;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

type CloneFrame =
  | {
      readonly kind: "array";
      readonly source: readonly unknown[];
      readonly target: JsonValue[];
      index: number;
    }
  | {
      readonly kind: "object";
      readonly source: Record<string, unknown>;
      readonly target: Record<string, JsonValue>;
      readonly keys: readonly string[];
      index: number;
    };

const pushObjectFrame = (
  source: Record<string, unknown>,
  seen: Set<object>,
  budget: ByteBudget,
  stack: CloneFrame[],
): Record<string, JsonValue> | undefined => {
  if (seen.has(source)) return undefined;
  const keys = Object.keys(source);
  // Minimum bytes for "{}" plus separating commas.
  if (!chargeBytes(budget, 2 + Math.max(0, keys.length - 1))) return undefined;
  seen.add(source);
  const target: Record<string, JsonValue> = {};
  stack.push({ kind: "object", source, target, keys, index: 0 });
  return target;
};

const cloneStep = (
  value: unknown,
  seen: Set<object>,
  budget: ByteBudget,
  stack: CloneFrame[],
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false } => {
  if (value === null) {
    return chargeBytes(budget, 4) ? { ok: true, value } : { ok: false };
  }
  if (typeof value === "boolean") {
    return chargeBytes(budget, value ? 4 : 5) ? { ok: true, value } : { ok: false };
  }
  if (typeof value === "string") {
    // Quotes plus at least 1 UTF-8 byte per UTF-16 code unit (surrogate pairs are 2 -> 4 bytes).
    return chargeBytes(budget, value.length + 2) ? { ok: true, value } : { ok: false };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { ok: false };
    const normalized = value === 0 ? 0 : value;
    return chargeBytes(budget, String(normalized).length)
      ? { ok: true, value: normalized }
      : { ok: false };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return { ok: false };
    // Minimum bytes for "[]" plus separating commas.
    if (!chargeBytes(budget, 2 + Math.max(0, value.length - 1))) return { ok: false };
    seen.add(value);
    const target: JsonValue[] = [];
    stack.push({ kind: "array", source: value, target, index: 0 });
    return { ok: true, value: target };
  }
  if (isPlainObject(value)) {
    const target = pushObjectFrame(value, seen, budget, stack);
    return target === undefined ? { ok: false } : { ok: true, value: target };
  }
  return { ok: false };
};

// Iteratively validates and deep-clones a plain JSON object so deeply nested valid payloads
// within the 40 KiB cap never overflow the JS call stack.
const cloneJsonObject = (
  root: Record<string, unknown>,
  budget: ByteBudget,
): Readonly<Record<string, JsonValue>> | undefined => {
  const seen = new Set<object>();
  const stack: CloneFrame[] = [];
  const clonedRoot = pushObjectFrame(root, seen, budget, stack);
  if (clonedRoot === undefined) return undefined;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;
    if (frame.kind === "array") {
      if (frame.index >= frame.source.length) {
        seen.delete(frame.source);
        stack.pop();
        continue;
      }
      const index = frame.index;
      frame.index += 1;
      if (!(index in frame.source)) return undefined;
      const next = cloneStep(frame.source[index], seen, budget, stack);
      if (!next.ok) return undefined;
      frame.target.push(next.value);
    } else {
      if (frame.index >= frame.keys.length) {
        seen.delete(frame.source);
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index] as string;
      frame.index += 1;
      // Minimum bytes for `"<key>":` (each UTF-16 code unit encodes to at least 1 UTF-8 byte).
      if (!chargeBytes(budget, key.length + 3)) return undefined;
      const next = cloneStep(frame.source[key], seen, budget, stack);
      if (!next.ok) return undefined;
      Object.defineProperty(frame.target, key, {
        value: next.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return clonedRoot;
};

// Reads, validates, and snapshots details, dropping any that are not a JSON object of at most 40 KiB
// of UTF-8, without ever throwing: reading them can itself throw, through a getter.
export const snapshotDetails = (
  read: () => unknown,
): Readonly<Record<string, JsonValue>> | undefined => {
  try {
    const value = read();
    if (value === undefined || !isPlainObject(value)) return undefined;
    const cloned = cloneJsonObject(value, { bytes: 0 });
    if (cloned === undefined) return undefined;
    const serialized = JSON.stringify(cloned);
    if (utf8Encoder.encode(serialized).byteLength > MAX_DETAILS_BYTES) return undefined;
    return cloned;
  } catch {
    return undefined;
  }
};
