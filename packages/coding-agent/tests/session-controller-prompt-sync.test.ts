import { describe, expect, it } from "bun:test";
import type { AgentResult, AgentRun, RunEvent } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { AgentRunRequest } from "../src/agent-run-factory.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import type { BuiltSystemPrompt, SessionFile } from "../src/session-file.ts";
import { SAVED_SESSION_ID } from "./support/session-file.ts";

interface FakeRunHandle {
  readonly runId: string;
  readonly systemPrompt: string;
  succeed(): void;
}

function createFakeOpenRun() {
  const runs: FakeRunHandle[] = [];
  const openRun: SessionControllerOptions["openRun"] = (input) => {
    const runId = `run-${runs.length + 1}`;
    const resultDeferred = Promise.withResolvers<AgentResult>();
    const listeners = new Set<(event: RunEvent) => void>();
    const queue: RunEvent[] = [];
    let waiter: (() => void) | undefined;
    let seq = 0;
    let ended = false;
    let objective = "";

    const emit = (event: RunEvent) => {
      queue.push(event);
      for (const l of listeners) l(event);
      waiter?.();
      waiter = undefined;
    };

    const run: AgentRun = {
      async dispatch(command) {
        if (command.type === "start") {
          objective = command.task.objective;
          emit({
            runId,
            sequence: ++seq,
            occurredAt: "2026-12-24T00:00:00.000Z",
            type: "run_started",
            data: { task: { objective }, carriedMessages: 0 },
          });
          return { accepted: true, sequence: seq };
        }
        if (command.type === "cancel" && !ended) {
          ended = true;
          const result: AgentResult = {
            outcome: "cancelled",
            cancellation: {},
          } as unknown as AgentResult;
          emit({
            runId,
            sequence: ++seq,
            occurredAt: "2026-12-24T00:00:00.000Z",
            type: "run_settled",
            data: { result },
          });
          resultDeferred.resolve(result);
          return { accepted: true, sequence: seq };
        }
        return { accepted: true, sequence: seq };
      },
      snapshot() {
        return {
          runId,
          status: ended ? "settled" : "running",
          lastSequence: seq,
          transcript: [],
        } as unknown as ReturnType<AgentRun["snapshot"]>;
      },
      async *events() {
        while (true) {
          if (queue.length > 0) {
            const event = queue.shift();
            if (event !== undefined) {
              yield event;
              if (event.type === "run_settled") return;
            }
          } else {
            await new Promise<void>((resolve) => {
              waiter = resolve;
            });
          }
        }
      },
      result: () => resultDeferred.promise,
    };

    runs.push({
      runId,
      systemPrompt: input.systemPrompt,
      succeed() {
        if (ended) return;
        ended = true;
        const result: AgentResult = {
          outcome: "succeeded",
          finalMessage: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            model: "fake",
            finishReason: { reason: "end_turn", rawReason: "end_turn" },
          },
          verification: { outcome: "succeeded", evidence: [] },
        } as unknown as AgentResult;
        emit({
          runId,
          sequence: ++seq,
          occurredAt: "2026-12-24T00:00:00.000Z",
          type: "run_settled",
          data: { result },
        });
        resultDeferred.resolve(result);
      },
    });

    return { ok: true as const, run, turnOutputCap: null };
  };
  return {
    openRun,
    runs,
    last(): FakeRunHandle {
      const handle = runs.at(-1);
      if (handle === undefined) throw new Error("No fake run opened yet");
      return handle;
    },
  };
}

function createFakeSessionFile(options?: { failSystemPrompt?: () => Error | undefined }) {
  const savedPrompts: BuiltSystemPrompt[] = [];
  const file: SessionFile = {
    save: () => undefined,
    saveSystemPrompt(prompt) {
      const err = options?.failSystemPrompt?.();
      if (err !== undefined) throw err;
      savedPrompts.push(prompt);
    },
    saveName: () => undefined,
    saveExtensionEntry: () => undefined,
    saveExtensionMessage: () => undefined,
    saveUsage: () => undefined,
    saveCompaction: () => undefined,
    saveSelection: () => undefined,
    saveSubmitted: () => undefined,
    saveNotStarted: () => undefined,
    saveRoutingCallStarted: () => undefined,
    saveRoutingCallCompleted: () => undefined,
  };
  return { file, savedPrompts };
}

function setupController(
  options: Partial<Omit<SessionControllerOptions, "session">> & {
    systemPrompt?: string;
    toolNames?: readonly string[];
    file?: SessionFile;
    transcript?: readonly Message[];
  } = {},
) {
  const agent = createFakeOpenRun();
  const seenPrompts: string[] = [];
  const controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: options.systemPrompt ?? "prompt-v0",
      toolNames: options.toolNames ?? ["read"],
      file: options.file,
      ...(options.transcript === undefined ? {} : { transcript: options.transcript }),
    },
    root: "/tmp/repo",
    model: { provider: "google", id: "gemini-test" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: (input) => {
      seenPrompts.push(input.systemPrompt);
      return agent.openRun(input);
    },
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const notices = () =>
    updates.flatMap((update) =>
      update.type === "appended" && update.entry.type === "session_notice"
        ? [update.entry.text]
        : [],
    );
  return { controller, agent, seenPrompts, notices };
}

describe("SessionController revision-locked systemPrompt synchronization", () => {
  it("skips rebuild when toolRegistryRevision matches, and rebuilds + persists before submit when changed", async () => {
    let rebuildCalls = 0;
    const { file, savedPrompts } = createFakeSessionFile();
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          return {
            ok: true,
            systemPrompt: "prompt-v1",
            toolNames: ["read", "mcp_echo"],
          };
        },
      },
    });

    // No registry change -> no rebuild, no extra saveSystemPrompt
    const first = await controller.act("session.submit", { text: "first", kind: "followUp" });
    expect(first.ok).toBe(true);
    expect(rebuildCalls).toBe(0);
    expect(savedPrompts).toHaveLength(0);
    expect(seenPrompts).toEqual(["prompt-v0"]);

    agent.last().succeed();
    await controller.idle();

    // Registry changes -> rebuild and persist before opening the next Agent Run
    controller.toolRegistryChanged();
    const second = await controller.act("session.submit", { text: "second", kind: "followUp" });
    expect(second.ok).toBe(true);
    expect(rebuildCalls).toBe(1);
    expect(savedPrompts).toHaveLength(1);
    expect(savedPrompts[0]?.systemPrompt).toBe("prompt-v1");
    expect(savedPrompts[0]?.toolNames).toEqual(["mcp_echo", "read"]);
    expect(seenPrompts).toEqual(["prompt-v0", "prompt-v1"]);

    // Subsequent submit with no new registry change does not rebuild again
    agent.last().succeed();
    await controller.idle();
    const third = await controller.act("session.submit", { text: "third", kind: "followUp" });
    expect(third.ok).toBe(true);
    expect(rebuildCalls).toBe(1);
    expect(seenPrompts).toEqual(["prompt-v0", "prompt-v1", "prompt-v1"]);

    agent.last().succeed();
    await controller.idle();
  });

  describe("Claude reasoning in the Transcript of the next Agent Run", () => {
    const reasoningOf = async (
      systemPrompt: string,
      change: (controller: ReturnType<typeof createSessionController>) => unknown,
    ) => {
      const seen: AgentRunRequest[] = [];
      const agent = createFakeOpenRun();
      const { controller } = setupController({
        transcript: [
          { role: "user", content: "first" },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "", signature: "signed", api: "messages" },
              { type: "text", text: "done" },
            ],
            model: "claude-haiku-5-5",
            finishReason: { reason: "end_turn", rawReason: "end_turn" },
          },
        ],
        openRun: (input) => {
          seen.push(input);
          return agent.openRun(input);
        },
        extensions: {
          dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
          rebuildSystemPrompt: async () => ({ ok: true, systemPrompt, toolNames: ["read"] }),
          reload: async () => ({
            ok: true,
            systemPrompt,
            toolNames: ["read"],
            loaded: [],
            failed: [],
            skipped: [],
          }),
        },
      });
      await change(controller);
      await controller.act("session.submit", { text: "second", kind: "followUp" });
      agent.last().succeed();
      await controller.idle();
      const reply = seen[0]?.transcript?.[1]?.content;
      return Array.isArray(reply) ? reply[0] : undefined;
    };

    it.each([
      ["/reload", (controller) => controller.act("extensions.reload", {})],
      ["a tool registry change", (controller) => controller.toolRegistryChanged()],
    ] as [string, Parameters<typeof reasoningOf>[1]][])(
      "is emptied when %s changes the system prompt, and kept when it does not",
      async (_name, change) => {
        expect(await reasoningOf("prompt-v1", change)).toEqual({
          type: "reasoning",
          text: "",
          redacted: true,
          api: "messages",
        });
        expect(await reasoningOf("prompt-v0", change)).toMatchObject({ signature: "signed" });
      },
    );
  });

  it("loops on toolRegistryRevision across await rebuildSystemPrompt when concurrent updates arrive", async () => {
    let rebuildCalls = 0;
    const { file, savedPrompts } = createFakeSessionFile();
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          if (rebuildCalls === 1) {
            // Simulate a concurrent MCP tool update arriving during the first async rebuild
            controller.toolRegistryChanged();
            return {
              ok: true,
              systemPrompt: "prompt-stale",
              toolNames: ["read", "mcp_one"],
            };
          }
          return {
            ok: true,
            systemPrompt: "prompt-final",
            toolNames: ["read", "mcp_one", "mcp_two"],
          };
        },
      },
    });

    controller.toolRegistryChanged();
    const reply = await controller.act("session.submit", { text: "go", kind: "followUp" });
    expect(reply.ok).toBe(true);
    expect(rebuildCalls).toBe(2);
    // Only the stabilized final revision is persisted and passed to the run
    expect(savedPrompts).toHaveLength(1);
    expect(savedPrompts[0]?.systemPrompt).toBe("prompt-final");
    expect(savedPrompts[0]?.toolNames).toEqual(["mcp_one", "mcp_two", "read"]);
    expect(seenPrompts).toEqual(["prompt-final"]);

    agent.last().succeed();
    await controller.idle();
  });

  it("syncs systemPrompt on Follow-up dequeue without mutating the already-active Agent Run", async () => {
    let rebuildCalls = 0;
    const followUpOpened = Promise.withResolvers<void>();
    const { file, savedPrompts } = createFakeSessionFile();
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          followUpOpened.resolve();
          return {
            ok: true,
            systemPrompt: "prompt-followup",
            toolNames: ["read", "mcp_tool"],
          };
        },
      },
    });

    const first = await controller.act("session.submit", { text: "task 1", kind: "followUp" });
    expect(first.ok).toBe(true);
    const queued = await controller.act("session.submit", { text: "task 2", kind: "followUp" });
    expect(queued.ok).toBe(true);
    expect("itemId" in queued).toBe(true);

    // Tool registry updates while task 1 is active: must NOT rebuild or mutate task 1
    controller.toolRegistryChanged();
    expect(rebuildCalls).toBe(0);
    expect(seenPrompts).toEqual(["prompt-v0"]);

    // Completing task 1 dequeues task 2, triggering revision-locked rebuild before opening task 2
    agent.last().succeed();
    await followUpOpened.promise;
    // Allow microtasks after rebuild resolves to persist and open the follow-up run
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(rebuildCalls).toBe(1);
    expect(savedPrompts).toHaveLength(1);
    expect(savedPrompts[0]?.systemPrompt).toBe("prompt-followup");
    expect(seenPrompts).toEqual(["prompt-v0", "prompt-followup"]);

    agent.last().succeed();
    await controller.idle();
  });

  it("refuses to open the Agent Run when system_prompt persistence fails and retries later", async () => {
    let shouldFail = true;
    let rebuildCalls = 0;
    const { file, savedPrompts } = createFakeSessionFile({
      failSystemPrompt: () => (shouldFail ? new Error("disk full") : undefined),
    });
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          return {
            ok: true,
            systemPrompt: "prompt-v1",
            toolNames: ["read", "mcp_echo"],
          };
        },
      },
    });

    controller.toolRegistryChanged();
    const refusedReply = await controller.act("session.submit", {
      text: "hello",
      kind: "followUp",
    });
    expect(refusedReply.ok).toBe(false);
    if (!refusedReply.ok) {
      expect(refusedReply.reason.code).toBe("failed");
      if (refusedReply.reason.code === "failed") {
        expect(refusedReply.reason.message).toContain("disk full");
      }
    }
    expect(seenPrompts).toEqual([]);
    expect(savedPrompts).toHaveLength(0);

    // Next submit retries because systemPromptRevision was not advanced on failure
    shouldFail = false;
    const okReply = await controller.act("session.submit", { text: "retry", kind: "followUp" });
    expect(okReply.ok).toBe(true);
    expect(rebuildCalls).toBe(2);
    expect(savedPrompts).toHaveLength(1);
    expect(seenPrompts).toEqual(["prompt-v1"]);

    agent.last().succeed();
    await controller.idle();
  });

  it("refuses to open the Agent Run when rebuildSystemPrompt fails", async () => {
    const { file, savedPrompts } = createFakeSessionFile();
    const { controller, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => ({
          ok: false,
          message: "instructions unreadable",
        }),
      },
    });

    controller.toolRegistryChanged();
    const reply = await controller.act("session.submit", { text: "hello", kind: "followUp" });
    expect(reply.ok).toBe(false);
    if (!reply.ok && reply.reason.code === "failed") {
      expect(reply.reason.message).toContain("instructions unreadable");
    }
    expect(seenPrompts).toEqual([]);
    expect(savedPrompts).toHaveLength(0);
  });

  it("restores Follow-up to the head of the queue with a notice if sync fails on dequeue", async () => {
    let shouldFail = true;
    const failedNotice = Promise.withResolvers<void>();
    const { file } = createFakeSessionFile({
      failSystemPrompt: () => (shouldFail ? new Error("read-only fs") : undefined),
    });
    const { controller, agent, seenPrompts, notices } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => ({
          ok: true,
          systemPrompt: "prompt-followup",
          toolNames: ["read", "mcp_tool"],
        }),
      },
    });
    controller.subscribe((update) => {
      if (
        update.type === "appended" &&
        update.entry.type === "session_notice" &&
        update.entry.text.includes("read-only fs")
      ) {
        failedNotice.resolve();
      }
    });

    await controller.act("session.submit", { text: "task 1", kind: "followUp" });
    await controller.act("session.submit", { text: "task 2", kind: "followUp" });
    controller.toolRegistryChanged();

    agent.last().succeed();
    await failedNotice.promise;

    // Task 2 must NOT have opened and must be restored at the head of the queue
    expect(seenPrompts).toEqual(["prompt-v0"]);
    expect(controller.state().queue.items.map((item) => item.text)).toEqual(["task 2"]);
    expect(controller.state().queue.waiting).toBe("failed");
    expect(notices().some((n) => n.includes("read-only fs"))).toBe(true);
    shouldFail = false;
  });

  it("keeps idle pending during Follow-up sync and does not re-queue items if stopped mid-sync", async () => {
    const syncStarted = Promise.withResolvers<void>();
    const syncRelease = Promise.withResolvers<void>();
    const { file } = createFakeSessionFile();
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          syncStarted.resolve();
          await syncRelease.promise;
          return {
            ok: true,
            systemPrompt: "prompt-followup",
            toolNames: ["read", "mcp_tool"],
          };
        },
      },
    });

    await controller.act("session.submit", { text: "task 1", kind: "followUp" });
    await controller.act("session.submit", { text: "task 2", kind: "followUp" });
    controller.toolRegistryChanged();

    agent.last().succeed();
    await syncStarted.promise;

    let idleResolved = false;
    const idlePromise = controller.idle().then(() => {
      idleResolved = true;
    });
    await Promise.resolve();
    expect(idleResolved).toBe(false);

    controller.stop("quit");
    syncRelease.resolve();
    await idlePromise;

    expect(idleResolved).toBe(true);
    expect(seenPrompts).toEqual(["prompt-v0"]);
    expect(controller.state().queue.items).toEqual([]);
  });

  it("preserves concurrent toolRegistryChanged() updates that arrive during reloadExtensions()", async () => {
    let rebuildCalls = 0;
    const { file, savedPrompts } = createFakeSessionFile();
    const { controller, agent, seenPrompts } = setupController({
      file,
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: async () => ({
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: "prompt-reloaded",
          toolNames: ["read"],
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          return {
            ok: true,
            systemPrompt: "prompt-after-reload-race",
            toolNames: ["read", "mcp_late"],
          };
        },
      },
      reloadPromptTemplates: async () => {
        // Registry changes after reload() built prompt-reloaded
        controller.toolRegistryChanged();
        return { templates: [], diagnostics: [] };
      },
    });

    const reloadReply = await controller.act("extensions.reload", {});
    expect(reloadReply.ok).toBe(true);

    const submitReply = await controller.act("session.submit", { text: "run", kind: "followUp" });
    expect(submitReply.ok).toBe(true);
    expect(rebuildCalls).toBe(1);
    expect(seenPrompts).toEqual(["prompt-after-reload-race"]);
    expect(savedPrompts.at(-1)?.systemPrompt).toBe("prompt-after-reload-race");

    agent.last().succeed();
    await controller.idle();
  });

  // ADR 0025 §8 and ADR 0009 §7.3 as CDA-578 amended it: the servers that connect during the wait
  // for MCP Servers change the tools, and the system prompt is rebuilt before the run opens. A
  // cancel without a run id during that rebuild opens no run and leaves nothing behind.
  it("opens no run when a cancel comes while the system prompt is rebuilt after the wait for MCP Servers", async () => {
    const mcp = Promise.withResolvers<void>();
    const rebuilding = Promise.withResolvers<void>();
    let waits = 0;
    let rebuildCalls = 0;
    const { controller, agent, seenPrompts, notices } = setupController({
      waitBeforeRun: () => (++waits === 1 ? mcp.promise : undefined),
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        rebuildSystemPrompt: async () => {
          rebuildCalls += 1;
          await rebuilding.promise;
          return { ok: true, systemPrompt: `prompt-v${rebuildCalls}`, toolNames: ["read", "mcp"] };
        },
      },
    });

    const first = controller.act("session.submit", { text: "first", kind: "steer" });
    await Bun.sleep(1);
    // A server connected during the wait and registered its tools.
    controller.toolRegistryChanged();
    mcp.resolve();
    for (let tries = 0; rebuildCalls === 0 && tries < 500; tries += 1) await Bun.sleep(1);
    expect(controller.state().idle).toBe(false);
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    rebuilding.resolve();
    expect(await first).toMatchObject({ ok: false });
    expect(seenPrompts).toEqual([]);
    expect(controller.state().idle).toBe(true);

    // No cancel is left behind: a Follow-up whose run is being prepared later starts as usual.
    expect(await controller.act("session.submit", { text: "second", kind: "steer" })).toMatchObject(
      {
        ok: true,
      },
    );
    expect(
      await controller.act("session.submit", { text: "third", kind: "followUp" }),
    ).toMatchObject({ ok: true });
    controller.toolRegistryChanged();
    agent.last().succeed();
    for (let tries = 0; seenPrompts.length < 2 && tries < 500; tries += 1) await Bun.sleep(1);
    expect(seenPrompts).toHaveLength(2);
    expect(controller.state().queue).not.toMatchObject({ waiting: "cancelled" });
    agent.last().succeed();
    await controller.idle();
    expect(notices()).toEqual([]);
  });
});
