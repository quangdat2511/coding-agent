import type { ChildProcessLauncher } from "@coding-agent/tools";
import { type AddOnlyRedactor, messageOf } from "../diagnostics.ts";
import type {
  ExtensionAPI,
  ExtensionNotifyLevel,
  ExtensionStyledLine,
  ExtensionToolDefinition,
  ExtensionUIContext,
} from "../extensions/public.ts";
import type { BuiltinExtensionHost, HostedBuiltinExtension } from "../extensions/runtime.ts";
import type { ProjectTrust } from "../trust/project-trust.ts";
import {
  deleteMcpAuthEntry,
  mcpAuthEntryKey,
  readMcpAuthStore,
  statMcpAuthStoreMtime,
} from "./auth-store.ts";
import {
  McpClientManager,
  type McpClientManagerOptions,
  type McpServerSnapshot,
  type McpServerState,
} from "./client-manager.ts";
import { createMcpCommand, type McpCommandPort, type McpServerView } from "./command.ts";
import {
  hasStaticAuthorizationHeader,
  type LoadedMcpConfig,
  loadMcpConfig,
  type McpConfigDiagnostic,
  type McpHttpServerConfig,
  type McpServerConfig,
  setMcpServerEnabled,
} from "./config.ts";
import { createMcpLogger, mcpLogFilePath } from "./logger.ts";
import { runMcpOAuthLogin } from "./oauth-callback.ts";
import { createMcpProgressTracker } from "./render.ts";
import { createMcpResourceTools, type McpResourceRequest } from "./resources.ts";
import { redactedLine, shorten } from "./text.ts";
import { adaptMcpTools } from "./tool-adapter.ts";
import { globalMcpConfigPath, MCP_GATED_RESOURCE_ID } from "./trust.ts";

// `builtin:mcp`, the Built-in Extension that connects a Session to its MCP Servers (ADR 0021). Only
// the interactive path composes it, so `coding-agent run` never reads an MCP file.

export const MCP_EXTENSION_ID = "builtin:mcp";

const STATUS_KEY = "mcp";
const LAST_ERROR_LENGTH = 500;

export interface McpExtensionOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly projectTrust: Pick<ProjectTrust, "isTrusted" | "state">;
  // What `${VAR}` in the MCP Configuration Files reads. Provider credentials are already scrubbed.
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redactor: AddOnlyRedactor;
  readonly clientVersion: string;
  readonly launcher: ChildProcessLauncher;
  // Replaces how `/mcp login` opens the browser, for tests.
  readonly launchBrowser?: (url: string) => void;
  // The working message on screen, whichever Extension set it: `ctx.ui` can only write it.
  readonly currentWorkingMessage: () => string | undefined;
  // Replaces parts of the client manager, for tests.
  readonly clientManager?: Pick<
    McpClientManagerOptions,
    "loadSdk" | "createConnection" | "fetchImpl" | "listChangedDebounceMs" | "reconnectBackoffMs"
  >;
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

export interface McpExtension {
  readonly descriptor: HostedBuiltinExtension;
  // Undefined until `setup()` runs, so also when a User Extension replaces `builtin:mcp`.
  snapshot(): McpExtensionSnapshot | undefined;
}

export function createMcpExtension(options: McpExtensionOptions): McpExtension {
  let snapshot: (() => McpExtensionSnapshot) | undefined;
  return {
    descriptor: {
      id: MCP_EXTENSION_ID,
      replaceable: true,
      setup(api, host) {
        snapshot = setupMcp(api, host, options);
      },
    },
    snapshot: () => snapshot?.(),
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

const usesOAuth = (config: McpServerConfig): config is McpHttpServerConfig =>
  config.transport === "streamable-http" && !hasStaticAuthorizationHeader(config.headers);

// Arguments and queries can hold secrets that no redactor knows.
function targetOf(config: McpServerConfig): string {
  if (config.transport === "stdio") return config.command;
  const { origin, pathname } = new URL(config.url);
  return `${origin}${pathname}`;
}

const toolKey = (server: string, rawName: string): string => `${server}\0${rawName}`;

interface TriedSignIn {
  // The time of the file, which tells cheaply that nothing changed.
  readonly modified: number | undefined;
  readonly token?: string;
  readonly scope?: string;
}

// An Authorization Server may leave the scope out, and then only a request can tell.
function coversScope(granted: string | undefined, required: string | undefined): boolean {
  if (granted === undefined || required === undefined) return true;
  const scopes = new Set(granted.split(/\s+/));
  return required.split(/\s+/).every((scope) => scope === "" || scopes.has(scope));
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
): () => McpExtensionSnapshot {
  const { home, repoRoot, projectTrust, env, redactor } = options;
  const { redact } = redactor;
  const logger = createMcpLogger({ home, redactor });

  let ui: ExtensionUIContext | undefined;
  let started = false;
  let stopped = false;
  let config: LoadedMcpConfig | undefined;
  // By the name each tool is registered under, what the registered definition was made from.
  let registered = new Map<string, string>();
  let fingerprints: ReadonlyMap<string, string> = new Map();
  const reportedWarnings = new Set<string>();
  // Servers that a `/mcp` command is connecting. The command reports their outcome itself.
  const commanded = new Set<string>();
  // The MCP Auth Store as each server that needs a sign-in last tried it.
  const triedSignIns = new Map<string, Promise<TriedSignIn>>();
  const states = new Map<string, McpServerState>();
  let activeLogin: { readonly server: string; readonly abort: AbortController } | undefined;

  // Connections outlive the hook that gave `ui`, which throws once an Extension Reload is over.
  const withUi = (use: (current: ExtensionUIContext) => void): void => {
    if (ui === undefined || stopped) return;
    try {
      use(ui);
    } catch {}
  };
  const notify = (text: string, level: ExtensionNotifyLevel): void =>
    withUi((current) => current.notify(text, level));
  const warnOnce = (text: string): void => {
    if (reportedWarnings.has(text)) return;
    reportedWarnings.add(text);
    notify(text, "warning");
  };

  const manager = new McpClientManager({
    home,
    clientVersion: options.clientVersion,
    redactor,
    logger,
    ...options.clientManager,
    onStateChanged: (server) => {
      const { name, state, requiredScope } = server;
      const previous = states.get(name);
      states.set(name, state);
      // A token saved while the server connects is new to it. One that the server refused for its
      // scope, or stopped accepting later, is not.
      const connecting = state === "connecting" || state === "reconnecting";
      const refused =
        state === "auth_required" && (requiredScope !== undefined || previous === "connected");
      if (connecting || refused) triedSignIns.set(name, readSignIn(server));
      syncTools();
      showStatus();
    },
    onToolsChanged: () => syncTools(),
    onNotice: (level, message, { server, event }) => {
      const reportedByCommand = event === "connect_failed" || event === "auth_required";
      if (reportedByCommand && commanded.has(server)) return;
      notify(message, level);
    },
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

  // Reconnects the servers that wait for a sign-in when another Session or Worktree has saved
  // tokens for them since they last tried (ADR 0021 §3.4).
  async function reconnectSignedIn(only?: string): Promise<void> {
    const waiting = manager
      .getAllSnapshots()
      .filter(({ name, state }) => state === "auth_required" && (only ?? name) === name);
    if (waiting.length === 0) return;
    const modified = await statMcpAuthStoreMtime(home);
    await Promise.all(
      waiting.map(async (server) => {
        const { name, requiredScope } = server;
        const tried = await triedSignIns.get(name);
        if (tried?.modified === modified) return;
        const found = await readSignIn(server);
        // Another caller may have reconnected the server meanwhile.
        if (manager.getServerSnapshot(name)?.state !== "auth_required") return;
        // The same token again: the file changed for another server.
        triedSignIns.set(name, Promise.resolve(found));
        if (found.token === undefined || found.token === tried?.token) return;
        if (!coversScope(found.scope, requiredScope)) return;
        await manager.reconnectServer(name).catch(() => undefined);
      }),
    );
  }

  async function readSignIn({ name, config: server }: McpServerSnapshot): Promise<TriedSignIn> {
    if (!usesOAuth(server)) return { modified: undefined };
    const store = await readMcpAuthStore(home, { redactor });
    if (store.status !== "loaded") return { modified: undefined };
    const tokens = store.entries.get(mcpAuthEntryKey(name, server.url))?.tokens;
    return {
      modified: store.mtimeMs,
      ...(tokens === undefined ? {} : { token: tokens.accessToken }),
      ...(tokens?.scope === undefined ? {} : { scope: tokens.scope }),
    };
  }

  async function signedInServers(): Promise<ReadonlySet<string>> {
    const store = await readMcpAuthStore(home, { redactor });
    if (store.status !== "loaded") return new Set();
    return new Set(
      manager
        .getAllSnapshots()
        .filter(
          ({ name, config: server }) =>
            usesOAuth(server) &&
            store.entries.get(mcpAuthEntryKey(name, server.url))?.tokens !== undefined,
        )
        .map(({ name }) => name),
    );
  }

  // A tool stays registered while its server waits for a sign-in, so a call may find new tokens.
  async function beforeRequest(server: string, signal: AbortSignal): Promise<void> {
    if (manager.getServerSnapshot(server)?.state !== "auth_required") return;
    await unlessAborted(reconnectSignedIn(server), signal);
  }

  const liveFingerprint = (server: string, rawName: string): string | undefined =>
    fingerprints.get(toolKey(server, rawName));

  const cursorOf = ({ params: { cursor } }: McpResourceRequest) =>
    cursor === undefined ? undefined : { cursor };

  const resourceTools = createMcpResourceTools({
    port: {
      servers: () =>
        manager.getAllSnapshots().map(({ name, state, supportsResources }) => ({
          name,
          connected: state === "connected",
          supportsResources,
        })),
      async listResources(request) {
        const { server, signal, onProgress } = request;
        await beforeRequest(server, signal);
        return manager.listResources(server, cursorOf(request), { signal, onProgress });
      },
      async listResourceTemplates(request) {
        const { server, signal, onProgress } = request;
        await beforeRequest(server, signal);
        return manager.listResourceTemplates(server, cursorOf(request), { signal, onProgress });
      },
      async readResource({ server, params: { uri = "" }, signal, onProgress }) {
        await beforeRequest(server, signal);
        return manager.readResource(server, { uri }, { signal, onProgress });
      },
    },
    redact,
    progress,
  });

  // Makes the registered tools match what the servers list now, in one update. An unchanged tool is
  // left alone, because registering it again would drop the wrappers of other Extensions.
  function syncTools(): void {
    if (stopped) return;
    const snapshots = manager.getAllSnapshots();
    const { tools, warnings } = adaptMcpTools(
      snapshots.map(({ name, tools: listed }) => ({ server: name, tools: listed })),
      {
        port: {
          liveFingerprint,
          async callTool({ server, rawName, fingerprint, signal, onProgress, ...request }) {
            await beforeRequest(server, signal);
            return manager.callTool(
              server,
              { name: rawName, arguments: { ...request.arguments } },
              {
                signal,
                onProgress,
                beforeSend: () => {
                  if (liveFingerprint(server, rawName) === fingerprint) return;
                  throw new Error("the tool was changed or removed; retry in a new Agent Run");
                },
              },
            );
          },
        },
        redact,
        isForeignTool: host.isForeignTool,
        progress,
      },
    );
    fingerprints = new Map(
      tools.map(({ server, rawName, fingerprint }) => [toolKey(server, rawName), fingerprint]),
    );
    for (const warning of warnings) warnOnce(warning);

    const wanted = new Map<string, { basis: string; definition: ExtensionToolDefinition }>();
    for (const { server, rawName, fingerprint, annotations, definition } of tools) {
      const basis = JSON.stringify([server, rawName, fingerprint, annotations]);
      wanted.set(definition.name, { basis, definition });
    }
    if (
      snapshots.some(({ state, supportsResources }) => state === "connected" && supportsResources)
    ) {
      for (const definition of resourceTools) {
        if (host.isForeignTool(definition.name)) {
          warnOnce(`The tool "${definition.name}" was skipped: another Extension owns the name`);
        } else {
          wanted.set(definition.name, { basis: "resources", definition });
        }
      }
    }

    const unregister = [...registered.keys()].filter((name) => !wanted.has(name));
    const register = [...wanted]
      .filter(([name, { basis }]) => registered.get(name) !== basis)
      .map(([, { definition }]) => definition);
    if (unregister.length === 0 && register.length === 0) return;
    try {
      host.updateTools({ unregister, register });
      registered = new Map([...wanted].map(([name, { basis }]) => [name, basis]));
    } catch (error) {
      logger.logEvent("*", "error", `the tools could not be updated: ${messageOf(error)}`);
      warnOnce(`The MCP tools could not be updated. See ${logger.logPath}`);
    }
  }

  const loadConfig = (isReload: boolean): Promise<LoadedMcpConfig> =>
    loadMcpConfig({ home, repoRoot, projectTrust, isReload, env, redactor });

  // Runs a connection that a `/mcp` command asked for. A failed one stays in the server's state.
  async function connectFor(server: string, connect: () => Promise<unknown>): Promise<void> {
    commanded.add(server);
    try {
      await connect();
    } catch {
    } finally {
      commanded.delete(server);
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
        winning: server.source,
      },
    };
  }

  const servers = (): readonly McpServerView[] => manager.getAllSnapshots().map(viewOf);

  const port: McpCommandPort = {
    globalConfigPath: globalMcpConfigPath(home),
    logPath: mcpLogFilePath(home),
    servers,
    isRepoTrusted: () => projectTrust.isTrusted(MCP_GATED_RESOURCE_ID),
    signedInServers,
    reconnect: (server) => connectFor(server, () => manager.reconnectServer(server)),
    async setEnabled(server, enabled, scope) {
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
      const deleted = await deleteMcpAuthEntry(home, mcpAuthEntryKey(server, current.config.url), {
        redactor,
      });
      if (!deleted.ok) {
        return {
          ok: false,
          message: deleted.code === "unreadable" ? deleted.notice : deleted.message,
        };
      }
      await manager.disconnectServer(server);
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
    config = await loadConfig(reason === "reload");
    if (stopped) return;
    for (const { message } of config.diagnostics) notify(message, "warning");
    for (const notice of config.notices) notify(notice, "warning");
    // Not awaited: a server that is slow to connect must not hold up the Session.
    void manager.start(config.servers).catch((error: unknown) => {
      logger.logEvent("*", "error", `the MCP client did not load: ${messageOf(error)}`);
      notify(`The MCP client could not be loaded. See ${logger.logPath}`, "error");
    });
    showStatus();
  });

  // The start of a turn, as Extensions see it.
  api.on("run_event", ({ type }) => {
    if (type === "model_turn_started") void reconnectSignedIn().catch(() => undefined);
  });

  api.on("session_shutdown", async ({ reason }) => {
    activeLogin?.abort.abort();
    if (reason === "quit" || reason === "reload") stopped = true;
    await manager.shutdown(reason);
  });

  return () => ({
    logFilePath: logger.logPath,
    configDiagnostics: config?.diagnostics ?? [],
    servers: servers().map(({ name, transport, state, enabled, toolNames, lastError }) => ({
      name,
      transport,
      state,
      enabled,
      toolCount: toolNames.length,
      ...(lastError === undefined ? {} : { lastError }),
    })),
  });
}
