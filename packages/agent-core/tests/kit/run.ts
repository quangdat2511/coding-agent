import { expect, onTestFinished } from "bun:test";
import type { Message } from "@coding-agent/ai";
import {
  type AgentRun,
  type AgentState,
  type OpenRunConfig,
  openAgentRun,
  type RunEvent,
  type ToolResult,
  transcriptFromRunEvents,
} from "../../src/index.ts";
import { createTestKit, type TestKit, type TestKitOptions } from "./test-kit.ts";

export interface TestRun extends TestKit {
  readonly run: AgentRun;
}

export function openTestRun(options: TestKitOptions = {}): TestRun {
  const kit = createTestKit(options);
  return { ...kit, run: openRunWith(kit.config) };
}

export function openRunWith(config: OpenRunConfig): AgentRun {
  const opened = openAgentRun(config);
  if (!opened.ok) throw new Error(`expected a run, got: ${opened.message}`);
  const { run } = opened;
  const carried: readonly Message[] = structuredClone([...(config.transcript ?? [])]);
  onTestFinished(async () => {
    const snapshot = run.snapshot();
    expectTranscriptFromRunEvents(
      carried,
      snapshot,
      await eventsThrough(run, snapshot.lastSequence),
    );
  });
  return run;
}

export function expectTranscriptFromRunEvents(
  carried: readonly Message[],
  { transcript }: AgentState,
  events: readonly RunEvent[],
): void {
  expect(transcriptFromRunEvents(carried, events)).toEqual([...transcript]);
}

async function eventsThrough(run: AgentRun, lastSequence: number): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  // events() waits for the next event, so stop at the last one already committed.
  if (lastSequence === 0) return events;
  for await (const event of run.events()) {
    events.push(event);
    if (event.sequence === lastSequence) break;
  }
  return events;
}

export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

export const resultOf = (
  events: readonly RunEvent[],
  toolCallId: string,
): ToolResult | undefined => {
  for (const event of events) {
    if (
      event.type === "tool_call_completed" &&
      event.data.toolCallId === toolCallId &&
      event.data.outcome !== "skipped"
    ) {
      return event.data.result;
    }
  }
  return undefined;
};

export async function waitForEvent<T extends RunEvent["type"]>(
  run: AgentRun,
  type: T,
  afterSequence = 0,
): Promise<Extract<RunEvent, { type: T }>> {
  for await (const event of run.events(afterSequence)) {
    if (event.type === type) return event as Extract<RunEvent, { type: T }>;
  }
  throw new Error(`event ${type} was never emitted before the run settled`);
}
