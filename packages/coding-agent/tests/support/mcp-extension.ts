import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent, ToolRegistry } from "@coding-agent/agent-core";
import { createWorkspaceResolver } from "@coding-agent/tools";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { createExtensionUiStore } from "../../src/extension-ui.ts";
import {
  createStartupExtensionRuntime,
  type HostedBuiltinExtension,
} from "../../src/extensions/runtime.ts";
import { mcpAuthEntryKey, updateMcpAuthEntry } from "../../src/mcp/auth-store.ts";
import type { McpManagedConnection } from "../../src/mcp/client-manager.ts";
import type { McpServerConfig } from "../../src/mcp/config.ts";
import { createMcpExtension, type McpExtensionOptions } from "../../src/mcp/extension.ts";
import { McpAuthRequiredError } from "../../src/mcp/http-transport.ts";
import type { McpClientSdk } from "../../src/mcp/sdk.ts";
import type { ProjectTrustState } from "../../src/trust/project-trust.ts";

// Runs `builtin:mcp` in the real Extension runtime and Extension UI store. Only the MCP Servers are
// fake: each connection is one that a test controls.

export const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: `Tool ${name}`,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});

export const URL_OF_REMOTE = "https://mcp.example.com/rpc";

export const stdio = (extra: Record<string, unknown> = {}) => ({ command: "fake-mcp", ...extra });
export const http = (extra: Record<string, unknown> = {}) => ({ url: URL_OF_REMOTE, ...extra });

export const needsAuth = (server: string): never => {
  throw new McpAuthRequiredError({
    reason: "missing_refresh",
    notice: `MCP server "${server}" requires authentication. Run /mcp login ${server}.`,
  });
};

// Saves tokens as another Session's sign-in would.
export const saveTokens = (home: string, server: string, accessToken: string, scope?: string) =>
  updateMcpAuthEntry(home, mcpAuthEntryKey(server, URL_OF_REMOTE), () => ({
    tokens: { accessToken, tokenType: "Bearer", ...(scope === undefined ? {} : { scope }) },
  }));

export interface FakeMcpServer {
  tools: Tool[];
  resources?: boolean;
  // Runs before the connection opens; a throw is a failed connect.
  onConnect?: (config: McpServerConfig, signal: AbortSignal) => void | Promise<void>;
  call?: (
    params: { readonly name: string; readonly arguments?: Record<string, unknown> },
    options: Parameters<McpManagedConnection["callTool"]>[1],
  ) => Promise<CallToolResult>;
  // Set by the harness.
  connects: number;
  closes: number;
  // Settles once the connection may close.
  onClose?: () => Promise<void>;
  listChanged: () => void;
  drop: () => void;
}

export const fakeServer = (server: Partial<FakeMcpServer> = {}): FakeMcpServer => ({
  tools: [],
  connects: 0,
  closes: 0,
  listChanged: () => undefined,
  drop: () => undefined,
  ...server,
});

function connectionTo(server: FakeMcpServer): McpManagedConnection {
  return {
    capabilities: {
      tools: { listChanged: true },
      ...(server.resources === true ? { resources: {} } : {}),
    },
    listTools: async () => server.tools,
    callTool: async (params, options) =>
      (await server.call?.(params, options)) ?? { content: [{ type: "text", text: "ok" }] },
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    readResource: async () => ({ contents: [] }),
    setHandlers: (handlers) => {
      server.listChanged = handlers.onToolsListChanged;
      server.drop = handlers.onUnexpectedClose;
    },
    close: async () => {
      server.closes += 1;
      await server.onClose?.();
    },
  };
}

export interface McpHarnessOptions {
  readonly servers?: Readonly<Record<string, FakeMcpServer>>;
  readonly globalConfig?: Readonly<Record<string, unknown>>;
  readonly repoConfig?: Readonly<Record<string, unknown>>;
  readonly trusted?: boolean;
  // Replaces the fixed answer of `trusted`, for tests in which the decision changes.
  readonly projectTrust?: McpExtensionOptions["projectTrust"];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly baseTools?: ToolRegistry;
  readonly otherBuiltins?: readonly HostedBuiltinExtension[];
  // The source of an Extension given as `--extension`.
  readonly cliExtension?: string;
  readonly extension?: Partial<McpExtensionOptions>;
}

const emptyRegistry: ToolRegistry = { get: () => undefined, list: () => [] };

const stateOf = (trusted: boolean): ProjectTrustState => ({
  decision: trusted ? "trusted" : "untrusted",
  source: "saved",
  ask: false,
  resources: [],
});

export async function mcpHarness(options: McpHarnessOptions = {}) {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-mcp-ext-")));
  const home = join(sandbox, "home");
  const repoRoot = join(sandbox, "repo");
  await mkdir(home, { recursive: true });
  await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
  const globalPath = join(home, "mcp.json");
  const repoPath = join(repoRoot, ".coding-agent", "mcp.json");
  if (options.globalConfig !== undefined) {
    await writeFile(globalPath, JSON.stringify({ mcpServers: options.globalConfig }));
  }
  if (options.repoConfig !== undefined) {
    await writeFile(repoPath, JSON.stringify({ mcpServers: options.repoConfig }));
  }

  const cliExtension = join(sandbox, "cli-extension.ts");
  if (options.cliExtension !== undefined) await writeFile(cliExtension, options.cliExtension);

  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const redactor = createAddOnlyRedactor();
  const notices: string[] = [];
  const toolDiagnostics: string[] = [];
  const connected: string[] = [];
  let sdkLoads = 0;
  let registryChanges = 0;
  let dialogs = 0;
  const trust = { trusted: options.trusted ?? false };
  const ui = createExtensionUiStore({
    onNotify: (_id, text, level) => notices.push(`${level}: ${redactor.redact(text)}`),
    onDiagnostic: (_id, message) => notices.push(`diagnostic: ${message}`),
    newDialogId: () => `dialog-${++dialogs}`,
  });
  const mcp = createMcpExtension({
    home,
    repoRoot,
    projectTrust: options.projectTrust ?? {
      isTrusted: () => trust.trusted,
      state: () => stateOf(trust.trusted),
      subscribe: () => () => undefined,
    },
    env: options.env ?? {},
    redactor,
    clientVersion: "0.0.0-test",
    launcher: launcher.launcher,
    launchBrowser: () => undefined,
    currentWorkingMessage: () => ui.state().workingMessage,
    ...options.extension,
    clientManager: {
      listChangedDebounceMs: 0,
      loadSdk: async () => {
        sdkLoads += 1;
        return {} as McpClientSdk;
      },
      createConnection: async (config, { signal }) => {
        connected.push(config.name);
        const server = options.servers?.[config.name];
        if (server === undefined) throw new Error(`no fake server ${config.name}`);
        server.connects += 1;
        await server.onConnect?.(config, signal);
        return connectionTo(server);
      },
      ...options.extension?.clientManager,
    },
  });
  const runtime = await createStartupExtensionRuntime({
    mode: "interactive",
    sessionId: "session-1",
    codingAgentHome: home,
    repoRoot,
    cwd: repoRoot,
    noExtensions: true,
    ...(options.cliExtension === undefined ? {} : { cliExtensions: [cliExtension] }),
    builtins: [mcp.descriptor, ...(options.otherBuiltins ?? [])],
    redact: redactor.redact,
    cancelRun: async () => false,
    getUI: (extensionId) => ui.contextFor(extensionId),
    onClearUi: () => ui.clear(),
    onNotice: (notice) => notices.push(`runner: ${notice.message}`),
    onToolDiagnostic: ({ message }) => toolDiagnostics.push(message),
    onRegistryChanged: () => {
      registryChanges += 1;
    },
  });
  const workspace = await createWorkspaceResolver(repoRoot);
  if (!workspace.ok) throw new Error(workspace.message);
  const prepared = await runtime.binding?.prepare({
    workspace: workspace.workspace,
    baseTools: options.baseTools ?? emptyRegistry,
  });
  if (prepared?.ok !== true) throw new Error("the Extension runtime did not start");
  const { active } = prepared;

  const statusOf = () => ui.state().statuses.find(({ key }) => key === "mcp")?.spans;
  return {
    home,
    repoRoot,
    globalPath,
    repoPath,
    mcp,
    runtime,
    active,
    ui,
    redactor,
    trust,
    notices,
    toolDiagnostics,
    connected,
    sdkLoads: () => sdkLoads,
    registryChanges: () => registryChanges,
    toolNames: () =>
      active
        .snapshot()
        .registry.list()
        .map(({ name }) => name),
    status: () => {
      const spans = statusOf();
      return spans === undefined
        ? undefined
        : { text: spans.map(({ text }) => text).join(""), tone: spans[0]?.tone };
    },
    turnStarted: () => {
      active.observeRunEvent({ type: "model_turn_started", runId: "run-1" } as RunEvent);
    },
    run: async (args: string) => {
      await runtime.dispatchCommand("builtin:mcp", "mcp", args);
    },
    complete: async (prefix: string) =>
      (await runtime.getCommandArgumentCompletions("builtin:mcp", "mcp", prefix))?.map(
        ({ value }) => value,
      ) ?? [],
    // The dialog a person would see now, once it is there.
    dialog: async () => {
      await until(() => ui.state().pendingDialogs.length > 0, "a dialog");
      const [dialog] = ui.state().pendingDialogs;
      if (dialog === undefined) throw new Error("no dialog");
      return dialog;
    },
    answer: async (value: string | null) => {
      await until(() => ui.state().pendingDialogs.length > 0, "a dialog");
      const [dialog] = ui.state().pendingDialogs;
      if (dialog === undefined) throw new Error("no dialog");
      const result = ui.resolveDialog(dialog.dialogId, value);
      if (!result.ok) throw new Error(`the dialog refused ${String(value)}`);
    },
    dispose: async () => {
      await runtime.shutdown("quit");
      await rm(sandbox, { recursive: true, force: true });
    },
  };
}

export type McpHarness = Awaited<ReturnType<typeof mcpHarness>>;

export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}
