import type { JsonValue } from "@coding-agent/agent-core";
import { errorMessage } from "./errors.ts";
import type { ExtensionEntry, ExtensionSessionStore } from "./public.ts";

// Kept local to `src/extensions/` because the extensions import boundary forbids importing
// `../session-file.ts` or `../diagnostics.ts`.
const SESSION_SCHEMA_VERSION = 1;
export const EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;
export const MAX_EXTENSION_ENTRY_LINE_BYTES = 64 * 1024;

type Redact = (text: string) => string;

export function redactJsonValue<T>(value: T, redact: Redact): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, redact)) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    Object.defineProperty(out, redact(name), {
      value: redactJsonValue(item, redact),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

export interface StoredExtensionEntry {
  readonly occurredAt: string;
  readonly extension: string;
  readonly customType: string;
  readonly data: JsonValue;
}

export interface PrepareExtensionEntryInput {
  readonly extension: string;
  readonly customType: string;
  readonly data: JsonValue;
  readonly occurredAt: string;
  readonly redact: Redact;
}

export interface ExtensionEntryStoreOptions {
  readonly redact: Redact;
  readonly now?: () => string;
}

export interface SessionEntryBinding {
  readonly entries: readonly StoredExtensionEntry[];
  readonly writeEntry?: (entry: StoredExtensionEntry) => void;
  readonly checkUnloaded?: boolean;
}

export interface ExtensionEntryStore {
  append(extensionId: string, customType: string, data: JsonValue): StoredExtensionEntry;
  getEntries(extensionId: string, customType?: string): readonly ExtensionEntry[];
  forExtension(extensionId: string): ExtensionSessionStore;
  reset(
    initialEntries: readonly StoredExtensionEntry[],
    sink?: (entry: StoredExtensionEntry) => void,
  ): void;
  setSink(sink: ((entry: StoredExtensionEntry) => void) | undefined): void;
  unloadedExtensionIds(loadedIds: ReadonlySet<string>): readonly string[];
}

function assertJsonRoundTripValue(value: unknown, ancestors: Set<object>, label: string): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(
        `${label} must survive JSON.stringify/JSON.parse (non-finite number is not allowed)`,
      );
    }
    return;
  }
  if (typeof value !== "object") {
    throw new Error(
      `${label} must survive JSON.stringify/JSON.parse (unsupported type: ${typeof value})`,
    );
  }
  if (ancestors.has(value)) {
    throw new Error(
      `${label} must survive JSON.stringify/JSON.parse (circular reference is not allowed)`,
    );
  }
  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) {
          throw new Error(
            `${label} must survive JSON.stringify/JSON.parse (sparse array is not allowed)`,
          );
        }
        assertJsonRoundTripValue(value[i], ancestors, label);
      }
    } finally {
      ancestors.delete(value);
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(
      `${label} must survive JSON.stringify/JSON.parse (non-plain object is not allowed)`,
    );
  }
  ancestors.add(value);
  try {
    for (const key of Object.keys(value)) {
      assertJsonRoundTripValue((value as Record<string, unknown>)[key], ancestors, label);
    }
  } finally {
    ancestors.delete(value);
  }
}

export function validateCustomType(
  customType: unknown,
  label = "Extension Entry",
): asserts customType is string {
  if (typeof customType !== "string" || !EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN.test(customType)) {
    throw new Error(`${label} customType must match ${EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN.source}`);
  }
}

export function roundTripJsonData(data: unknown, label = "Extension Entry data"): JsonValue {
  assertJsonRoundTripValue(data, new Set<object>(), label);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(data);
  } catch (error) {
    throw new Error(`${label} failed JSON.stringify: ${errorMessage(error)}`);
  }
  if (typeof serialized !== "string") {
    throw new Error(`${label} must survive JSON.stringify/JSON.parse`);
  }
  try {
    return JSON.parse(serialized) as JsonValue;
  } catch (error) {
    throw new Error(`${label} failed JSON.parse: ${errorMessage(error)}`);
  }
}

/**
 * Synchronously validates `customType`, verifies `data` survives a `JSON.stringify`/`JSON.parse`
 * round trip, redacts credentials, and enforces the 64 KiB UTF-8 serialized JSONL line limit
 * (ADR 0011 §6.3, ADR 0009 §4.4). Throws synchronously on any violation.
 */
export function prepareExtensionEntry(input: PrepareExtensionEntryInput): StoredExtensionEntry {
  validateCustomType(input.customType);
  const roundTripped = roundTripJsonData(input.data);
  const redactedData = redactJsonValue(roundTripped, input.redact);
  // Measure the full serialized JSONL line with the same redaction applied as session-file.ts,
  // without re-traversing `redactedData`.
  const serializedRecord = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    record: "extension_entry" as const,
    occurredAt: input.redact(input.occurredAt),
    extension: input.redact(input.extension),
    customType: input.redact(input.customType),
    data: redactedData,
  };
  const line = `${JSON.stringify(serializedRecord)}\n`;
  const byteLength = Buffer.byteLength(line, "utf8");
  if (byteLength > MAX_EXTENSION_ENTRY_LINE_BYTES) {
    throw new Error(
      `Extension Entry serialized line (${byteLength} bytes) exceeds ${MAX_EXTENSION_ENTRY_LINE_BYTES} byte limit`,
    );
  }
  return {
    occurredAt: input.occurredAt,
    extension: input.extension,
    customType: input.customType,
    data: redactedData,
  };
}

export function unloadedExtensionEntriesNotice(missingIds: readonly string[]): string {
  const list = missingIds.join(", ");
  return `Preserved extension entries for unloaded extension(s): ${list}.`;
}

export function createExtensionEntryStore(
  options: ExtensionEntryStoreOptions,
): ExtensionEntryStore {
  const now = options.now ?? (() => new Date().toISOString());
  let entries: StoredExtensionEntry[] = [];
  let sink: ((entry: StoredExtensionEntry) => void) | undefined;

  const append = (
    extensionId: string,
    customType: string,
    data: JsonValue,
  ): StoredExtensionEntry => {
    const entry = prepareExtensionEntry({
      extension: extensionId,
      customType,
      data,
      occurredAt: now(),
      redact: options.redact,
    });
    entries.push(entry);
    sink?.(entry);
    return entry;
  };

  const getEntries = (extensionId: string, customType?: string): readonly ExtensionEntry[] => {
    const matched: ExtensionEntry[] = [];
    for (const entry of entries) {
      if (entry.extension !== extensionId) continue;
      if (customType !== undefined && entry.customType !== customType) continue;
      matched.push({
        customType: entry.customType,
        data: structuredClone(entry.data),
        occurredAt: entry.occurredAt,
      });
    }
    return matched;
  };

  return {
    append,
    getEntries,
    forExtension(extensionId) {
      return Object.freeze<ExtensionSessionStore>({
        getEntries: (customType?: string) => getEntries(extensionId, customType),
      });
    },
    reset(initialEntries, nextSink) {
      entries = initialEntries.map((entry) => ({
        occurredAt: entry.occurredAt,
        extension: entry.extension,
        customType: entry.customType,
        data: structuredClone(entry.data),
      }));
      sink = nextSink;
    },
    setSink(nextSink) {
      sink = nextSink;
    },
    unloadedExtensionIds(loadedIds) {
      const seen = new Set<string>();
      const missing: string[] = [];
      for (const entry of entries) {
        if (!loadedIds.has(entry.extension) && !seen.has(entry.extension)) {
          seen.add(entry.extension);
          missing.push(entry.extension);
        }
      }
      return missing;
    },
  };
}
