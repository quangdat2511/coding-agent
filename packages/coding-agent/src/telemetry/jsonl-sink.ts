import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Clock } from "@coding-agent/agent-core";
import {
  type AttributeValue,
  NOOP_TELEMETRY_CONTEXT,
  type RecordedTelemetryEvent,
  type RecordedTelemetrySpan,
  type SpanOptions,
  type SpanStatus,
  type TelemetryContext,
  TelemetryRecorder,
  type TelemetrySpan,
} from "@coding-agent/ai/telemetry";
import type { Redact } from "../diagnostics.ts";
import { createOwnerOnlyFile } from "../files.ts";

// The Local Telemetry Trace (ADR 0023 §5.2): one JSON line for each settled Telemetry Span.

export const TRACE_MAX_BYTES = 10 * 1024 * 1024;
export const TRACE_RETENTION = 10;

const TRACE_FILE = /^telemetry-.*\.jsonl$/;

export type TraceTarget =
  // A new file in `<CODING_AGENT_HOME>/logs/`, where only the newest ones are kept.
  | { readonly kind: "default"; readonly home: string }
  // The person's own file, which is appended to and never removed.
  | { readonly kind: "custom"; readonly path: string }
  // The person gave a path that cannot name a file.
  | { readonly kind: "unusable" };

export interface TraceFileSystem {
  // Fails when the file exists.
  create(path: string, text: string): void;
  // Gives false, and writes nothing, when the file would grow past `maxBytes`. Processes that share
  // a file do not wait for each other, so each can pass the limit by its one line (ADR 0023 §10).
  append(path: string, text: string, options: AppendOptions): boolean;
}

interface AppendOptions {
  readonly maxBytes: number;
  // True for the first write to a custom path, which can hold earlier lines.
  readonly first: boolean;
}

export interface JsonlFileTelemetryOptions {
  readonly target: TraceTarget;
  readonly clock: Pick<Clock, "now" | "monotonicMs">;
  // The whole sanitization pipeline, applied to each string that a span carries.
  readonly sanitize: Redact;
  // Called once when a custom path does not take the first line. Later failures are silent.
  readonly onUnusablePath?: () => void;
  // Replaces the disk, for tests.
  readonly files?: TraceFileSystem;
}

const diskTraceFiles: TraceFileSystem = {
  create: createOwnerOnlyFile,
  append(path, text, { maxBytes, first }) {
    // Opening a FIFO would wait for its reader.
    if (statSync(path, { throwIfNoEntry: false })?.isFile() === false) {
      throw new Error("not a regular file");
    }
    const flags = constants.O_WRONLY | constants.O_APPEND;
    const fd = openSync(path, first ? flags | constants.O_CREAT : flags, 0o600);
    try {
      const { size } = fstatSync(fd);
      const cut = first && endsInsideLine(path, size);
      if (size + (cut ? 1 : 0) + Buffer.byteLength(text) > maxBytes) return false;
      // A file that grew since has another writer, which ended the line or is still writing its own.
      if (cut && fstatSync(fd).size === size) endLineAt(path, size);
      appendFileSync(fd, text);
      return true;
    } finally {
      closeSync(fd);
    }
  },
};

// An earlier process can have been stopped in the middle of its last line. This fails on a file that
// is writable but not readable, where a new line could join the last one and spoil both.
function endsInsideLine(path: string, size: number): boolean {
  if (size === 0) return false;
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last.toString() !== "\n";
  } finally {
    closeSync(fd);
  }
}

// Writes at a fixed offset, not at the end of the file, so that processes that find the same cut line
// at once end it once together. If each one appended the line end, the file would get blank lines.
function endLineAt(path: string, offset: number): void {
  const fd = openSync(path, constants.O_WRONLY);
  try {
    writeSync(fd, "\n", offset);
  } finally {
    closeSync(fd);
  }
}

interface SpanTimes {
  readonly startedAt: string;
  readonly startedMs: number;
  readonly eventOffsets: number[];
}

export class JsonlFileTelemetryContext implements TelemetryContext {
  private readonly files: TraceFileSystem;
  private readonly times = new WeakMap<RecordedTelemetrySpan, SpanTimes>();
  private readonly recorder: TelemetryRecorder;
  private openedPath: string | undefined;
  private stopped = false;

  constructor(private readonly options: JsonlFileTelemetryOptions) {
    this.files = options.files ?? diskTraceFiles;
    const { clock } = options;
    this.recorder = new TelemetryRecorder({
      onStart: (span) => {
        this.times.set(span, {
          startedAt: clock.now(),
          startedMs: clock.monotonicMs(),
          eventOffsets: [],
        });
      },
      onEvent: (span) => {
        const times = this.times.get(span);
        times?.eventOffsets.push(clock.monotonicMs() - times.startedMs);
      },
      onSettle: (span) => this.write(span),
    });
  }

  // Set once the trace has stopped for good, after a failure or at the size limit.
  get disabled(): true | undefined {
    return this.stopped ? true : undefined;
  }

  // The file being written. Undefined before the first settled span and once the trace has stopped.
  get activePath(): string | undefined {
    return this.stopped ? undefined : this.openedPath;
  }

  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    return (this.stopped ? NOOP_TELEMETRY_CONTEXT : this.recorder).startSpan(options, callback);
  }

  private write(span: RecordedTelemetrySpan): void {
    if (this.stopped) return;
    try {
      const times = this.times.get(span);
      if (times !== undefined && this.writeLine(`${JSON.stringify(this.lineOf(span, times))}\n`)) {
        return;
      }
    } catch {
      // A failed write ends the trace, without a retry that would block the Session.
    }
    this.stopped = true;
    if (this.options.target.kind !== "default" && this.openedPath === undefined) {
      this.options.onUnusablePath?.();
    }
  }

  // Gives false at the size limit.
  private writeLine(line: string): boolean {
    const { target } = this.options;
    if (target.kind === "unusable") return false;
    if (target.kind === "default" && this.openedPath === undefined) {
      if (Buffer.byteLength(line) > TRACE_MAX_BYTES) return false;
      this.openedPath = this.createDefaultFile(target.home, line);
      return true;
    }
    const path = target.kind === "custom" ? target.path : this.openedPath;
    if (path === undefined) return false;
    const written = this.files.append(path, line, {
      maxBytes: TRACE_MAX_BYTES,
      // A file the person deleted during the Session does not come back.
      first: this.openedPath === undefined,
    });
    if (written) this.openedPath = path;
    return written;
  }

  private createDefaultFile(home: string, line: string): string {
    const directory = join(home, "logs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Retention must never follow a logs symlink into another directory.
    if (!lstatSync(directory).isDirectory()) throw new Error("invalid logs directory");
    const timestamp = this.options.clock.now().replace(/[-:.]/g, "");
    const path = join(
      directory,
      `telemetry-${timestamp}-${process.pid}-${randomBytes(2).toString("hex")}.jsonl`,
    );
    this.files.create(path, line);
    retainNewestTraces(directory);
    return path;
  }

  private lineOf(span: RecordedTelemetrySpan, times: SpanTimes) {
    return {
      schemaVersion: 1,
      spanId: span.id,
      parentSpanId: span.parentId,
      endSequence: span.endSequence,
      name: span.name,
      startedAt: times.startedAt,
      durationMs: this.options.clock.monotonicMs() - times.startedMs,
      status: this.statusOf(span.status),
      attributes: this.attributesOf(span.attributes),
      events: span.events.map((event, index) => ({
        name: event.name,
        offsetMs: times.eventOffsets[index],
        attributes: this.attributesOf(event.attributes),
      })),
    };
  }

  // An uncaught error names itself, so even its name is not trusted.
  private statusOf(status: SpanStatus): SpanStatus {
    if (status.status === "ok" || status.error === undefined) return status;
    const { sanitize } = this.options;
    const { name, code } = status.error;
    return {
      status: "error",
      error: { name: sanitize(name), ...(code === undefined ? {} : { code: sanitize(code) }) },
    };
  }

  private attributesOf(attributes: RecordedTelemetryEvent["attributes"]) {
    const kept: [string, unknown][] = [];
    for (const [key, value] of Object.entries(attributes)) {
      if (isNonFinite(value)) continue;
      kept.push([key, this.cleanValue(value)]);
    }
    return Object.fromEntries(kept);
  }

  private cleanValue(value: AttributeValue): unknown {
    if (typeof value === "string") return this.options.sanitize(value);
    if (typeof value !== "object") return value;
    return [...value]
      .filter((item) => !isNonFinite(item))
      .map((item) => (typeof item === "string" ? this.options.sanitize(item) : item));
  }
}

const isNonFinite = (value: unknown): boolean =>
  typeof value === "number" && !Number.isFinite(value);

function retainNewestTraces(directory: string): void {
  try {
    const traces = readdirSync(directory)
      .filter((name) => TRACE_FILE.test(name))
      .sort();
    for (const name of traces.slice(0, -TRACE_RETENTION)) {
      try {
        unlinkSync(join(directory, name));
      } catch {
        // Another process can hold the file on Windows.
      }
    }
  } catch {
    // Retention is best effort.
  }
}
