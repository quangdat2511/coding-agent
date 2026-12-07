import { describe, expect, it } from "bun:test";
import { cp, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import { canonicalPathKey, isPathWithin } from "../src/extensions/path-key.ts";
import { Type } from "../src/extensions/public.ts";
import { runHeadless } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import { parseInteractiveArgs } from "../src/interactive-args.ts";
import { parseRunArgs } from "../src/run-args.ts";
import type { SessionController } from "../src/session-controller.ts";
import { type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { onWindows } from "./support/platform.ts";
import { runProcess, withTemporaryDirectory } from "./support/process.ts";
import {
  inOrder,
  replayInOrder,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";

const packageRoot = join(import.meta.dir, "..");
const cliBin = join(packageRoot, "src", "cli.ts");
const runtimeModulePath = join(packageRoot, "src", "extensions", "runtime.ts");
const publicModulePath = join(packageRoot, "src", "extensions", "public.ts");
const childLauncherPath = join(packageRoot, "src", "child-launcher.ts");
const toolsIndexPath = join(packageRoot, "..", "tools", "src", "index.ts");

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

function reloadExtensions(tui: FakeTui) {
  return (tui.handlers().onAction as unknown as SessionController["act"])("extensions.reload", {});
}

async function compileExecutable(entry: string, outfile: string): Promise<string> {
  const build = await runProcess([
    process.execPath,
    "build",
    entry,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--compile-autoload-package-json",
    "--outfile",
    outfile,
  ]);
  if (build.exitCode !== 0) {
    throw new Error(`bun build --compile failed (exit ${build.exitCode}):\n${build.stderr}`);
  }
  return outfile;
}

describe("Extensions API source-mode end-to-end integration", () => {
  it("exercises User Extension + replaceable Built-in Extension across tools, wrapTool, tool_call block, input hooks, run_event, prompt sections, UI primitives, renderers, entries+Resume, and live reload", async () => {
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

      // --- Session 1: Startup, Dialog/Widget/Status/Shortcut, input, tools, wrapTool, tool_call block, renderers, reload ---
      const responses = inOrder([
        // Run 1 Turn 1: call custom Extension Tool, wrapped read, and blocked read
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
        const tui = fakeTui();
        const abort = new AbortController();
        const exited = runInteractive({
          args: {
            model: { provider: "google", id: READ_ONLY_RUN.model },
            repoRoot,
            approvalPolicy: "ask",
          },
          cwd: directory,
          env: {
            GOOGLE_API_KEY: SECRET,
            CODING_AGENT_HOME: agentHome,
            CODING_AGENT_OFFLINE: "1",
          },
          stdout: () => undefined,
          stderr: () => undefined,
          signal: abort.signal,
          isTerminal: true,
          launcher: realLauncher,
          render: tui.render,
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

        // 4. `input` hook `{ action: "transform" }` + custom tool + wrapTool + tool_call block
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
        const reloadReply = await reloadExtensions(tui);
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
      const resumeTui = fakeTui();
      const resumeExited = runInteractive({
        args: {
          continueLatest: true,
          repoRoot,
          approvalPolicy: "ask",
        },
        cwd: directory,
        env: {
          GOOGLE_API_KEY: SECRET,
          CODING_AGENT_HOME: agentHome,
          CODING_AGENT_OFFLINE: "1",
        },
        stdout: () => undefined,
        stderr: () => undefined,
        signal: new AbortController().signal,
        isTerminal: true,
        launcher: realLauncher,
        render: resumeTui.render,
        builtins: [builtinHelper],
      });

      await waitFor(() => resumeTui.mounted(), "resumed TUI mount");
      expect(resumeTui.latest().session.id).toBe(SESSION_ID);
      expect(await resumeTui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
      expect(await resumeExited).toBe(0);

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
            '      description: "Custom planner tool",',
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
        const tui = fakeTui();
        const exited = runInteractive({
          args: {
            model: { provider: "google", id: READ_ONLY_RUN.model },
            repoRoot,
            approvalPolicy: "ask",
          },
          cwd: directory,
          env: {
            GOOGLE_API_KEY: SECRET,
            CODING_AGENT_HOME: agentHome,
            CODING_AGENT_OFFLINE: "1",
          },
          stdout: () => undefined,
          stderr: () => undefined,
          signal: new AbortController().signal,
          isTerminal: true,
          launcher: realLauncher,
          render: tui.render,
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
        expect(await reloadExtensions(tui)).toMatchObject({ ok: true });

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

  it("preserves zero behavior change with no extensions loaded across Interactive, Headless, and --profile terminalbench", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(agentHome, { recursive: true });

      // 1. Interactive with no extensions: no Extension UI state, standard core tools only.
      await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
        const tui = fakeTui();
        const exited = runInteractive({
          args: {
            model: { provider: "google", id: READ_ONLY_RUN.model },
            repoRoot,
            approvalPolicy: "ask",
          },
          cwd: directory,
          env: {
            GOOGLE_API_KEY: SECRET,
            CODING_AGENT_HOME: agentHome,
            CODING_AGENT_OFFLINE: "1",
          },
          stdout: () => undefined,
          stderr: () => undefined,
          signal: new AbortController().signal,
          isTerminal: true,
          launcher: realLauncher,
          render: tui.render,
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

      // 3. `--profile terminalbench --extension ...` exits with code 2 and creates no output directory.
      const refusedOut = join(directory, "out-refused");
      let refusedStderr = "";
      const refused = await runHeadless({
        args: {
          taskFile: NAMED_TASK_FILE,
          provider: READ_ONLY_RUN.provider,
          model: READ_ONLY_RUN.model,
          approvalPolicy: "auto-approve",
          outputDir: refusedOut,
          profile: "terminalbench",
          repoRoot,
          extensions: [join(agentHome, "extensions", "must-not-run.ts")],
        },
        cwd: directory,
        env: { GOOGLE_API_KEY: SECRET, CODING_AGENT_HOME: agentHome },
        signal: new AbortController().signal,
        stdout: () => undefined,
        stderr: (text) => {
          refusedStderr += text;
        },
        launcher: realLauncher,
      });
      expect(refused.exitCode).toBe(2);
      expect(refusedStderr).toContain("--extension cannot be used with --profile terminalbench");
      expect(await readdir(directory)).not.toContain("out-refused");
    });
  }, 30_000);
});

describe("Extensions API compiled-binary verification (CDA-220)", () => {
  it("loads an external .ts extension importing SDK + local node_modules exports and reloads on-disk edits cleanly in a compiled binary", async () => {
    await withTemporaryDirectory(async (directory) => {
      const harnessEntry = join(directory, "compiled-runtime-harness.ts");
      await writeFile(
        harnessEntry,
        [
          'import { writeFileSync } from "node:fs";',
          `import { createConfiguredChildLauncher } from ${JSON.stringify(childLauncherPath)};`,
          `import { createStartupExtensionRuntime } from ${JSON.stringify(runtimeModulePath)};`,
          `import { defineExtension, Type } from ${JSON.stringify(publicModulePath)};`,
          `import { createDefaultTools, createToolAcquirer, createWorkspaceResolver } from ${JSON.stringify(toolsIndexPath)};`,
          "",
          "const [repoRoot, extDir, extFile, helperFile, homeDir] = process.argv.slice(2);",
          "if (!repoRoot || !extDir || !extFile || !helperFile || !homeDir) {",
          '  throw new Error("missing arguments");',
          "}",
          "const workspace = await createWorkspaceResolver(repoRoot);",
          "if (!workspace.ok) throw new Error(workspace.message);",
          "const configured = createConfiguredChildLauncher();",
          "if (!configured.ok) throw new Error(configured.message);",
          "const baseTools = createDefaultTools(",
          "  configured.launcher,",
          "  createToolAcquirer({ launcher: configured.launcher, env: {} }),",
          ");",
          "",
          "const runtime = await createStartupExtensionRuntime({",
          '  mode: "interactive",',
          '  sessionId: "compiled-session-1",',
          "  codingAgentHome: homeDir,",
          "  repoRoot: workspace.workspace.repoRoot,",
          "  cwd: repoRoot,",
          "  noExtensions: true,",
          "  cliExtensions: [extDir],",
          "  redact: (text) => text,",
          "  cancelRun: async () => false,",
          "});",
          "if (runtime.fatalError) throw new Error(runtime.fatalError);",
          "const prepared = await runtime.binding!.prepare({ workspace: workspace.workspace, baseTools });",
          "if (!prepared.ok) throw new Error(prepared.message);",
          "await runtime.dispatchSessionStart('startup');",
          "",
          "const beforeSections = await prepared.active.renderSystemPromptSections('startup');",
          "const beforeSnap = prepared.active.snapshot();",
          "const beforeTool = beforeSnap.registry.get('compiled_tool');",
          "const beforeExec = beforeTool",
          "  ? await beforeTool.execute(",
          "      { toolName: 'compiled_tool', args: {}, mutation: 'read_only' },",
          "      { workspace: workspace.workspace, signal: new AbortController().signal },",
          "    )",
          "  : undefined;",
          "",
          "// Edit both the extension entry and its relative helper on disk, then reload inside the compiled binary.",
          "writeFileSync(helperFile, 'export const helperVersion = \"helper-v2\";\\n');",
          "writeFileSync(",
          "  extFile,",
          "  [",
          "    'import { defineExtension, Type } from \"@coding-agent/coding-agent/extensions\";',",
          "    'import { exportedTag } from \"ext-local-pkg\";',",
          "    'import { helperVersion } from \"./helper.ts\";',",
          "    'export default defineExtension({',",
          "    '  id: \"compiled-ext\",',",
          "    '  setup(api) {',",
          '    \'    api.registerSystemPromptSection({ id: "compiled-sec", render: (c) => "v2:" + exportedTag + ":" + helperVersion + ":" + c.reason });\',',
          "    '    api.registerTool({',",
          "    '      name: \"compiled_tool\",',",
          "    '      description: \"Compiled tool v2\",',",
          "    '      parameters: Type.Object({}),',",
          "    '      mutation: \"read_only\",',",
          '    \'      async execute() { return { isError: false, content: "v2:" + exportedTag + ":" + helperVersion }; },\',',
          "    '    });',",
          "    '    api.registerTool({',",
          "    '      name: \"compiled_tool_v2\",',",
          "    '      description: \"Added on reload\",',",
          "    '      parameters: Type.Object({}),',",
          "    '      mutation: \"read_only\",',",
          "    '      async execute() { return { isError: false, content: \"added-v2\" }; },',",
          "    '    });',",
          "    '  },',",
          "    '});',",
          "  ].join('\\n'),",
          ");",
          "",
          "const reloaded = await runtime.reload('compiled-session-1');",
          "const afterSections = await prepared.active.renderSystemPromptSections('reload');",
          "const afterSnap = prepared.active.snapshot();",
          "const afterTool = afterSnap.registry.get('compiled_tool');",
          "const afterExec = afterTool",
          "  ? await afterTool.execute(",
          "      { toolName: 'compiled_tool', args: {}, mutation: 'read_only' },",
          "      { workspace: workspace.workspace, signal: new AbortController().signal },",
          "    )",
          "  : undefined;",
          "",
          "await runtime.shutdown('quit');",
          "console.log(JSON.stringify({",
          "  sdkExportsPresent: typeof defineExtension === 'function' && typeof Type.Object === 'function',",
          "  beforeSection: beforeSections[0]?.content,",
          "  beforeContent: beforeExec?.content,",
          "  beforeHasV2Tool: beforeSnap.registry.get('compiled_tool_v2') !== undefined,",
          "  reloadedIds: reloaded.loaded.map((entry) => entry.id),",
          "  reloadedFailed: reloaded.failed,",
          "  afterSection: afterSections[0]?.content,",
          "  afterContent: afterExec?.content,",
          "  afterHasV2Tool: afterSnap.registry.get('compiled_tool_v2') !== undefined,",
          "}));",
        ].join("\n"),
      );

      const outfile = await compileExecutable(
        harnessEntry,
        join(directory, onWindows ? "compiled-runtime.exe" : "compiled-runtime"),
      );

      // Place external .ts extension + local node_modules (with package.json `exports`) outside the repo.
      const repoRoot = join(directory, "repo");
      const homeDir = join(directory, "home");
      const extDir = join(directory, "ext-pkg");
      const localPkgDir = join(extDir, "node_modules", "ext-local-pkg");
      await mkdir(repoRoot, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(localPkgDir, "dist"), { recursive: true });

      await writeFile(
        join(localPkgDir, "package.json"),
        JSON.stringify({
          name: "ext-local-pkg",
          type: "module",
          exports: { ".": "./dist/entry.js" },
        }),
      );
      await writeFile(
        join(localPkgDir, "dist", "entry.js"),
        'export const exportedTag = "pkg-exports-ok";\n',
      );
      const helperFile = join(extDir, "helper.ts");
      await writeFile(helperFile, 'export const helperVersion = "helper-v1";\n');

      const extFile = join(extDir, "index.ts");
      await writeFile(
        extFile,
        [
          'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
          'import { exportedTag } from "ext-local-pkg";',
          'import { helperVersion } from "./helper.ts";',
          "export default defineExtension({",
          '  id: "compiled-ext",',
          "  setup(api) {",
          "    api.registerSystemPromptSection({",
          '      id: "compiled-sec",',
          '      render: (c) => "v1:" + exportedTag + ":" + helperVersion + ":" + c.reason,',
          "    });",
          "    api.registerTool({",
          '      name: "compiled_tool",',
          '      description: "Compiled tool v1",',
          "      parameters: Type.Object({}),",
          '      mutation: "read_only",',
          "      async execute() {",
          '        return { isError: false, content: "v1:" + exportedTag + ":" + helperVersion };',
          "      },",
          "    });",
          "  },",
          "});",
        ].join("\n"),
      );

      const run = await runProcess([outfile, repoRoot, extDir, extFile, helperFile, homeDir], {
        cwd: directory,
      });
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        sdkExportsPresent: true,
        beforeSection: "v1:pkg-exports-ok:helper-v1:startup",
        beforeContent: "v1:pkg-exports-ok:helper-v1",
        beforeHasV2Tool: false,
        reloadedIds: ["compiled-ext"],
        reloadedFailed: [],
        afterSection: "v2:pkg-exports-ok:helper-v2:reload",
        afterContent: "v2:pkg-exports-ok:helper-v2",
        afterHasV2Tool: true,
      });
    });
  }, 60_000);

  it("compiles coding-agent CLI with CDA-220 autoload flags and loads an external .ts extension using SDK + local package.json exports", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(await realpath(directory), "repo");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      const extDir = join(directory, "cli-ext");
      const localPkgDir = join(extDir, "node_modules", "cli-local-pkg");
      await mkdir(join(localPkgDir, "lib"), { recursive: true });
      await writeFile(
        join(localPkgDir, "package.json"),
        JSON.stringify({
          name: "cli-local-pkg",
          type: "module",
          exports: { ".": "./lib/index.js" },
        }),
      );
      await writeFile(
        join(localPkgDir, "lib", "index.js"),
        'export const label = "compiled-cli-exports-ok";\n',
      );
      await writeFile(
        join(extDir, "index.ts"),
        [
          'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
          'import { label } from "cli-local-pkg";',
          "export default defineExtension({",
          '  id: "cli-compiled-ext",',
          "  setup(api) {",
          '    api.registerSystemPromptSection({ id: "cli-sec", render: () => label });',
          "    api.registerTool({",
          '      name: "cli_compiled_tool",',
          '      description: "Tool from compiled CLI extension",',
          "      parameters: Type.Object({}),",
          '      mutation: "read_only",',
          "      async execute() { return { isError: false, content: label }; },",
          "    });",
          "  },",
          "});",
        ].join("\n"),
      );

      const fixture = await Bun.file(
        join(import.meta.dir, "fixtures", "anthropic", "text-turn.txt"),
      ).text();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(fixture, {
            headers: { "content-type": "text/event-stream" },
          }),
      });
      try {
        const executable = await compileExecutable(
          cliBin,
          join(directory, onWindows ? "coding-agent.exe" : "coding-agent"),
        );
        const compiled = await runProcess(
          [
            executable,
            "run",
            "--task-file",
            NAMED_TASK_FILE,
            "--provider",
            "anthropic",
            "--model",
            "claude-haiku-4-5",
            "--approval-policy",
            "auto-approve",
            "--output-dir",
            "out-cli",
            "--repo-root",
            repoRoot,
            "--extension",
            extDir,
          ],
          {
            cwd: directory,
            env: { ANTHROPIC_API_KEY: SECRET, ANTHROPIC_BASE_URL: server.url.origin },
          },
        );
        expect(compiled.exitCode).toBe(0);
        const runJson = (await Bun.file(join(directory, "out-cli", "run.json")).json()) as {
          tools: string[];
          systemPrompt: string;
        };
        expect(runJson.tools).toContain("cli_compiled_tool");
        expect(runJson.systemPrompt).toContain("compiled-cli-exports-ok");
      } finally {
        await server.stop(true);
      }
    });
  }, 60_000);
});

describe("Cross-platform --extension path normalization and containment", () => {
  it("normalizes Git Bash, MSYS, Cygwin, and WSL --extension paths on win32 and preserves POSIX paths on linux", () => {
    const winRun = parseRunArgs(
      [
        "run",
        "--task-file",
        "/tmp/task.md",
        "--provider",
        "anthropic",
        "--model",
        "claude-haiku-4-5",
        "--approval-policy",
        "auto-approve",
        "--output-dir",
        "/tmp/out",
        "--extension",
        "/c/Users/dev/ext-a.ts",
        "--extension=/cygdrive/d/ext-b.ts",
        "--extension",
        "/mnt/e/ext-c",
      ],
      "C:\\work",
      "win32",
    );
    expect(winRun).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\Users\\dev\\ext-a.ts", "D:\\ext-b.ts", "E:\\ext-c"],
      },
    });

    const winInteractive = parseInteractiveArgs(
      ["--extension", "/c/Users/dev/ext.ts", "--extension=/mnt/d/pkg"],
      "C:\\work",
      "win32",
    );
    expect(winInteractive).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\Users\\dev\\ext.ts", "D:\\pkg"],
      },
    });

    const posixInteractive = parseInteractiveArgs(
      ["--extension", "/c/Users/dev/ext.ts"],
      "/work",
      "linux",
    );
    expect(posixInteractive).toMatchObject({
      ok: true,
      args: {
        extensions: ["/c/Users/dev/ext.ts"],
      },
    });
  });

  it("enforces case-insensitive containment and cross-drive / parent-escape rejection on win32", () => {
    expect(canonicalPathKey("/c/Repo/Ext/Index.TS", "win32")).toBe("c:\\repo\\ext\\index.ts");
    expect(isPathWithin("C:\\Repo", "c:\\repo\\.coding-agent\\extensions\\a.ts", "win32")).toBe(
      true,
    );
    expect(isPathWithin("C:\\Repo", "C:\\Repo\\..\\escape.ts", "win32")).toBe(false);
    expect(isPathWithin("C:\\Repo", "D:\\Repo\\a.ts", "win32")).toBe(false);
    expect(isPathWithin("/repo", "/repo/../escape.ts", "linux")).toBe(false);
  });
});
