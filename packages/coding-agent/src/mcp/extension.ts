import type { ChildProcessLauncher } from "@coding-agent/tools";
import { type AddOnlyRedactor, messageOf } from "../diagnostics.ts";
import type {
  ExtensionAPI,
  ExtensionNotifyLevel,
  ExtensionStyledLine,
  ExtensionUIContext,
} from "../extensions/public.ts";
import type { BuiltinExtensionHost, HostedBuiltinExtension } from "../extensions/runtime.ts";
import type { ProjectTrust } from "../trust/project-trust.ts";
import { deleteMcpAuthEntry, mcpAuthEntryKey } from "./auth-store.ts";
import {
  McpClientManager,
  type McpClientManagerOptions,
  type McpServerSnapshot,
  type McpServerState,
} from "./client-manager.ts";
import {
  clientManagedServerMessage,
  createMcpCommand,
  type McpCommandPort,
  type McpServerView,
} from "./command.ts";
import {
  type LoadedMcpConfig,
  loadMcpConfig,
  type McpConfigDiagnostic,
  type McpConfigScope,
  type McpServerConfig,
  setMcpServerEnabled,
} from "./config.ts";
import { createMcpLogger, mcpLogFilePath } from "./logger.ts";
import { runMcpOAuthLogin } from "./oauth-callback.ts";
import { createMcpProgressTracker } from "./render.ts";
import { createMcpSignIns, usesOAuth } from "./sign-ins.ts";
import { redactedLine, shorten } from "./text.ts";
import { createMcpToolSync } from "./tool-sync.ts";
import { globalMcpConfigPath, MCP_GATED_RESOURCE_ID, MCP_UNTRUSTED_REPO_NOTICE } from "./trust.ts";
import { createMcpServersWait, type McpServersWait } from "./wait.ts";

// `builtin:mcp`, the Built-in Extension that connects a Session to its MCP Servers (ADR 0021). Only
// `openSession` composes it, so `coding-agent run` never reads an MCP Configuration File.

export const MCP_EXTENSION_ID = "builtin:mcp";

export const CLIENT_MCP_DISABLED_NOTICE =
  "MCP servers from the Client ignored: MCP is disabled (--no-mcp).";
export const CLIENT_MCP_REPLACED_NOTICE =
  "MCP servers from the Client ignored: builtin:mcp was replaced by a User Extension.";

const STATUS_KEY = "mcp";
const LAST_ERROR_LENGTH = 500;

export interface McpExtensionOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly projectTrust: Pick<ProjectTrust, "isTrusted" | "state" | "subscribe">;
  // What `${VAR}` in the MCP Configuration Files reads. Provider credentials are already scrubbed.
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redactor: AddOnlyRedactor;
  readonly clientVersion: string;
  readonly launcher: ChildProcessLauncher;
  // Replaces how `/mcp login` opens the browser, for tests.
  readonly launchBrowser?: (url: string) => void;
  // The working message on screen, whichever Extension set it: `ctx.ui` can only write it.
  readonly currentWorkingMessage: () => string | undefined;
  // Non-blocking internal diagnostic sink (ADR 0022 §7.3; never on public ExtensionAPI).
  readonly onDiagnostic?: (event: McpDiagnosticEvent) => void;
  // False where nobody can run `/mcp login`, in one-shot mode: a server that needs sign-in then
  // counts as failed (ADR 0026 §5). Defaults to true.
  readonly signInPossible?: boolean;
  // False where a Client with a UI cannot show a text field (ADR 0028 §6): `/mcp login` then waits
  // for the browser alone. Defaults to true.
  readonly textFields?: boolean;
  // Already validated and finalized servers given by the Client when the Session opened (ADR 0025 §8).
  readonly clientServers?: ReadonlyMap<string, McpServerConfig>;
  // How long an Agent Run waits before a notice names the servers it waits for, for tests.
  readonly waitNoticeMs?: number;
  // Replaces parts of the client manager, for tests.
  readonly clientManager?: Pick<
    McpClientManagerOptions,
    "loadSdk" | "createConnection" | "fetchImpl" | "listChangedDebounceMs" | "reconnectBackoffMs"
  >;
}

/** Redacted, value-free diagnostic event emitted by `builtin:mcp` into `DiagnosticStore`. */
export interface McpDiagnosticEvent {
  readonly severity: "info" | "warning" | "error";
  readonly phase: "startup" | "reload" | "runtime";
  readonly code: string;
  readonly message: string;
  readonly scope?: McpConfigScope;
  readonly server?: string;
  readonly path?: string;
}

/** A value-free description for diagnostics: no environment, header, argument or token. */
export interface McpExtensionSnapshot {
  readonly logFilePath: string;
  readonly configDiagnostics: readonly McpConfigDiagnostic[];
  readonly servers: readonly {
    readonly name: string;
    readonly transport: McpServerConfig["transport"];
    readonly state: McpServerState;
    readonly enabled: boolean;
    readonly toolCount: number;
    readonly lastError?: string;
  }[];
}

/** Redacted read-only diagnostics snapshot for `/debug` and Bug Reports (ADR 0022 §7.3). */
export interface McpDiagnosticsSnapshot {
  readonly replaced: boolean;
  readonly disabledByFlag: boolean;
  readonly logFilePath?: string;
  readonly configDiagnostics: readonly McpConfigDiagnostic[];
  readonly servers: McpExtensionSnapshot["servers"];
}

export function createDisabledMcpDiagnosticsSnapshot(): McpDiagnosticsSnapshot {
  return {
    replaced: false,
    disabledByFlag: true,
    configDiagnostics: [],
    servers: [],
  };
}

export interface McpExtension {
  readonly descriptor: HostedBuiltinExtension;
  // Undefined until `setup()` runs, so also when a User Extension replaces `builtin:mcp`.
  snapshot(): McpExtensionSnapshot | undefined;
  getDiagnosticsSnapshot(state?: {
    readonly replaced?: boolean;
    readonly disabledByFlag?: boolean;
  }): McpDiagnosticsSnapshot;
  // Waits until each server of the current load has connected or failed, for an Agent Run of a
  // Client that waits (ADR 0025 §8). Undefined when nothing is to wait for, also when no load runs.
  waitForServers(signal: AbortSignal): Promise<void> | undefined;
}

export function createMcpExtension(options: McpExtensionOptions): McpExtension {
  let snapshot: (() => McpExtensionSnapshot) | undefined;
  // The wait of the load that runs now. A `/reload` sets up the next one.
  let wait: McpServersWait | undefined;
  const fallbackLogPath = mcpLogFilePath(options.home);
  return {
    descriptor: {
      id: MCP_EXTENSION_ID,
      replaceable: true,
      setup(api, host) {
        wait?.stop();
        const load = setupMcp(api, host, options);
        snapshot = load.snapshot;
        wait = load.wait;
      },
    },
    waitForServers: (signal) => wait?.wait(signal),
    snapshot: () => snapshot?.(),
    getDiagnosticsSnapshot: (state) => {
      const current = snapshot?.();
      const disabledByFlag = state?.disabledByFlag ?? false;
      const replaced = state?.replaced ?? (!disabledByFlag && current === undefined);
      if (disabledByFlag || replaced || current === undefined) {
        return {
          replaced,
          disabledByFlag,
          ...(disabledByFlag ? {} : { logFilePath: fallbackLogPath }),
          configDiagnostics: [],
          servers: [],
        };
      }
      return {
        replaced,
        disabledByFlag,
        logFilePath: current.logFilePath,
        configDiagnostics: current.configDiagnostics,
        servers: current.servers,
      };
    },
  };
}

// The footer's summary (ADR 0021 §7.3). Disabled servers are not in the counts.
export function mcpStatusLine(
  servers: readonly Pick<McpServerSnapshot, "config" | "state">[],
): ExtensionStyledLine | undefined {
  if (servers.length === 0) return undefined;
  const enabled = servers.filter(({ config }) => config.enabled);
  if (enabled.length === 0) {
    return [{ text: `MCP: 0/0 (${servers.length} disabled)`, tone: "meta" }];
  }
  const count = (state: McpServerState) =>
    enabled.filter((server) => server.state === state).length;
  const failed = count("failed");
  const auth = count("auth_required");
  const problems = [
    ...(failed > 0 ? [`${failed} err`] : []),
    ...(auth > 0 ? [`${auth} auth`] : []),
  ];
  return [
    {
      text: `MCP: ${count("connected")}/${enabled.length}${
        problems.length === 0 ? "" : ` (${problems.join(", ")})`
      }`,
      tone: failed > 0 ? "error" : auth > 0 ? "warning" : "meta",
    },
  ];
}

// Arguments and queries can hold secrets that no redactor knows.
function targetOf(config: McpServerConfig): string {
  if (config.transport === "stdio") return config.command;
  const { origin, pathname } = new URL(config.url);
  return `${origin}${pathname}`;
}

async function unlessAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  const aborted = Promise.withResolvers<void>();
  const onAbort = () => aborted.resolve();
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// One load of the Extension. An Extension Reload stops it and sets up another.
function setupMcp(
  api: ExtensionAPI,
  host: BuiltinExtensionHost,
  options: McpExtensionOptions,
): { readonly snapshot: () => McpExtensionSnapshot; readonly wait: McpServersWait } {
  const { home, repoRoot, projectTrust, env, redactor } = options;
  const { redact } = redactor;
  const logger = createMcpLogger({ home, redactor });

  let ui: ExtensionUIContext | undefined;
  let started = false;
  let stopped = false;
  let config: LoadedMcpConfig | undefined;
  const reportedWarnings = new Set<string>();
  // How many `/mcp` commands are connecting each server. They report its outcome themselves.
  const commanded = new Map<string, number>();
  // Whether this load has said that it skipped the Repository MCP Configuration File.
  let skipReported = false;
  let activeLogin: { readonly server: string; readonly abort: AbortController } | undefined;

  // Connections outlive the hook that gave `ui`, which throws once an Extension Reload is over.
  const withUi = (use: (current: ExtensionUIContext) => void): void => {
    if (ui === undefined || stopped) return;
    try {
      use(ui);
    } catch {}
  };
  const emitDiagnostic = (event: McpDiagnosticEvent): void => {
    try {
      options.onDiagnostic?.({
        ...event,
        message: redactedLine(event.message, redact),
      });
    } catch {
      // Diagnostic sinks are strictly non-blocking and must never break MCP lifecycle.
    }
  };
  const notify = (text: string, level: ExtensionNotifyLevel): void =>
    withUi((current) => current.notify(text, level));
  const warnOnce = (text: string): void => {
    if (reportedWarnings.has(text)) return;
    reportedWarnings.add(text);
    emitDiagnostic({
      severity: "warning",
      phase: "runtime",
      code: "mcp_tool_warning",
      message: text,
    });
    notify(text, "warning");
  };

  const manager = new McpClientManager({
    home,
    clientVersion: options.clientVersion,
    redactor,
    logger,
    ...options.clientManager,
    onStateChanged: (server) => {
      signIns.observe(server);
      syncTools();
      showStatus();
      wait.changed();
    },
    onToolsChanged: () => syncTools(),
    onNotice: (noticeLevel, noticeText, { server, event }) => {
      const signInFails = options.signInPossible === false && event === "auth_required";
      const level = signInFails ? "error" : noticeLevel;
      const message = signInFails ? redactedLine(signInFailsNotice(server), redact) : noticeText;
      emitDiagnostic({
        severity: level === "error" ? "error" : level === "warning" ? "warning" : "info",
        phase: "runtime",
        code: event,
        message,
        server,
      });
      const reportedByCommand = event === "connect_failed" || event === "auth_required";
      if (reportedByCommand && commanded.has(server)) return;
      notify(message, level);
    },
  });
  const signIns = createMcpSignIns({ home, redactor, manager });
  const wait = createMcpServersWait({
    servers: () => manager.getAllSnapshots(),
    onWaiting: (names) =>
      notify(
        redactedLine(`Waiting for MCP servers to connect: ${names.join(", ")}.`, redact),
        "info",
      ),
    ...(options.waitNoticeMs === undefined ? {} : { noticeAfterMs: options.waitNoticeMs }),
  });

  function showStatus(): void {
    withUi((current) => current.setStatus(STATUS_KEY, mcpStatusLine(manager.getAllSnapshots())));
  }

  const progress = createMcpProgressTracker({
    workingMessage: {
      current: options.currentWorkingMessage,
      set: (text) => ui?.setWorkingMessage(text),
    },
    redact,
  });

  // A tool stays registered while its server waits for a sign-in, so a call may find new tokens.
  async function beforeRequest(server: string, signal: AbortSignal): Promise<void> {
    if (manager.getServerSnapshot(server)?.state !== "auth_required") return;
    await unlessAborted(signIns.reconnectSignedIn(server), signal);
  }

  const updateTools = createMcpToolSync({
    manager,
    host,
    redact,
    progress,
    logger,
    beforeRequest,
    warnOnce,
  });
  function syncTools(): void {
    if (!stopped) updateTools();
  }

  const loadConfig = (isReload: boolean): Promise<LoadedMcpConfig> =>
    loadMcpConfig({
      home,
      repoRoot,
      projectTrust,
      isReload,
      env,
      redactor,
      ...(options.clientServers === undefined ? {} : { clientServers: options.clientServers }),
    });

  // Esc in the Trust dialog answers "later", which no `/reload` follows, so the notice of the
  // skipped file comes from here (ADR 0021 §2.4). Every other answer is reported by its reload.
  function reportSkipAfterLater(): void {
    if (skipReported || config?.repoSkippedUntrusted !== true) return;
    const { decision, ask, resources } = projectTrust.state();
    if (decision !== "undecided" || ask) return;
    // A `/reload` looks for the file again before it stops this load.
    if (!resources.some(({ id }) => id === MCP_GATED_RESOURCE_ID)) return;
    skipReported = true;
    emitDiagnostic({
      severity: "warning",
      phase: "runtime",
      code: "mcp_repo_untrusted",
      message: MCP_UNTRUSTED_REPO_NOTICE,
      scope: "repo",
      ...(config?.repoPath === undefined ? {} : { path: config.repoPath }),
    });
    notify(MCP_UNTRUSTED_REPO_NOTICE, "warning");
  }
  const unsubscribeTrust = projectTrust.subscribe(reportSkipAfterLater);

  // Runs a connection that a `/mcp` command asked for. A failed one stays in the server's state.
  async function connectFor(server: string, connect: () => Promise<unknown>): Promise<void> {
    commanded.set(server, (commanded.get(server) ?? 0) + 1);
    try {
      await connect();
    } catch {
    } finally {
      const others = (commanded.get(server) ?? 1) - 1;
      if (others === 0) commanded.delete(server);
      else commanded.set(server, others);
      showStatus();
    }
  }

  function viewOf(snapshot: McpServerSnapshot): McpServerView {
    const { name, config: server, state, tools, lastError } = snapshot;
    return {
      name,
      transport: server.transport,
      target: redactedLine(targetOf(server), redact),
      state,
      enabled: server.enabled,
      toolNames: tools.map((tool) => redactedLine(tool.name, redact)),
      ...(lastError === undefined || state === "connected"
        ? {}
        : { lastError: shorten(redactedLine(lastError, redact), LAST_ERROR_LENGTH) }),
      usesOAuth: usesOAuth(server),
      source: config?.serverSources.get(name) ?? {
        global: server.source === "global",
        repo: server.source === "repo",
        ...(server.source === "client" ? { client: true } : {}),
        winning: server.source,
      },
    };
  }

  const servers = (): readonly McpServerView[] => manager.getAllSnapshots().map(viewOf);

  const port: McpCommandPort = {
    ...(options.textFields === undefined ? {} : { textFields: options.textFields }),
    globalConfigPath: globalMcpConfigPath(home),
    logPath: mcpLogFilePath(home),
    servers,
    isRepoTrusted: () => projectTrust.isTrusted(MCP_GATED_RESOURCE_ID),
    signedInServers: signIns.signedInServers,
    reconnect: (server) => connectFor(server, () => manager.reconnectServer(server)),
    async setEnabled(server, enabled, scope) {
      if (manager.getServerSnapshot(server)?.config.source === "client") {
        return {
          ok: false,
          message: clientManagedServerMessage(server, enabled ? "enable" : "disable"),
        };
      }
      const saved = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server,
        enabled,
        ...(scope === undefined ? {} : { scope }),
      });
      if (!saved.ok) return { ok: false, message: saved.message };
      // What the file says now decides, because the other tier can override the one just written.
      config = await loadConfig(false);
      const next = config.servers.get(server);
      if (next === undefined) {
        const problem = config.diagnostics.find((found) => found.server === server);
        return {
          ok: false,
          message: problem?.message ?? `MCP server "${server}" is no longer configured.`,
        };
      }
      if (next.enabled === enabled) {
        await connectFor(server, () => manager.updateServerConfig(next));
      }
      return { ok: true, notices: saved.notices };
    },
    async login(server, { signal, ...prompts }) {
      if (activeLogin !== undefined) return { status: "busy", server: activeLogin.server };
      const current = manager.getServerSnapshot(server);
      if (current === undefined || !usesOAuth(current.config)) {
        return { status: "error", message: "the server does not sign in with OAuth" };
      }
      const { url, oauth } = current.config;
      const abort = new AbortController();
      activeLogin = { server, abort };
      try {
        const result = await runMcpOAuthLogin({
          home,
          serverName: server,
          serverUrl: url,
          ...(oauth === undefined ? {} : { oauth }),
          ...(current.requiredScope === undefined
            ? {}
            : { wwwAuthenticateScope: current.requiredScope }),
          ...prompts,
          ...(options.launchBrowser === undefined ? {} : { launchBrowser: options.launchBrowser }),
          launcher: options.launcher,
          env,
          signal: AbortSignal.any([signal, abort.signal]),
          ...(options.clientManager?.fetchImpl === undefined
            ? {}
            : { fetchImpl: options.clientManager.fetchImpl }),
          redactor,
        });
        // `/mcp disable` can run during the sign-in.
        const enabled = manager.getServerSnapshot(server)?.config.enabled === true;
        if (result.status === "authenticated" && enabled) {
          await connectFor(server, () => manager.reconnectServer(server));
        }
        return result;
      } finally {
        activeLogin = undefined;
      }
    },
    async logout(server) {
      const current = manager.getServerSnapshot(server);
      if (current === undefined || !usesOAuth(current.config)) {
        return { ok: false, message: `MCP server "${server}" does not sign in with OAuth.` };
      }
      if (activeLogin?.server === server) activeLogin.abort.abort();
      // Ending the session on the server needs the token, so the connection closes before the token
      // is deleted. Closing is bounded in time and never fails, so the deletion always follows.
      await manager.disconnectServer(server);
      const deleted = await deleteMcpAuthEntry(home, mcpAuthEntryKey(server, current.config.url), {
        redactor,
      });
      if (!deleted.ok) {
        return {
          ok: false,
          message: deleted.code === "unreadable" ? deleted.notice : deleted.message,
        };
      }
      return { ok: true };
    },
  };

  api.registerCommand("mcp", createMcpCommand(port));

  api.on("session_start", async ({ reason }, ctx) => {
    ui = ctx.ui;
    if (started) {
      // `/new` and `/resume` keep the connections, but clear what Extensions put on screen.
      showStatus();
      return;
    }
    started = true;
    const phase = reason === "reload" ? "reload" : "startup";
    wait.loading();
    try {
      config = await loadConfig(reason === "reload");
    } catch (error) {
      // No server starts, so no Agent Run waits for one.
      wait.connected();
      throw error;
    }
    if (stopped) return;
    for (const diag of config.diagnostics) {
      const path = diag.scope === "repo" ? config.repoPath : config.globalPath;
      emitDiagnostic({
        severity: "warning",
        phase,
        code: "mcp_config",
        message: diag.message,
        scope: diag.scope,
        ...(diag.server === undefined ? {} : { server: diag.server }),
        ...(path === undefined ? {} : { path }),
      });
      notify(diag.message, "warning");
    }
    for (const notice of config.notices) {
      emitDiagnostic({
        severity: "warning",
        phase,
        code: notice === MCP_UNTRUSTED_REPO_NOTICE ? "mcp_repo_untrusted" : "mcp_notice",
        message: notice,
      });
      notify(notice, "warning");
    }
    skipReported = config.notices.includes(MCP_UNTRUSTED_REPO_NOTICE);
    // The dialog can be answered while the files are read.
    reportSkipAfterLater();
    // Not awaited: a server that is slow to connect must not hold up the Session. A Client that
    // waits does so before each Agent Run, through `waitForServers`.
    wait.connecting();
    const connecting = manager.start(config.servers);
    void connecting.finally(() => wait.connected()).catch(() => undefined);
    void connecting.catch((error: unknown) => {
      const detail = `The MCP client could not be loaded: ${messageOf(error)}`;
      logger.logEvent("*", "error", `the MCP client did not load: ${messageOf(error)}`);
      emitDiagnostic({
        severity: "error",
        phase: "runtime",
        code: "mcp_start_failed",
        message: detail,
        path: logger.logPath,
      });
      notify(`The MCP client could not be loaded. See ${logger.logPath}`, "error");
    });
    showStatus();
  });

  // The start of a turn, as Extensions see it.
  api.on("run_event", ({ type }) => {
    if (type === "model_turn_started") void signIns.reconnectSignedIn().catch(() => undefined);
  });

  api.on("session_shutdown", async ({ reason }) => {
    activeLogin?.abort.abort();
    if (reason === "quit" || reason === "reload") {
      stopped = true;
      wait.stop();
      unsubscribeTrust();
    }
    await manager.shutdown(reason);
  });

  const snapshot = (): McpExtensionSnapshot => ({
    logFilePath: logger.logPath,
    configDiagnostics: (config?.diagnostics ?? []).map((diag) => ({
      ...diag,
      message: redactedLine(diag.message, redact),
    })),
    servers: servers().map(({ name, transport, state, enabled, toolNames, lastError }) => ({
      name,
      transport,
      state,
      enabled,
      toolCount: toolNames.length,
      ...(lastError === undefined ? {} : { lastError }),
    })),
  });
  return { snapshot, wait };
}

// Where nobody can sign in, a server that needs it counts as failed (ADR 0026 §5).
export function signInFailsNotice(server: string): string {
  return `MCP server "${server}" needs sign-in, which is not possible here, so it counts as failed. Sign in with /mcp login ${server} in the TUI.`;
}
