import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordedTelemetrySpan, TelemetryContext } from "@coding-agent/ai/telemetry";
import { createTelemetryAdapterConformance } from "@coding-agent/ai/telemetry/testing";
import { systemClock } from "../src/clock-and-ids.ts";
import { JsonlFileTelemetryContext } from "../src/telemetry/jsonl-sink.ts";

function spansIn(path: string): RecordedTelemetrySpan[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      const { spanId, parentSpanId, name, attributes, events, status, endSequence } =
        JSON.parse(line);
      return {
        id: spanId,
        parentId: parentSpanId,
        name,
        attributes,
        events,
        status,
        settled: true,
        endSequence,
      };
    });
}

const cases = createTelemetryAdapterConformance(async () => {
  const folder = await mkdtemp(join(tmpdir(), "coding-agent-trace-"));
  const path = join(folder, "trace.jsonl");
  const sink = new JsonlFileTelemetryContext({
    target: { kind: "custom", path },
    clock: systemClock,
    sanitize: (text) => text,
  });
  // The trace holds only settled spans, so the fixture itself follows the ones that are open.
  const open = new Set<string>();
  const context: TelemetryContext = {
    startSpan(options, callback) {
      const key = crypto.randomUUID();
      open.add(key);
      const pending = sink.startSpan(options, callback);
      const settled = () => void open.delete(key);
      pending.then(settled, settled);
      return pending;
    },
  };
  return {
    context,
    async getSpans() {
      const unsettled = [...open].map(
        (): RecordedTelemetrySpan => ({
          id: 0,
          parentId: null,
          name: "open",
          attributes: {},
          events: [],
          status: { status: "ok" },
          settled: false,
        }),
      );
      return [...spansIn(path), ...unsettled];
    },
    async dispose() {
      await rm(folder, { recursive: true, force: true });
    },
  };
});

for (const item of cases) test(`${item.group} / ${item.name}`, item.run);
test("all ten adapter cases are registered", () => expect(cases).toHaveLength(10));
