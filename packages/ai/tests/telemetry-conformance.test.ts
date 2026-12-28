import { expect, test } from "bun:test";
import { InMemoryTelemetryContext, type TelemetrySpan } from "../src/telemetry/index.ts";
import { createTelemetryAdapterConformance } from "../src/telemetry/testing/index.ts";

test("clear isolates the next recording even from unfinished callbacks", async () => {
  const context = new InMemoryTelemetryContext();
  let previous: TelemetrySpan | undefined;
  const pending = context.startSpan({ name: "old" }, async (span) => {
    previous = span;
    await Promise.resolve();
  });
  context.clear();
  await previous?.startSpan({ name: "stale" }, () => {});
  await pending;
  await context.startSpan({ name: "new" }, () => {});
  expect(context.getSpans()).toEqual([
    {
      name: "new",
      id: 1,
      parentId: null,
      attributes: {},
      events: [],
      status: { status: "ok" },
      settled: true,
      endSequence: 1,
    },
  ]);
});

const cases = createTelemetryAdapterConformance(() => {
  const context = new InMemoryTelemetryContext();
  return {
    context,
    async getSpans() {
      return context.getSpans();
    },
    async dispose() {
      context.clear();
    },
  };
});
for (const item of cases) test(`${item.group} / ${item.name}`, item.run);
test("all ten adapter cases are registered", () => expect(cases).toHaveLength(10));
test("retains non-finite values and isolates nested snapshots", async () => {
  const context = new InMemoryTelemetryContext();
  await context.startSpan({ name: "a", attributes: { n: Infinity } }, (span) => {
    span.addEvent("e", { list: [1] });
    span.setStatus({ status: "error", error: { name: "Original" } });
  });
  const [first] = context.getSpans();
  if (first?.status.status !== "error") throw new Error("missing error");
  Object.assign(first.status.error ?? {}, { name: "changed" });
  Object.assign(first.events[0]?.attributes.list ?? {}, { 0: 2 });
  expect(context.getSpans()[0]).toMatchObject({
    attributes: { n: Infinity },
    events: [{ name: "e", attributes: { list: [1] } }],
    status: { status: "error", error: { name: "Original" } },
  });
});

test("does not probe the prototype of callback results", async () => {
  const context = new InMemoryTelemetryContext();
  const value = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("prototype unavailable");
      },
    },
  );
  expect(await context.startSpan({ name: "proxy" }, () => value)).toBe(value);
});

test("conformance disposes a failing fixture", async () => {
  let disposed = 0;
  const failure = new Error("snapshot failed");
  const [scenario] = createTelemetryAdapterConformance(async () => ({
    context: new InMemoryTelemetryContext(),
    async getSpans() {
      throw failure;
    },
    async dispose() {
      disposed++;
    },
  }));
  if (!scenario) throw new Error("missing scenario");
  await expect(scenario.run()).rejects.toBe(failure);
  expect(disposed).toBe(1);
});

test("normalizes a callback result only once", async () => {
  const context = new InMemoryTelemetryContext();
  let reads = 0;
  const value = {
    // biome-ignore lint/suspicious/noThenProperty: exercise promise assimilation on a stateful getter.
    get then() {
      if (++reads > 1) throw new Error("read twice");
      return undefined;
    },
  };
  expect(await context.startSpan({ name: "value" }, () => value)).toBe(value);
  expect(reads).toBe(1);
  expect(context.getSpans()[0]?.status).toEqual({ status: "ok" });
});

test("copies arrays independently of caller-defined slice", async () => {
  const context = new InMemoryTelemetryContext();
  const list = [1];
  list.slice = () => list;
  await context.startSpan({ name: "array", attributes: { list } }, () => {});
  list.push(2);
  expect(context.getSpans()[0]?.attributes.list).toEqual([1]);
});
test("plain object results settle before the next synchronous span", async () => {
  const context = new InMemoryTelemetryContext();
  let handle: TelemetrySpan | undefined;
  const first = context.startSpan({ name: "first" }, (span) => {
    handle = span;
    return {};
  });
  handle?.addEvent("late");
  const second = context.startSpan({ name: "second" }, () => 42);
  await Promise.all([first, second]);
  expect(context.getSpans().map((span) => [span.endSequence, span.events])).toEqual([
    [1, []],
    [2, []],
  ]);
});
