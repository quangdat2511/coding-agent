import type { Message } from "@coding-agent/ai";
import type {
  ApprovalPolicy,
  ExecutableTool,
  OpenRunConfig,
  RunLimits,
  SteerSource,
  TranscriptCompactor,
  TranscriptWording,
  WorkspaceResolver,
} from "../../src/index.ts";
import { type ManualClock, manualClock } from "./clock.ts";
import { sequentialIds } from "./ids.ts";
import { type FakeModel, type FakeModelOptions, fakeModel } from "./model.ts";
import { fakeTool, toolRegistry } from "./tools.ts";
import { type FakeVerification, fakeVerification, type ScriptedDecision } from "./verification.ts";
import { fakeWording } from "./wording.ts";
import { fakeWorkspace } from "./workspace.ts";

export interface TestKitOptions {
  readonly model?: FakeModelOptions;
  readonly tools?: readonly ExecutableTool[];
  readonly workspace?: WorkspaceResolver;
  readonly approvalPolicy?: ApprovalPolicy;
  readonly verification?: readonly ScriptedDecision[];
  readonly limits?: Partial<RunLimits>;
  readonly transcript?: readonly Message[];
  readonly steers?: SteerSource;
  readonly compactor?: TranscriptCompactor;
  readonly wording?: TranscriptWording;
}

export interface TestKit {
  readonly config: OpenRunConfig;
  readonly model: FakeModel;
  readonly verification: FakeVerification;
  readonly clock: ManualClock;
  readonly portCalls: readonly string[];
}

export const testLimits: RunLimits = {
  maxModelTurns: 30,
  maxToolCalls: 100,
  maxDurationMs: 600_000,
  maxConsecutiveRecoverableFailures: 3,
  cancellationGraceMs: 2_000,
};

export function createTestKit(options: TestKitOptions = {}): TestKit {
  const portCalls: string[] = [];
  const record = <T>(call: string, effect: () => T): T => {
    portCalls.push(call);
    return effect();
  };

  const model = fakeModel(options.model);
  const verification = fakeVerification(options.verification);
  const workspace = options.workspace ?? fakeWorkspace();
  const clock = manualClock();
  const ids = sequentialIds();
  const wording = options.wording ?? fakeWording();
  const { steers, compactor } = options;
  const takeAll = steers?.takeAll;
  const tools = (options.tools ?? [fakeTool()]).map(
    (tool): ExecutableTool => ({
      ...tool,
      prepare: (input, ctx) => record(`tool.prepare(${tool.name})`, () => tool.prepare(input, ctx)),
      execute: (prepared, ctx) =>
        record(`tool.execute(${tool.name})`, () => tool.execute(prepared, ctx)),
    }),
  );

  return {
    model,
    verification,
    clock,
    portCalls,
    config: {
      model: {
        identity: model.identity,
        capabilities: model.capabilities,
        ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
        ...(model.subscriptionBacked === undefined
          ? {}
          : { subscriptionBacked: model.subscriptionBacked }),
        stream: (context, request) =>
          record("model.stream()", () => model.stream(context, request)),
      },
      systemPrompt: "You are a coding agent.",
      tools: toolRegistry(...tools),
      workspace: {
        repoRoot: workspace.repoRoot,
        resolveExisting: (input) =>
          record(`workspace.resolveExisting(${input})`, () => workspace.resolveExisting(input)),
        resolveForCreate: (input) =>
          record(`workspace.resolveForCreate(${input})`, () => workspace.resolveForCreate(input)),
      },
      approvalPolicy: options.approvalPolicy ?? "ask",
      verification: {
        verify: (candidate, ctx) =>
          record("verification.verify()", () => verification.verify(candidate, ctx)),
      },
      limits: { ...testLimits, ...options.limits },
      clock: {
        now: () => record("clock.now()", () => clock.now()),
        monotonicMs: () => record("clock.monotonicMs()", () => clock.monotonicMs()),
        setTimer: (delayMs, callback) =>
          record("clock.setTimer()", () => clock.setTimer(delayMs, callback)),
      },
      ids: { next: (kind) => record(`ids.next(${kind})`, () => ids.next(kind)) },
      ...(options.transcript === undefined ? {} : { transcript: options.transcript }),
      ...(steers === undefined
        ? {}
        : {
            steers: {
              take: () => record("steers.take()", () => steers.take()),
              ...(takeAll === undefined
                ? {}
                : {
                    // No fallback for what takeAll returns, so a test sees the run's own check.
                    takeAll: () => record("steers.takeAll()", () => takeAll.call(steers)),
                  }),
            },
          }),
      ...(compactor === undefined
        ? {}
        : {
            compactor: {
              shouldCompact: (input) =>
                record("compactor.shouldCompact()", () => compactor.shouldCompact(input)),
              compact: (request, ctx) =>
                record("compactor.compact()", () => compactor.compact(request, ctx)),
            },
          }),
      wording: {
        closingToolResult: (call, closing) =>
          record("wording.closingToolResult()", () => wording.closingToolResult(call, closing)),
        outcomeNote: (result) => record("wording.outcomeNote()", () => wording.outcomeNote(result)),
      },
    },
  };
}
