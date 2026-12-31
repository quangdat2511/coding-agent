import type {
  CallToolResult,
  Client,
  ListResourcesResult,
  ListResourceTemplatesResult,
  McpSubscription,
  Progress,
  ProtocolEra,
  ReadResourceResult,
  SdkLogger,
  ServerCapabilities,
  Tool,
  Transport,
} from "@modelcontextprotocol/client";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { messageOf } from "../diagnostics.ts";
import {
  DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS,
  DEFAULT_MCP_TIMEOUT_SECONDS,
  MAX_MCP_CONNECT_TIMEOUT_SECONDS,
  type McpServerConfig,
} from "./config.ts";
import {
  createMcpHttpTransport,
  DEFAULT_HTTP_DELETE_TIMEOUT_MS,
  findMcpSessionExpiredError,
  McpAuthRequiredError,
  type McpAuthRequiredInfo,
  type McpHttpTransportHandle,
} from "./http-transport.ts";
import type { McpLogger } from "./logger.ts";
import type { FetchLike } from "./oauth.ts";
import { loadMcpClientSdk, type McpClientSdk } from "./sdk.ts";
import { McpStdioTransport } from "./stdio-transport.ts";

export const DEFAULT_MAX_CONCURRENT_CONNECTS = 6;
export const DEFAULT_MAX_PER_SERVER_INFLIGHT = 4;
export const DEFAULT_MAX_GLOBAL_INFLIGHT = 16;
export const DEFAULT_MAX_CALL_TOTAL_TIMEOUT_MS = 600_000;
export const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 250;
export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000];
export const DEFAULT_SHUTDOWN_BUDGET_MS = 4_000;
export const DEFAULT_NOTICE_RATE_LIMIT_MS = 10_000;

export type McpServerState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "auth_required"
  | "failed"
  | "closed";

export type McpShutdownReason = "new" | "resume" | "quit" | "reload";

export class McpTimeoutError extends Error {
  // Matches `mapMcpError` (`packages/coding-agent/src/mcp/serialize.ts`) so tool/resource adapters
  // classify MCP request timeouts as Agent Core `TIMEOUT`.
  readonly code = "REQUEST_TIMEOUT" as const;
  readonly serverName: string;

  constructor(serverName: string, message?: string) {
    super(message ?? `MCP request to "${serverName}" timed out`);
    this.name = "TimeoutError";
    this.serverName = serverName;
  }
}

export class McpAbortError extends Error {
  readonly serverName: string;

  constructor(serverName: string, message?: string) {
    super(message ?? `MCP request to "${serverName}" was cancelled`);
    // Matches `mapMcpError` (`packages/coding-agent/src/mcp/serialize.ts`) -> Agent Core `SIGNAL`.
    this.name = "AbortError";
    this.serverName = serverName;
  }
}

export class McpServerUnavailableError extends Error {
  readonly serverName: string;
  readonly state: McpServerState;

  constructor(serverName: string, state: McpServerState, message?: string) {
    super(message ?? `MCP server "${serverName}" is currently ${state}`);
    this.name = "McpServerUnavailableError";
    this.serverName = serverName;
    this.state = state;
  }
}

export interface McpServerSnapshot {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly state: McpServerState;
  readonly tools: readonly Tool[];
  readonly capabilities?: ServerCapabilities;
  readonly protocolEra?: ProtocolEra;
  readonly lastError?: string;
  readonly requiredScope?: string;
  readonly generation: number;
  readonly reconnectAttempt: number;
  readonly supportsResources: boolean;
}

export interface McpToolsDelta {
  readonly added: number;
  readonly removed: number;
}

export interface McpNoticeSource {
  readonly server: string;
  readonly event:
    | "connect_failed"
    | "auth_required"
    | "unexpected_disconnect"
    | "reconnect_exhausted"
    | "store_error"
    | "tools_changed";
}

export interface McpCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  // Runs once the request has left the queue, right before each send. A throw refuses the request.
  readonly beforeSend?: () => void;
  readonly onProgress?: (progress: Progress) => void;
}

export interface McpConnectionHandlers {
  readonly onUnexpectedClose: () => void;
  readonly onToolsListChanged: () => void;
  readonly onAuthRequired: (info: McpAuthRequiredInfo) => void;
}

export interface McpRequestOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxTotalTimeoutMs: number;
  readonly onprogress?: (progress: Progress) => void;
}

export interface McpManagedConnection {
  readonly capabilities?: ServerCapabilities;
  readonly protocolEra?: ProtocolEra;
  listTools(options?: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<Tool[]>;
  callTool(
    params: { readonly name: string; readonly arguments?: Record<string, unknown> },
    options: McpRequestOptions,
  ): Promise<CallToolResult>;
  listResources(
    params: { readonly cursor?: string } | undefined,
    options: McpRequestOptions,
  ): Promise<ListResourcesResult>;
  listResourceTemplates(
    params: { readonly cursor?: string } | undefined,
    options: McpRequestOptions,
  ): Promise<ListResourceTemplatesResult>;
  readResource(
    params: { readonly uri: string },
    options: McpRequestOptions,
  ): Promise<ReadResourceResult>;
  setHandlers(handlers: McpConnectionHandlers): void;
  close(options?: { readonly deleteTimeoutMs?: number }): Promise<void>;
}

export interface DualSlotRequestQueueOptions {
  readonly maxPerServer?: number;
  readonly maxGlobal?: number;
  readonly now?: () => number;
}

interface QueuedWaiter {
  readonly serverName: string;
  readonly enqueuedAt: number;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
  resolve: (remainingMs: number) => void;
  reject: (error: Error) => void;
  settled: boolean;
}

/**
 * Deadlock-free dual-slot FIFO request queue (ADR 0021 §5.2):
 * 1. Queue wait counts toward timeout.
 * 2. Aborted waiters are evicted immediately and never dispatched.
 * 3. Both per-server and global slots are acquired atomically and released on every exit path.
 * 4. Server close immediately rejects queued waiters without waiting.
 */
export class DualSlotRequestQueue {
  private readonly _maxPerServer: number;
  private readonly _maxGlobal: number;
  private readonly _now: () => number;
  private _globalActive = 0;
  private readonly _perServerActive = new Map<string, number>();
  private readonly _waiters: QueuedWaiter[] = [];

  constructor(options: DualSlotRequestQueueOptions = {}) {
    this._maxPerServer = Math.max(1, options.maxPerServer ?? DEFAULT_MAX_PER_SERVER_INFLIGHT);
    this._maxGlobal = Math.max(1, options.maxGlobal ?? DEFAULT_MAX_GLOBAL_INFLIGHT);
    this._now = options.now ?? Date.now;
  }

  get activeGlobal(): number {
    return this._globalActive;
  }

  activeForServer(serverName: string): number {
    return this._perServerActive.get(serverName) ?? 0;
  }

  get queuedCount(): number {
    return this._waiters.length;
  }

  async run<T>(
    serverName: string,
    options: { readonly timeoutMs: number; readonly signal: AbortSignal },
    fn: (remainingTimeoutMs: number) => Promise<T>,
  ): Promise<T> {
    if (options.signal.aborted) {
      throw new McpAbortError(serverName);
    }

    const enqueuedAt = this._now();
    const deadlineAt = enqueuedAt + Math.max(1, options.timeoutMs);

    const remainingMs = await this._acquire(serverName, enqueuedAt, deadlineAt, options.signal);
    try {
      return await fn(remainingMs);
    } finally {
      this._release(serverName);
      this._pump();
    }
  }

  rejectServer(serverName: string, error: Error): void {
    for (let i = this._waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this._waiters[i];
      if (waiter !== undefined && waiter.serverName === serverName) {
        this._waiters.splice(i, 1);
        this._settleWaiterError(waiter, error);
      }
    }
  }

  rejectAll(error: Error): void {
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      if (waiter !== undefined) {
        this._settleWaiterError(waiter, error);
      }
    }
  }

  private _canAcquire(serverName: string): boolean {
    if (this._globalActive >= this._maxGlobal) return false;
    return this.activeForServer(serverName) < this._maxPerServer;
  }

  private _claimSlots(serverName: string): void {
    this._globalActive += 1;
    this._perServerActive.set(serverName, this.activeForServer(serverName) + 1);
  }

  private _release(serverName: string): void {
    this._globalActive = Math.max(0, this._globalActive - 1);
    const next = this.activeForServer(serverName) - 1;
    if (next <= 0) {
      this._perServerActive.delete(serverName);
    } else {
      this._perServerActive.set(serverName, next);
    }
  }

  private _acquire(
    serverName: string,
    enqueuedAt: number,
    deadlineAt: number,
    signal: AbortSignal,
  ): Promise<number> {
    if (this._canAcquire(serverName)) {
      this._claimSlots(serverName);
      return Promise.resolve(Math.max(1, deadlineAt - this._now()));
    }

    return new Promise<number>((resolve, reject) => {
      const remaining = deadlineAt - this._now();
      if (remaining <= 0) {
        reject(new McpTimeoutError(serverName));
        return;
      }

      const waiter: QueuedWaiter = {
        serverName,
        enqueuedAt,
        deadlineAt,
        signal,
        onAbort: () => {
          this._removeWaiter(waiter);
          this._settleWaiterError(waiter, new McpAbortError(serverName));
        },
        timer: setTimeout(() => {
          this._removeWaiter(waiter);
          this._settleWaiterError(waiter, new McpTimeoutError(serverName));
        }, remaining),
        resolve,
        reject,
        settled: false,
      };

      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this._waiters.push(waiter);
    });
  }

  private _removeWaiter(waiter: QueuedWaiter): void {
    const idx = this._waiters.indexOf(waiter);
    if (idx !== -1) {
      this._waiters.splice(idx, 1);
    }
  }

  private _settleWaiterError(waiter: QueuedWaiter, error: Error): void {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(error);
  }

  private _pump(): void {
    for (let i = 0; i < this._waiters.length; ) {
      const waiter = this._waiters[i];
      if (waiter === undefined) {
        i += 1;
        continue;
      }
      if (waiter.settled) {
        this._waiters.splice(i, 1);
        continue;
      }
      if (!this._canAcquire(waiter.serverName)) {
        i += 1;
        continue;
      }
      this._waiters.splice(i, 1);
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.signal.removeEventListener("abort", waiter.onAbort);

      const remaining = waiter.deadlineAt - this._now();
      if (waiter.signal.aborted) {
        waiter.reject(new McpAbortError(waiter.serverName));
        continue;
      }
      if (remaining <= 0) {
        waiter.reject(new McpTimeoutError(waiter.serverName));
        continue;
      }

      this._claimSlots(waiter.serverName);
      waiter.resolve(remaining);
    }
  }
}

export interface McpClientManagerOptions {
  readonly home: string;
  readonly clientVersion?: string;
  readonly redactor?: AddOnlyRedactor;
  readonly logger?: McpLogger;
  readonly fetchImpl?: FetchLike;
  readonly maxConcurrentConnects?: number;
  readonly maxPerServerInflight?: number;
  readonly maxGlobalInflight?: number;
  readonly maxCallTotalTimeoutMs?: number;
  readonly listChangedDebounceMs?: number;
  readonly reconnectBackoffMs?: readonly number[];
  readonly shutdownBudgetMs?: number;
  readonly httpDeleteTimeoutMs?: number;
  readonly noticeRateLimitMs?: number;
  readonly now?: () => number;
  readonly loadSdk?: () => Promise<McpClientSdk>;
  readonly createConnection?: (
    config: McpServerConfig,
    ctx: {
      readonly sdk: McpClientSdk;
      readonly connectTimeoutMs: number;
      readonly signal: AbortSignal;
      readonly onAuthRequired: (info: McpAuthRequiredInfo) => void;
    },
  ) => Promise<McpManagedConnection>;
  readonly onStateChanged?: (snapshot: McpServerSnapshot) => void;
  readonly onToolsChanged?: (
    serverName: string,
    tools: readonly Tool[],
    delta: McpToolsDelta,
  ) => void;
  readonly onNotice?: (
    level: "info" | "warning" | "error",
    message: string,
    source: McpNoticeSource,
  ) => void;
}

interface ServerRuntime {
  config: McpServerConfig;
  state: McpServerState;
  tools: Tool[];
  capabilities?: ServerCapabilities;
  protocolEra?: ProtocolEra;
  lastError?: string;
  requiredScope?: string;
  // Counts the requests to disconnect, so that a connect which waited can see a newer one.
  disconnects: number;
  generation: number;
  reconnectAttempt: number;
  connection?: McpManagedConnection;
  serverAbort: AbortController;
  lifecycleChain: Promise<void>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  listChangedTimer?: ReturnType<typeof setTimeout>;
  toolsRefreshInFlight: boolean;
  toolsRefreshDirty: boolean;
}

const NOOP_SDK_LOGGER: SdkLogger = {};

function computeToolsDelta(previous: readonly Tool[], next: readonly Tool[]): McpToolsDelta {
  const prevNames = new Set(previous.map((t) => t.name));
  const nextNames = new Set(next.map((t) => t.name));
  let added = 0;
  let removed = 0;
  for (const name of nextNames) {
    if (!prevNames.has(name)) added += 1;
  }
  for (const name of prevNames) {
    if (!nextNames.has(name)) removed += 1;
  }
  return { added, removed };
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof McpAbortError) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

function classifyInsufficientScope(
  sdk: McpClientSdk | undefined,
  error: unknown,
): { readonly matched: true; readonly scope?: string } | { readonly matched: false } {
  const isMatch =
    (sdk !== undefined &&
      typeof sdk.InsufficientScopeError?.isInstance === "function" &&
      sdk.InsufficientScopeError.isInstance(error)) ||
    (error instanceof Error && error.name === "InsufficientScopeError");
  if (!isMatch) return { matched: false };
  const errRecord = error as { requiredScope?: string; scope?: string };
  const scope = errRecord.requiredScope ?? errRecord.scope;
  return scope !== undefined && scope.length > 0 ? { matched: true, scope } : { matched: true };
}

function isUnauthorizedError(sdk: McpClientSdk | undefined, error: unknown): boolean {
  if (error instanceof McpAuthRequiredError) return true;
  if (sdk !== undefined) {
    if (typeof sdk.UnauthorizedError === "function" && error instanceof sdk.UnauthorizedError) {
      return true;
    }
    if (
      typeof sdk.SdkHttpError === "function" &&
      error instanceof sdk.SdkHttpError &&
      error.code === sdk.SdkErrorCode?.ClientHttpAuthentication
    ) {
      return true;
    }
  }
  return false;
}

// How long a server may take to connect: `connectTimeout`, between 1 s and the hard cap.
export function connectTimeoutMsOf(config: McpServerConfig): number {
  const seconds = Math.min(
    MAX_MCP_CONNECT_TIMEOUT_SECONDS,
    Math.max(1, config.connectTimeout ?? DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS),
  );
  return Math.round(seconds * 1_000);
}

function callTimeoutMsOf(config: McpServerConfig, overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.round(overrideMs);
  }
  const seconds = Math.max(0.01, config.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS);
  return Math.round(seconds * 1_000);
}

async function createDefaultSdkConnection(params: {
  readonly sdk: McpClientSdk;
  readonly config: McpServerConfig;
  readonly home: string;
  readonly clientVersion: string;
  readonly connectTimeoutMs: number;
  readonly signal: AbortSignal;
  readonly redactor?: AddOnlyRedactor;
  readonly logger?: McpLogger;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly onAuthRequired: (info: McpAuthRequiredInfo) => void;
  readonly onStoreError: (notice: string) => void;
}): Promise<McpManagedConnection> {
  const { sdk, config } = params;
  const now = params.now ?? Date.now;
  const startedAt = now();

  let handlers: McpConnectionHandlers | undefined;
  let intentionallyClosing = false;
  let subscription: McpSubscription | undefined;

  const buildClientAndTransport = (
    forceLegacy: boolean,
  ): {
    readonly client: Client;
    readonly transport: Transport;
    readonly stdioTransport?: McpStdioTransport;
    readonly httpHandle?: McpHttpTransportHandle;
  } => {
    const versionNegotiation = forceLegacy
      ? { mode: "legacy" as const }
      : config.protocol === "2026-07-28"
        ? { mode: { pin: "2026-07-28" } }
        : {
            mode: "auto" as const,
            ...(config.transport === "stdio"
              ? {
                  probe: {
                    timeoutMs: Math.min(
                      2_000,
                      Math.max(250, Math.floor(params.connectTimeoutMs / 3)),
                    ),
                  },
                }
              : {}),
          };

    const client: Client = new sdk.Client(
      { name: "coding-agent", version: params.clientVersion },
      {
        versionNegotiation,
        logger: NOOP_SDK_LOGGER,
      },
    );

    let transport: Transport;
    let stdioTransport: McpStdioTransport | undefined;
    let httpHandle: McpHttpTransportHandle | undefined;

    if (config.transport === "stdio") {
      stdioTransport = new McpStdioTransport({
        serverName: config.name,
        command: config.command,
        args: config.args,
        env: config.env,
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        ...(params.logger === undefined ? {} : { logger: params.logger }),
      });
      transport = stdioTransport;
    } else {
      httpHandle = createMcpHttpTransport({
        sdk,
        config,
        home: params.home,
        ...(params.redactor === undefined ? {} : { redactor: params.redactor }),
        ...(params.fetchImpl === undefined ? {} : { fetchImpl: params.fetchImpl }),
        ...(params.now === undefined ? {} : { now: params.now }),
        onAuthRequired: (info) => {
          (handlers?.onAuthRequired ?? params.onAuthRequired)(info);
        },
        onStoreError: params.onStoreError,
      });
      transport = httpHandle.transport;
    }

    client.onclose = () => {
      if (!intentionallyClosing) {
        handlers?.onUnexpectedClose();
      }
    };

    client.setNotificationHandler("notifications/message", (notification) => {
      params.logger?.logNotification(config.name, {
        level: notification.params.level,
        ...(notification.params.logger === undefined ? {} : { logger: notification.params.logger }),
        data: notification.params.data,
      });
    });

    client.setNotificationHandler("notifications/tools/list_changed", () => {
      handlers?.onToolsListChanged();
    });

    return {
      client,
      transport,
      ...(stdioTransport === undefined ? {} : { stdioTransport }),
      ...(httpHandle === undefined ? {} : { httpHandle }),
    };
  };

  let active = buildClientAndTransport(false);

  const cleanupFailed = async (
    bundle: ReturnType<typeof buildClientAndTransport>,
  ): Promise<void> => {
    intentionallyClosing = true;
    if (bundle.httpHandle !== undefined) {
      await bundle.httpHandle
        .closeWithDeleteTimeout(DEFAULT_HTTP_DELETE_TIMEOUT_MS)
        .catch(() => undefined);
    } else {
      await bundle.client.close().catch(() => undefined);
    }
  };

  try {
    try {
      await active.client.connect(active.transport, {
        timeout: params.connectTimeoutMs,
        signal: params.signal,
      });
    } catch (probeError) {
      // Legacy stdio servers that terminate immediately on an unrecognized pre-`initialize`
      // `server/discover` probe close the first child; fall back to a fresh child with plain
      // legacy `initialize` (matching SDK `StdioClientTransport`'s sibling-probe semantics).
      const remainingMs = params.connectTimeoutMs - (now() - startedAt);
      if (
        config.transport === "stdio" &&
        config.protocol === "auto" &&
        active.stdioTransport?.didSpawn === true &&
        !params.signal.aborted &&
        remainingMs > 0
      ) {
        await cleanupFailed(active);
        intentionallyClosing = false;
        active = buildClientAndTransport(true);
        await active.client.connect(active.transport, {
          prior: { kind: "legacy" },
          timeout: remainingMs,
          signal: params.signal,
        });
      } else {
        throw probeError;
      }
    }

    if (
      active.client.getProtocolEra() === "modern" &&
      active.client.getServerCapabilities()?.tools?.listChanged === true
    ) {
      const remainingForListen = Math.max(1, params.connectTimeoutMs - (now() - startedAt));
      try {
        subscription = await active.client.listen(
          { toolsListChanged: true },
          { timeout: remainingForListen, signal: params.signal },
        );
      } catch (error) {
        params.logger?.logEvent(
          config.name,
          "warning",
          `subscriptions/listen unavailable: ${messageOf(error)}`,
        );
      }
    }
  } catch (error) {
    await cleanupFailed(active);
    throw error;
  }

  const { client, httpHandle } = active;
  const capabilities = client.getServerCapabilities();
  const protocolEra = client.getProtocolEra();

  const toSdkRequestOptions = (reqOpts: McpRequestOptions) => ({
    signal: reqOpts.signal,
    // McpClientManager's `attemptSignal` owns inactivity + 600 s ceiling timers so progress always
    // resets to full `baseTimeoutMs` (even after queue wait) and expiry maps to `McpTimeoutError`.
    timeout: reqOpts.maxTotalTimeoutMs + 1_000,
    resetTimeoutOnProgress: false,
    maxTotalTimeout: reqOpts.maxTotalTimeoutMs + 1_000,
    ...(reqOpts.onprogress === undefined ? {} : { onprogress: reqOpts.onprogress }),
  });

  return {
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(protocolEra === undefined ? {} : { protocolEra }),
    async listTools(reqOpts) {
      const result = await client.listTools(undefined, {
        cacheMode: "refresh",
        ...(reqOpts?.signal === undefined ? {} : { signal: reqOpts.signal }),
        ...(reqOpts?.timeoutMs === undefined ? {} : { timeout: reqOpts.timeoutMs }),
      });
      return result.tools;
    },
    async callTool(callParams, reqOpts) {
      const result = await client.callTool(
        {
          name: callParams.name,
          ...(callParams.arguments === undefined ? {} : { arguments: callParams.arguments }),
        },
        toSdkRequestOptions(reqOpts),
      );
      return result as CallToolResult;
    },
    async listResources(listParams, reqOpts) {
      return await client.listResources(
        listParams?.cursor === undefined ? undefined : { cursor: listParams.cursor },
        { cacheMode: "bypass", ...toSdkRequestOptions(reqOpts) },
      );
    },
    async listResourceTemplates(listParams, reqOpts) {
      return await client.listResourceTemplates(
        listParams?.cursor === undefined ? undefined : { cursor: listParams.cursor },
        { cacheMode: "bypass", ...toSdkRequestOptions(reqOpts) },
      );
    },
    async readResource(readParams, reqOpts) {
      return await client.readResource(
        { uri: readParams.uri },
        { cacheMode: "bypass", ...toSdkRequestOptions(reqOpts) },
      );
    },
    setHandlers(nextHandlers) {
      handlers = nextHandlers;
    },
    async close(closeOpts) {
      intentionallyClosing = true;
      if (subscription !== undefined) {
        const sub = subscription;
        subscription = undefined;
        await sub.close().catch(() => undefined);
      }
      if (httpHandle !== undefined) {
        await httpHandle
          .closeWithDeleteTimeout(closeOpts?.deleteTimeoutMs ?? DEFAULT_HTTP_DELETE_TIMEOUT_MS)
          .catch(() => undefined);
      }
      await client.close().catch(() => undefined);
    },
  };
}

export class McpClientManager {
  private readonly _options: McpClientManagerOptions;
  private readonly _now: () => number;
  private readonly _loadSdk: () => Promise<McpClientSdk>;
  private readonly _maxConcurrentConnects: number;
  private readonly _maxCallTotalTimeoutMs: number;
  private readonly _listChangedDebounceMs: number;
  private readonly _reconnectBackoffMs: readonly number[];
  private readonly _shutdownBudgetMs: number;
  private readonly _httpDeleteTimeoutMs: number;
  private readonly _noticeRateLimitMs: number;
  private readonly _queue: DualSlotRequestQueue;

  private readonly _servers = new Map<string, ServerRuntime>();
  private readonly _lastNoticeAt = new Map<string, number>();
  private _sdk: McpClientSdk | undefined;
  private _sessionAbort = new AbortController();
  private _managerAbort = new AbortController();
  private _closed = false;

  constructor(options: McpClientManagerOptions) {
    this._options = options;
    this._now = options.now ?? Date.now;
    this._loadSdk = options.loadSdk ?? loadMcpClientSdk;
    this._maxConcurrentConnects = Math.max(
      1,
      options.maxConcurrentConnects ?? DEFAULT_MAX_CONCURRENT_CONNECTS,
    );
    this._maxCallTotalTimeoutMs = Math.max(
      1,
      options.maxCallTotalTimeoutMs ?? DEFAULT_MAX_CALL_TOTAL_TIMEOUT_MS,
    );
    this._listChangedDebounceMs = Math.max(
      0,
      options.listChangedDebounceMs ?? DEFAULT_LIST_CHANGED_DEBOUNCE_MS,
    );
    this._reconnectBackoffMs = options.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
    this._shutdownBudgetMs = Math.max(100, options.shutdownBudgetMs ?? DEFAULT_SHUTDOWN_BUDGET_MS);
    this._httpDeleteTimeoutMs = Math.max(
      50,
      options.httpDeleteTimeoutMs ?? DEFAULT_HTTP_DELETE_TIMEOUT_MS,
    );
    this._noticeRateLimitMs = Math.max(
      0,
      options.noticeRateLimitMs ?? DEFAULT_NOTICE_RATE_LIMIT_MS,
    );
    this._queue = new DualSlotRequestQueue({
      ...(options.maxPerServerInflight === undefined
        ? {}
        : { maxPerServer: options.maxPerServerInflight }),
      ...(options.maxGlobalInflight === undefined ? {} : { maxGlobal: options.maxGlobalInflight }),
      now: this._now,
    });
  }

  async start(servers: ReadonlyMap<string, McpServerConfig>): Promise<void> {
    if (this._closed) return;

    const enabledNames: string[] = [];
    for (const [name, config] of servers) {
      const runtime: ServerRuntime = {
        config,
        state: "disconnected",
        tools: [],
        disconnects: 0,
        generation: 0,
        reconnectAttempt: 0,
        serverAbort: new AbortController(),
        lifecycleChain: Promise.resolve(),
        toolsRefreshInFlight: false,
        toolsRefreshDirty: false,
      };
      this._servers.set(name, runtime);
      if (config.enabled) {
        enabledNames.push(name);
      }
    }

    // Zero SDK import when no enabled MCP servers exist (ADR 0021 §1.1).
    if (enabledNames.length === 0) {
      return;
    }

    await this._ensureSdk();

    // Connect all enabled servers with startup concurrency cap (default 6).
    let nextIndex = 0;
    const workerCount = Math.min(this._maxConcurrentConnects, enabledNames.length);
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(
        (async () => {
          while (!this._closed && nextIndex < enabledNames.length) {
            const name = enabledNames[nextIndex];
            nextIndex += 1;
            // `/mcp disable` can run while the server waits for its turn.
            if (name !== undefined && this._servers.get(name)?.config.enabled === true) {
              await this.connectServer(name).catch(() => undefined);
            }
          }
        })(),
      );
    }
    await Promise.all(workers);
  }

  getServerSnapshot(name: string): McpServerSnapshot | undefined {
    const rt = this._servers.get(name);
    return rt === undefined ? undefined : this._snapshotOf(rt);
  }

  getAllSnapshots(): readonly McpServerSnapshot[] {
    return [...this._servers.values()].map((rt) => this._snapshotOf(rt));
  }

  connectServer(name: string): Promise<McpServerSnapshot> {
    const rt = this._requireServer(name);
    const { disconnects } = rt;
    return this._serializeLifecycle(rt, async () => {
      if (this._closed || rt.state === "connected" || rt.disconnects !== disconnects) {
        return this._snapshotOf(rt);
      }
      await this._connectLocked(rt, false);
      return this._snapshotOf(rt);
    });
  }

  reconnectServer(
    name: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<McpServerSnapshot> {
    const rt = this._requireServer(name);
    // Cancel any in-flight tools/list refresh or connect so the serialized reconnect runs promptly.
    rt.generation += 1;
    rt.serverAbort.abort();
    const { disconnects } = rt;
    return this._serializeLifecycle(rt, async () => {
      if (this._closed) return this._snapshotOf(rt);
      this._clearReconnectTimer(rt);
      this._clearListChangedTimer(rt);
      rt.reconnectAttempt = 0;
      await this._closeConnectionLocked(rt, { keepTools: false });
      if (rt.disconnects === disconnects) await this._connectLocked(rt, false, options);
      return this._snapshotOf(rt);
    });
  }

  /**
   * Replaces the configuration of a server that `start` was given, then connects or disconnects it
   * to match `enabled`.
   */
  async updateServerConfig(config: McpServerConfig): Promise<McpServerSnapshot> {
    const rt = this._requireServer(config.name);
    rt.config = config;
    if (config.enabled) return await this.reconnectServer(config.name);
    await this.disconnectServer(config.name);
    return this._snapshotOf(rt);
  }

  disconnectServer(name: string): Promise<void> {
    const rt = this._requireServer(name);
    rt.disconnects += 1;
    rt.generation += 1;
    rt.serverAbort.abort();
    return this._serializeLifecycle(rt, async () => {
      this._clearReconnectTimer(rt);
      this._clearListChangedTimer(rt);
      await this._closeConnectionLocked(rt, { keepTools: false });
      if (!this._closed) {
        this._setState(rt, "disconnected");
      }
    });
  }

  callTool(
    serverName: string,
    params: { readonly name: string; readonly arguments?: Record<string, unknown> },
    options: McpCallOptions = {},
  ): Promise<CallToolResult> {
    return this._executeRequest(serverName, options, (conn, reqOpts) =>
      conn.callTool(params, reqOpts),
    );
  }

  listResources(
    serverName: string,
    params?: { readonly cursor?: string },
    options: McpCallOptions = {},
  ): Promise<ListResourcesResult> {
    return this._executeRequest(serverName, options, (conn, reqOpts) =>
      conn.listResources(params, reqOpts),
    );
  }

  listResourceTemplates(
    serverName: string,
    params?: { readonly cursor?: string },
    options: McpCallOptions = {},
  ): Promise<ListResourceTemplatesResult> {
    return this._executeRequest(serverName, options, (conn, reqOpts) =>
      conn.listResourceTemplates(params, reqOpts),
    );
  }

  readResource(
    serverName: string,
    params: { readonly uri: string },
    options: McpCallOptions = {},
  ): Promise<ReadResourceResult> {
    return this._executeRequest(serverName, options, (conn, reqOpts) =>
      conn.readResource(params, reqOpts),
    );
  }

  async shutdown(reason: McpShutdownReason): Promise<void> {
    if (reason === "new" || reason === "resume") {
      // Keep healthy connections alive; cancel only in-flight operations from the previous Session.
      this._sessionAbort.abort();
      this._sessionAbort = new AbortController();
      return;
    }

    if (this._closed) return;
    this._closed = true;
    this._sessionAbort.abort();
    this._managerAbort.abort();
    this._queue.rejectAll(new McpAbortError("*", "MCP client manager shutting down"));

    const teardownAll = Promise.all(
      [...this._servers.values()].map((rt) =>
        this._serializeLifecycle(rt, async () => {
          this._clearReconnectTimer(rt);
          this._clearListChangedTimer(rt);
          await this._closeConnectionLocked(rt, { keepTools: false });
          this._setState(rt, "closed");
        }).catch(() => undefined),
      ),
    ).then(() => this._options.logger?.flush().catch(() => undefined));

    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      teardownAll,
      new Promise<void>((resolve) => {
        budgetTimer = setTimeout(resolve, this._shutdownBudgetMs);
      }),
    ]);
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
    }
  }

  private _requireServer(name: string): ServerRuntime {
    const rt = this._servers.get(name);
    if (rt === undefined) {
      throw new McpServerUnavailableError(name, "disconnected", `Unknown MCP server "${name}"`);
    }
    return rt;
  }

  private async _ensureSdk(): Promise<McpClientSdk> {
    if (this._sdk === undefined) {
      this._sdk = await this._loadSdk();
    }
    return this._sdk;
  }

  private _serializeLifecycle<T>(rt: ServerRuntime, fn: () => Promise<T>): Promise<T> {
    const next = rt.lifecycleChain.then(fn, fn);
    rt.lifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async _connectLocked(
    rt: ServerRuntime,
    isAutoReconnect: boolean,
    override?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<void> {
    rt.generation += 1;
    const generation = rt.generation;
    rt.serverAbort = new AbortController();
    rt.lastError = undefined;
    rt.requiredScope = undefined;
    this._setState(rt, isAutoReconnect ? "reconnecting" : "connecting");

    const baseConnectTimeoutMs = connectTimeoutMsOf(rt.config);
    const connectTimeoutMs =
      override?.timeoutMs !== undefined
        ? Math.max(1, Math.min(baseConnectTimeoutMs, Math.round(override.timeoutMs)))
        : baseConnectTimeoutMs;
    const timeoutAbort = new AbortController();
    const timer = setTimeout(() => timeoutAbort.abort(), connectTimeoutMs);
    const signals: AbortSignal[] = [
      this._managerAbort.signal,
      rt.serverAbort.signal,
      timeoutAbort.signal,
    ];
    if (override?.signal !== undefined) {
      signals.push(override.signal);
    }
    const combinedSignal = AbortSignal.any(signals);

    let authRequiredFromCallback: McpAuthRequiredInfo | undefined;
    let uncommittedConnection: McpManagedConnection | undefined;

    try {
      const sdk = await this._ensureSdk();
      const startedAt = this._now();

      const connection =
        this._options.createConnection !== undefined
          ? await this._options.createConnection(rt.config, {
              sdk,
              connectTimeoutMs,
              signal: combinedSignal,
              onAuthRequired: (info) => {
                authRequiredFromCallback = info;
              },
            })
          : await createDefaultSdkConnection({
              sdk,
              config: rt.config,
              home: this._options.home,
              clientVersion: this._options.clientVersion ?? "0.0.1",
              connectTimeoutMs,
              signal: combinedSignal,
              ...(this._options.redactor === undefined ? {} : { redactor: this._options.redactor }),
              ...(this._options.logger === undefined ? {} : { logger: this._options.logger }),
              ...(this._options.fetchImpl === undefined
                ? {}
                : { fetchImpl: this._options.fetchImpl }),
              now: this._now,
              onAuthRequired: (info) => {
                authRequiredFromCallback = info;
              },
              onStoreError: (notice) => {
                this._emitRateLimitedNotice(rt.config.name, "store_error", "warning", notice);
              },
            });
      uncommittedConnection = connection;

      if (this._closed || rt.generation !== generation) {
        uncommittedConnection = undefined;
        await connection
          .close({ deleteTimeoutMs: this._httpDeleteTimeoutMs })
          .catch(() => undefined);
        return;
      }

      connection.setHandlers({
        onUnexpectedClose: () => {
          this._handleUnexpectedClose(rt, generation);
        },
        onToolsListChanged: () => {
          this._scheduleToolsRefresh(rt, generation);
        },
        onAuthRequired: (info) => {
          if (rt.generation !== generation) return;
          this._transitionToAuthRequired(rt, info);
        },
      });

      const remainingForTools = Math.max(1, connectTimeoutMs - (this._now() - startedAt));
      const tools = await connection.listTools({
        signal: combinedSignal,
        timeoutMs: remainingForTools,
      });

      if (this._closed || rt.generation !== generation) {
        uncommittedConnection = undefined;
        await connection
          .close({ deleteTimeoutMs: this._httpDeleteTimeoutMs })
          .catch(() => undefined);
        return;
      }

      const previousTools = rt.tools;
      rt.connection = connection;
      uncommittedConnection = undefined;
      rt.capabilities = connection.capabilities;
      rt.protocolEra = connection.protocolEra;
      rt.tools = tools;
      rt.reconnectAttempt = 0;
      rt.lastError = undefined;
      this._setState(rt, "connected");

      const delta = computeToolsDelta(previousTools, tools);
      if (delta.added > 0 || delta.removed > 0 || previousTools.length === 0) {
        this._options.onToolsChanged?.(rt.config.name, rt.tools, delta);
      }
    } catch (error) {
      if (uncommittedConnection !== undefined) {
        const orphan = uncommittedConnection;
        uncommittedConnection = undefined;
        await orphan.close({ deleteTimeoutMs: this._httpDeleteTimeoutMs }).catch(() => undefined);
      }
      if (this._closed || rt.generation !== generation) {
        return;
      }

      if (authRequiredFromCallback !== undefined) {
        this._transitionToAuthRequired(rt, authRequiredFromCallback);
        return;
      }

      if (this._handleAuthError(rt, error, true)) {
        return;
      }

      const reasonText = timeoutAbort.signal.aborted
        ? `Handshake timed out after ${connectTimeoutMs} ms`
        : this._redact(messageOf(error));
      rt.lastError = reasonText;

      if (!isAutoReconnect) {
        this._setState(rt, "failed");
        this._emitRateLimitedNotice(
          rt.config.name,
          "connect_failed",
          "error",
          `MCP server "${rt.config.name}" failed to connect. Run /mcp status ${rt.config.name} for details.`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async _closeConnectionLocked(
    rt: ServerRuntime,
    options: { readonly keepTools: boolean },
  ): Promise<void> {
    rt.generation += 1;
    rt.serverAbort.abort();
    this._queue.rejectServer(
      rt.config.name,
      new McpServerUnavailableError(rt.config.name, "disconnected"),
    );

    const conn = rt.connection;
    rt.connection = undefined;
    if (conn !== undefined) {
      await conn.close({ deleteTimeoutMs: this._httpDeleteTimeoutMs }).catch(() => undefined);
    }

    if (!options.keepTools && rt.tools.length > 0) {
      const removed = rt.tools.length;
      rt.tools = [];
      this._options.onToolsChanged?.(rt.config.name, [], { added: 0, removed });
    }
  }

  private _handleUnexpectedClose(rt: ServerRuntime, generation: number): void {
    if (this._closed || rt.generation !== generation) return;
    if (rt.state !== "connected") return;

    rt.generation += 1;
    rt.serverAbort.abort();
    this._queue.rejectServer(
      rt.config.name,
      new McpServerUnavailableError(rt.config.name, "reconnecting"),
    );
    const deadConn = rt.connection;
    rt.connection = undefined;
    if (deadConn !== undefined) {
      void deadConn.close({ deleteTimeoutMs: this._httpDeleteTimeoutMs }).catch(() => undefined);
    }

    // Keep last-known tools registered during reconnect window (ADR 0021 §5.4).
    rt.reconnectAttempt = 0;
    this._setState(rt, "reconnecting");
    this._emitRateLimitedNotice(
      rt.config.name,
      "unexpected_disconnect",
      "warning",
      `MCP server "${rt.config.name}" disconnected unexpectedly; attempting to reconnect.`,
    );

    this._scheduleNextAutoReconnect(rt);
  }

  private _scheduleNextAutoReconnect(rt: ServerRuntime): void {
    if (this._closed || rt.state !== "reconnecting") return;
    const delayMs = this._reconnectBackoffMs[rt.reconnectAttempt];
    if (delayMs === undefined) {
      // All retries exhausted -> transition to failed and unregister tools.
      this._setState(rt, "failed");
      if (rt.tools.length > 0) {
        const removed = rt.tools.length;
        rt.tools = [];
        this._options.onToolsChanged?.(rt.config.name, [], { added: 0, removed });
      }
      this._emitRateLimitedNotice(
        rt.config.name,
        "reconnect_exhausted",
        "error",
        `MCP server "${rt.config.name}" failed to reconnect after ${this._reconnectBackoffMs.length} attempts. Run /mcp reconnect ${rt.config.name}.`,
      );
      return;
    }

    rt.reconnectAttempt += 1;
    this._clearReconnectTimer(rt);
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = undefined;
      void this._serializeLifecycle(rt, async () => {
        if (this._closed || rt.state !== "reconnecting") return;
        try {
          await this._connectLocked(rt, true);
        } catch {
          if (!this._closed && rt.state === "reconnecting") {
            this._scheduleNextAutoReconnect(rt);
          }
        }
      });
    }, delayMs);
  }

  private _scheduleToolsRefresh(rt: ServerRuntime, generation: number): void {
    if (this._closed || rt.generation !== generation || rt.state !== "connected") return;
    this._clearListChangedTimer(rt);
    rt.listChangedTimer = setTimeout(() => {
      rt.listChangedTimer = undefined;
      void this._enqueueToolsRefresh(rt, generation);
    }, this._listChangedDebounceMs);
  }

  private _enqueueToolsRefresh(rt: ServerRuntime, generation: number): Promise<void> {
    if (this._closed || rt.generation !== generation || rt.state !== "connected") {
      return Promise.resolve();
    }
    if (rt.toolsRefreshInFlight) {
      rt.toolsRefreshDirty = true;
      return Promise.resolve();
    }
    rt.toolsRefreshInFlight = true;
    return this._serializeLifecycle(rt, async () => {
      try {
        if (this._closed || rt.generation !== generation || rt.state !== "connected") return;
        const conn = rt.connection;
        if (conn === undefined) return;
        const timeoutMs = connectTimeoutMsOf(rt.config);
        const nextTools = await conn.listTools({
          signal: AbortSignal.any([this._managerAbort.signal, rt.serverAbort.signal]),
          timeoutMs,
        });

        // Discard stale responses if generation changed mid-flight.
        if (this._closed || rt.generation !== generation || rt.state !== "connected") {
          return;
        }

        const delta = computeToolsDelta(rt.tools, nextTools);
        rt.tools = nextTools;
        this._options.onToolsChanged?.(rt.config.name, rt.tools, delta);
        if (delta.added > 0 || delta.removed > 0) {
          const parts: string[] = [];
          if (delta.added > 0) parts.push(`+${delta.added}`);
          if (delta.removed > 0) parts.push(`-${delta.removed}`);
          this._emitRateLimitedNotice(
            rt.config.name,
            "tools_changed",
            "info",
            `MCP server "${rt.config.name}" updated tools (${parts.join(", ")})`,
          );
        }
      } catch (error) {
        this._options.logger?.logEvent(
          rt.config.name,
          "warning",
          `tools/list refresh failed: ${messageOf(error)}`,
        );
      } finally {
        rt.toolsRefreshInFlight = false;
        if (
          rt.toolsRefreshDirty &&
          !this._closed &&
          rt.generation === generation &&
          rt.state === "connected"
        ) {
          rt.toolsRefreshDirty = false;
          void this._enqueueToolsRefresh(rt, generation);
        }
      }
    });
  }

  private async _executeRequest<T>(
    serverName: string,
    options: McpCallOptions,
    invoke: (conn: McpManagedConnection, reqOpts: McpRequestOptions) => Promise<T>,
  ): Promise<T> {
    const rt = this._requireServer(serverName);

    // Fail fast immediately when not connected (including while reconnecting).
    if (rt.state !== "connected" || rt.connection === undefined) {
      throw new McpServerUnavailableError(serverName, rt.state);
    }

    const baseTimeoutMs = callTimeoutMsOf(rt.config, options.timeoutMs);
    const startedAt = this._now();
    const initialDeadlineAt = startedAt + baseTimeoutMs;
    const hardCeilingAt = startedAt + this._maxCallTotalTimeoutMs;

    const callerSignals: AbortSignal[] = [this._managerAbort.signal, this._sessionAbort.signal];
    if (options.signal !== undefined) {
      callerSignals.push(options.signal);
    }
    const callerSignal = AbortSignal.any(callerSignals);
    const queueSignal = AbortSignal.any([callerSignal, rt.serverAbort.signal]);

    return this._queue.run(
      serverName,
      { timeoutMs: baseTimeoutMs, signal: queueSignal },
      async (remainingAfterQueueMs) => {
        const runAttempt = async (
          allowSessionExpiredRetry: boolean,
          initialBudgetMs: number,
        ): Promise<T> => {
          const conn = rt.connection;
          if (rt.state !== "connected" || conn === undefined) {
            throw new McpServerUnavailableError(serverName, rt.state);
          }

          options.beforeSend?.();

          const nowMs = this._now();
          const remainingCeilingMs = hardCeilingAt - nowMs;
          if (remainingCeilingMs <= 0 || initialBudgetMs <= 0) {
            throw new McpTimeoutError(serverName);
          }

          const firstWindowMs = Math.min(initialBudgetMs, remainingCeilingMs);
          const timeoutController = new AbortController();
          let timedOut = false;

          const scheduleInactivity = (windowMs: number): ReturnType<typeof setTimeout> => {
            const leftToCeiling = Math.max(1, hardCeilingAt - this._now());
            const delay = Math.min(windowMs, leftToCeiling);
            return setTimeout(() => {
              timedOut = true;
              timeoutController.abort();
            }, delay);
          };

          let inactivityTimer = scheduleInactivity(firstWindowMs);
          const ceilingTimer = setTimeout(() => {
            timedOut = true;
            timeoutController.abort();
          }, remainingCeilingMs);

          const attemptGeneration = rt.generation;
          const serverSignal = rt.serverAbort.signal;
          const attemptSignal = AbortSignal.any([
            callerSignal,
            serverSignal,
            timeoutController.signal,
          ]);

          const onprogress = (progress: Progress): void => {
            if (attemptSignal.aborted) return;
            clearTimeout(inactivityTimer);
            const leftToCeiling = hardCeilingAt - this._now();
            if (leftToCeiling > 0 && !attemptSignal.aborted) {
              // Each progress notification resets the inactivity window to full baseTimeoutMs
              // (capped by the 600 s hard ceiling, ADR 0021 §5.3).
              inactivityTimer = scheduleInactivity(baseTimeoutMs);
            }
            options.onProgress?.(progress);
          };

          try {
            return await invoke(conn, {
              signal: attemptSignal,
              timeoutMs: firstWindowMs,
              maxTotalTimeoutMs: remainingCeilingMs,
              onprogress,
            });
          } catch (error) {
            clearTimeout(inactivityTimer);
            clearTimeout(ceilingTimer);

            // Check verified per-request Streamable HTTP 404 session-expiry for single transparent retry.
            const expired = findMcpSessionExpiredError(error);
            if (
              allowSessionExpiredRetry &&
              expired !== undefined &&
              rt.config.transport === "streamable-http" &&
              !callerSignal.aborted
            ) {
              const remainingBeforeReconnect = Math.min(
                initialDeadlineAt - this._now(),
                hardCeilingAt - this._now(),
              );
              if (remainingBeforeReconnect <= 0) {
                throw new McpTimeoutError(serverName);
              }
              await this._reinitializeForSessionExpiry(rt, attemptGeneration, {
                timeoutMs: remainingBeforeReconnect,
                signal: callerSignal,
              });
              const remainingAfterReconnect = Math.min(
                initialDeadlineAt - this._now(),
                hardCeilingAt - this._now(),
              );
              if (callerSignal.aborted) {
                throw new McpAbortError(serverName);
              }
              if (remainingAfterReconnect <= 0) {
                throw new McpTimeoutError(serverName);
              }
              if (rt.state === "connected" && rt.connection !== undefined) {
                return await runAttempt(false, remainingAfterReconnect);
              }
              throw new McpServerUnavailableError(serverName, rt.state);
            }

            if (timedOut) {
              throw new McpTimeoutError(serverName);
            }
            if (isAbortLike(error, callerSignal) || serverSignal.aborted) {
              throw new McpAbortError(serverName);
            }

            this._handleAuthError(rt, error, false);
            throw error;
          } finally {
            clearTimeout(inactivityTimer);
            clearTimeout(ceilingTimer);
          }
        };

        return await runAttempt(true, remainingAfterQueueMs);
      },
    );
  }

  // Transparent session-expiry re-initialize (ADR 0021 §5.4):
  // - Serialized per server and deduplicated by `expectedGeneration`, so concurrent 404s on the
  //   same expired session trigger only one re-initialize and reuse the new connection.
  // - Preserves queued requests and `rt.tools` during re-initialize instead of tearing them down.
  private _reinitializeForSessionExpiry(
    rt: ServerRuntime,
    expectedGeneration: number,
    options: { readonly timeoutMs: number; readonly signal: AbortSignal },
  ): Promise<void> {
    return this._serializeLifecycle(rt, async () => {
      if (this._closed || options.signal.aborted) return;
      if (
        rt.generation !== expectedGeneration &&
        rt.state === "connected" &&
        rt.connection !== undefined
      ) {
        return;
      }
      this._clearReconnectTimer(rt);
      this._clearListChangedTimer(rt);
      const oldConn = rt.connection;
      rt.connection = undefined;
      if (oldConn !== undefined) {
        await oldConn.close({ deleteTimeoutMs: this._httpDeleteTimeoutMs }).catch(() => undefined);
      }
      await this._connectLocked(rt, false, options);
    });
  }

  private _handleAuthError(
    rt: ServerRuntime,
    error: unknown,
    includeUnauthorized: boolean,
  ): boolean {
    if (error instanceof McpAuthRequiredError) {
      this._transitionToAuthRequired(rt, error.info);
      return true;
    }
    const insufficient = classifyInsufficientScope(this._sdk, error);
    if (insufficient.matched) {
      this._transitionToAuthRequired(rt, {
        reason: "insufficient_scope",
        ...(insufficient.scope === undefined ? {} : { requiredScope: insufficient.scope }),
        notice: `MCP server "${rt.config.name}" requires additional OAuth scope. Run /mcp login ${rt.config.name}.`,
      });
      return true;
    }
    if (includeUnauthorized && isUnauthorizedError(this._sdk, error)) {
      this._transitionToAuthRequired(rt, {
        reason: "missing_refresh",
        notice: `MCP server "${rt.config.name}" requires authentication. Run /mcp login ${rt.config.name}.`,
      });
      return true;
    }
    return false;
  }

  private _transitionToAuthRequired(rt: ServerRuntime, info: McpAuthRequiredInfo): void {
    this._clearReconnectTimer(rt);
    rt.lastError = info.notice;
    rt.requiredScope = info.requiredScope;
    this._setState(rt, "auth_required");
    this._emitRateLimitedNotice(rt.config.name, "auth_required", "warning", info.notice);
  }

  private _setState(rt: ServerRuntime, next: McpServerState): void {
    if (rt.state === next) return;
    rt.state = next;
    this._options.onStateChanged?.(this._snapshotOf(rt));
  }

  private _snapshotOf(rt: ServerRuntime): McpServerSnapshot {
    return {
      name: rt.config.name,
      config: rt.config,
      state: rt.state,
      tools: rt.tools,
      ...(rt.capabilities === undefined ? {} : { capabilities: rt.capabilities }),
      ...(rt.protocolEra === undefined ? {} : { protocolEra: rt.protocolEra }),
      ...(rt.lastError === undefined ? {} : { lastError: rt.lastError }),
      ...(rt.requiredScope === undefined ? {} : { requiredScope: rt.requiredScope }),
      generation: rt.generation,
      reconnectAttempt: rt.reconnectAttempt,
      supportsResources: rt.capabilities?.resources !== undefined,
    };
  }

  private _clearReconnectTimer(rt: ServerRuntime): void {
    if (rt.reconnectTimer !== undefined) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = undefined;
    }
  }

  private _clearListChangedTimer(rt: ServerRuntime): void {
    if (rt.listChangedTimer !== undefined) {
      clearTimeout(rt.listChangedTimer);
      rt.listChangedTimer = undefined;
    }
  }

  private _emitRateLimitedNotice(
    serverName: string,
    event: McpNoticeSource["event"],
    level: "info" | "warning" | "error",
    message: string,
  ): void {
    const key = `${serverName}\0${event}`;
    const nowMs = this._now();
    const last = this._lastNoticeAt.get(key);
    if (last !== undefined && nowMs - last < this._noticeRateLimitMs) {
      return;
    }
    this._lastNoticeAt.set(key, nowMs);
    this._options.onNotice?.(level, this._redact(message), { server: serverName, event });
  }

  private _redact(text: string): string {
    return this._options.redactor !== undefined ? this._options.redactor.redact(text) : text;
  }
}
