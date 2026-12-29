import { expect, test } from "bun:test";
import type { RecordedTelemetrySpan } from "../src/telemetry/index.ts";
import {
  createTypedSpanStarter,
  defineTelemetrySchema,
  InMemoryTelemetryContext,
} from "../src/telemetry/index.ts";
import {
  assertRecordedSpansMatchSchemas,
  validateRecordedSpans,
} from "../src/telemetry/testing/index.ts";

const common = {
  description: "operation",
  status: { default: "ok", errorWhen: "throws" },
  startAttributes: {},
  endAttributes: {},
} as const;
const schema = defineTelemetrySchema({
  version: 1,
  spans: {
    root: {
      ...common,
      parents: { kind: "root_or_external" },
      startAttributes: {
        mode: { type: "string", values: ["fast", "slow"], description: "speed", required: true },
        enabled: { type: "boolean", description: "flag", required: false },
      },
      endAttributes: { count: { type: "number", description: "total" } },
      events: {
        sample: {
          description: "progress",
          attributes: {
            items: {
              type: "number[]",
              elementValues: [1, 2],
              description: "samples",
              required: true,
            },
          },
        },
      },
    },
    child: { ...common, parents: { kind: "spans", spans: ["root"] } },
  },
});
const schemas = [schema] as const;
const context = new InMemoryTelemetryContext();
const start = createTypedSpanStarter(context, schemas);

function typeChecks() {
  const extra = { mode: "fast", other: true } as const;
  // @ts-expect-error unknown key on a variable
  start("root", extra, () => {});
  // @ts-expect-error missing required start attribute
  start("root", {}, () => {});
  // @ts-expect-error closed set
  start("root", { mode: "other" }, () => {});
  // @ts-expect-error no attributes on child
  start("child", extra, () => {});
  // @ts-expect-error duplicate span names
  createTypedSpanStarter(context, [schema, schema]);
  start("root", { mode: "fast" }, (span) => {
    // @ts-expect-error event is undeclared
    span.addEvent("unknown");
    // @ts-expect-error missing required event attributes
    span.addEvent("sample");
    // @ts-expect-error closed element values
    span.addEvent("sample", { items: [3] });
    // @ts-expect-error undeclared end attribute
    span.setAttributes({ count: 1, other: true });
  });
}
void typeChecks;
test("typed starter delegates without inspecting schemas", async () => {
  const unreadable = new Proxy(schemas, {
    get() {
      throw new Error("schema inspected");
    },
  });
  const run = createTypedSpanStarter(context, unreadable);
  const result: Promise<number> = run("root", { mode: "slow" }, (span) => {
    span.addEvent("sample", { items: [1, 2] });
    span.setAttributes({ count: 2 });
    return 42;
  });
  expect(await result).toBe(42);
  expect(context.getSpans()[0]).toMatchObject({
    name: "root",
    attributes: { mode: "slow", count: 2 },
  });
});

const root: RecordedTelemetrySpan = {
  id: 1,
  parentId: null,
  name: "root",
  attributes: { mode: "fast", enabled: false, count: 1 },
  events: [{ name: "sample", attributes: { items: [1] } }],
  status: { status: "ok" },
  settled: true,
  endSequence: 2,
};
const child: RecordedTelemetrySpan = {
  ...root,
  name: "child",
  attributes: {},
  events: [],
  id: 2,
  parentId: 1,
  endSequence: 1,
};
test("checks parents independently of snapshot order and rejects duplicate declarations", () => {
  assertRecordedSpansMatchSchemas([child, root], schemas);
  expect(validateRecordedSpans([], [schema, schema])).toHaveLength(2);
});
const badEvents: RecordedTelemetrySpan["attributes"][] = [
  {},
  { items: [3] },
  { items: [Infinity] },
  { items: 1 },
  { items: ["1"] },
  { items: [1], extra: true },
];
const invalid: RecordedTelemetrySpan[] = [
  { ...root, name: "unknown" },
  { ...root, name: "constructor" },
  { ...root, attributes: {} },
  { ...root, attributes: { mode: "fast", extra: true } },
  { ...root, attributes: { mode: "other" } },
  { ...root, attributes: { mode: "fast", enabled: 0 } },
  { ...root, attributes: { mode: "fast", count: NaN } },
  { ...root, parentId: 2 },
  { ...child, parentId: null },
  { ...child, parentId: 3 },
  { ...child, parentId: 2 },
  { ...root, events: [{ name: "missing", attributes: {} }] },
  ...badEvents.map((attributes) => ({ ...root, events: [{ name: "sample", attributes }] })),
  { ...root, settled: false },
];
test.each(invalid)("rejects schema violation %#", (span) => {
  expect(validateRecordedSpans([span], schemas).length).toBeGreaterThan(0);
  expect(() => assertRecordedSpansMatchSchemas([span], schemas)).toThrow();
});
