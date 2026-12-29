import {
  type AttributeValue,
  NOOP_TELEMETRY_CONTEXT as noop,
  type SpanAttributes,
  type SpanOptions,
  type SpanStatus,
  type TelemetryContext,
  type TelemetrySpan,
} from "./contract.ts";

export interface RecordedTelemetryEvent {
  readonly name: string;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
}
export interface RecordedTelemetrySpan extends RecordedTelemetryEvent {
  readonly id: number;
  readonly parentId: number | null;
  readonly events: readonly RecordedTelemetryEvent[];
  readonly status: SpanStatus;
  readonly settled: boolean;
  readonly endSequence?: number;
}

function copyAttributes(attributes: SpanAttributes = {}): Record<string, AttributeValue> {
  const copy: Record<string, AttributeValue> = Object.create(null);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    if (typeof value !== "object") {
      copy[key] = value;
      continue;
    }
    // An array may override slice, its iterator or its species constructor.
    const elements = [];
    for (let i = 0, length = value.length; i < length; i++) elements.push(value[i]);
    copy[key] = elements as AttributeValue;
  }
  return copy;
}

// Project onto the contract even if a caller supplies an Error with extra fields.
function copyStatus(status: SpanStatus): SpanStatus {
  if (status.status === "ok") return { status: "ok" };
  const error = status.error;
  if (!error) return { status: "error" };
  const { name, code } = error;
  return { status: "error", error: code === undefined ? { name } : { name, code } };
}

function failure(reason: unknown): SpanStatus {
  try {
    if (reason instanceof Error) {
      const name = reason.name;
      if (typeof name === "string" && name.length > 0) return { status: "error", error: { name } };
    }
  } catch {
    /* Even instanceof can fail on a proxy. */
  }
  return { status: "error" };
}

function mayBeThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return "then" in value;
  } catch {
    // A proxy may forbid property checks. Let the normalized promise determine settlement.
    return true;
  }
}

class Recording {
  readonly spans: RecordedTelemetrySpan[] = [];
  private nextEndSequence = 1;

  start<T>(
    parentId: number | null,
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    let initial: RecordedTelemetryEvent;
    try {
      initial = { name: options.name, attributes: copyAttributes(options.attributes) };
    } catch {
      return noop.startSpan(options, callback);
    }

    const events: RecordedTelemetryEvent[] = [];
    const record = {
      ...initial,
      id: this.spans.length + 1,
      parentId,
      events,
      status: { status: "ok" } as SpanStatus,
      settled: false,
      endSequence: undefined as number | undefined,
    };
    this.spans.push(record);
    let explicit = false;
    const span: TelemetrySpan = {
      startSpan: (child, run) =>
        record.settled ? noop.startSpan(child, run) : this.start(record.id, child, run),
      addEvent(name, attributes) {
        if (record.settled) return;
        try {
          events.push({ name, attributes: copyAttributes(attributes) });
        } catch {
          /* Ignore unreadable events. */
        }
      },
      setAttributes(attributes) {
        if (record.settled) return;
        try {
          record.attributes = { ...record.attributes, ...copyAttributes(attributes) };
        } catch {
          /* Keep the prior attributes intact. */
        }
      },
      setStatus(status) {
        if (record.settled) return;
        try {
          record.status = copyStatus(status);
          explicit = true;
        } catch {
          /* Preserve automatic error capture. */
        }
      },
    };
    const settle = () => {
      record.settled = true;
      record.endSequence = this.nextEndSequence++;
    };
    const reject = (reason: unknown) => {
      if (!explicit) record.status = failure(reason);
      settle();
    };
    try {
      const result = callback(span);
      // Observe the same promise we return. Probing then or returning through an async
      // wrapper can read a caller-defined then getter twice and change the outcome.
      const promise = Promise.resolve(result);
      if (!mayBeThenable(result)) {
        settle();
      } else {
        Promise.prototype.then.call(promise, settle, reject);
      }
      return promise;
    } catch (reason) {
      reject(reason);
      return Promise.reject(reason);
    }
  }
}

export class InMemoryTelemetryContext implements TelemetryContext {
  private recording = new Recording();
  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    return this.recording.start(null, options, callback);
  }
  getSpans(): readonly RecordedTelemetrySpan[] {
    return this.recording.spans.map((span) => ({
      ...span,
      attributes: copyAttributes(span.attributes),
      status: copyStatus(span.status),
      events: span.events.map((event) => ({
        ...event,
        attributes: copyAttributes(event.attributes),
      })),
    }));
  }
  clear(): void {
    // Outstanding callbacks retain their old recording and cannot consume new IDs.
    this.recording = new Recording();
  }
}
