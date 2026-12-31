import { open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentResult,
  ApprovalPolicy,
  RunEvent,
  RunLimits,
  ToolResult,
} from "@coding-agent/agent-core";
import type { AssistantMessage, ModelCost, ThinkingLevel } from "@coding-agent/ai";
import type { BuildInfo } from "./build-info.ts";
import type { Redact } from "./diagnostics.ts";
import type { Profile } from "./run-args.ts";
import type { SamplingSettings, VerificationConfig } from "./run-config.ts";
import { isStored, versionedSerializer } from "./stored-events.ts";

const SCHEMA_VERSION = 2;

export interface RunRecord {
  readonly codingAgent: BuildInfo;
  readonly provider: string;
  readonly model: string;
  // The Virtual Model that was selected, when one picked `provider` and `model`.
  readonly virtualModel?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel: ThinkingLevel | null;
  readonly sampling: SamplingSettings;
  readonly transportRetryBound: number;
  readonly repoRoot: string;
  readonly profile: Profile;
  readonly limits: RunLimits;
  readonly approvalPolicy: ApprovalPolicy;
  readonly verification: VerificationConfig;
  readonly tools: readonly string[];
  readonly systemPrompt: string;
  readonly pricing?: ModelCost;
  readonly compaction: RunCompactionRecord;
}

// The values bound into the run's TranscriptCompactor, also when `enabled` is false. Unlike the
// setting, `contextWindow` is the resolved Context Window of the run's model.
export interface RunCompactionRecord {
  readonly enabled: boolean;
  readonly contextWindow: number;
  readonly thresholdPercent: number;
  readonly outputReserve: number;
  readonly keptMessagesBudget: number;
  // Whether a `threshold` compaction first plans a prune of Tool Results (ADR 0013 §18.11).
  readonly toolResultPruning: boolean;
}

export interface ResultRecord {
  readonly exitCode: number;
  readonly result: AgentResult;
  readonly finishedAt: string;
  readonly costUsd?: number;
}

export interface RunFiles {
  logEvents(events: AsyncIterable<RunEvent>): Promise<void>;
  writeResult(result: ResultRecord): Promise<void>;
  close(): Promise<void>;
  discard(): Promise<void>;
}

function withoutDiagnostics({
  diagnostics: _local,
  ...message
}: AssistantMessage): AssistantMessage {
  return message;
}

function evaluationResult(result: AgentResult): AgentResult {
  return result.finalMessage
    ? { ...result, finalMessage: withoutDiagnostics(result.finalMessage) }
    : result;
}

// The exit code of a command is for Clients, and `coding-agent run` does not change (ADR 0025 §6).
function evaluationToolResult({
  details: _omitted,
  metadata,
  ...result
}: ToolResult): Omit<ToolResult, "details"> {
  if (metadata === undefined) return result;
  const { exitCode: _exitCode, ...kept } = metadata;
  return { ...result, metadata: kept };
}

// Tool details and AI diagnostics are local to the Session (ADR 0005).
function evaluationEvent(event: RunEvent): RunEvent {
  if (event.type === "assistant_message_completed" && event.data.message) {
    return { ...event, data: { ...event.data, message: withoutDiagnostics(event.data.message) } };
  }
  if (event.type === "run_settled") {
    return { ...event, data: { ...event.data, result: evaluationResult(event.data.result) } };
  }
  if (
    event.type !== "tool_call_completed" ||
    event.data.outcome === "skipped" ||
    event.data.result === undefined
  ) {
    return event;
  }
  return { ...event, data: { ...event.data, result: evaluationToolResult(event.data.result) } };
}

export async function openRunFiles(
  outputDir: string,
  run: RunRecord,
  redact: Redact,
): Promise<RunFiles> {
  const serialize = versionedSerializer(SCHEMA_VERSION, redact);
  const remove = (name: string) => rm(join(outputDir, name), { force: true });
  // Renamed into place, so a reader never sees half a document, even after a kill.
  const writeDocument = async (name: string, content: object) => {
    const path = join(outputDir, name);
    const partial = `${path}.partial`;
    try {
      await writeFile(partial, serialize(content, 2));
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  // Otherwise an earlier run's result would stand in for a run killed before it settles.
  await remove("result.json");
  await writeDocument("run.json", run);
  const log = await open(join(outputDir, "events.jsonl"), "w").catch(async (error: unknown) => {
    await remove("run.json").catch(() => undefined);
    throw error;
  });
  return {
    async logEvents(events) {
      for await (const event of events) {
        if (!isStored(event)) continue;
        await log.appendFile(serialize(evaluationEvent(event)));
      }
    },
    writeResult: (result) =>
      writeDocument("result.json", { ...result, result: evaluationResult(result.result) }),
    close: () => log.close(),
    async discard() {
      await log.close().catch(() => undefined);
      for (const name of ["run.json", "events.jsonl"]) await remove(name).catch(() => undefined);
    },
  };
}
