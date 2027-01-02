import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { diagnosticSanitizer } from "../src/crash-log.ts";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import {
  JsonlFileTelemetryContext,
  type JsonlFileTelemetryOptions,
} from "../src/telemetry/jsonl-sink.ts";
import { noModeBits, permissionsIgnored } from "./support/platform.ts";

const MIB = 1024 * 1024;
let home: string;
let ms: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "coding-agent-trace-"));
  ms = 100;
});
afterEach(() => rm(home, { recursive: true, force: true }));

const sinkWith = (options: Partial<JsonlFileTelemetryOptions> = {}) =>
  new JsonlFileTelemetryContext({
    target: { kind: "default", home },
    clock: { now: () => "2026-12-31T01:02:03.004Z", monotonicMs: () => ms },
    sanitize: (text) => text,
    ...options,
  });
const custom = (path: string) => ({ kind: "custom", path }) as const;
const logs = () => join(home, "logs");
const traces = () =>
  readdirSync(logs())
    .filter((name) => name.startsWith("telemetry-"))
    .sort();
const linesOf = (path: string) =>
  readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
const errno = (code: string) => Object.assign(new Error(code), { code });

describe("a Local Telemetry Trace", () => {
  it("creates its file at the first settled span and times each line with the clock", async () => {
    const sink = sinkWith();
    await sink.startSpan({ name: "parent", attributes: { a: 1 } }, async (span) => {
      ms = 130;
      span.addEvent("retry", { attempt: 1 });
      expect(existsSync(logs())).toBe(false);
      expect(sink.activePath).toBeUndefined();
      await span.startSpan({ name: "child" }, () => {
        ms = 150;
      });
      ms = 175;
    });

    const [name = ""] = traces();
    expect(name).toMatch(
      new RegExp(`^telemetry-20261231T010203004Z-${process.pid}-[0-9a-f]{4}\\.jsonl$`),
    );
    const path = join(logs(), name);
    expect(sink.activePath).toBe(path);
    const startedAt = "2026-12-31T01:02:03.004Z";
    expect(linesOf(path)).toEqual([
      {
        schemaVersion: 1,
        spanId: 2,
        parentSpanId: 1,
        endSequence: 1,
        name: "child",
        startedAt,
        durationMs: 20,
        status: { status: "ok" },
        attributes: {},
        events: [],
      },
      {
        schemaVersion: 1,
        spanId: 1,
        parentSpanId: null,
        endSequence: 2,
        name: "parent",
        startedAt,
        durationMs: 75,
        status: { status: "ok" },
        attributes: { a: 1 },
        events: [{ name: "retry", offsetMs: 30, attributes: { attempt: 1 } }],
      },
    ]);
  });

  it.skipIf(noModeBits)("gives default and custom files to their owner only", async () => {
    await sinkWith().startSpan({ name: "a" }, () => {});
    const path = join(home, "mine.jsonl");
    await sinkWith({ target: custom(path) }).startSpan({ name: "a" }, () => {});
    for (const file of [join(logs(), traces()[0] ?? ""), path]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("scrubs secrets, headers, queries, controls and paths, and drops non-finite numbers", async () => {
    const repoRoot = join(home, "work", "private-repo");
    const secret = "credential-value-123";
    const { redact } = createAddOnlyRedactor([{ reveal: () => secret }]);
    const path = join(home, "mine.jsonl");
    const sink = sinkWith({
      target: custom(path),
      sanitize: diagnosticSanitizer({ home, repoRoot, redact }),
    });
    const dirty = {
      secret: `x ${secret.slice(0, 5)}\u001b[31m${secret.slice(5)}`,
      header: "Authorization: Basic abc",
      query: "https://host/?token=abc&b=1",
      paths: [join(repoRoot, "a.ts"), join(home, "b"), join(homedir(), "c")],
      nan: Number.NaN,
      infinity: Number.POSITIVE_INFINITY,
      numbers: [1, Number.NaN, 2],
      ok: true,
    };
    const failure = new Error("free text");
    failure.name = `Bad ${secret}`;
    await sink
      .startSpan({ name: "a", attributes: dirty }, (span) => {
        span.addEvent("e", dirty);
        throw failure;
      })
      .catch(() => {});

    const [line] = linesOf(path);
    const clean = {
      secret: "x [redacted]",
      header: "Authorization: [redacted]",
      query: "https://host/?token=[redacted]&b=1",
      paths: [join("<REPO>", "a.ts"), join("<CODING_AGENT_HOME>", "b"), join("<HOME>", "c")],
      numbers: [1, 2],
      ok: true,
    };
    expect(line.attributes).toEqual(clean);
    expect(line.events[0].attributes).toEqual(clean);
    expect(line.status).toEqual({ status: "error", error: { name: "Bad [redacted]" } });
  });

  it("stops before its file passes 10 MiB", async () => {
    const sink = sinkWith();
    const big = { text: "x".repeat(4 * MIB) };
    for (let i = 0; i < 3; i++) await sink.startSpan({ name: "big", attributes: big }, () => {});
    expect(sink.disabled).toBe(true);
    expect(sink.activePath).toBeUndefined();

    expect(await sink.startSpan({ name: "small" }, () => 42)).toBe(42);
    expect(linesOf(join(logs(), traces()[0] ?? ""))).toHaveLength(2);
  });

  it("keeps the newest 10 traces and no other log is removed", async () => {
    mkdirSync(logs());
    const others = ["crash-1.json", "debug-1.json", "mcp.log", "mcp.log.1"];
    const old = Array.from(
      { length: 12 },
      (_, i) => `telemetry-20260101T0000000${10 + i}Z-1-aaaa.jsonl`,
    );
    for (const name of [...others, ...old]) writeFileSync(join(logs(), name), "");

    await sinkWith().startSpan({ name: "a" }, () => {});

    expect(traces()).toHaveLength(10);
    expect(traces().slice(0, 9)).toEqual(old.slice(3));
    for (const name of others) expect(existsSync(join(logs(), name))).toBe(true);
  });

  for (const code of ["EBUSY", "EPERM"]) {
    it(`stops without a retry or a throw on ${code}`, async () => {
      let creates = 0;
      let appends = 0;
      const creating = sinkWith({
        files: {
          create() {
            creates++;
            throw errno(code);
          },
          append: () => true,
        },
      });
      const appending = sinkWith({
        files: {
          create() {},
          append() {
            appends++;
            throw errno(code);
          },
        },
      });
      for (const sink of [creating, appending]) {
        for (let i = 0; i < 4; i++) {
          expect(await sink.startSpan({ name: "a" }, () => i)).toBe(i);
        }
        expect(sink.disabled).toBe(true);
      }
      expect([creates, appends]).toEqual([1, 1]);
    });
  }
});

describe("a custom trace path", () => {
  it("is appended to, and never removed by retention", async () => {
    const path = join(home, "mine.jsonl");
    writeFileSync(path, '{"earlier":true}\n');
    await sinkWith({ target: custom(path) }).startSpan({ name: "a" }, () => {});
    expect(linesOf(path)).toMatchObject([{ earlier: true }, { name: "a" }]);
  });

  it("starts a new line after a last line that was cut off", async () => {
    const path = join(home, "mine.jsonl");
    writeFileSync(path, '{"cut":');
    await sinkWith({ target: custom(path) }).startSpan({ name: "a" }, () => {});
    const [cut, line = ""] = readFileSync(path, "utf8").split("\n");
    expect(cut).toBe('{"cut":');
    expect(JSON.parse(line)).toMatchObject({ name: "a" });
  });

  // Root can read the file, and Windows has no write-only files.
  it.skipIf(permissionsIgnored)(
    "reports a file whose last line cannot be read, and leaves it as it is",
    async () => {
      const path = join(home, "mine.jsonl");
      writeFileSync(path, '{"valid":true}');
      chmodSync(path, 0o200);
      let unusable = 0;
      const sink = sinkWith({ target: custom(path), onUnusablePath: () => unusable++ });
      await sink.startSpan({ name: "a" }, () => {});
      expect(unusable).toBe(1);
      chmodSync(path, 0o600);
      expect(readFileSync(path, "utf8")).toBe('{"valid":true}');
    },
  );

  it("reports a file that is already full, and leaves it as it is", async () => {
    const path = join(home, "mine.jsonl");
    writeFileSync(path, "x".repeat(10 * MIB));
    let unusable = 0;
    const sink = sinkWith({ target: custom(path), onUnusablePath: () => unusable++ });
    await sink.startSpan({ name: "a" }, () => {});
    expect(unusable).toBe(1);
    expect(statSync(path).size).toBe(10 * MIB);
  });

  it("does not come back after the person deletes it", async () => {
    const path = join(home, "mine.jsonl");
    let unusable = 0;
    const sink = sinkWith({ target: custom(path), onUnusablePath: () => unusable++ });
    await sink.startSpan({ name: "a" }, () => {});
    await rm(path);
    await sink.startSpan({ name: "b" }, () => {});
    expect(existsSync(path)).toBe(false);
    expect(sink.disabled).toBe(true);
    expect(unusable).toBe(0);
  });

  it("reports once that it cannot be opened", async () => {
    for (const path of [home, join(home, "missing", "trace.jsonl")]) {
      let unusable = 0;
      const sink = sinkWith({ target: custom(path), onUnusablePath: () => unusable++ });
      for (let i = 0; i < 2; i++) expect(await sink.startSpan({ name: "a" }, () => i)).toBe(i);
      expect(unusable).toBe(1);
      expect(sink.disabled).toBe(true);
    }
  });
});
