import type { TelemetryContext } from "../contract.ts";
import type { RecordedTelemetrySpan } from "../memory.ts";

export interface TelemetryAdapterFixture {
  readonly context: TelemetryContext;
  getSpans(): Promise<readonly RecordedTelemetrySpan[]>;
  dispose(): Promise<void>;
}
export type TelemetryAdapterFixtureFactory = () =>
  | TelemetryAdapterFixture
  | Promise<TelemetryAdapterFixture>;
export interface TelemetryAdapterConformanceCase {
  readonly group: string;
  readonly name: string;
  run(): Promise<void>;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function rejects(promise: Promise<unknown>, expected: unknown) {
  try {
    await promise;
  } catch (reason) {
    check(reason === expected, "Rejection identity changed");
    return;
  }
  throw new Error("Expected rejection");
}
const options = { name: "operation" };
type Exercise = (fixture: TelemetryAdapterFixture) => Promise<void>;

export function createTelemetryAdapterConformance(
  factory: TelemetryAdapterFixtureFactory,
): readonly TelemetryAdapterConformanceCase[] {
  function scenario(
    group: string,
    name: string,
    exercise: Exercise,
  ): TelemetryAdapterConformanceCase {
    return {
      group,
      name,
      async run() {
        const fixture = await factory();
        try {
          await exercise(fixture);
        } finally {
          await fixture.dispose();
        }
      },
    };
  }
  return [
    scenario(
      "passivity",
      "admits synchronously once and passes through results",
      async (fixture) => {
        const { context } = fixture;
        const value = {};
        let calls = 0;
        const pending = context.startSpan(options, () => {
          calls++;
          return value;
        });
        check(calls === 1, "Expected synchronous admission");
        check((await pending) === value && calls === 1, "Changed result or repeated callback");
        check(
          (await context.startSpan(options, async () => value)) === value,
          "Changed async result",
        );
        const spans = await fixture.getSpans();
        check(
          spans.length === 2 && spans.every((s) => s.settled && s.status.status === "ok"),
          "Expected two successful spans",
        );
      },
    ),
    scenario("passivity", "preserves arbitrary throws and rejections", async (fixture) => {
      const proxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error("unreadable");
          },
        },
      );
      for (const reason of [undefined, "failure", proxy]) {
        await rejects(
          fixture.context.startSpan(options, () => {
            throw reason;
          }),
          reason,
        );
        await rejects(
          fixture.context.startSpan(options, async () => {
            throw reason;
          }),
          reason,
        );
      }
      const spans = await fixture.getSpans();
      check(
        spans.length === 6 &&
          spans.every((s) => s.settled && s.status.status === "error" && !s.status.error),
        "Expected bare error statuses",
      );
    }),
    scenario("lifecycle", "keeps pending work open", async (fixture) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = fixture.context.startSpan(options, async (span) => {
        await gate;
        span.addEvent("released");
      });
      try {
        const [open] = await fixture.getSpans();
        check(open?.settled === false && open.endSequence === undefined, "Premature settlement");
      } finally {
        release();
        await pending;
      }
      const [closed] = await fixture.getSpans();
      check(
        closed?.settled && closed.endSequence === 1 && closed.events[0]?.name === "released",
        "Expected settlement after release",
      );
    }),
    scenario("status", "last explicit status survives failure", async (fixture) => {
      const reason = new Error();
      await rejects(
        fixture.context.startSpan(options, (span) => {
          span.setStatus({ status: "error" });
          span.setStatus({ status: "ok" });
          throw reason;
        }),
        reason,
      );
      await rejects(
        fixture.context.startSpan(options, async (span) => {
          span.setStatus({ status: "error", error: { name: "DomainError", code: "invalid" } });
          throw reason;
        }),
        reason,
      );
      const [first, second] = await fixture.getSpans();
      check(first?.status.status === "ok", "Explicit ok overwritten");
      check(
        second?.status.status === "error" &&
          second.status.error?.name === "DomainError" &&
          second.status.error.code === "invalid",
        "Explicit error overwritten",
      );
    }),
    scenario(
      "recording",
      "merges defined attributes and copies ordered events",
      async (fixture) => {
        const list = [1];
        await fixture.context.startSpan(
          { ...options, attributes: { a: 1, b: true, list } },
          (span) => {
            span.setAttributes({ a: 2, b: undefined, c: "text" });
            span.addEvent("first", { list });
            list.push(2);
            span.addEvent("second");
          },
        );
        const [span] = await fixture.getSpans();
        check(
          span?.attributes.a === 2 &&
            span.attributes.b === true &&
            span.attributes.c === "text" &&
            JSON.stringify(span.attributes.list) === "[1]",
          "Incorrect attribute merge",
        );
        check(
          span.events.length === 2 &&
            span.events[0]?.name === "first" &&
            JSON.stringify(span.events[0].attributes.list) === "[1]" &&
            span.events[1]?.name === "second",
          "Incorrect event capture",
        );
      },
    ),
    scenario("recording", "discards unreadable updates atomically", async (fixture) => {
      const reason = new Error();
      function fail(): never {
        throw new Error("unreadable input");
      }
      const attrs = {
        partial: true,
        get broken() {
          return fail();
        },
      };
      await rejects(
        fixture.context.startSpan(options, (span) => {
          span.setAttributes(attrs);
          span.addEvent("invalid", attrs);
          span.setStatus({
            get status() {
              return fail();
            },
          });
          throw reason;
        }),
        reason,
      );
      const [span] = await fixture.getSpans();
      check(
        span?.status.status === "error" &&
          span.status.error?.name === "Error" &&
          span.events.length === 0 &&
          Object.keys(span.attributes).length === 0,
        "Partial or corrupt update",
      );
    }),
    scenario("passivity", "falls back without recording unreadable options", async (fixture) => {
      let calls = 0;
      const result = fixture.context.startSpan(
        {
          get name(): never {
            throw new Error();
          },
        },
        (span) => {
          calls++;
          return span.startSpan(options, () => 42);
        },
      );
      check(calls === 1 && (await result) === 42 && calls === 1, "Fallback callback changed");
      check((await fixture.getSpans()).length === 0, "Recorded invalid options or child");
    }),
    scenario("lifecycle", "ignores operations after settlement", async (fixture) => {
      const span = await fixture.context.startSpan(options, (span) => span);
      span.setAttributes({ late: true });
      span.setStatus({ status: "error" });
      span.addEvent("late");
      let calls = 0;
      check(
        (await span.startSpan(options, () => ++calls)) === 1 && calls === 1,
        "Late callback changed",
      );
      const spans = await fixture.getSpans();
      const first = spans[0];
      check(
        spans.length === 1 &&
          first?.status.status === "ok" &&
          first.events.length === 0 &&
          Object.keys(first.attributes).length === 0,
        "Late write",
      );
    }),
    scenario("parentage", "only explicit children inherit the parent", async (fixture) => {
      const { context } = fixture;
      await context.startSpan(options, async (span) => {
        await span.startSpan({ name: "child" }, () => {});
        await context.startSpan({ name: "root" }, () => {});
      });
      const spans = await fixture.getSpans();
      const parent = spans.find((s) => s.name === options.name);
      const child = spans.find((s) => s.name === "child");
      const root = spans.find((s) => s.name === "root");
      check(
        parent?.parentId === null &&
          parent.id === 1 &&
          child?.parentId === parent.id &&
          root?.parentId === null,
        "Incorrect explicit parentage",
      );
      check(
        child.endSequence === 1 && root.endSequence === 2 && parent.endSequence === 3,
        "Incorrect settlement order",
      );
    }),
    scenario("privacy", "never captures error messages or third-party codes", async (fixture) => {
      const secret = "secret-api-key-sk-live-12345";
      const error = Object.assign(new Error(secret), { code: secret });
      await rejects(
        fixture.context.startSpan(options, () => {
          throw error;
        }),
        error,
      );
      await rejects(
        fixture.context.startSpan(options, async () => {
          throw error;
        }),
        error,
      );
      const spans = await fixture.getSpans();
      check(
        spans.length === 2 && !JSON.stringify(spans).includes(secret),
        "Secret leaked or missing span",
      );
      for (const { status } of spans) {
        check(
          status.status === "error" &&
            status.error?.name === "Error" &&
            !("message" in status.error) &&
            Object.keys(status.error).length === 1 &&
            Object.keys(status).length === 2,
          "Expected name-only error",
        );
      }
    }),
  ];
}
