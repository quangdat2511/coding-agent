import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "@coding-agent/coding-agent/sdk";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { heldReply } from "../support/loopback-model.ts";
import { eventually } from "../support/mcp-agent.ts";
import { type RpcFixture, withRpcFixture, writeExtension } from "../support/rpc-process.ts";
import { startIn } from "../support/sdk-session.ts";
import { thrownBy } from "../support/thrown-by.ts";

const isQueued = (session: Session) => () => session.state.queue.items.length > 0;
const isRunning = (session: Session) => () => (session.state.run?.modelTurn ?? 0) > 0;

const neverEnds = { text: "Too late.", heldUntil: new Promise(() => {}) };

// `/go` waits for its signal, and then for `after`.
const slowCommand = (fixture: RpcFixture, after = "") =>
  writeExtension(
    fixture,
    "slow-command",
    `api.registerCommand("go", {
       description: "Goes",
       async handler(args, ctx) {
         await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
         ${after}
       },
     });`,
  );

describe("cancel", () => {
  it(
    "cancels the run, refuses the prompts behind it, and returns once nothing runs",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Let me see.", tool: "ls", input: {} }, neverEnds);
        await using session = await startIn(fixture);

        const prompts = [session.prompt("One"), session.prompt("Two")];
        const errors = Promise.all(prompts.map(thrownBy));
        await eventually(isQueued(session), "waiting Follow-up");
        await eventually(() => session.state.run?.modelTurn === 2, "second Model Turn");
        await session.cancel();

        expect(session.state).toMatchObject({ idle: true, queue: { items: [] } });
        expect(session.state.run).toBeUndefined();
        expect(await errors).toMatchObject([
          {
            code: "cancelled",
            result: { outcome: "cancelled", text: "Let me see.", usage: { inputTokens: 1 } },
          },
          { code: "refused", result: { outcome: "refused" } },
        ]);

        fixture.model.willReply({ text: "Fine." });
        expect(await session.prompt("Three")).toMatchObject({ text: "Fine." });
      });
    },
    TEST_MS,
  );

  it(
    "cancels prompts that were only just sent, and lets the next one wait for it",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Fine." });
        await using session = await startIn(fixture);

        const prompts = [session.prompt("/help"), session.prompt("Two")];
        const errors = Promise.all(prompts.map(thrownBy));
        const cancelled = session.cancel();
        const next = session.prompt("Three");

        expect(await errors).toMatchObject([{ code: "cancelled" }, { code: "refused" }]);
        await cancelled;
        expect(await next).toMatchObject({ text: "Fine." });
        expect(fixture.model.requests).toHaveLength(1);
      });
    },
    TEST_MS,
  );

  it(
    "waits for an Extension Command to end",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await slowCommand(fixture, "await Bun.sleep(200);");
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const error = thrownBy(session.prompt("/go"));
        await eventually(() => session.state.extensionCommands !== undefined, "running command");
        await session.cancel();

        expect(session.state.extensionCommands).toBeUndefined();
        expect(await error).toMatchObject({ code: "cancelled", result: { outcome: "cancelled" } });
      });
    },
    TEST_MS,
  );

  it(
    "also empties the Prompt Queue of what was not sent with `prompt`, and does nothing when idle",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(neverEnds);
        await using session = await startIn(fixture);
        await session.cancel();

        await session.request("session.submit", { text: "One", kind: "followUp" });
        await session.request("session.submit", { text: "Two", kind: "followUp" });
        const third = session.request("session.submit", { text: "Three", kind: "followUp" });
        third.catch(() => undefined);
        await session.cancel();
        expect(session.state).toMatchObject({ idle: true, queue: { items: [] } });
      });
    },
    TEST_MS,
  );
});

describe("the signal of a prompt", () => {
  it(
    "sends nothing when it was aborted before",
    async () => {
      await withRpcFixture(async (fixture) => {
        await using session = await startIn(fixture);

        const signal = AbortSignal.abort("too late");
        expect(await thrownBy(session.prompt("One", { signal }))).toMatchObject({
          code: "cancelled",
          cause: "too late",
          result: { outcome: "cancelled" },
        });
        expect(fixture.model.requests).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "cancels the run of that prompt",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(neverEnds);
        await using session = await startIn(fixture);

        const controller = new AbortController();
        const error = thrownBy(session.prompt("One", { signal: controller.signal }));
        await eventually(isRunning(session), "run");
        controller.abort("changed my mind");

        expect(await error).toMatchObject({ code: "cancelled", cause: "changed my mind" });
        expect(session.state.run).toBeUndefined();
        expect(await session.prompt("Two")).toMatchObject({ outcome: "succeeded" });
      });
    },
    TEST_MS,
  );

  it(
    "cancels a prompt that is still being sent",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await writeExtension(
          fixture,
          "slow-input",
          `api.on("input", ({ text }) => text === "One" ? Bun.sleep(300) : undefined);`,
        );
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const controller = new AbortController();
        const error = thrownBy(session.prompt("One", { signal: controller.signal }));
        controller.abort();

        expect(await error).toMatchObject({ code: "cancelled" });
        expect(fixture.model.requests).toEqual([]);
        expect(await session.prompt("Two")).toMatchObject({ outcome: "succeeded" });
      });
    },
    TEST_MS,
  );

  it(
    "takes a waiting Follow-up out of the Prompt Queue, and the run before it goes on",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply({ text: "First.", heldUntil: held.released });
        await using session = await startIn(fixture);

        const controller = new AbortController();
        const first = session.prompt("One");
        const second = thrownBy(session.prompt("Two", { signal: controller.signal }));
        await eventually(isQueued(session), "waiting Follow-up");
        controller.abort();

        expect(await second).toMatchObject({ code: "cancelled" });
        expect(session.state.queue.items).toEqual([]);
        held.release();
        expect(await first).toMatchObject({ text: "First." });
      });
    },
    TEST_MS,
  );

  it(
    "cancels a Follow-up whose run starts at that moment",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "First." }, neverEnds);
        const controller = new AbortController();
        await using session = await startIn(fixture, {
          onUpdate: (update) => {
            if (update.type !== "appended" || update.entry.type !== "run_settled") return;
            controller.abort();
          },
        });

        const first = session.prompt("One");
        const second = thrownBy(session.prompt("Two", { signal: controller.signal }));
        expect(await first).toMatchObject({ text: "First." });
        expect(await second).toMatchObject({ code: "cancelled" });
        expect(session.state.run).toBeUndefined();
      });
    },
    TEST_MS,
  );

  it(
    "leaves a run that another prompt shares",
    async () => {
      await withRpcFixture(async (fixture) => {
        const steered = heldReply();
        const held = heldReply();
        fixture.model.willReply(
          { tool: "ls", input: {}, heldUntil: steered.released },
          { text: "Done.", heldUntil: held.released },
        );
        await using session = await startIn(fixture);

        const controller = new AbortController();
        const first = session.prompt("One");
        const second = thrownBy(
          session.prompt("Two", { kind: "steer", signal: controller.signal }),
        );
        await eventually(isQueued(session), "queued Steer");
        steered.release();
        await eventually(() => session.state.run?.modelTurn === 2, "second Model Turn");
        controller.abort();

        expect(await second).toMatchObject({ code: "cancelled" });
        held.release();
        expect(await first).toMatchObject({ text: "Done." });
      });
    },
    TEST_MS,
  );

  it(
    "cancels the Extension Command of that prompt",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await slowCommand(fixture);
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const controller = new AbortController();
        const error = thrownBy(session.prompt("/go", { signal: controller.signal }));
        await eventually(() => session.state.extensionCommands !== undefined, "running command");
        controller.abort();

        expect(await error).toMatchObject({ code: "cancelled" });
        await eventually(() => session.state.extensionCommands === undefined, "end of the command");
      });
    },
    TEST_MS,
  );
});

describe("an Extension Command beside a run", () => {
  const startBeside = async (fixture: RpcFixture) => {
    const aborted = join(fixture.directory, "aborted");
    const path = await slowCommand(fixture, `await Bun.write(${JSON.stringify(aborted)}, "");`);
    const session = await startIn(fixture, { args: ["--extension", path] });
    return { session, isAborted: () => existsSync(aborted) };
  };

  it(
    "is cancelled by its own signal, and the run goes on",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply({ text: "First.", heldUntil: held.released });
        const { session, isAborted } = await startBeside(fixture);
        await using _session = session;

        const first = session.prompt("One");
        await eventually(isRunning(session), "run");
        const controller = new AbortController();
        const error = thrownBy(session.prompt("/go", { signal: controller.signal }));
        await eventually(() => session.state.extensionCommands !== undefined, "running command");
        controller.abort();

        expect(await error).toMatchObject({ code: "cancelled" });
        expect(isAborted()).toBe(true);
        held.release();
        expect(await first).toMatchObject({ text: "First." });
      });
    },
    TEST_MS,
  );

  it(
    "throws `cancelled` when the cancel of that run stops it too",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(neverEnds);
        const { session } = await startBeside(fixture);
        await using _session = session;

        const controller = new AbortController();
        const first = thrownBy(session.prompt("One", { signal: controller.signal }));
        await eventually(isRunning(session), "run");
        const second = thrownBy(session.prompt("/go"));
        await eventually(() => session.state.extensionCommands !== undefined, "running command");
        controller.abort();

        expect(await first).toMatchObject({ code: "cancelled" });
        expect(await second).toMatchObject({ code: "cancelled" });
      });
    },
    TEST_MS,
  );

  it(
    "does not count as handled at a `cancel()` right after it was sent",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(neverEnds);
        const { session } = await startBeside(fixture);
        await using _session = session;

        const first = thrownBy(session.prompt("One"));
        await eventually(isRunning(session), "run");
        const second = thrownBy(session.prompt("/go"));
        await session.cancel();

        expect(await first).toMatchObject({ code: "cancelled" });
        // `refused` when the cancel comes before the command has started.
        expect(await second).toMatchObject({
          code: expect.stringMatching(/^(cancelled|refused)$/),
        });
      });
    },
    TEST_MS,
  );
});

describe("close", () => {
  it(
    "makes every prompt throw `cancelled`, and a later one `ended`",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Let me see.", tool: "ls", input: {} }, neverEnds);
        const session = await startIn(fixture);

        const prompts = [session.prompt("One"), session.prompt("Two")];
        const errors = Promise.all(prompts.map(thrownBy));
        await eventually(isQueued(session), "waiting Follow-up");
        await eventually(() => session.state.run?.modelTurn === 2, "second Model Turn");
        await session.close();

        expect(await errors).toMatchObject([
          { code: "cancelled", result: { text: "Let me see." } },
          { code: "cancelled" },
        ]);
        expect(await thrownBy(session.prompt("Three"))).toMatchObject({ code: "ended" });
        expect(await thrownBy(session.cancel())).toMatchObject({ code: "ended" });
      });
    },
    TEST_MS,
  );
});
