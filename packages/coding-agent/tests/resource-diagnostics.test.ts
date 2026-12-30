import { describe, expect, it } from "bun:test";
import { cp, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessageDiagnostic } from "@coding-agent/ai";
import * as extensionsPublic from "@coding-agent/coding-agent/extensions";
import * as tuiModule from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { createAddOnlyRedactor, redactorOf } from "../src/diagnostics.ts";
import { runHeadless } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import {
  createDisabledMcpDiagnosticsSnapshot,
  createMcpExtension,
  MCP_EXTENSION_ID,
  type McpDiagnosticEvent,
  type McpDiagnosticsSnapshot,
} from "../src/mcp/extension.ts";
import { mcpLogFilePath } from "../src/mcp/logger.ts";
import {
  createDiagnosticStore,
  formatHeadlessDiagnosticLine,
  formatTuiDiagnosticNotices,
  fromAssistantMessageDiagnostic,
  fromDirectoryProblem,
  fromDiscoveryDiagnostic,
  fromExtensionDiagnostic,
  fromExtensionProviderConflict,
  fromExtensionProviderProblem,
  fromExtensionToolDiagnostic,
  fromExtensionVirtualModelsProblem,
  fromFailedExtension,
  fromKeyBindingProblem,
  fromKeybindingsFileNotice,
  fromListingProblem,
  fromMcpConfigDiagnostic,
  fromMcpDiagnosticEvent,
  fromModelsFileProblem,
  fromProjectionDiagnostic,
  fromPromptTemplateDiagnostic,
  fromReplacedBuiltin,
  fromSettingsError,
  fromShortcutConflict,
  fromSkillCatalogTruncationDiagnostic,
  fromSkillDiagnostic,
  fromSkippedExtension,
  fromSkippedProjectInstructions,
  fromSlashCommandNotice,
  MAX_RESOURCE_DIAGNOSTICS,
  MAX_RUNTIME_DIAGNOSTICS,
  type ResourceDiagnosticInput,
} from "../src/resource-diagnostics.ts";
import { createSessionController } from "../src/session-controller.ts";
import type { ProjectTrust, ProjectTrustState } from "../src/trust/project-trust.ts";
import { fakeTui, waitFor } from "./support/fake-tui.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO } from "./support/named-task.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { inOrder, withProvider } from "./support/recorded-provider.ts";

const configuredLauncher = createConfiguredChildLauncher();
if (!configuredLauncher.ok) throw new Error(configuredLauncher.message);
const realLauncher = configuredLauncher.launcher;

function googleTextResponse(text: string): Response {
  const payload = {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: "gemini-2.5-flash",
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("ResourceDiagnostic adapters over all 15 subsystem diagnostic types (ADR 0022 §5)", () => {
  it("normalizes all 15 subsystem diagnostic types plus AI and MCP runtime events", () => {
    const aiDiag: AssistantMessageDiagnostic = {
      type: "provider_response_failure",
      timestamp: 1_700_000_000_000,
      error: { name: "Error", message: "rate limited" },
      details: { provider: "openai", httpStatus: 429 },
    };

    const items: ResourceDiagnosticInput[] = [
      // 1. Extensions discovery
      fromDiscoveryDiagnostic(
        {
          source: "user",
          code: "manifest_error",
          path: "/home/u/.coding-agent/extensions/bad/package.json",
          message: "bad manifest",
          fatal: false,
        },
        "startup",
      ),
      // 2. Extensions loader (failed, skipped duplicate collision, replaced builtin info)
      fromFailedExtension(
        {
          source: "cli",
          code: "import_error",
          path: "/tmp/broken.ts",
          message: "syntax error",
          fatal: true,
        },
        "startup",
      ),
      fromSkippedExtension(
        {
          source: "repo",
          path: "/repo/.coding-agent/extensions/dup.ts",
          reason: 'Duplicate extension id "my-ext" already claimed by an earlier extension',
          code: "duplicate_extension_id",
        },
        "startup",
        { path: "/home/u/.coding-agent/extensions/dup.ts", source: "npm:my-ext@1.0.0" },
      ),
      fromReplacedBuiltin(MCP_EXTENSION_ID, "startup", "custom-mcp"),
      // 3. Extensions runner (including command_completion)
      fromExtensionDiagnostic(
        {
          level: "error",
          extensionId: "ext-a",
          hook: "command_completion",
          message: "completion threw",
        },
        "sess-1",
      ),
      // 4. Extensions tools
      fromExtensionToolDiagnostic(
        {
          level: "warning",
          extensionId: "ext-a",
          toolName: "deploy",
          message: "tool warning",
        },
        "sess-1",
      ),
      // 5. Extensions providers & virtual models
      fromExtensionProviderProblem(
        { code: "invalid_declaration", path: "id", message: "bad id" },
        "ext-p",
        "startup",
      ),
      fromExtensionVirtualModelsProblem(
        { code: "reserved_provider_id", path: "provider", message: "reserved" },
        "ext-v",
        "startup",
      ),
      fromExtensionProviderConflict(
        {
          providerId: "acme",
          winnerExtensionId: "ext-1",
          loserExtensionId: "ext-2",
          message:
            'Extension "ext-2" skipped provider "acme": already registered by another Extension.',
        },
        "startup",
      ),
      // 6. Projection
      fromProjectionDiagnostic(
        { extensionId: "ext-r", toolName: "chart", message: "renderer threw" },
        "sess-1",
      ),
      // 7. Skills (including collision with #20 source provenance)
      fromSkillDiagnostic(
        {
          severity: "warning",
          code: "collision",
          source: "repo",
          path: "/repo/.coding-agent/skills/deploy/SKILL.md",
          winnerPath: "/home/u/.coding-agent/skills/deploy/SKILL.md",
          message:
            'Skill "deploy" at /repo/.coding-agent/skills/deploy/SKILL.md is hidden by /home/u/.coding-agent/skills/deploy/SKILL.md',
          fatal: false,
        },
        "startup",
        "npm:acme-skills@2.0.0",
      ),
      // 8. Skill Catalog truncation
      fromSkillCatalogTruncationDiagnostic(
        {
          includedCount: 100,
          omittedCount: 5,
          totalVisibleCount: 105,
          message: "Skill Catalog truncated: 5 of 105 model-visible Skills omitted.",
        },
        "startup",
      ),
      // 9. Skipped Project Instructions
      fromSkippedProjectInstructions({ path: "AGENTS.md", reason: "unreadable" }, "startup"),
      // 10. Prompt Templates (including collision)
      fromPromptTemplateDiagnostic(
        {
          code: "collision",
          source: "repo",
          path: "/repo/.coding-agent/prompts/review.md",
          winnerPath: "/home/u/.coding-agent/prompts/review.md",
          message:
            "Prompt Template /review at /repo/.coding-agent/prompts/review.md is hidden by /home/u/.coding-agent/prompts/review.md",
          fatal: false,
        },
        "startup",
        "user",
      ),
      // 11. Slash Commands (including extension_renamed)
      fromSlashCommandNotice(
        {
          code: "extension_renamed",
          name: "deploy",
          extensionId: "ext-b",
          renamedTo: "deploy:2",
          message: "Renamed Extension Command /deploy from ext-b to /deploy:2",
        },
        "startup",
      ),
      // 12. Settings
      fromSettingsError(
        {
          kind: "value",
          scope: "repo",
          key: "defaultTools",
          message: "Ignored invalid setting defaultTools",
        },
        "startup",
      ),
      // 13. Keybindings & Shortcuts
      fromKeyBindingProblem(
        {
          kind: "conflict",
          context: "prompt",
          key: "ctrl+k",
          winner: "session.new",
          loser: "picker.open",
          loserFrom: "user",
        },
        "startup",
      ),
      fromShortcutConflict(
        { command: "ext.a.run", key: "ctrl+c", reason: "builtin", winner: "run.cancel" },
        "startup",
      ),
      fromKeybindingsFileNotice(
        "Ignored keybindings.json: is not valid JSON",
        "/home/u/.coding-agent/keybindings.json",
        "startup",
      ),
      // 14. Models / Directory / Listing
      fromModelsFileProblem({
        code: "duplicate_model",
        path: "/home/u/.coding-agent/models.json",
        position: { line: 4, column: 2 },
        message: "Duplicate model id",
        providerId: "custom",
      }),
      fromDirectoryProblem({
        id: "prob-1",
        code: "invalid_provider",
        source: "models_file",
        providerId: "custom",
        message: "Provider configuration is invalid",
        blocking: true,
      }),
      fromListingProblem({
        id: "list-1",
        code: "missing_key",
        severity: "warning",
        source: "catalog",
        provider: "openai",
        field: null,
        message: "Missing credential",
        blocking: false,
      }),
      // 15. MCP config + runtime
      fromMcpConfigDiagnostic(
        { scope: "global", server: "github", message: "MCP server github has invalid config" },
        "startup",
        "/home/u/.coding-agent/mcp.json",
      ),
      fromMcpDiagnosticEvent(
        {
          severity: "error",
          phase: "runtime",
          code: "connect_failed",
          server: "github",
          message: "Connection refused",
        },
        "sess-1",
      ),
      // AI diagnostic
      fromAssistantMessageDiagnostic(aiDiag, "sess-1"),
    ];

    const store = createDiagnosticStore();
    const stored = store.replaceResourceDiagnostics(items);
    expect(stored).toHaveLength(items.length);

    // Check key collision metadata including #20 provenance and renamedTo
    const extDup = stored.find((d) => d.code === "duplicate_extension_id");
    expect(extDup?.collision).toEqual({
      resourceType: "extension",
      name: "my-ext",
      winnerPath: "/home/u/.coding-agent/extensions/dup.ts",
      winnerSource: "npm:my-ext@1.0.0",
      loserPath: "/repo/.coding-agent/extensions/dup.ts",
      loserSource: "repo",
      resolution: "skipped",
    });

    const replaced = stored.find((d) => d.code === "replaced_builtin");
    expect(replaced?.severity).toBe("info");

    const skillCollision = stored.find((d) => d.subsystem === "skill" && d.code === "collision");
    expect(skillCollision?.collision).toEqual({
      resourceType: "skill",
      name: "deploy",
      winnerPath: "/home/u/.coding-agent/skills/deploy/SKILL.md",
      winnerSource: "npm:acme-skills@2.0.0",
      loserPath: "/repo/.coding-agent/skills/deploy/SKILL.md",
      loserSource: "repo",
      resolution: "skipped",
    });

    const cmdRenamed = stored.find((d) => d.code === "extension_renamed");
    expect(cmdRenamed?.collision).toEqual({
      resourceType: "command",
      name: "/deploy",
      winnerLabel: "/deploy",
      loserLabel: "ext-b",
      resolution: "renamed",
      renamedTo: "/deploy:2",
    });

    const aiStored = stored.find((d) => d.subsystem === "ai");
    expect(aiStored?.ai).toEqual(aiDiag);
    expect(aiStored?.sessionId).toBe("sess-1");
  });

  it("redacts secrets and strips control characters on ingestion", () => {
    const secret = "sk-super-secret-token-9999";
    const store = createDiagnosticStore({ redact: redactorOf({ reveal: () => secret }) });

    const entry = store.recordRuntimeDiagnostic({
      severity: "error",
      phase: "runtime",
      subsystem: "ai",
      code: "provider_response_failure",
      message: `\x1b[31mFailed with ${secret}\x1b[0m`,
      path: `/tmp/${secret}/file.ts`,
      ai: {
        type: "provider_response_failure",
        timestamp: 123,
        error: { message: `bad key ${secret}` },
      },
    });

    expect(entry.message).toBe("Failed with [redacted]");
    expect(entry.path).toBe("/tmp/[redacted]/file.ts");
    expect(entry.ai?.error?.message).toBe("bad key [redacted]");
  });
});

describe("DiagnosticStore bounds and atomic replacement (ADR 0022 §5.3)", () => {
  it("caps startup/reload bucket at 500, tracks droppedResourceCount, and replaces atomically without touching runtime bucket", () => {
    let clock = 1000;
    const store = createDiagnosticStore({ now: () => ++clock });

    // Record 3 runtime entries first
    store.recordRuntimeDiagnostic({
      severity: "warning",
      phase: "runtime",
      subsystem: "extension",
      code: "command_completion",
      message: "runtime-1",
      sessionId: "s-1",
    });

    // Replace startup bucket with 505 items
    const batch1: ResourceDiagnosticInput[] = Array.from(
      { length: MAX_RESOURCE_DIAGNOSTICS + 5 },
      (_, i) => ({
        severity: "warning",
        phase: "startup",
        subsystem: "skill",
        message: `startup-${i}`,
      }),
    );
    store.replaceResourceDiagnostics(batch1);
    expect(store.snapshot().resourceDiagnostics).toHaveLength(MAX_RESOURCE_DIAGNOSTICS);
    expect(store.snapshot().droppedResourceCount).toBe(5);

    // Overflowing recordResourceDiagnostic increments droppedResourceCount
    const dropped = store.recordResourceDiagnostic({
      severity: "warning",
      phase: "startup",
      subsystem: "mcp",
      message: "late-overflow",
    });
    expect(dropped).toBeUndefined();
    expect(store.snapshot().droppedResourceCount).toBe(6);

    // Atomic reload replacement resets resource bucket + droppedResourceCount, keeping runtimeDiagnostics intact
    store.replaceResourceDiagnostics([
      {
        severity: "warning",
        phase: "reload",
        subsystem: "settings",
        message: "reloaded-only",
      },
    ]);
    const snap = store.snapshot();
    expect(snap.resourceDiagnostics).toHaveLength(1);
    expect(snap.resourceDiagnostics[0]?.message).toBe("reloaded-only");
    expect(snap.droppedResourceCount).toBe(0);
    expect(snap.runtimeDiagnostics).toHaveLength(1);
    expect(snap.runtimeDiagnostics[0]?.message).toBe("runtime-1");
  });

  it("maintains a 200-entry FIFO ring buffer for runtime diagnostics and tracks droppedRuntimeCount", () => {
    const store = createDiagnosticStore();
    for (let i = 0; i < MAX_RUNTIME_DIAGNOSTICS + 7; i++) {
      store.recordRuntimeDiagnostic({
        severity: "error",
        phase: "runtime",
        subsystem: "extension",
        message: `rt-${i}`,
        sessionId: `session-${i % 3}`,
      });
    }
    const snap = store.snapshot();
    expect(snap.runtimeDiagnostics).toHaveLength(MAX_RUNTIME_DIAGNOSTICS);
    expect(snap.droppedRuntimeCount).toBe(7);
    expect(snap.runtimeDiagnostics[0]?.message).toBe("rt-7");
    expect(snap.runtimeDiagnostics[MAX_RUNTIME_DIAGNOSTICS - 1]?.message).toBe(
      `rt-${MAX_RUNTIME_DIAGNOSTICS + 6}`,
    );
  });
});

describe("TUI and headless diagnostic presentation (ADR 0022 §7)", () => {
  it("groups collisions by (resourceType, name), formats shownPath and sources, hides info, and caps at 8 prioritized error -> collision -> warning", () => {
    const home = "/home/tester";
    const store = createDiagnosticStore();
    const stored = store.replaceResourceDiagnostics([
      // Info entry (must be hidden)
      fromReplacedBuiltin(MCP_EXTENSION_ID, "startup"),
      // 6 plain warnings
      ...Array.from(
        { length: 6 },
        (_, i): ResourceDiagnosticInput => ({
          severity: "warning",
          phase: "startup",
          subsystem: "settings",
          message: `warning-${i}`,
        }),
      ),
      // 2 collisions for the SAME skill ("deploy") -> must group into ONE notice
      {
        severity: "warning",
        phase: "startup",
        subsystem: "skill",
        code: "collision",
        message: "raw-1",
        collision: {
          resourceType: "skill",
          name: "deploy",
          winnerPath: `${home}/.coding-agent/skills/deploy/SKILL.md`,
          winnerSource: "npm:pkg-a@1.0.0",
          loserPath: `${home}/repo/.coding-agent/skills/deploy/SKILL.md`,
          loserSource: "local",
          resolution: "skipped",
        },
      },
      {
        severity: "warning",
        phase: "startup",
        subsystem: "skill",
        code: "collision",
        message: "raw-2",
        collision: {
          resourceType: "skill",
          name: "deploy",
          winnerPath: `${home}/.coding-agent/skills/deploy/SKILL.md`,
          winnerSource: "npm:pkg-a@1.0.0",
          loserPath: `${home}/extra/deploy/SKILL.md`,
          resolution: "skipped",
        },
      },
      // 1 renamed command collision
      fromSlashCommandNotice(
        {
          code: "extension_renamed",
          name: "ship",
          extensionId: "ext-2",
          renamedTo: "ship:2",
          message: "Renamed /ship",
        },
        "startup",
      ),
      // 2 errors (must come first)
      {
        severity: "error",
        phase: "startup",
        subsystem: "extension",
        message: "error-1",
      },
      {
        severity: "error",
        phase: "startup",
        subsystem: "models",
        message: "error-2",
      },
    ]);

    const notices = formatTuiDiagnosticNotices(stored, { homeDir: home, platform: "linux" });
    // Total displayable items: 2 errors + 2 grouped collisions + 6 warnings = 10 -> capped at 8 + 1 meta overflow line = 9
    expect(notices).toHaveLength(9);

    // Priority order: 2 errors first
    expect(notices[0]).toEqual({ text: "error-1", tone: "error" });
    expect(notices[1]).toEqual({ text: "error-2", tone: "error" });

    // Next: 2 grouped collisions
    expect(notices[2]).toEqual({
      text: [
        'Skill "deploy" collision:',
        "  ✓ ~/.coding-agent/skills/deploy/SKILL.md [npm:pkg-a@1.0.0]",
        "  ✗ ~/repo/.coding-agent/skills/deploy/SKILL.md [local] (skipped)",
        "  ✗ ~/extra/deploy/SKILL.md (skipped)",
      ].join("\n"),
      tone: "warning",
    });
    expect(notices[3]).toEqual({
      text: [
        'Slash Command "/ship" collision:',
        "  ✓ /ship",
        "  ✗ ext-2 (renamed -> /ship:2)",
      ].join("\n"),
      tone: "warning",
    });

    // Next: first 4 of 6 warnings
    expect(notices[4]).toEqual({ text: "warning-0", tone: "warning" });
    expect(notices[7]).toEqual({ text: "warning-3", tone: "warning" });

    // Overflow summary line
    expect(notices[8]).toEqual({
      text: "... and 2 more diagnostics (run /debug to view all)",
      tone: "meta",
    });

    // Windows shownPath abbreviation works case-insensitively on every host
    const winStore = createDiagnosticStore();
    const winStored = winStore.replaceResourceDiagnostics([
      {
        severity: "warning",
        phase: "startup",
        subsystem: "skill",
        code: "collision",
        message: "raw-win",
        collision: {
          resourceType: "skill",
          name: "deploy",
          winnerPath: "c:\\users\\tester\\.coding-agent\\skills\\deploy\\SKILL.md",
          loserPath: "C:\\Users\\tester\\repo\\.coding-agent\\skills\\deploy\\SKILL.md",
          resolution: "skipped",
        },
      },
    ]);
    expect(
      formatTuiDiagnosticNotices(winStored, {
        homeDir: "C:\\Users\\tester",
        platform: "win32",
      }),
    ).toEqual([
      {
        text: [
          'Skill "deploy" collision:',
          "  ✓ ~\\.coding-agent\\skills\\deploy\\SKILL.md",
          "  ✗ ~\\repo\\.coding-agent\\skills\\deploy\\SKILL.md (skipped)",
        ].join("\n"),
        tone: "warning",
      },
    ]);
  });

  it("formats headless stderr lines as redacted single-line output and silences info", () => {
    const secret = "sk-headless-secret-42";
    const redact = redactorOf({ reveal: () => secret });

    expect(
      formatHeadlessDiagnosticLine(
        { severity: "info", message: "replaced builtin:mcp" },
        { redact },
      ),
    ).toBeUndefined();

    expect(
      formatHeadlessDiagnosticLine(
        { severity: "warning", message: `line1\n\x1b[33mwith ${secret}\x1b[0m\tline2` },
        { redact },
      ),
    ).toBe("coding-agent: line1 with [redacted] line2\n");
  });

  it("preserves locked runtime export surfaces for @coding-agent/coding-agent/extensions and @coding-agent/tui", () => {
    expect(Object.keys(extensionsPublic).sort()).toEqual(["Type", "defineExtension"]);
    // @coding-agent/tui must not gain any diagnostic/store runtime exports
    const tuiKeys = Object.keys(tuiModule);
    expect(tuiKeys).not.toContain("DiagnosticStore");
    expect(tuiKeys).not.toContain("createDiagnosticStore");
    expect(tuiKeys).not.toContain("formatTuiDiagnosticNotices");
  });
});

describe("builtin:mcp internal diagnostic seam (ADR 0022 §7.3)", () => {
  it("feeds redacted config and runtime events to onDiagnostic without breaking lifecycle and exposes redacted getDiagnosticsSnapshot()", async () => {
    await withTemporaryDirectory(async (dir) => {
      const home = join(dir, "home");
      const repoRoot = join(dir, "repo");
      await mkdir(home, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      const secret = "mcp-super-secret-value-777";
      const redactor = createAddOnlyRedactor([{ reveal: () => secret }]);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            broken_server: {
              url: "https://mcp.example.com/sse",
              headers: { Authorization: `Bearer ${secret}` },
              timeout: -5,
            },
            ok_server: {
              url: "https://mcp.example.com/ok",
              headers: { Authorization: `Bearer ${secret}` },
            },
          },
        }),
      );

      const events: McpDiagnosticEvent[] = [];
      const trustState: ProjectTrustState = {
        decision: "trusted",
        source: "saved",
        ask: false,
        resources: [],
      };
      const projectTrust: Pick<ProjectTrust, "isTrusted" | "state" | "subscribe"> = {
        isTrusted: () => true,
        state: () => trustState,
        subscribe: () => () => undefined,
      };

      const mcp = createMcpExtension({
        home,
        repoRoot,
        projectTrust,
        env: {},
        redactor,
        clientVersion: "0.1.0",
        launcher: realLauncher,
        currentWorkingMessage: () => undefined,
        onDiagnostic: (event) => {
          events.push(event);
          // Throwing from the sink must never disrupt MCP lifecycle.
          throw new Error("sink error");
        },
        clientManager: {
          loadSdk: async () => {
            throw new Error(`SDK load failed with ${secret}`);
          },
        },
      });

      // Before setup(), getDiagnosticsSnapshot reports replaced=true when no disabledByFlag
      expect(mcp.getDiagnosticsSnapshot()).toEqual({
        replaced: true,
        disabledByFlag: false,
        logFilePath: mcpLogFilePath(home),
        configDiagnostics: [],
        servers: [],
      });

      // Disabled-by-flag helper
      expect(createDisabledMcpDiagnosticsSnapshot()).toEqual({
        replaced: false,
        disabledByFlag: true,
        configDiagnostics: [],
        servers: [],
      });

      // Run setup + session_start directly via minimal stub API
      let onSessionStart:
        | ((
            event: { readonly reason: "startup" | "reload" | "new" | "resume" },
            ctx: unknown,
          ) => Promise<void>)
        | undefined;
      mcp.descriptor.setup(
        {
          registerCommand: () => undefined,
          on: (event: string, handler: unknown) => {
            if (event === "session_start") {
              onSessionStart = handler as typeof onSessionStart;
            }
          },
        } as never,
        {
          updateTools: () => undefined,
          isForeignTool: () => false,
        },
      );

      await onSessionStart?.(
        { reason: "startup" },
        {
          ui: {
            notify: () => undefined,
            setStatus: () => undefined,
            setWorkingMessage: () => undefined,
          },
        },
      );
      await waitFor(
        () => events.some((e) => e.code === "mcp_start_failed"),
        "mcp_start_failed diagnostic",
      );

      expect(events.some((e) => e.code === "mcp_config" && e.phase === "startup")).toBe(true);
      const startFailed = events.find((e) => e.code === "mcp_start_failed");
      expect(startFailed?.severity).toBe("error");
      expect(startFailed?.message).not.toContain(secret);
      expect(startFailed?.message).toContain("[redacted]");

      const snap = mcp.getDiagnosticsSnapshot({ replaced: false, disabledByFlag: false });
      expect(snap.replaced).toBe(false);
      expect(snap.disabledByFlag).toBe(false);
      expect(snap.logFilePath).toBe(mcpLogFilePath(home));
      expect(snap.configDiagnostics.length).toBeGreaterThan(0);
      expect(JSON.stringify(snap)).not.toContain(secret);
    });
  });
});

describe("Interactive DiagnosticStore lifecycle across startup, /reload, /new, and command_completion", () => {
  it("replaces startup/reload bucket on /reload while retaining runtime diagnostics (including silent command_completion)", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(join(agentHome, "extensions"), { recursive: true });
      await mkdir(join(agentHome, "skills", "dup"), { recursive: true });
      await mkdir(join(repoRoot, ".coding-agent", "skills", "dup"), { recursive: true });

      await writeFile(
        join(agentHome, "skills", "dup", "SKILL.md"),
        "---\nname: dup\ndescription: User winner\n---\nWinner body\n",
      );
      await writeFile(
        join(repoRoot, ".coding-agent", "skills", "dup", "SKILL.md"),
        "---\nname: dup\ndescription: Repo loser\n---\nLoser body\n",
      );
      await writeFile(
        join(agentHome, "extensions", "completer.ts"),
        `export default function (api) {
          api.registerCommand("boom", {
            description: "Throws in completion",
            getArgumentCompletions() {
              throw new Error("completion exploded");
            },
            handler() {},
          });
        }\n`,
      );

      await withProvider(
        inOrder([
          () =>
            new Response(
              JSON.stringify({ error: { code: 400, message: "bad request from provider" } }),
              { status: 400, headers: { "content-type": "application/json" } },
            ),
          () => googleTextResponse("ok"),
        ]),
        async () => {
          const tui = fakeTui();
          const store = createDiagnosticStore();
          let getMcpSnapshot: (() => McpDiagnosticsSnapshot) | undefined;
          const controller = new AbortController();

          const exited = runInteractive({
            args: {
              repoRoot,
              approvalPolicy: "ask",
              model: { provider: "google", id: "gemini-2.5-flash" },
              noMcp: true,
            },
            cwd: repoRoot,
            env: {
              CODING_AGENT_HOME: agentHome,
              GEMINI_API_KEY: "test-key",
              HOME: userHome,
              USERPROFILE: userHome,
            },
            userHome,
            stdout: () => undefined,
            stderr: () => undefined,
            signal: controller.signal,
            isTerminal: true,
            launcher: realLauncher,
            render: tui.render,
            diagnosticStore: store,
            onMcpDiagnosticsSnapshot: (reader) => {
              getMcpSnapshot = reader;
            },
          });

          try {
            await waitFor(() => tui.mounted(), "TUI mount");

            // Startup collision recorded in resourceDiagnostics and grouped in Session view
            const startupSnap = store.snapshot();
            expect(
              startupSnap.resourceDiagnostics.some(
                (d) => d.subsystem === "skill" && d.collision?.name === "dup",
              ),
            ).toBe(true);
            const notices = tui
              .latest()
              .sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
            expect(
              notices.some((text) => text.includes('Skill "dup" collision:') && text.includes("✓")),
            ).toBe(true);

            // Disabled MCP snapshot seam works
            expect(getMcpSnapshot?.()).toEqual({
              replaced: false,
              disabledByFlag: true,
              configDiagnostics: [],
              servers: [],
            });

            // Trigger command_completion error -> recorded in runtimeDiagnostics, silent in Session view
            const noticesBeforeCompletion = notices.length;
            const completions = await tui.requestArgumentCompletions(
              "boom",
              "x",
              new AbortController().signal,
            );
            expect(completions).toBeNull();
            expect(
              store
                .snapshot()
                .runtimeDiagnostics.some(
                  (d) =>
                    d.subsystem === "extension" &&
                    d.code === "command_completion" &&
                    d.message.includes("completion exploded"),
                ),
            ).toBe(true);
            const noticesAfterCompletion = tui
              .latest()
              .sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
            expect(noticesAfterCompletion).toHaveLength(noticesBeforeCompletion);

            // Remove the colliding repo skill, then /reload -> resourceDiagnostics replaced atomically,
            // runtimeDiagnostics retained!
            await writeFile(
              join(repoRoot, ".coding-agent", "skills", "dup", "SKILL.md"),
              "---\nname: dup-renamed\ndescription: No longer colliding\n---\nBody\n",
            );
            const reloadReply = await tui.act("session.submit", { text: "/reload", kind: "steer" });
            expect(reloadReply).toMatchObject({ ok: true });
            const afterReload = store.snapshot();
            expect(
              afterReload.resourceDiagnostics.some(
                (d) => d.subsystem === "skill" && d.collision?.name === "dup",
              ),
            ).toBe(false);
            expect(
              afterReload.runtimeDiagnostics.some((d) => d.code === "command_completion"),
            ).toBe(true);

            // Trigger an AI provider response failure -> captured in runtimeDiagnostics with sessionId
            const submitReply = await tui.act("session.submit", { text: "hello", kind: "steer" });
            expect(submitReply).toMatchObject({ ok: true });
            await waitFor(
              () => store.snapshot().runtimeDiagnostics.some((d) => d.subsystem === "ai"),
              "AI diagnostic recorded in DiagnosticStore",
            );
            const aiEntry = store.snapshot().runtimeDiagnostics.find((d) => d.subsystem === "ai");
            expect(aiEntry?.code).toBe("provider_response_failure");
            expect(aiEntry?.sessionId).toBe(tui.latest().session.id);

            // /new retains runtimeDiagnostics (both command_completion and AI) across Session switch
            await waitFor(() => tui.latest().run === undefined, "run settled");
            const newReply = await tui.act("session.new", { discard: 0 });
            expect(newReply).toMatchObject({ ok: true });
            expect(
              store.snapshot().runtimeDiagnostics.some((d) => d.code === "command_completion"),
            ).toBe(true);
            expect(store.snapshot().runtimeDiagnostics.some((d) => d.subsystem === "ai")).toBe(
              true,
            );
          } finally {
            controller.abort();
            await exited;
          }
        },
      );
    });
  });

  it("produces zero extra happy-path stderr noise in headless --profile terminalbench", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const outputDir = join(directory, "out");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(agentHome, { recursive: true });

      await withProvider(inOrder([() => googleTextResponse("done")]), async () => {
        const stderrLines: string[] = [];
        const stdoutLines: string[] = [];
        const result = await runHeadless({
          args: {
            repoRoot,
            outputDir,
            profile: "terminalbench",
            approvalPolicy: "auto-approve",
            taskFile: NAMED_TASK_FILE,
            provider: "google",
            model: "gemini-2.5-flash",
          },
          cwd: repoRoot,
          env: {
            CODING_AGENT_HOME: agentHome,
            GEMINI_API_KEY: "test-key",
          },
          stdout: (text) => stdoutLines.push(text),
          stderr: (text) => stderrLines.push(text),
          launcher: realLauncher,
          signal: new AbortController().signal,
        });

        expect(result.exitCode).toBe(0);
        expect(stdoutLines.join("")).toBe("done\n");
        // Only the standard outcome + usage lines, zero extra warning/collision noise
        expect(stderrLines.every((line) => line.startsWith("coding-agent: "))).toBe(true);
        expect(stderrLines).toHaveLength(2);
        expect(stderrLines[0]).toContain("succeeded");
        expect(stderrLines[1]).toContain("usage:");
      });
    });
  });
});

describe("SessionController reload diagnostics regressions (PR #354 feedback)", () => {
  const LIMITS = {
    maxModelTurns: 10,
    maxToolCalls: 10,
    maxConsecutiveRecoverableFailures: 3,
    maxDurationMs: 10_000,
    cancellationGraceMs: 100,
  } as const;

  const unusedOpenRun = () => ({
    ok: false as const,
    code: "INVALID_CONFIGURATION" as const,
    message: "unused",
  });

  it("emits reloadSettings notices when reload fails without returning skills", async () => {
    const store = createDiagnosticStore();
    const notices: string[] = [];
    const controller = createSessionController({
      session: { id: "33333333-3333-4333-8333-333333333333", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-2.5-flash" },
      openRun: unusedOpenRun,
      limits: LIMITS,
      diagnostics: { store },
      reloadSettings: async () => [
        "Failed to refresh Project Trust: EACCES",
        "Ignored invalid scopedModels entry",
      ],
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        reload: async () => ({ ok: false, message: "AGENTS.md unreadable" }),
      },
    });
    controller.subscribe((update) => {
      if (update.type === "appended" && update.entry.type === "session_notice") {
        notices.push(update.entry.text);
      }
    });

    const reply = await controller.act("extensions.reload", {});
    expect(reply).toMatchObject({
      ok: false,
      reason: { code: "failed", message: "AGENTS.md unreadable" },
    });
    expect(notices).toEqual([
      "Failed to refresh Project Trust: EACCES",
      "Ignored invalid scopedModels entry",
    ]);
  });

  it("uses reloadSettings notices and preserves prompt and keybinding diagnostics on failed reload with skills", async () => {
    const store = createDiagnosticStore();
    const notices: string[] = [];
    const controller = createSessionController({
      session: { id: "44444444-4444-4444-8444-444444444444", systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-2.5-flash" },
      openRun: unusedOpenRun,
      limits: LIMITS,
      diagnostics: { store },
      reloadSettings: async () => [
        "Failed to refresh Project Trust: EACCES",
        "Ignored invalid scopedModels entry",
      ],
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        reload: async () => ({
          ok: false,
          message: "system prompt rebuild failed",
          skills: [],
        }),
      },
    });
    store.recordResourceDiagnostic(
      fromShortcutConflict(
        { command: "ext.demo.run", key: "ctrl+c", reason: "builtin", winner: "run.cancel" },
        "startup",
      ),
    );
    store.recordResourceDiagnostic({
      phase: "startup",
      severity: "warning",
      subsystem: "prompt",
      code: "collision",
      message: "Prompt Template /review is hidden",
    });
    store.recordResourceDiagnostic(
      fromKeybindingsFileNotice(
        "Ignored keybindings.json: is not valid JSON",
        "/home/u/.coding-agent/keybindings.json",
        "startup",
      ),
    );
    controller.subscribe((update) => {
      if (update.type === "appended" && update.entry.type === "session_notice") {
        notices.push(update.entry.text);
      }
    });

    const reply = await controller.act("extensions.reload", {});
    expect(reply).toMatchObject({
      ok: false,
      reason: { code: "failed", message: "system prompt rebuild failed" },
    });

    // Settings notices (trust refresh + scopedModels) are both shown and stored.
    expect(notices).toEqual([
      "Failed to refresh Project Trust: EACCES",
      "Ignored invalid scopedModels entry",
    ]);
    const snap = store.snapshot();
    expect(
      snap.resourceDiagnostics.map((d) => ({
        subsystem: d.subsystem,
        code: d.code,
        message: d.message,
      })),
    ).toEqual([
      {
        subsystem: "settings",
        code: undefined,
        message: "Failed to refresh Project Trust: EACCES",
      },
      {
        subsystem: "settings",
        code: undefined,
        message: "Ignored invalid scopedModels entry",
      },
      {
        subsystem: "keybindings",
        code: "builtin",
        message:
          'Extension shortcut "ext.demo.run" (ctrl+c) conflicts with built-in binding "run.cancel"; built-in binding won.',
      },
      {
        subsystem: "prompt",
        code: "collision",
        message: "Prompt Template /review is hidden",
      },
      {
        subsystem: "keybindings",
        code: "keybindings_file",
        message: "Ignored keybindings.json: is not valid JSON",
      },
    ]);
  });
});
