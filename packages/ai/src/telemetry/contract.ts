export type AttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export interface SpanAttributes {
  [name: string]: AttributeValue | undefined;
}

export interface SpanOptions {
  readonly name: string;
  readonly attributes?: SpanAttributes;
}

export interface SpanErrorInfo {
  readonly name: string;
  readonly code?: string;
}

export type SpanStatus =
  | { readonly status: "ok" }
  | { readonly status: "error"; readonly error?: SpanErrorInfo };

export interface TelemetryContext {
  /** Lets type-only consumers bypass instrumentation for the no-op context. */
  readonly disabled?: true;
  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T>;
}

export interface TelemetrySpan extends TelemetryContext {
  addEvent(name: string, attributes?: SpanAttributes): void;
  setAttributes(attributes: SpanAttributes): void;
  setStatus(status: SpanStatus): void;
}

function startSpan<T>(
  _options: SpanOptions,
  callback: (span: TelemetrySpan) => T | Promise<T>,
): Promise<T> {
  try {
    return Promise.resolve(callback(noopSpan));
  } catch (error) {
    return Promise.reject(error);
  }
}
const noopSpan: TelemetrySpan = Object.freeze({
  startSpan,
  addEvent() {},
  setAttributes() {},
  setStatus() {},
});
export const NOOP_TELEMETRY_CONTEXT: TelemetryContext = Object.freeze({
  startSpan,
  disabled: true as const,
});
