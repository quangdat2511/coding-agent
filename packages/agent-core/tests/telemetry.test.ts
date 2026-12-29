import { expect, test } from "bun:test";
import { InMemoryTelemetryContext } from "@coding-agent/ai/telemetry";
import { assertRecordedSpansMatchSchemas } from "@coding-agent/ai/telemetry/testing";
import { AGENT_CORE_TELEMETRY_SCHEMA } from "../src/index.ts";
import {
  compactedTo,
  createTestKit,
  fakeCompactor,
  fakeWriteTool,
  openRunWith,
  streamOf,
  textMessage,
  textTurn,
  toolCallTurn,
  waitForEvent,
} from "./kit/index.ts";

test("records nested Approval and Verification without task or tool data", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const { config } = createTestKit({
    approvalPolicy: "auto-approve",
    tools: [fakeWriteTool()],
    model: {
      turns: [
        toolCallTurn({ toolCallId: "call", name: "write", input: { path: "secret/path" } }),
        textTurn("secret output"),
      ],
    },
  });
  const run = openRunWith({ ...config, telemetry });
  await run.dispatch({ type: "start", task: { objective: "secret prompt" } });
  expect((await run.result()).outcome).toBe("succeeded");
  const spans = telemetry.getSpans();
  expect(spans.map((s) => s.name)).toEqual(
    ["run", "turn", "tool", "approval", "turn", "verification"].map((n) => `coding_agent.${n}`),
  );
  expect(spans.map((s) => s.endSequence)).toEqual([6, 3, 2, 1, 4, 5]);
  assertRecordedSpansMatchSchemas(spans, [AGENT_CORE_TELEMETRY_SCHEMA]);
  expect(JSON.stringify(spans)).not.toContain("secret");
});

test("a port that ignores abort cannot keep the turn open past cancellation grace", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const { config, clock } = createTestKit({
    model: {
      turns: [
        () =>
          streamOf(async function* () {
            yield { type: "stream_start" };
            await new Promise<never>(() => {});
          }),
      ],
    },
  });
  const run = openRunWith({ ...config, telemetry });
  await run.dispatch({ type: "start", task: { objective: "secret" } });
  await run.dispatch({ type: "cancel", reason: "secret reason" });
  clock.advance(config.limits.cancellationGraceMs);
  expect(await run.result()).toMatchObject({
    outcome: "failed",
    failure: { code: "CANCELLATION_TIMEOUT" },
  });
  const spans = telemetry.getSpans();
  assertRecordedSpansMatchSchemas(spans, [AGENT_CORE_TELEMETRY_SCHEMA]);
  expect(spans.map((s) => s.endSequence)).toEqual([2, 1]);
  expect(spans[0]).toMatchObject({
    events: [{ name: "cancellation.requested" }],
    status: { status: "error", error: { name: "AgentRunError", code: "CANCELLATION_TIMEOUT" } },
  });
  expect(JSON.stringify(spans)).not.toContain("secret");
});

test("automatic compaction settles before a run reaches its turn limit", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const { config } = createTestKit({
    limits: { maxModelTurns: 1 },
    transcript: [{ role: "user", content: "secret" }, textMessage("secret")],
    compactor: fakeCompactor({ compactions: [compactedTo(2)] }),
    model: { turns: [toolCallTurn({ toolCallId: "a", name: "read", input: { path: "secret" } })] },
  });
  const run = openRunWith({ ...config, telemetry });
  await run.dispatch({ type: "start", task: { objective: "secret" } });
  await run.result();
  const spans = telemetry.getSpans();
  assertRecordedSpansMatchSchemas(spans, [AGENT_CORE_TELEMETRY_SCHEMA]);
  expect(spans[0]).toMatchObject({
    events: [{ name: "limit.reached", attributes: { "coding_agent.limit.kind": "maxModelTurns" } }],
  });
  expect(spans[1]).toMatchObject({
    name: "coding_agent.compaction",
    parentId: spans[0]?.id,
    endSequence: 1,
    attributes: {
      "coding_agent.compaction.outcome": "completed",
      "coding_agent.compaction.messages_after": 2,
    },
  });
});

test("cancelling Approval closes the active Tool and skips the untouched queue", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const { config } = createTestKit({
    tools: [fakeWriteTool()],
    model: {
      turns: [
        toolCallTurn(
          { toolCallId: "first", name: "write", input: { path: "secret" } },
          { toolCallId: "second", name: "write", input: { path: "secret" } },
        ),
      ],
    },
  });
  const run = openRunWith({ ...config, telemetry });
  // A second read for telemetry would change the decision and bypass Approval.
  let reads = 0;
  Object.defineProperty(config.tools.get("write"), "mutation", {
    get: () => (++reads === 1 ? "mutating" : "read_only"),
  });
  await run.dispatch({ type: "start", task: { objective: "secret" } });
  await waitForEvent(run, "approval_requested");
  expect(reads).toBe(1);
  await run.dispatch({ type: "cancel" });
  await run.result();
  const spans = telemetry.getSpans();
  assertRecordedSpansMatchSchemas(spans, [AGENT_CORE_TELEMETRY_SCHEMA]);
  expect(spans.map((s) => s.endSequence)).toEqual([4, 3, 2, 1]);
  expect(spans[1]?.attributes).toMatchObject({
    "coding_agent.turn.skipped_tool_call_count": 1,
    "coding_agent.turn.tool_call_count": 1,
  });
  expect(spans[2]?.attributes["coding_agent.tool.outcome"]).toBe("cancelled");
});

test("an unregistered model-supplied Tool name cannot inject a path or command", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const { config } = createTestKit({
    model: {
      turns: [
        toolCallTurn({ toolCallId: "one", name: "echo /private/path", input: {} }),
        textTurn("done"),
      ],
    },
  });
  const run = openRunWith({ ...config, telemetry });
  await run.dispatch({ type: "start", task: { objective: "secret" } });
  await run.result();
  expect(
    telemetry.getSpans().find((s) => s.name === "coding_agent.tool")?.attributes[
      "coding_agent.tool.name"
    ],
  ).toBe("unknown");
  expect(JSON.stringify(telemetry.getSpans())).not.toContain("private");
});
