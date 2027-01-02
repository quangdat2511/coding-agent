import { describe, expect, it } from "bun:test";
import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryTelemetryContext, type TelemetryContext } from "@coding-agent/ai/telemetry";
import { assertRecordedSpansMatchSchemas } from "@coding-agent/ai/telemetry/testing";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { systemClock } from "../src/clock-and-ids.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import { type ExtensionUIContext, Type } from "../src/extensions/public.ts";
import { runHeadless } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { JsonlFileTelemetryContext } from "../src/telemetry/jsonl-sink.ts";
import { CODING_AGENT_TELEMETRY_SCHEMAS } from "../src/telemetry-schema.ts";
import { type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import {
  hang,
  inOrder,
  replayInOrder,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";

const cliBin = join(import.meta.dir, "..", "src", "cli.ts");
const SECRET = "sk-e2e-extension-secret";
const SESSION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const CORE_TOOLS = ["bash", "edit", "find", "grep", "ls", "read", "write"] as const;

const configuredLauncher = createConfiguredChildLauncher();
if (!configuredLauncher.ok) throw new Error(configuredLauncher.message);
const realLauncher = configuredLauncher.launcher;

function googleSseResponse(parts: readonly Record<string, unknown>[]): Response {
  const payload = {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15, totalTokenCount: 40 },
    modelVersion: "gemini-2.0-flash-lite",
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function googleToolCallsResponse(
  calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }[],
): Response {
  return googleSseResponse(
    calls.map((call) => ({
      functionCall: { id: call.id, name: call.name, args: call.args },
    })),
  );
}

function googleTextResponse(text: string): Response {
  return googleSseResponse([{ text }]);
}

function systemTextOf(body: SentRequest["body"] | undefined): string {
  const inst = body?.system_instruction as { parts?: { text?: string }[] } | undefined;
  return inst?.parts?.[0]?.text ?? "";
}

function toolNamesOf(body: SentRequest["body"] | undefined): string[] {
  const groups = body?.tools as [{ function_declarations: { name: string }[] }] | undefined;
  return groups?.[0]?.function_declarations.map(({ name }) => name) ?? [];
}

function outcomesOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.status] : []));
}

function noticesOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
}

function tasksOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "user" ? [entry.text] : []));
}

async function awaitOutcomes(tui: FakeTui, count: number): Promise<void> {
  await waitFor(() => outcomesOf(tui.latest()).length >= count, `${count} outcome(s)`);
}

async function awaitIdle(tui: FakeTui): Promise<void> {
  await waitFor(() => tui.latest().run === undefined, "idle state");
}

function startInteractive(options: {
  readonly telemetry?: TelemetryContext;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly agentHome: string;
  readonly continueLatest?: boolean;
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly newSessionId?: () => string;
}) {
  const tui = fakeTui();
  const args: InteractiveArgs = options.continueLatest
    ? {
        continueLatest: true,
        repoRoot: options.repoRoot,
        approvalPolicy: "ask",
      }
    : {
        model: { provider: "google", id: READ_ONLY_RUN.model },
        repoRoot: options.repoRoot,
        approvalPolicy: "ask",
      };
  const exited = runInteractive({
    telemetry: options.telemetry,
    args,
    cwd: options.cwd,
    userHome: options.agentHome,
    env: {
      GOOGLE_API_KEY: SECRET,
      CODING_AGENT_HOME: options.agentHome,
      CODING_AGENT_OFFLINE: "1",
    },
    stdout: () => undefined,
    stderr: () => undefined,
    signal: new AbortController().signal,
    isTerminal: true,
    launcher: realLauncher,
    render: tui.render,
    ...(options.newSessionId === undefined ? {} : { newSessionId: options.newSessionId }),
    ...(options.builtins === undefined ? {} : { builtins: options.builtins }),
  });
  return { tui, exited };
}

describe("Extensions API source-mode end-to-end integration", () => {
  it("projects the latest Extension working message and clears it on run end and reload", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      const clearMessage = Promise.withResolvers<void>();
      const messageCleared = Promise.withResolvers<void>();
      const restoreMessage = Promise.withResolvers<void>();
      const finishRun = Promise.withResolvers<void>();
      const writeLateMessage = Promise.withResolvers<void>();
      const lateWriteFinished = Promise.withResolvers<void>();
      const builtins: readonly BuiltinExtensionDescriptor[] = [
        {
          id: "builtin:progress",
          setup(api) {
            api.on("run_event", async (event, ctx) => {
              if (event.type !== "model_turn_started") return;
              ctx.ui.setWorkingMessage("Checking files");
              await clearMessage.promise;
              ctx.ui.setWorkingMessage(undefined);
              messageCleared.resolve();
              await restoreMessage.promise;
              ctx.ui.setWorkingMessage("Finishing checks");
              await writeLateMessage.promise;
              ctx.ui.setWorkingMessage("Stale progress from the previous run");
              lateWriteFinished.resolve();
            });
            api.registerShortcut("prepare", {
              key: "ctrl+g",
              description: "Set the next working message",
              handler(ctx) {
                ctx.ui.setWorkingMessage("Preparing another run");
              },
            });
          },
        },
        {
          id: "builtin:initial-progress",
          setup(api) {
            api.on("session_start", (event, ctx) => {
              if (event.reason === "startup") ctx.ui.setWorkingMessage("Starting checks");
            });
          },
        },
      ];

      await withProvider(
        async () => {
          await finishRun.promise;
          return googleTextResponse("Checks complete.");
        },
        async () => {
          const { tui, exited } = startInteractive({
            cwd: directory,
            repoRoot,
            agentHome,
            builtins,
          });
          try {
            await waitFor(() => tui.mounted(), "TUI mount");
            expect(tui.latest().workingMessage).toBe("Starting checks");
            expect(
              await tui.act("session.submit", { text: "Check the files", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await waitFor(
              () => tui.latest().workingMessage === "Checking files",
              "working message from the latest Extension",
            );
            expect(tui.latest().run).toBeDefined();

            clearMessage.resolve();
            await messageCleared.promise;
            expect(tui.latest()).not.toHaveProperty("workingMessage");
            expect(tui.latest().run).toBeDefined();
            restoreMessage.resolve();
            await waitFor(
              () => tui.latest().workingMessage === "Finishing checks",
              "restored working message",
            );

            finishRun.resolve();
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);
            expect(tui.latest()).not.toHaveProperty("workingMessage");

            writeLateMessage.resolve();
            await lateWriteFinished.promise;
            expect(tui.latest()).not.toHaveProperty("workingMessage");

            await tui.triggerShortcut("ext.builtin:progress.prepare");
            expect(tui.latest().workingMessage).toBe("Preparing another run");
            expect(await tui.reloadExtensions()).toMatchObject({ ok: true });
            expect(tui.latest()).not.toHaveProperty("workingMessage");
          } finally {
            clearMessage.resolve();
            restoreMessage.resolve();
            finishRun.resolve();
            writeLateMessage.resolve();
            if (tui.mounted()) {
              await awaitIdle(tui);
              expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
              expect(await exited).toBe(0);
            }
          }
        },
      );
    });
  });

  it.each(["shortcut", "command", "input"] as const)(
    "ignores a late %s working message after cancellation",
    async (source) => {
      await withTemporaryDirectory(async (directory) => {
        const repoRoot = join(directory, "repo");
        const agentHome = join(directory, "home");
        await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

        const releaseHandler = Promise.withResolvers<void>();
        const handlerFinished = Promise.withResolvers<void>();
        const finishSecondRun = Promise.withResolvers<void>();
        const progress: BuiltinExtensionDescriptor = {
          id: "builtin:late-progress",
          setup(api) {
            const handle = async (ui: ExtensionUIContext) => {
              ui.setWorkingMessage("Checking files");
              await releaseHandler.promise;
              ui.setWorkingMessage("Stale progress");
              handlerFinished.resolve();
            };
            api.registerShortcut("progress", {
              key: "ctrl+g",
              description: "Show progress",
              handler: (ctx) => handle(ctx.ui),
            });
            api.registerCommand("progress", {
              description: "Show progress",
              handler: (_args, ctx) => handle(ctx.ui),
            });
            api.on("input", async (event, ctx) => {
              if (event.text !== "Show progress") return;
              await handle(ctx.ui);
              return { action: "handled" };
            });
          },
        };

        await withProvider(
          inOrder([
            hang,
            async () => {
              await finishSecondRun.promise;
              return googleTextResponse("Done.");
            },
          ]),
          async () => {
            const { tui, exited } = startInteractive({
              cwd: directory,
              repoRoot,
              agentHome,
              builtins: [progress],
            });
            await waitFor(() => tui.mounted(), "TUI mount");
            try {
              await tui.act("session.submit", { text: "Start first run", kind: "steer" });
              await waitFor(() => tui.latest().run?.modelTurn === 1, "first Model Turn");
              const runId = tui.latest().run?.id;
              if (runId === undefined) throw new Error("Expected an active run");
              const dispatched =
                source === "shortcut"
                  ? tui.triggerShortcut("ext.builtin:late-progress.progress")
                  : tui.act("session.submit", {
                      text: source === "command" ? "/progress" : "Show progress",
                      kind: "steer",
                    });
              await waitFor(
                () => tui.latest().workingMessage === "Checking files",
                "handler working message",
              );

              expect(await tui.act("run.cancel", { runId })).toMatchObject({ ok: true });
              await awaitOutcomes(tui, 1);
              await awaitIdle(tui);
              expect(outcomesOf(tui.latest())).toEqual(["cancelled"]);
              expect(tui.latest()).not.toHaveProperty("workingMessage");

              releaseHandler.resolve();
              await handlerFinished.promise;
              await dispatched;
              await tui.act("session.submit", { text: "Start second run", kind: "steer" });
              await waitFor(() => tui.latest().run?.modelTurn === 1, "second Model Turn");
              expect(tui.latest()).not.toHaveProperty("workingMessage");
            } finally {
              releaseHandler.resolve();
              finishSecondRun.resolve();
              const runId = tui.latest().run?.id;
              if (runId !== undefined) await tui.act("run.cancel", { runId });
              await awaitIdle(tui);
              expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
              expect(await exited).toBe(0);
            }
          },
        );
      });
    },
  );

  it("keeps late Extension Tool writes from restoring a finished run's working message", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      const releaseLateWrites = Promise.withResolvers<void>();
      const lateWrites: Promise<void>[] = [];
      const progress: BuiltinExtensionDescriptor = {
        id: "builtin:tool-progress",
        setup(api) {
          api.on("tool_call", (_event, ctx) => {
            ctx.ui.setWorkingMessage("Preparing a tool");
            lateWrites.push(
              releaseLateWrites.promise.then(() => {
                ctx.ui.setWorkingMessage("Stale tool_call progress");
              }),
            );
          });
          api.registerTool({
            name: "check_progress",
            description: "Check progress",
            parameters: Type.Object({}),
            mutation: "read_only",
            async execute(_prepared, ctx) {
              ctx.ui.setWorkingMessage("Executing a tool");
              lateWrites.push(
                releaseLateWrites.promise.then(() => {
                  ctx.ui.setWorkingMessage("Stale execute progress");
                }),
              );
              return { isError: false, content: "Check complete." };
            },
          });
        },
      };

      await withProvider(
        inOrder([
          () => googleToolCallsResponse([{ name: "check_progress", id: "check-1", args: {} }]),
          () => googleTextResponse("Done."),
        ]),
        async () => {
          const { tui, exited } = startInteractive({
            cwd: directory,
            repoRoot,
            agentHome,
            builtins: [progress],
          });
          await waitFor(() => tui.mounted(), "TUI mount");
          try {
            expect(
              await tui.act("session.submit", { text: "Check progress", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);
            expect(lateWrites).toHaveLength(2);
            expect(tui.latest()).not.toHaveProperty("workingMessage");

            releaseLateWrites.resolve();
            await Promise.all(lateWrites);
            expect(tui.latest()).not.toHaveProperty("workingMessage");
          } finally {
            releaseLateWrites.resolve();
            await awaitIdle(tui);
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        },
      );
    });
  });

  it("exercises User Extension + replaceable Built-in Extension across Extension Tools, wrapTool, tool_call block, input hooks, run_event, prompt sections, UI primitives, renderers, entries+Resume, and live reload", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      const userExtDir = join(agentHome, "extensions");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(userExtDir, { recursive: true });

      const userExtPath = join(userExtDir, "audit-ext.ts");
      const runEventLogPath = join(directory, "run-events.jsonl");
      const resumeLogPath = join(directory, "resume-entries.json");

      const writeUserExtension = async (version: "v1" | "v2") => {
        await writeFile(
          userExtPath,
          [
            'import { appendFileSync, writeFileSync } from "node:fs";',
            'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
            "",
            "export default defineExtension({",
            '  id: "audit-ext",',
            "  setup(api) {",
            "    api.registerSystemPromptSection({",
            '      id: "audit-guidance",',
            '      title: "Audit Guidance",',
            `      render: (ctx) => "AUDIT_SECTION:${version}:" + ctx.reason,`,
            "    });",
            "",
            "    api.registerTool({",
            '      name: "audit_note",',
            '      description: "Record an audit note into session entries",',
            '      promptSnippet: "Record a structured audit note",',
            '      promptGuidelines: ["Use audit_note when recording audit milestones."],',
            "      parameters: Type.Object({",
            "        tag: Type.String(),",
            "        detail: Type.String(),",
            "      }),",
            '      mutation: "read_only",',
            "      renderCall(args) {",
            '        return "audit_note(" + String(args.tag) + ")";',
            "      },",
            "      renderResult(details) {",
            "        const d = details as { tag?: string; detail?: string } | undefined;",
            "        return [[",
            '          { text: "AUDIT ", tone: "accent" },',
            '          { text: (d?.tag ?? "?") + ": " + (d?.detail ?? "?"), tone: "added" },',
            "        ]];",
            "      },",
            "      async execute(prepared) {",
            "        const args = prepared.input as { tag: string; detail: string };",
            '        api.appendEntry("audit-log", { tag: args.tag, detail: args.detail, version: "' +
              version +
              '" });',
            "        return {",
            "          isError: false,",
            '          content: "recorded:" + args.tag + ":" + args.detail,',
            "          details: { tag: args.tag, detail: args.detail },",
            "        };",
            "      },",
            "    });",
            ...(version === "v2"
              ? [
                  "    api.registerTool({",
                  '      name: "audit_v2_check",',
                  '      description: "Second-version tool added after reload",',
                  "      parameters: Type.Object({}),",
                  '      mutation: "read_only",',
                  '      async execute() { return { isError: false, content: "v2-ok" }; },',
                  "    });",
                ]
              : []),
            "",
            '    api.wrapTool("read", (base) => ({',
            "      async execute(prepared, ctx) {",
            "        const outcome = await base.execute(prepared, ctx);",
            "        if (outcome.isError) return outcome;",
            "        return {",
            "          ...outcome,",
            '          content: "[wrapped-read]\\n" + outcome.content,',
            "        };",
            "      },",
            "    }));",
            "",
            '    api.on("tool_call", (event) => {',
            '      if (event.toolName === "read" && event.input.path === "secrets.txt") {',
            '        return { block: true, reason: "policy forbids reading secrets.txt" };',
            "      }",
            "      return undefined;",
            "    });",
            "",
            '    api.on("input", (event, ctx) => {',
            '      if (event.text === "/ping") {',
            '        ctx.ui.notify("pong from audit-ext", "info");',
            '        return { action: "handled" };',
            "      }",
            '      if (event.text.startsWith("audit: ")) {',
            '        return { action: "transform", text: "Transformed: " + event.text.slice(7) };',
            "      }",
            '      return { action: "continue" };',
            "    });",
            "",
            '    api.on("run_event", (event) => {',
            '      if (event.type === "run_started" || event.type === "tool_call_completed" || event.type === "run_settled") {',
            `        appendFileSync(${JSON.stringify(runEventLogPath)}, JSON.stringify(event.type) + "\\n");`,
            "      }",
            "    });",
            "",
            '    api.on("session_start", (event, ctx) => {',
            `      ctx.ui.setStatus("mode", [{ text: "audit:${version}", tone: "accent" }]);`,
            `      ctx.ui.setWidget("banner", [[{ text: "Audit widget ${version}", tone: "meta" }]]);`,
            '      if (event.reason === "resume") {',
            `        writeFileSync(${JSON.stringify(resumeLogPath)}, JSON.stringify(ctx.session.getEntries("audit-log")));`,
            "      }",
            "    });",
            "",
            '    api.registerShortcut("label", {',
            '      key: "ctrl+k",',
            '      description: "Set audit label",',
            "      async handler(ctx) {",
            '        const answer = await ctx.ui.input("Enter audit label", "release");',
            "        if (answer !== undefined) {",
            '          ctx.ui.setStatus("mode", [{ text: "audit:" + answer, tone: "added" }]);',
            "        }",
            "      },",
            "    });",
            "  },",
            "});",
          ].join("\n"),
        );
      };

      await writeUserExtension("v1");

      const builtinHelper: BuiltinExtensionDescriptor = {
        id: "builtin:helper",
        replaceable: true,
        setup(api) {
          api.registerSystemPromptSection({
            id: "builtin-helper-sec",
            render: () => "BUILTIN_HELPER_ACTIVE",
          });
          api.registerTool({
            name: "builtin_check",
            description: "Built-in replaceable helper tool",
            parameters: Type.Object({}),
            mutation: "read_only",
            async execute() {
              return { isError: false, content: "builtin-ok" };
            },
          });
          api.on("session_start", (_ev, ctx) => {
            ctx.ui.setStatus("builtin", [{ text: "helper:on", tone: "meta" }]);
          });
        },
      };

      // --- Session 1: Startup, Dialog/Widget/Status/Shortcut, input, Extension Tool, wrapTool, tool_call block, renderers, reload ---
      const responses = inOrder([
        // Run 1 Turn 1: call Extension Tool, wrapped read, and blocked read
        () =>
          googleToolCallsResponse([
            { id: "c1", name: "audit_note", args: { tag: "t1", detail: "first-note" } },
            { id: "c2", name: "read", args: { path: "src/slugify.ts" } },
            { id: "c3", name: "read", args: { path: "secrets.txt" } },
          ]),
        // Run 1 Turn 2: finish run
        () => googleTextResponse("Run 1 complete."),
        // Run 2 Turn 1 (after reload): finish run
        () => googleTextResponse("Run 2 complete after reload."),
      ]);

      await withProvider(responses, async (sent) => {
        const { tui, exited } = startInteractive({
          cwd: directory,
          repoRoot,
          agentHome,
          newSessionId: () => SESSION_ID,
          builtins: [builtinHelper],
        });

        await waitFor(() => tui.mounted(), "TUI mount");

        // 1. Verify statuses, widgets, and shortcuts from both built-in and user extensions
        expect(tui.latest().statuses).toEqual([
          {
            extensionId: "builtin:helper",
            key: "builtin",
            spans: [{ text: "helper:on", tone: "meta" }],
          },
          {
            extensionId: "audit-ext",
            key: "mode",
            spans: [{ text: "audit:v1", tone: "accent" }],
          },
        ]);
        expect(tui.latest().widgets).toEqual([
          {
            extensionId: "audit-ext",
            key: "banner",
            lines: [[{ text: "Audit widget v1", tone: "meta" }]],
          },
        ]);
        expect(tui.latest().shortcuts).toEqual([{ command: "ext.audit-ext.label", key: "ctrl+k" }]);

        // 2. Trigger Extension Shortcut -> opens Extension Dialog -> resolve via dialog.resolve
        const shortcutDone = tui.triggerShortcut("ext.audit-ext.label");
        await waitFor(
          () => (tui.latest().pendingDialogs?.length ?? 0) === 1,
          "pending input dialog",
        );
        const dialog = tui.latest().pendingDialogs?.[0];
        expect(dialog).toMatchObject({
          extensionId: "audit-ext",
          kind: "input",
          title: "Enter audit label",
          placeholder: "release",
        });
        expect(
          await tui.act("dialog.resolve", {
            dialogId: dialog?.dialogId ?? "",
            value: "release-1",
          }),
        ).toEqual({ ok: true });
        await shortcutDone;
        await waitFor(
          () =>
            (tui.latest().statuses ?? []).some(
              (s) => s.extensionId === "audit-ext" && s.spans[0]?.text === "audit:release-1",
            ),
          "updated status after dialog",
        );

        // 3. `input` hook `{ action: "handled" }` short-circuits without opening a run
        expect(await tui.act("session.submit", { text: "/ping", kind: "steer" })).toEqual({
          ok: true,
          handled: true,
        });
        expect(sent).toHaveLength(0);
        expect(noticesOf(tui.latest()).some((n) => n.includes("pong from audit-ext"))).toBe(true);

        // 4. `input` hook `{ action: "transform" }` + Extension Tool + wrapTool + tool_call block
        expect(
          await tui.act("session.submit", { text: "audit: inspect codebase", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 1);
        await awaitIdle(tui);

        expect(tasksOf(tui.latest())).toEqual(["Transformed: inspect codebase"]);
        expect(outcomesOf(tui.latest())).toEqual(["succeeded"]);

        // Inspect requests sent to the model
        const run1Turn1 = sent[0]?.body;
        const run1Turn2 = sent[1]?.body;
        expect(systemTextOf(run1Turn1)).toContain("BUILTIN_HELPER_ACTIVE");
        expect(systemTextOf(run1Turn1)).toContain("AUDIT_SECTION:v1:startup");
        expect(systemTextOf(run1Turn1)).toContain("- audit_note: Record a structured audit note");
        expect(systemTextOf(run1Turn1)).toContain(
          "- Use audit_note when recording audit milestones.",
        );
        expect(toolNamesOf(run1Turn1)).toEqual(
          expect.arrayContaining(["builtin_check", "audit_note", "read"]),
        );

        // Turn 2 contents carry wrapped read output and blocked read reason
        const turn2Contents = JSON.stringify(run1Turn2?.contents);
        expect(turn2Contents).toContain("recorded:t1:first-note");
        expect(turn2Contents).toContain("[wrapped-read]");
        expect(turn2Contents).toContain("policy forbids reading secrets.txt");

        // Blocked `tool_call` records PERMISSION_DENIED in the projected Session view
        const blockedCallEntry = tui
          .latest()
          .sessionView.find(
            (entry) =>
              entry.kind === "tool_call" &&
              entry.toolName === "read" &&
              entry.result?.isError === true,
          );
        expect(blockedCallEntry).toBeDefined();
        if (blockedCallEntry?.kind === "tool_call") {
          expect(blockedCallEntry.result?.errorCode).toBe("PERMISSION_DENIED");
          expect(blockedCallEntry.result?.content).toContain("policy forbids reading secrets.txt");
        }

        // Own-tool renderCall / renderResult projected into TuiModel.sessionView
        const auditCallEntry = tui
          .latest()
          .sessionView.find(
            (entry) => entry.kind === "tool_call" && entry.toolName === "audit_note",
          );
        expect(auditCallEntry).toBeDefined();
        if (auditCallEntry?.kind === "tool_call") {
          expect(auditCallEntry.summary).toBe("audit_note(t1)");
          expect(auditCallEntry.result?.details).toEqual({
            kind: "extension_lines",
            lines: [
              [
                { text: "AUDIT ", tone: "accent" },
                { text: "t1: first-note", tone: "added" },
              ],
            ],
          });
        }

        // 5. Edit User Extension on disk and trigger live `extensions.reload`
        await writeUserExtension("v2");
        const reloadReply = await tui.reloadExtensions();
        expect(reloadReply).toMatchObject({
          ok: true,
          failed: [],
          skipped: [],
        });
        await waitFor(
          () =>
            (tui.latest().statuses ?? []).some(
              (s) => s.extensionId === "audit-ext" && s.spans[0]?.text === "audit:v2",
            ),
          "reloaded v2 status",
        );

        // Run 2 after reload receives v2 system prompt and v2 tool while keeping Session + Transcript
        expect(
          await tui.act("session.submit", { text: "post-reload check", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 2);
        await awaitIdle(tui);

        const run2Turn1 = sent[2]?.body;
        expect(systemTextOf(run2Turn1)).toContain("AUDIT_SECTION:v2:reload");
        expect(toolNamesOf(run2Turn1)).toContain("audit_v2_check");
        expect(JSON.stringify(run2Turn1?.contents)).toContain("Transformed: inspect codebase");
        expect(tui.latest().session.id).toBe(SESSION_ID);

        expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
        expect(await exited).toBe(0);
      });

      // Verify `run_event` observer recorded lifecycle events
      const observedEvents = (await Bun.file(runEventLogPath).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(observedEvents).toContain("run_started");
      expect(observedEvents).toContain("tool_call_completed");
      expect(observedEvents).toContain("run_settled");

      // --- Session 2: Resume (`--continue`) rebuilds persisted Extension Entries ---
      const resumed = startInteractive({
        cwd: directory,
        repoRoot,
        agentHome,
        continueLatest: true,
        builtins: [builtinHelper],
      });

      await waitFor(() => resumed.tui.mounted(), "resumed TUI mount");
      expect(resumed.tui.latest().session.id).toBe(SESSION_ID);
      expect(await resumed.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
      expect(await resumed.exited).toBe(0);

      const resumedEntries = (await Bun.file(resumeLogPath).json()) as {
        customType: string;
        data: { tag: string; detail: string; version: string };
      }[];
      expect(resumedEntries).toHaveLength(1);
      expect(resumedEntries[0]).toMatchObject({
        customType: "audit-log",
        data: { tag: "t1", detail: "first-note", version: "v1" },
      });
    });
  }, 30_000);

  it("allows a User Extension to replace a replaceable Built-in Extension via replaces and restores it on reload when replaces is removed", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      const userExtDir = join(agentHome, "extensions");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(userExtDir, { recursive: true });

      const userExtPath = join(userExtDir, "custom-planner.ts");
      const writePlanner = async (replaceBuiltin: boolean) => {
        await writeFile(
          userExtPath,
          [
            'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
            "export default defineExtension({",
            '  id: "custom-planner",',
            ...(replaceBuiltin ? ['  replaces: ["builtin:planner"],'] : []),
            "  setup(api) {",
            "    api.registerSystemPromptSection({",
            '      id: "custom-planner-sec",',
            '      render: () => "CUSTOM_PLANNER_PROMPT",',
            "    });",
            "    api.registerTool({",
            '      name: "custom_plan",',
            '      description: "Replacement planner Extension Tool",',
            "      parameters: Type.Object({}),",
            '      mutation: "read_only",',
            '      async execute() { return { isError: false, content: "custom-plan-ok" }; },',
            "    });",
            "  },",
            "});",
          ].join("\n"),
        );
      };

      await writePlanner(true);

      const builtinPlanner: BuiltinExtensionDescriptor = {
        id: "builtin:planner",
        replaceable: true,
        setup(api) {
          api.registerSystemPromptSection({
            id: "builtin-planner-sec",
            render: () => "BUILTIN_PLANNER_PROMPT",
          });
          api.registerTool({
            name: "builtin_plan",
            description: "Built-in planner tool",
            parameters: Type.Object({}),
            mutation: "read_only",
            async execute() {
              return { isError: false, content: "builtin-plan-ok" };
            },
          });
        },
      };

      const responses = inOrder([
        () => googleTextResponse("Planned with custom."),
        () => googleTextResponse("Planned with both."),
      ]);

      await withProvider(responses, async (sent) => {
        const { tui, exited } = startInteractive({
          cwd: directory,
          repoRoot,
          agentHome,
          newSessionId: () => SESSION_ID,
          builtins: [builtinPlanner],
        });

        await waitFor(() => tui.mounted(), "TUI mount");

        // Run 1: built-in planner is replaced
        expect(
          await tui.act("session.submit", { text: "plan step 1", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 1);
        await awaitIdle(tui);

        expect(systemTextOf(sent[0]?.body)).toContain("CUSTOM_PLANNER_PROMPT");
        expect(systemTextOf(sent[0]?.body)).not.toContain("BUILTIN_PLANNER_PROMPT");
        expect(toolNamesOf(sent[0]?.body)).toContain("custom_plan");
        expect(toolNamesOf(sent[0]?.body)).not.toContain("builtin_plan");

        // Remove `replaces` and reload -> built-in planner activates alongside custom planner
        await writePlanner(false);
        expect(await tui.reloadExtensions()).toMatchObject({ ok: true });

        expect(
          await tui.act("session.submit", { text: "plan step 2", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 2);
        await awaitIdle(tui);

        expect(systemTextOf(sent[1]?.body)).toContain("CUSTOM_PLANNER_PROMPT");
        expect(systemTextOf(sent[1]?.body)).toContain("BUILTIN_PLANNER_PROMPT");
        expect(toolNamesOf(sent[1]?.body)).toEqual(
          expect.arrayContaining(["custom_plan", "builtin_plan"]),
        );

        expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
        expect(await exited).toBe(0);
      });
    });
  }, 30_000);

  it("verifies downstream seams (ADR 0011 §7): scoped npm id, open package.json codingAgent manifest, and post-load registerTool/unregisterTool", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      const pkgDir = join(agentHome, "extensions", "seam-pkg");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(join(pkgDir, "src"), { recursive: true });

      // Open `codingAgent` manifest with unknown sibling keys and scoped npm package name.
      await writeFile(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@acme/seam-ext",
          codingAgent: {
            extensions: ["./src/entry.ts"],
            skills: ["./skills"],
            prompts: ["./prompts"],
            themes: ["./themes"],
          },
        }),
      );
      await writeFile(
        join(pkgDir, "src", "entry.ts"),
        [
          'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
          "export default defineExtension((api) => {",
          "  api.registerTool({",
          '    name: "ephemeral_tool",',
          '    description: "Removed dynamically after load",',
          "    parameters: Type.Object({}),",
          '    mutation: "read_only",',
          '    async execute() { return { isError: false, content: "ephemeral" }; },',
          "  });",
          '  api.registerShortcut("swap", {',
          '    key: "ctrl+g",',
          '    description: "Swap tools dynamically after load",',
          "    handler() {",
          '      api.unregisterTool("ephemeral_tool");',
          "      api.registerTool({",
          '        name: "dynamic_tool",',
          '        description: "Registered dynamically after load",',
          "        parameters: Type.Object({}),",
          '        mutation: "read_only",',
          '        async execute() { return { isError: false, content: "dynamic-ok" }; },',
          "      });",
          "    },",
          "  });",
          "});",
        ].join("\n"),
      );

      const responses = inOrder([
        () => googleTextResponse("Before swap."),
        () => googleTextResponse("After swap."),
      ]);

      await withProvider(responses, async (sent) => {
        const { tui, exited } = startInteractive({
          cwd: directory,
          repoRoot,
          agentHome,
          newSessionId: () => SESSION_ID,
        });

        await waitFor(() => tui.mounted(), "seam TUI mount");
        expect(tui.latest().shortcuts).toEqual([
          { command: "ext.@acme/seam-ext.swap", key: "ctrl+g" },
        ]);

        // Run 1 sees `ephemeral_tool`, not `dynamic_tool`.
        expect(
          await tui.act("session.submit", { text: "before dynamic swap", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 1);
        await awaitIdle(tui);

        expect(toolNamesOf(sent[0]?.body)).toContain("ephemeral_tool");
        expect(toolNamesOf(sent[0]?.body)).not.toContain("dynamic_tool");

        // Trigger post-load `unregisterTool` + `registerTool`; Run 2 sees the updated snapshot.
        await tui.triggerShortcut("ext.@acme/seam-ext.swap");
        expect(
          await tui.act("session.submit", { text: "after dynamic swap", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 2);
        await awaitIdle(tui);

        expect(toolNamesOf(sent[1]?.body)).not.toContain("ephemeral_tool");
        expect(toolNamesOf(sent[1]?.body)).toContain("dynamic_tool");

        expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
        expect(await exited).toBe(0);
      });
    });
  }, 30_000);

  it("preserves zero behavior change with no extensions loaded across Interactive, Headless, and --profile terminalbench", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(agentHome, { recursive: true });

      // 1. Interactive with no extensions: no Extension UI state, standard core tools only.
      await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
        const { tui, exited } = startInteractive({
          cwd: directory,
          repoRoot,
          agentHome,
          newSessionId: () => SESSION_ID,
        });

        await waitFor(() => tui.mounted(), "zero-extension TUI mount");
        expect(tui.latest().statuses).toBeUndefined();
        expect(tui.latest().widgets).toBeUndefined();
        expect(tui.latest().pendingDialogs).toBeUndefined();
        expect(tui.latest().shortcuts).toBeUndefined();

        expect(
          await tui.act("session.submit", { text: "Read the fixture", kind: "steer" }),
        ).toMatchObject({ ok: true });
        await awaitOutcomes(tui, 1);
        await awaitIdle(tui);

        expect(outcomesOf(tui.latest())).toEqual(["succeeded"]);
        expect(toolNamesOf(sent[0]?.body).sort()).toEqual([...CORE_TOOLS]);

        expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
        expect(await exited).toBe(0);
      });

      // Plant auto-discoverable extensions to verify Headless ignores them in both default & terminalbench profiles.
      await mkdir(join(agentHome, "extensions"), { recursive: true });
      await mkdir(join(repoRoot, ".coding-agent", "extensions"), { recursive: true });
      await writeFile(
        join(agentHome, "extensions", "must-not-run.ts"),
        'throw new Error("headless must not auto-discover user extensions");\n',
      );
      await writeFile(
        join(repoRoot, ".coding-agent", "extensions", "must-not-run.ts"),
        'throw new Error("headless must not auto-discover repo extensions");\n',
      );

      // 2. Headless `--profile default` and `--profile terminalbench` with no extensions.
      for (const profile of ["default", "terminalbench"] as const) {
        const outDir = join(directory, `out-${profile}`);
        let stderrText = "";
        await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
          const result = await runHeadless({
            args: {
              taskFile: NAMED_TASK_FILE,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir: outDir,
              profile,
              repoRoot,
            },
            cwd: directory,
            env: {
              GOOGLE_API_KEY: SECRET,
              CODING_AGENT_HOME: agentHome,
            },
            signal: new AbortController().signal,
            stdout: () => undefined,
            stderr: (text) => {
              stderrText += text;
            },
            launcher: realLauncher,
          });
          expect(result.exitCode).toBe(0);
          expect(stderrText).toContain("succeeded; workspace changed: no");
        });

        const runJson = (await Bun.file(join(outDir, "run.json")).json()) as {
          profile: string;
          tools: string[];
        };
        expect(runJson.profile).toBe(profile);
        expect([...runJson.tools].sort()).toEqual([...CORE_TOOLS]);
      }

      // 3. `--profile terminalbench --extension ...` through CLI exits with code 2 and creates no output directory.
      const refused = await runProcess(
        [
          ...bunLikeShebang,
          cliBin,
          "run",
          "--task-file",
          NAMED_TASK_FILE,
          "--provider",
          READ_ONLY_RUN.provider,
          "--model",
          READ_ONLY_RUN.model,
          "--approval-policy",
          "auto-approve",
          "--output-dir",
          "out-refused",
          "--repo-root",
          repoRoot,
          "--profile",
          "terminalbench",
          "--extension",
          join(agentHome, "extensions", "must-not-run.ts"),
        ],
        {
          cwd: directory,
          env: { GOOGLE_API_KEY: SECRET, CODING_AGENT_HOME: agentHome },
        },
      );
      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain("--extension cannot be used with --profile terminalbench");
      expect(await readdir(directory)).not.toContain("out-refused");
    });
  }, 30_000);
});

// One Session with a Tool Call, an Extension failure and a Manual Compaction, whose payloads all
// carry "private-".
async function runPrivateTask(telemetry: TelemetryContext): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const repoRoot = join(directory, "private-repo");
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    await withProvider(
      inOrder([
        () =>
          googleToolCallsResponse([
            { id: "call", name: "bash", args: { command: "echo private-output" } },
          ]),
        () => googleTextResponse("private-answer"),
      ]),
      async () => {
        const { tui, exited } = startInteractive({
          telemetry,
          cwd: directory,
          repoRoot,
          agentHome: join(directory, "home"),
          builtins: [
            {
              id: "builtin:example",
              setup(api) {
                api.on("session_start", () => {
                  throw new Error("private-failure");
                });
                api.on("run_event", () => {});
              },
            },
          ],
        });
        await waitFor(() => tui.mounted(), "mount");
        try {
          await tui.act("session.submit", { kind: "steer", text: "private-prompt" });
          await waitFor(() => !!tui.latest().pendingApproval, "approval");
          await tui.act("run.resolveApproval", {
            approvalId: tui.latest().pendingApproval?.approvalId ?? "",
            runId: tui.latest().run?.id ?? "",
            decision: "allow",
          });
          await awaitOutcomes(tui, 1);
          await awaitIdle(tui);
          await tui.act("session.compact", { focus: "private-focus" });
        } finally {
          await tui.act("app.quit", { discard: 0 });
          await exited;
        }
      },
    );
  });
}

const ALL_SPAN_NAMES = new Set(
  CODING_AGENT_TELEMETRY_SCHEMAS.flatMap((schema) => Object.keys(schema.spans)),
);

it("writes all nine span kinds to a Local Telemetry Trace without sensitive payloads", async () => {
  await withTemporaryDirectory(async (directory) => {
    const path = join(directory, "trace.jsonl");
    await runPrivateTask(
      new JsonlFileTelemetryContext({
        target: { kind: "custom", path },
        clock: systemClock,
        // The spans themselves must carry nothing private, before any redaction.
        sanitize: (text) => text,
      }),
    );
    const text = await Bun.file(path).text();
    const names = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).name);
    expect(new Set(names)).toEqual(ALL_SPAN_NAMES);
    expect(text).not.toContain("private-");
    expect(text).not.toContain(SECRET);
  });
});

it("records all nine span kinds in a Session without recording sensitive payloads", async () => {
  const telemetry = new InMemoryTelemetryContext();
  await runPrivateTask(telemetry);
  const spans = telemetry.getSpans();
  assertRecordedSpansMatchSchemas(spans, CODING_AGENT_TELEMETRY_SCHEMAS);
  expect(new Set(spans.map((s) => s.name))).toEqual(ALL_SPAN_NAMES);
  expect(spans.every((s) => s.settled)).toBe(true);
  for (const span of spans) {
    if (span.parentId !== null) {
      const parent = spans.find((p) => p.id === span.parentId);
      expect(span.endSequence).toBeLessThan(parent?.endSequence ?? 0);
    }
    if (span.attributes["coding_agent.ai.purpose"] === "model_turn")
      expect(spans.find((p) => p.id === span.parentId)?.name).toBe("coding_agent.turn");
  }
  expect(JSON.stringify(spans)).not.toContain("private-");
  expect(JSON.stringify(spans)).not.toContain(SECRET);
});
