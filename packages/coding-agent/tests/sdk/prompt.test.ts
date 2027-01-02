import { describe, expect, it } from "bun:test";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { heldReply } from "../support/loopback-model.ts";
import { eventually } from "../support/mcp-agent.ts";
import { withRpcFixture, writeExtension } from "../support/rpc-process.ts";
import { startIn } from "../support/sdk-session.ts";
import { thrownBy } from "../support/thrown-by.ts";

describe("prompt", () => {
  it(
    "returns the result of its run once nothing runs",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ tool: "ls", input: {} }, { text: "Two files." });
        await using session = await startIn(fixture);

        expect(await session.prompt("List the files")).toEqual({
          outcome: "succeeded",
          text: "Two files.",
          deniedCalls: [],
          usage: { inputTokens: 2, outputTokens: 2 },
          costUsd: expect.any(Number),
        });
        expect(session.state.idle).toBe(true);

        fixture.model.willReply({ text: "Again." });
        expect(await session.prompt("Once more")).toMatchObject({
          text: "Again.",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      });
    },
    TEST_MS,
  );

  it(
    "throws `failed` with the text that there was",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Half an", streamError: "The stream broke." });
        await using session = await startIn(fixture);

        const error = await thrownBy(session.prompt("Say something"));
        expect(error).toMatchObject({
          name: "CodingAgentError",
          code: "failed",
          message: expect.stringContaining("The stream broke."),
          result: {
            outcome: "failed",
            text: "Half an",
            error: { code: "MODEL_FAILURE", message: expect.any(String) },
          },
        });
      });
    },
    TEST_MS,
  );

  it(
    "throws `refused` with the reason when nothing ran, and `invalid` for a bad call",
    async () => {
      await withRpcFixture(async (fixture) => {
        await using session = await startIn(fixture);

        expect(await thrownBy(session.prompt("  "))).toMatchObject({
          code: "refused",
          reason: { code: "empty_text" },
          result: { outcome: "refused", text: "", error: { code: "empty_text" } },
        });
        expect(
          await thrownBy(
            // @ts-expect-error there is no such kind of prompt.
            session.prompt("Say hello", { kind: "later" }),
          ),
        ).toMatchObject({ code: "invalid", message: expect.stringContaining("params.kind") });
        expect(fixture.model.requests).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "throws `ended` with the text that there was when the child crashes",
    async () => {
      await withRpcFixture(async (fixture) => {
        const crashes = await writeExtension(
          fixture,
          "crashes",
          `api.on("tool_call", () => {
             setTimeout(() => { throw new Error("broken on purpose"); }, 0);
             return new Promise(() => {});
           });`,
        );
        fixture.model.willReply({ text: "I will look.", tool: "ls", input: {} });
        const session = await startIn(fixture, { args: ["--extension", crashes] });

        expect(await thrownBy(session.prompt("Look around"))).toMatchObject({
          code: "ended",
          exitCode: 70,
          stderr: expect.stringContaining("broken on purpose"),
          result: { outcome: "failed", text: "I will look.", error: { code: "ended" } },
        });
        expect(await thrownBy(session.prompt("Still there?"))).toMatchObject({ code: "ended" });
      });
    },
    TEST_MS,
  );
});

describe("a prompt that is a Slash Command", () => {
  const withCommand = (fixture: Parameters<typeof writeExtension>[0], handler: string) =>
    writeExtension(
      fixture,
      "commands",
      `api.registerCommand("go", { description: "Goes", async handler(args, ctx) { ${handler} } });`,
    );

  it(
    "returns once the command handled it, with what it asks of the program",
    async () => {
      await withRpcFixture(async (fixture) => {
        await using session = await startIn(fixture);

        expect(await session.prompt("/help")).toEqual({
          outcome: "handled",
          text: "",
          deniedCalls: [],
          usage: { inputTokens: 0, outputTokens: 0 },
        });
        expect(await session.prompt("/new")).toMatchObject({
          outcome: "handled",
          clientAction: { type: "new_session" },
        });
      });
    },
    TEST_MS,
  );

  it(
    "waits for an Extension Command and the run that it started, and gives the result of that run",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(fixture, "void ctx.sendUserMessage(args);");
        fixture.model.willReply({ text: "Shipped." });
        await using session = await startIn(fixture, { args: ["--extension", path] });

        expect(await session.prompt("/go ship it")).toMatchObject({
          outcome: "succeeded",
          text: "Shipped.",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
        expect(session.state.idle).toBe(true);
      });
    },
    TEST_MS,
  );

  it(
    "waits for an Extension Command that outlives the run it started",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(
          fixture,
          "await ctx.sendUserMessage(args); await ctx.waitForIdle(); await Bun.sleep(200);",
        );
        fixture.model.willReply({ text: "Shipped." });
        await using session = await startIn(fixture, { args: ["--extension", path] });

        expect(await session.prompt("/go ship it")).toMatchObject({ text: "Shipped." });
        expect(session.state.extensionCommands).toBeUndefined();
      });
    },
    TEST_MS,
  );

  it(
    "throws `failed` when the first of two messages of a command fails",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(
          fixture,
          `await ctx.sendUserMessage("first"); await ctx.sendUserMessage("second");`,
        );
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const error = thrownBy(session.prompt("/go"));
        await eventually(() => session.state.queue.items.length === 1, "queued Follow-up");
        held.release();
        expect(await error).toMatchObject({
          code: "failed",
          message: expect.stringContaining("The stream broke."),
        });
        expect(session.state.queue.items).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "throws `failed` when the program takes the second message of a command out after the first failed",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(
          fixture,
          `await ctx.sendUserMessage("first"); await ctx.sendUserMessage("second");`,
        );
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const error = thrownBy(session.prompt("/go"));
        await eventually(() => session.state.queue.items.length === 1, "waiting Follow-up");
        await session.request("queue.dequeue");
        held.release();
        expect(await error).toMatchObject({
          code: "failed",
          message: expect.stringContaining("The stream broke."),
          result: { outcome: "failed", usage: { inputTokens: expect.any(Number) } },
        });
      });
    },
    TEST_MS,
  );

  it(
    "gives two commands at once the result of their own run, or none",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(
          fixture,
          `const [text, ms] = args.split(" ");
           await Bun.sleep(Number(ms));
           if (text !== "nothing") void ctx.sendUserMessage(text);`,
        );
        const held = heldReply();
        fixture.model.willReply({ text: "One.", heldUntil: held.released }, { text: "Two." });
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const results = Promise.all([
          session.prompt("/go one 50"),
          session.prompt("/go nothing 400"),
          session.prompt("/go two 300"),
        ]);
        await eventually(() => session.state.queue.items.length === 1, "waiting Follow-up");
        held.release();
        expect(await results).toMatchObject([
          { outcome: "succeeded", text: "One.", usage: { inputTokens: 1 } },
          { outcome: "handled", text: "", usage: { inputTokens: 0 } },
          { outcome: "succeeded", text: "Two.", usage: { inputTokens: 1 } },
        ]);
      });
    },
    TEST_MS,
  );

  it(
    "throws `failed` for an Extension Command that fails without a run",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withCommand(
          fixture,
          `if (args === "fail") throw new Error("no such target");`,
        );
        await using session = await startIn(fixture, { args: ["--extension", path] });

        expect(await session.prompt("/go")).toMatchObject({ outcome: "handled" });
        expect(await thrownBy(session.prompt("/go fail"))).toMatchObject({
          code: "failed",
          message: expect.stringContaining("no such target"),
          result: { outcome: "failed" },
        });
      });
    },
    TEST_MS,
  );

  it(
    "waits for the compaction of `/compact`, so that the next prompt can start",
    async () => {
      await withRpcFixture(async (fixture) => {
        await using session = await startIn(fixture);
        const long = "word ".repeat(40_000);
        await session.prompt(long);
        await session.prompt("Say hello");

        expect(await session.prompt("/compact")).toMatchObject({
          outcome: "handled",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
        expect(await session.prompt(long)).toMatchObject({ outcome: "succeeded" });
        await session.prompt("Say hello");

        fixture.model.willReply({ status: 400, message: "No summary today." });
        expect(await thrownBy(session.prompt("/compact"))).toMatchObject({
          code: "failed",
          message: expect.stringContaining("No summary today."),
        });
      });
    },
    TEST_MS,
  );
});

describe("a prompt on a Virtual Model", () => {
  const withRouter = (fixture: Parameters<typeof writeExtension>[0]) =>
    writeExtension(
      fixture,
      "router",
      `api.registerCommand("go", {
         description: "Goes",
         async handler(args, ctx) {
           await ctx.sendUserMessage(args);
           await ctx.waitForIdle();
         },
       });
       api.registerVirtualModels({
         provider: "router",
         models: [{ id: "auto", async route({ callModel, prompt }) {
           const model = { provider: "anthropic", id: "claude-haiku-4-5" };
           await callModel({ model, prompt });
           if (prompt.includes("lost")) throw new Error("No model fits.");
           await callModel({ model, prompt });
           return model;
         } }],
       });`,
    );

  it(
    "does not take the routing calls of a command when it is refused during them",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withRouter(fixture);
        const held = heldReply();
        fixture.model.willReply(
          { text: "Small." },
          { text: "Small.", heldUntil: held.released },
          { text: "Shipped." },
        );
        let routingCalls = 0;
        await using session = await startIn(fixture, {
          model: "router/auto",
          args: ["--extension", path],
          onUpdate: (update) => {
            if (update.type === "appended" && update.entry.type === "routing_call") {
              routingCalls += 1;
            }
          },
        });

        const command = session.prompt("/go ship it");
        await eventually(() => routingCalls === 1, "first routing call");
        expect(await thrownBy(session.prompt("Two"))).toMatchObject({
          code: "refused",
          result: { usage: { inputTokens: 0 } },
        });
        held.release();
        expect(await command).toMatchObject({ text: "Shipped.", usage: { inputTokens: 3 } });
      });
    },
    TEST_MS,
  );

  it(
    "has the routing calls of its own start, and not those of a start before it",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withRouter(fixture);
        fixture.model.willReply({ text: "Small." });
        await using session = await startIn(fixture, {
          model: "router/auto",
          args: ["--extension", path],
        });

        const submit = session.request("session.submit", { text: "lost one", kind: "followUp" });
        const prompts = [" ", "lost two", "Three"].map((text) => session.prompt(text));
        expect(await thrownBy(submit)).toMatchObject({ code: "refused" });
        expect(await Promise.all(prompts.map(thrownBy))).toMatchObject([
          { code: "refused", result: { usage: { inputTokens: 0 } } },
          { code: "refused", result: { usage: { inputTokens: 1 } } },
          undefined,
        ]);
        expect(await prompts[2]).toMatchObject({ usage: { inputTokens: 3 } });
      });
    },
    TEST_MS,
  );

  it(
    "counts the routing calls of a command whose message started no run",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withRouter(fixture);
        fixture.model.willReply({ text: "Small." });
        await using session = await startIn(fixture, {
          model: "router/auto",
          args: ["--extension", path],
        });

        expect(await session.prompt("/go lost")).toMatchObject({
          outcome: "handled",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      });
    },
    TEST_MS,
  );

  it(
    "leaves the routing calls of a command to it when another one ends first",
    async () => {
      await withRpcFixture(async (fixture) => {
        const router = await withRouter(fixture);
        const commands = await writeExtension(
          fixture,
          "side-by-side",
          `const sent = Promise.withResolvers();
           const finish = Promise.withResolvers();
           api.registerCommand("first", { description: "Ends first", handler: () => sent.promise });
           api.registerCommand("send", { description: "Sends", async handler(args, ctx) {
             await ctx.sendUserMessage(args);
             sent.resolve();
             await finish.promise;
           } });
           api.registerCommand("finish", { description: "Ends it", handler: () => finish.resolve() });`,
        );
        fixture.model.willReply({ text: "Small." });
        await using session = await startIn(fixture, {
          model: "router/auto",
          args: ["--extension", router, "--extension", commands],
        });

        const first = session.prompt("/first");
        const sender = session.prompt("/send lost");
        expect(await first).toMatchObject({ usage: { inputTokens: 0 } });
        await session.prompt("/finish");
        expect(await sender).toMatchObject({ usage: { inputTokens: 1 } });
      });
    },
    TEST_MS,
  );

  it(
    "has the reason when it waited as a Follow-up and its own start was refused",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await withRouter(fixture);
        const held = heldReply();
        fixture.model.willReply(
          { text: "Small." },
          { text: "Small." },
          { text: "First.", heldUntil: held.released },
        );
        await using session = await startIn(fixture, {
          model: "router/auto",
          args: ["--extension", path],
        });

        const prompts = ["One", "lost two", "Three"].map((text) => session.prompt(text));
        const errors = Promise.all(prompts.map(thrownBy));
        await eventually(() => session.state.queue.items.length === 2, "two waiting Follow-ups");
        held.release();

        const [first, second, third] = await errors;
        expect(first).toBeUndefined();
        expect(second).toMatchObject({
          code: "refused",
          message: expect.stringContaining("No model fits."),
          reason: { code: "failed", message: expect.stringContaining("No model fits.") },
          result: { outcome: "refused", usage: { inputTokens: 1 } },
        });
        expect(third).toMatchObject({ code: "refused", reason: undefined });
      });
    },
    TEST_MS,
  );
});

describe("two prompts at once", () => {
  it(
    "starts the second after the first has succeeded",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "First." }, { text: "Second." });
        await using session = await startIn(fixture);

        const results = await Promise.all([session.prompt("One"), session.prompt("Two")]);
        expect(results.map(({ text }) => text)).toEqual(["First.", "Second."]);
        expect(results.map(({ usage }) => usage.inputTokens)).toEqual([1, 1]);
      });
    },
    TEST_MS,
  );

  it(
    "takes the second out of the Prompt Queue and refuses it when the first fails",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture);

        const prompts = [session.prompt("One"), session.prompt("Two"), session.prompt("Three")];
        const errors = Promise.all(prompts.map(thrownBy));
        await eventually(() => session.state.queue.items.length === 2, "two waiting Follow-ups");
        held.release();

        expect(await errors).toMatchObject([
          { code: "failed" },
          { code: "refused", reason: undefined, result: { outcome: "refused", text: "" } },
          { code: "refused" },
        ]);
        expect(session.state.queue.items).toEqual([]);

        fixture.model.willReply({ text: "Fine." });
        expect(await session.prompt("Four")).toMatchObject({ text: "Fine." });
        expect(JSON.stringify(fixture.model.requests)).not.toContain("Two");
      });
    },
    TEST_MS,
  );

  it(
    "steers the run with the second when asked to, and both have its result",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply(
          { tool: "ls", input: {}, heldUntil: held.released },
          { text: "Both done." },
        );
        await using session = await startIn(fixture);

        const first = session.prompt("One");
        const second = session.prompt("Two", { kind: "steer" });
        await eventually(() => session.state.queue.items.length === 1, "queued Steer");
        held.release();

        const results = await Promise.all([first, second]);
        expect(results.map(({ text }) => text)).toEqual(["Both done.", "Both done."]);
        expect(fixture.model.requests).toHaveLength(2);
      });
    },
    TEST_MS,
  );

  it(
    "starts a Steer that its run did not take as a prompt of its own",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply({ text: "First.", heldUntil: held.released }, { text: "Second." });
        await using session = await startIn(fixture);

        const first = session.prompt("One");
        const second = session.prompt("Two", { kind: "steer" });
        await eventually(() => session.state.queue.items.length === 1, "queued Steer");
        held.release();

        expect(await second).toMatchObject({ text: "Second." });
        expect(await first).toMatchObject({ outcome: "succeeded" });
      });
    },
    TEST_MS,
  );

  it(
    "throws for a prompt that the program itself takes out of the Prompt Queue",
    async () => {
      await withRpcFixture(async (fixture) => {
        const held = heldReply();
        fixture.model.willReply({ text: "First.", heldUntil: held.released });
        await using session = await startIn(fixture);

        const first = session.prompt("One");
        const second = thrownBy(session.prompt("Two"));
        await eventually(() => session.state.queue.items.length === 1, "waiting Follow-up");
        await session.request("queue.dequeue");
        held.release();

        expect(await second).toMatchObject({ code: "cancelled" });
        expect(await first).toMatchObject({ text: "First." });
      });
    },
    TEST_MS,
  );
});

describe("the text of a prompt", () => {
  it(
    "is that of the last Model Turn, also when that one wrote none",
    async () => {
      await withRpcFixture(async (fixture) => {
        const look = { text: "I will look.", tool: "ls", input: {} };
        await using session = await startIn(fixture);

        fixture.model.willReply(look, { status: 400, message: "No." });
        expect(await thrownBy(session.prompt("One"))).toMatchObject({
          code: "failed",
          result: { text: "" },
        });

        fixture.model.willReply(look, { reasoning: "Nothing to add.", text: "" });
        expect(await session.prompt("Two")).toMatchObject({ outcome: "succeeded", text: "" });
      });
    },
    TEST_MS,
  );
});

describe("a prompt that is still being sent", () => {
  type Fixture = Parameters<Parameters<typeof withRpcFixture>[0]>[0];

  // The `input` hook of a text that starts with "held" ends only once the test says so.
  async function withHeldInput(
    test: (held: {
      readonly fixture: Fixture;
      readonly args: readonly string[];
      readonly entered: Promise<void>;
      readonly release: (answer?: "go on" | "die") => void;
    }) => Promise<void>,
  ): Promise<void> {
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch() {
        entered.resolve();
        return new Response(await answer.promise);
      },
    });
    try {
      await withRpcFixture(async (fixture) => {
        const path = await writeExtension(
          fixture,
          "held-input",
          `api.on("input", async ({ text }) => {
             if (!text.startsWith("held")) return;
             const answer = await (await fetch("${server.url.href}")).text();
             if (answer === "die") process.kill(process.pid, "SIGKILL");
           });
           const finish = Promise.withResolvers();
           api.registerCommand("wait", { description: "Waits", handler: () => finish.promise });
           api.registerCommand("finish", { description: "Ends it", handler: () => finish.resolve() });`,
        );
        await test({
          fixture,
          args: ["--extension", path],
          entered: entered.promise,
          release: (text = "go on") => answer.resolve(text),
        });
      });
    } finally {
      answer.resolve("go on");
      server.stop(true);
    }
  }

  it(
    "is refused with those behind it when the run before it fails",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args });

        const first = session.prompt("One");
        const retry = first.catch(() => session.prompt("Retry"));
        await eventually(() => (session.state.run?.modelTurn ?? 0) > 0, "run");
        const behind = Promise.all(
          [session.prompt("held two"), session.prompt("Three")].map(thrownBy),
        );
        await entered;
        held.release();
        expect(await thrownBy(first)).toMatchObject({ code: "failed" });
        release();

        expect(await behind).toMatchObject([
          { code: "refused", reason: undefined, result: { outcome: "refused" } },
          { code: "refused", result: { outcome: "refused" } },
        ]);
        expect(await retry).toMatchObject({ outcome: "succeeded" });
        expect(fixture.model.requests).toHaveLength(2);
      });
    },
    TEST_MS,
  );

  it(
    "is refused alone when a command runs beside it",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args });

        const first = session.prompt("One");
        const retry = first.catch(() => session.prompt("Retry"));
        await eventually(() => (session.state.run?.modelTurn ?? 0) > 0, "run");
        const command = session.prompt("/wait");
        await eventually(() => session.state.extensionCommands !== undefined, "running command");
        const second = thrownBy(session.prompt("held two"));
        await entered;
        held.release();
        expect(await thrownBy(first)).toMatchObject({ code: "failed" });
        release();

        expect(await second).toMatchObject({ code: "refused" });
        expect(await retry).toMatchObject({ outcome: "succeeded" });
        await session.prompt("/finish");
        expect(await command).toMatchObject({ outcome: "handled" });
        expect(fixture.model.requests).toHaveLength(2);
      });
    },
    TEST_MS,
  );

  it(
    "is refused when the run before it was started with `request` and fails",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args });

        await session.request("session.submit", { text: "One", kind: "followUp" });
        const errors = Promise.all(
          [session.prompt("held two"), session.prompt("Three")].map(thrownBy),
        );
        await entered;
        held.release();
        await eventually(() => session.state.run === undefined, "end of the run");
        release();

        expect(await errors).toMatchObject([{ code: "refused" }, { code: "refused" }]);
        expect(fixture.model.requests).toHaveLength(1);
      });
    },
    TEST_MS,
  );

  it(
    "throws `ended` when the child dies after the run before it failed",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        const held = heldReply();
        fixture.model.willReply({ streamError: "The stream broke.", heldUntil: held.released });
        await using session = await startIn(fixture, { args });

        const first = thrownBy(session.prompt("One"));
        await eventually(() => (session.state.run?.modelTurn ?? 0) > 0, "run");
        const second = thrownBy(session.prompt("held two"));
        await entered;
        held.release();
        expect(await first).toMatchObject({ code: "failed" });
        release("die");

        expect(await second).toMatchObject({ code: "ended", result: { outcome: "failed" } });
      });
    },
    TEST_MS,
  );

  it(
    "is refused when the run before it is cancelled by its signal",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        fixture.model.willReply({ text: "Never.", heldUntil: new Promise(() => {}) });
        await using session = await startIn(fixture, { args });

        const controller = new AbortController();
        const first = thrownBy(session.prompt("One", { signal: controller.signal }));
        await eventually(() => (session.state.run?.modelTurn ?? 0) > 0, "run");
        const second = thrownBy(session.prompt("held two"));
        await entered;
        controller.abort();
        expect(await first).toMatchObject({ code: "cancelled" });
        release();

        expect(await second).toMatchObject({ code: "refused" });
        expect(fixture.model.requests).toHaveLength(1);
      });
    },
    TEST_MS,
  );

  it(
    "refuses those behind it when its signal aborts it",
    async () => {
      await withHeldInput(async ({ fixture, args, entered, release }) => {
        await using session = await startIn(fixture, { args });

        const controller = new AbortController();
        const prompts = [
          session.prompt("held one", { signal: controller.signal }),
          session.prompt("Two"),
        ];
        const errors = Promise.all(prompts.map(thrownBy));
        await entered;
        controller.abort();
        // The agent answers in order, so it has seen the cancel once it answers this.
        await session.request("model.list", {});
        release();

        expect(await errors).toMatchObject([{ code: "cancelled" }, { code: "refused" }]);
        expect(fixture.model.requests).toEqual([]);
      });
    },
    TEST_MS,
  );
});

describe("a command that started several runs", () => {
  it(
    "throws `cancelled` when a message was taken out, also after an earlier run failed",
    async () => {
      await withRpcFixture(async (fixture) => {
        const path = await writeExtension(
          fixture,
          "several",
          `api.registerCommand("go", { description: "Goes", async handler(_args, ctx) {
             await ctx.sendUserMessage("One");
             await ctx.waitForIdle();
             await ctx.sendUserMessage("Two");
             await ctx.sendUserMessage("Three", { deliverAs: "followUp" });
           } });`,
        );
        const held = heldReply();
        fixture.model.willReply(
          { status: 400, message: "No." },
          { text: "Two done.", heldUntil: held.released },
        );
        await using session = await startIn(fixture, { args: ["--extension", path] });

        const error = thrownBy(session.prompt("/go"));
        await eventually(() => session.state.queue.items.length === 1, "waiting Follow-up");
        const itemId = session.state.queue.items[0]?.id ?? "";
        await session.request("queue.delete", { itemId });
        held.release();

        expect(await error).toMatchObject({
          code: "cancelled",
          message: expect.stringContaining("taken out"),
          result: { text: "Two done." },
        });
      });
    },
    TEST_MS,
  );
});
