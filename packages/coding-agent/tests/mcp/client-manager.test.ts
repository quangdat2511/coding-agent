import { describe, expect, jest, onTestFinished, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import {
  DualSlotRequestQueue,
  McpAbortError,
  McpClientManager,
  type McpManagedConnection,
  McpServerUnavailableError,
  McpTimeoutError,
} from "../../src/mcp/client-manager.ts";
import type { McpHttpServerConfig, McpStdioServerConfig } from "../../src/mcp/config.ts";
import { McpSessionExpiredError } from "../../src/mcp/http-transport.ts";
import { createMcpLogger } from "../../src/mcp/logger.ts";
import type { McpClientSdk } from "../../src/mcp/sdk.ts";
import { mapMcpError } from "../../src/mcp/serialize.ts";

function makeStdioConfig(
  name: string,
  overrides: Partial<McpStdioServerConfig> = {},
): McpStdioServerConfig {
  return {
    name,
    source: "global",
    enabled: true,
    timeout: 60,
    connectTimeout: 30,
    protocol: "auto",
    transport: "stdio",
    command: "fake-mcp",
    args: [],
    env: {},
    ...overrides,
  };
}

function makeHttpConfig(
  name: string,
  overrides: Partial<McpHttpServerConfig> = {},
): McpHttpServerConfig {
  return {
    name,
    source: "global",
    enabled: true,
    timeout: 60,
    connectTimeout: 30,
    protocol: "auto",
    transport: "streamable-http",
    url: "https://mcp.example.com/rpc",
    headers: {},
    ...overrides,
  };
}

function makeTool(name: string, description = `Tool ${name}`): Tool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
  };
}

interface FakeConnectionControls {
  readonly connection: McpManagedConnection;
  triggerClose(): void;
  triggerToolsListChanged(): void;
  setTools(tools: Tool[]): void;
  readonly cancelledCount: () => number;
  readonly closed: () => boolean;
}

function createFakeConnection(
  options: {
    tools?: Tool[];
    callToolImpl?: (
      params: { name: string; arguments?: Record<string, unknown> },
      opts: {
        signal: AbortSignal;
        onprogress?: (p: { progress: number; total?: number; message?: string }) => void;
      },
    ) => Promise<CallToolResult>;
    listToolsImpl?: (opts?: { readonly signal?: AbortSignal }) => Promise<Tool[]>;
  } = {},
): FakeConnectionControls {
  let currentTools = options.tools ?? [makeTool("ping")];
  let closed = false;
  let cancelledCount = 0;
  let onUnexpectedClose: (() => void) | undefined;
  let onToolsListChanged: (() => void) | undefined;

  const connection: McpManagedConnection = {
    capabilities: { tools: { listChanged: true } },
    protocolEra: "legacy",
    async listTools(reqOpts) {
      if (options.listToolsImpl !== undefined) {
        return options.listToolsImpl(reqOpts);
      }
      return currentTools;
    },
    async callTool(params, reqOpts) {
      reqOpts.signal.addEventListener(
        "abort",
        () => {
          cancelledCount += 1;
        },
        { once: true },
      );
      if (options.callToolImpl !== undefined) {
        return options.callToolImpl(params, reqOpts);
      }
      return { content: [{ type: "text", text: `ok:${params.name}` }] };
    },
    async listResources() {
      return { resources: [] };
    },
    async listResourceTemplates() {
      return { resourceTemplates: [] };
    },
    async readResource() {
      return { contents: [] };
    },
    setHandlers(handlers) {
      onUnexpectedClose = handlers.onUnexpectedClose;
      onToolsListChanged = handlers.onToolsListChanged;
    },
    async close() {
      closed = true;
    },
  };

  return {
    connection,
    triggerClose: () => onUnexpectedClose?.(),
    triggerToolsListChanged: () => onToolsListChanged?.(),
    setTools: (tools) => {
      currentTools = tools;
    },
    cancelledCount: () => cancelledCount,
    closed: () => closed,
  };
}

describe("mcp/client-manager", () => {
  test("does not load @modelcontextprotocol/client SDK when no enabled servers exist", async () => {
    let sdkLoads = 0;
    const manager = new McpClientManager({
      home: "/tmp/unused-mcp-home",
      loadSdk: async () => {
        sdkLoads += 1;
        return {} as McpClientSdk;
      },
    });

    await manager.start(
      new Map([["disabled-srv", makeStdioConfig("disabled-srv", { enabled: false })]]),
    );

    expect(sdkLoads).toBe(0);
    expect(manager.getServerSnapshot("disabled-srv")?.state).toBe("disconnected");
    await manager.shutdown("quit");
  });

  test("enforces concurrency queue invariants: queue-inclusive timeout, immediate abort eviction, deadlock-free dual slots, guaranteed release, and non-blocking shutdown", async () => {
    const queue = new DualSlotRequestQueue({ maxPerServer: 1, maxGlobal: 2 });

    // Hold server A slot 1 and server B slot 1 (global = 2, full)
    let releaseA1!: () => void;
    let releaseB1!: () => void;
    const a1Done = queue.run(
      "A",
      { timeoutMs: 5_000, signal: new AbortController().signal },
      async () => {
        await new Promise<void>((r) => {
          releaseA1 = r;
        });
        return "a1";
      },
    );
    const b1Done = queue.run(
      "B",
      { timeoutMs: 5_000, signal: new AbortController().signal },
      async () => {
        await new Promise<void>((r) => {
          releaseB1 = r;
        });
        return "b1";
      },
    );

    // Waiter on A with abort signal -> evicted immediately before dispatch
    let abortedDispatched = false;
    const abortCtrl = new AbortController();
    const abortedPromise = queue.run(
      "A",
      { timeoutMs: 5_000, signal: abortCtrl.signal },
      async () => {
        abortedDispatched = true;
        return "never";
      },
    );
    abortCtrl.abort();
    await expect(abortedPromise).rejects.toBeInstanceOf(McpAbortError);

    // Waiter on A with short queue-inclusive timeout -> times out while queued
    let timedOutDispatched = false;
    const timeoutPromise = queue.run(
      "A",
      { timeoutMs: 25, signal: new AbortController().signal },
      async () => {
        timedOutDispatched = true;
        return "never";
      },
    );
    await expect(timeoutPromise).rejects.toBeInstanceOf(McpTimeoutError);

    // Waiter on C (different server) -> blocked by global=2, then runs as soon as B1 finishes (deadlock-free)
    const cPromise = queue.run(
      "C",
      { timeoutMs: 5_000, signal: new AbortController().signal },
      async () => "c1",
    );

    // Waiter on A -> rejected immediately on server A shutdown without waiting for A1
    const shutdownWaiter = queue.run(
      "A",
      { timeoutMs: 5_000, signal: new AbortController().signal },
      async () => "never",
    );
    queue.rejectServer("A", new McpServerUnavailableError("A", "closed"));
    await expect(shutdownWaiter).rejects.toBeInstanceOf(McpServerUnavailableError);

    // Release B1 -> C should run even though A1 is still running!
    releaseB1();
    expect(await cPromise).toBe("c1");

    // Release A1 -> verify slots were released cleanly and neither evicted waiter ran
    releaseA1();
    expect(await a1Done).toBe("a1");
    expect(await b1Done).toBe("b1");
    expect(abortedDispatched).toBe(false);
    expect(timedOutDispatched).toBe(false);
    expect(queue.activeGlobal).toBe(0);
    expect(queue.activeForServer("A")).toBe(0);
    expect(queue.activeForServer("B")).toBe(0);
    expect(queue.activeForServer("C")).toBe(0);
  });

  test("caps concurrent startup connects to maxConcurrentConnects", async () => {
    let inFlight = 0;
    let maxSeen = 0;

    const manager = new McpClientManager({
      home: "/tmp/unused",
      maxConcurrentConnects: 2,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        inFlight += 1;
        maxSeen = Math.max(maxSeen, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return createFakeConnection().connection;
      },
    });

    const configs = new Map(
      ["s1", "s2", "s3", "s4", "s5"].map((n) => [n, makeStdioConfig(n)] as const),
    );
    await manager.start(configs);

    expect(maxSeen).toBe(2);
    expect(manager.getAllSnapshots().every((s) => s.state === "connected")).toBe(true);
    await manager.shutdown("quit");
  });

  test("resets call timeout on notifications/progress up to hard total ceiling and aborts on cancel", async () => {
    let fake!: FakeConnectionControls;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      maxCallTotalTimeoutMs: 140,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        fake = createFakeConnection({
          callToolImpl: async (params, { signal, onprogress }) => {
            if (params.name === "slow-progress-ok") {
              // Call timeout is 50 ms, but progress fires every 25 ms -> completes at 80 ms!
              for (let i = 1; i <= 3; i += 1) {
                await new Promise((r) => setTimeout(r, 25));
                if (signal.aborted) throw new Error("aborted");
                onprogress?.({ progress: i, total: 3, message: `step ${i}` });
              }
              return { content: [{ type: "text", text: "finished" }] };
            }
            // Infinite progress -> must hit maxCallTotalTimeoutMs (140 ms) ceiling
            return await new Promise<CallToolResult>((_resolve, reject) => {
              const interval = setInterval(() => {
                onprogress?.({ progress: 1, message: "still going" });
              }, 20);
              signal.addEventListener(
                "abort",
                () => {
                  clearInterval(interval);
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          },
        });
        return fake.connection;
      },
    });

    await manager.start(new Map([["srv", makeStdioConfig("srv", { timeout: 0.05 })]]));

    // 1. Progress resets inactivity timer so 75 ms call succeeds despite 50 ms inactivity timeout
    const progressSeen: number[] = [];
    const okResult = await manager.callTool(
      "srv",
      { name: "slow-progress-ok" },
      {
        timeoutMs: 50,
        onProgress: (p) => progressSeen.push(p.progress),
      },
    );
    expect(okResult.content).toEqual([{ type: "text", text: "finished" }]);
    expect(progressSeen).toEqual([1, 2, 3]);

    // 2. Infinite progress hits hard ceiling (140 ms) and triggers abort/cancellation
    await expect(
      manager.callTool("srv", { name: "infinite-progress" }, { timeoutMs: 50 }),
    ).rejects.toBeInstanceOf(McpTimeoutError);
    expect(fake.cancelledCount()).toBeGreaterThanOrEqual(1);

    // 3. Explicit AbortSignal cancels immediately
    const userAbort = new AbortController();
    const cancelPromise = manager.callTool(
      "srv",
      { name: "infinite-progress" },
      { signal: userAbort.signal, timeoutMs: 5_000 },
    );
    setTimeout(() => userAbort.abort(), 20);
    await expect(cancelPromise).rejects.toBeInstanceOf(McpAbortError);

    await manager.shutdown("quit");
  });

  test("updateServerConfig connects an enabled server and disconnects a disabled one", async () => {
    const connections: FakeConnectionControls[] = [];
    let sdkLoads = 0;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => {
        sdkLoads += 1;
        return {} as McpClientSdk;
      },
      createConnection: async () => {
        const fake = createFakeConnection();
        connections.push(fake);
        return fake.connection;
      },
    });
    await manager.start(new Map([["docs", makeStdioConfig("docs", { enabled: false })]]));
    expect(sdkLoads).toBe(0);

    const enabled = await manager.updateServerConfig(makeStdioConfig("docs"));
    expect(enabled).toMatchObject({ state: "connected", config: { enabled: true } });
    expect(enabled.tools.map(({ name }) => name)).toEqual(["ping"]);

    const disabled = await manager.updateServerConfig(makeStdioConfig("docs", { enabled: false }));
    expect(disabled).toMatchObject({
      state: "disconnected",
      config: { enabled: false },
      tools: [],
    });
    expect(connections.map((fake) => fake.closed())).toEqual([true]);
    await manager.shutdown("quit");
  });

  test("a server disabled or connected while it waits for its startup turn is not connected again", async () => {
    const firstConnect = Promise.withResolvers<void>();
    const connected: string[] = [];
    const manager = new McpClientManager({
      home: "/tmp/unused",
      maxConcurrentConnects: 1,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async (config) => {
        connected.push(config.name);
        if (config.name === "slow") await firstConnect.promise;
        return createFakeConnection().connection;
      },
    });
    const started = manager.start(
      new Map(["slow", "disabled", "early"].map((name) => [name, makeStdioConfig(name)])),
    );
    await manager.updateServerConfig(makeStdioConfig("disabled", { enabled: false }));
    await manager.reconnectServer("early");
    firstConnect.resolve();
    await started;

    expect(connected).toEqual(["slow", "early"]);
    await manager.shutdown("quit");
  });

  test("a server disabled while its old connection closes is not connected again", async () => {
    const closing = Promise.withResolvers<void>();
    let connects = 0;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        connects += 1;
        const { connection } = createFakeConnection();
        return { ...connection, close: () => closing.promise };
      },
    });
    await manager.start(new Map([["docs", makeStdioConfig("docs")]]));
    const reconnected = manager.reconnectServer("docs");
    await Bun.sleep(5);
    const disabled = manager.updateServerConfig(makeStdioConfig("docs", { enabled: false }));
    closing.resolve();
    await Promise.all([reconnected, disabled]);

    expect(connects).toBe(1);
    expect(manager.getServerSnapshot("docs")?.state).toBe("disconnected");
    await manager.shutdown("quit");
  });

  test("the notice about changed tools is rate-limited like the others", async () => {
    const notices: string[] = [];
    let tools = 1;
    let changed: () => void = () => undefined;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      listChangedDebounceMs: 0,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => ({
        ...createFakeConnection().connection,
        listTools: async () =>
          Array.from({ length: tools }, (_, index) => ({
            name: `t${index}`,
            inputSchema: { type: "object" as const },
          })),
        setHandlers: (handlers) => {
          changed = handlers.onToolsListChanged;
        },
      }),
      onNotice: (_level, message) => notices.push(message),
    });
    await manager.start(new Map([["docs", makeStdioConfig("docs")]]));
    for (tools of [2, 3, 4]) {
      changed();
      await Bun.sleep(15);
    }
    expect(manager.getServerSnapshot("docs")?.tools).toHaveLength(4);
    expect(notices).toEqual(['MCP server "docs" updated tools (+1)']);
    await manager.shutdown("quit");
  });

  test("beforeSend can refuse a request once it leaves the queue", async () => {
    const release = Promise.withResolvers<void>();
    const sent: string[] = [];
    const fake = createFakeConnection({
      callToolImpl: async ({ name }) => {
        sent.push(name);
        await release.promise;
        return { content: [] };
      },
    });
    const manager = new McpClientManager({
      home: "/tmp/unused",
      maxPerServerInflight: 1,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => fake.connection,
    });
    await manager.start(new Map([["docs", makeStdioConfig("docs")]]));

    let stale = false;
    const first = manager.callTool("docs", { name: "first" });
    const queued = manager.callTool(
      "docs",
      { name: "queued" },
      {
        beforeSend: () => {
          if (stale) throw new Error("the definition changed");
        },
      },
    );
    stale = true;
    release.resolve();

    await first;
    await expect(queued).rejects.toThrow("the definition changed");
    expect(sent).toEqual(["first"]);
    await manager.shutdown("quit");
  });

  test("the notice of a failed connect names the server and event but not the error text", async () => {
    const notices: { message: string; source: unknown }[] = [];
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      onNotice: (_level, message, source) => notices.push({ message, source }),
      createConnection: async () => {
        throw new Error("spawn /secret/path ENOENT");
      },
    });
    await manager.start(new Map([["docs", makeStdioConfig("docs")]]));

    expect(notices).toEqual([
      {
        message: 'MCP server "docs" failed to connect. Run /mcp status docs for details.',
        source: { server: "docs", event: "connect_failed" },
      },
    ]);
    expect(manager.getServerSnapshot("docs")?.lastError).toBe("spawn /secret/path ENOENT");
    await manager.shutdown("quit");
  });

  test("auto-reconnects up to 3 attempts, fails fast while reconnecting, and unregisters tools only when retries exhaust", async () => {
    let connectAttempt = 0;
    let currentFake!: FakeConnectionControls;
    const toolUpdates: Array<{ server: string; count: number }> = [];
    const notices: string[] = [];

    const manager = new McpClientManager({
      home: "/tmp/unused",
      reconnectBackoffMs: [20, 20, 20],
      loadSdk: async () => ({}) as McpClientSdk,
      onToolsChanged: (server, tools) => {
        toolUpdates.push({ server, count: tools.length });
      },
      onNotice: (_level, msg) => notices.push(msg),
      createConnection: async () => {
        connectAttempt += 1;
        if (connectAttempt === 1) {
          currentFake = createFakeConnection({ tools: [makeTool("alpha"), makeTool("beta")] });
          return currentFake.connection;
        }
        throw new Error(`connect failure #${connectAttempt}`);
      },
    });

    await manager.start(new Map([["flaky", makeStdioConfig("flaky")]]));
    expect(manager.getServerSnapshot("flaky")?.state).toBe("connected");
    expect(manager.getServerSnapshot("flaky")?.tools.length).toBe(2);

    // Trigger unexpected transport drop
    currentFake.triggerClose();
    expect(manager.getServerSnapshot("flaky")?.state).toBe("reconnecting");
    // Last-known tools stay registered during reconnect window
    expect(manager.getServerSnapshot("flaky")?.tools.length).toBe(2);

    // Tool call during reconnecting fails fast immediately
    await expect(manager.callTool("flaky", { name: "alpha" })).rejects.toBeInstanceOf(
      McpServerUnavailableError,
    );

    // Wait for 3 backoff retries to exhaust
    const deadline = Date.now() + 1_000;
    while (manager.getServerSnapshot("flaky")?.state !== "failed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(manager.getServerSnapshot("flaky")?.state).toBe("failed");
    // 1 initial connect + 3 automatic retries = 4 total attempts
    expect(connectAttempt).toBe(4);
    // Tools are unregistered only after retries exhaust
    expect(manager.getServerSnapshot("flaky")?.tools.length).toBe(0);
    expect(toolUpdates.at(-1)).toEqual({ server: "flaky", count: 0 });
    expect(notices.some((n) => n.includes("/mcp reconnect flaky"))).toBe(true);

    await manager.shutdown("quit");
  });

  test("debounces tools/list_changed, runs trailing dirty fetch, and discards stale generation responses", async () => {
    let listCalls = 0;
    let releaseFirstRefresh!: () => void;
    let fake!: FakeConnectionControls;
    const toolSnapshots: string[][] = [];

    const manager = new McpClientManager({
      home: "/tmp/unused",
      listChangedDebounceMs: 25,
      loadSdk: async () => ({}) as McpClientSdk,
      onToolsChanged: (_server, tools) => {
        toolSnapshots.push(tools.map((t) => t.name));
      },
      createConnection: async () => {
        fake = createFakeConnection({
          listToolsImpl: async () => {
            listCalls += 1;
            if (listCalls === 1) {
              return [makeTool("t1")];
            }
            if (listCalls === 2) {
              await new Promise<void>((r) => {
                releaseFirstRefresh = r;
              });
              return [makeTool("t1"), makeTool("t2")];
            }
            return [makeTool("t1"), makeTool("t2"), makeTool("t3")];
          },
        });
        return fake.connection;
      },
    });

    await manager.start(new Map([["dyn", makeStdioConfig("dyn")]]));
    expect(toolSnapshots).toEqual([["t1"]]);

    // Rapid burst of 3 notifications collapses to 1 debounced fetch
    fake.triggerToolsListChanged();
    fake.triggerToolsListChanged();
    fake.triggerToolsListChanged();
    await new Promise((r) => setTimeout(r, 45));
    expect(listCalls).toBe(2);

    // Another notification arrives mid-fetch -> sets dirty flag -> triggers trailing fetch after first completes
    fake.triggerToolsListChanged();
    await new Promise((r) => setTimeout(r, 35));
    releaseFirstRefresh();

    const deadline = Date.now() + 500;
    while (listCalls < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(listCalls).toBe(3);
    expect(toolSnapshots.at(-1)).toEqual(["t1", "t2", "t3"]);

    await manager.shutdown("quit");
  });

  test("performs single transparent re-initialize and retry on verified HTTP 404 session expiry only", async () => {
    let connectCount = 0;
    let callCount = 0;

    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        connectCount += 1;
        const connIndex = connectCount;
        return createFakeConnection({
          callToolImpl: async (params) => {
            callCount += 1;
            if (connIndex === 1 && params.name === "verified-404") {
              throw new McpSessionExpiredError("old-sess-1");
            }
            if (params.name === "arbitrary-404") {
              // Arbitrary HTTP 404 (not McpSessionExpiredError) -> must NOT retry!
              throw new Error("HTTP 404 Not Found");
            }
            return { content: [{ type: "text", text: `ok-conn-${connIndex}` }] };
          },
        }).connection;
      },
    });

    await manager.start(new Map([["http-srv", makeHttpConfig("http-srv")]]));
    expect(connectCount).toBe(1);

    // Verified 404 -> transparent re-init (connectCount becomes 2) + single retry succeeds
    const res = await manager.callTool("http-srv", { name: "verified-404" });
    expect(res.content).toEqual([{ type: "text", text: "ok-conn-2" }]);
    expect(connectCount).toBe(2);
    expect(callCount).toBe(2);

    // Arbitrary 404 -> never re-initializes or retries
    await expect(manager.callTool("http-srv", { name: "arbitrary-404" })).rejects.toThrow(
      /HTTP 404 Not Found/,
    );
    expect(connectCount).toBe(2);
    expect(callCount).toBe(3);

    await manager.shutdown("quit");
  });

  test("shutdown('new' | 'resume') keeps healthy connections alive while cancelling old-run ops; shutdown('quit') tears down", async () => {
    let fake!: FakeConnectionControls;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        fake = createFakeConnection({
          callToolImpl: async (_params, { signal }) => {
            return await new Promise<CallToolResult>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          },
        });
        return fake.connection;
      },
    });

    await manager.start(new Map([["keep", makeStdioConfig("keep")]]));

    const inFlight = manager.callTool("keep", { name: "long-op" });
    await new Promise((r) => setTimeout(r, 15));

    // /new cancels old-run in-flight op but keeps connection open!
    await manager.shutdown("new");
    await expect(inFlight).rejects.toBeInstanceOf(McpAbortError);
    expect(fake.closed()).toBe(false);
    expect(manager.getServerSnapshot("keep")?.state).toBe("connected");

    // /quit tears down the connection completely
    await manager.shutdown("quit");
    expect(fake.closed()).toBe(true);
    expect(manager.getServerSnapshot("keep")?.state).toBe("closed");
  });

  test("discards stale tools/list refresh when generation advances during reconnect", async () => {
    let connectNum = 0;
    let releaseStaleList!: () => void;
    let firstFake!: FakeConnectionControls;

    const manager = new McpClientManager({
      home: "/tmp/unused",
      listChangedDebounceMs: 10,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        connectNum += 1;
        if (connectNum === 1) {
          let calls = 0;
          firstFake = createFakeConnection({
            listToolsImpl: async (opts) => {
              calls += 1;
              if (calls === 1) return [makeTool("v1")];
              await new Promise<void>((r) => {
                releaseStaleList = r;
                opts?.signal?.addEventListener("abort", () => r(), { once: true });
              });
              return [makeTool("stale-from-gen1")];
            },
          });
          return firstFake.connection;
        }
        return createFakeConnection({ tools: [makeTool("fresh-from-gen2")] }).connection;
      },
    });

    await manager.start(new Map([["gen-srv", makeStdioConfig("gen-srv")]]));
    expect(manager.getServerSnapshot("gen-srv")?.tools.map((t) => t.name)).toEqual(["v1"]);

    // Trigger refresh on gen 1, wait until it is in-flight
    firstFake.triggerToolsListChanged();
    await new Promise((r) => setTimeout(r, 25));

    // Reconnect advances generation and loads fresh-from-gen2
    await manager.reconnectServer("gen-srv");
    expect(manager.getServerSnapshot("gen-srv")?.tools.map((t) => t.name)).toEqual([
      "fresh-from-gen2",
    ]);

    // Now resolve the stale gen-1 listTools -> must be discarded!
    releaseStaleList();
    await new Promise((r) => setTimeout(r, 25));
    expect(manager.getServerSnapshot("gen-srv")?.tools.map((t) => t.name)).toEqual([
      "fresh-from-gen2",
    ]);

    await manager.shutdown("quit");
  });

  test("real SDK v2 Client + McpStdioTransport handles handshake, tools/call, notifications/message, and notifications/cancelled", async () => {
    const home = await mkdtemp(join(tmpdir(), "coding-agent-mcp-e2e-"));
    try {
      const logger = createMcpLogger({ home });
      const cancelFile = join(home, "cancelled.txt");

      const serverScript = `
        const { writeFileSync } = require("node:fs");
        let buf = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "server/discover") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "Method not found" },
              }) + "\\n");
            } else if (msg.method === "initialize") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: { listChanged: true }, logging: {} },
                  serverInfo: { name: "inline-stdio", version: "1.0.0" },
                },
              }) + "\\n");
            } else if (msg.method === "tools/list") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    { name: "echo", description: "Echoes input", inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
                    { name: "hang", description: "Hangs until cancelled", inputSchema: { type: "object", properties: {} } },
                  ],
                },
              }) + "\\n");
            } else if (msg.method === "tools/call") {
              if (msg.params?.name === "echo") {
                process.stdout.write(JSON.stringify({
                  jsonrpc: "2.0",
                  method: "notifications/message",
                  params: { level: "info", logger: "inline", data: "echo-called" },
                }) + "\\n");
                process.stdout.write(JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { content: [{ type: "text", text: "echo:" + String(msg.params?.arguments?.msg ?? "") }] },
                }) + "\\n");
              }
            } else if (msg.method === "notifications/cancelled") {
              writeFileSync(${JSON.stringify(cancelFile)}, String(msg.params?.requestId ?? "cancelled"));
            }
          }
        });
      `;

      const manager = new McpClientManager({ home, logger });
      await manager.start(
        new Map([
          [
            "inline",
            makeStdioConfig("inline", {
              command: process.execPath,
              args: ["-e", serverScript],
            }),
          ],
        ]),
      );

      const snap = manager.getServerSnapshot("inline");
      expect(snap?.state).toBe("connected");
      expect(snap?.tools.map((t) => t.name)).toEqual(["echo", "hang"]);

      const echoRes = await manager.callTool("inline", {
        name: "echo",
        arguments: { msg: "hello" },
      });
      expect(echoRes.content).toEqual([{ type: "text", text: "echo:hello" }]);

      // Abort an in-flight call and verify server receives notifications/cancelled
      const abortCtrl = new AbortController();
      const hangPromise = manager.callTool(
        "inline",
        { name: "hang" },
        { signal: abortCtrl.signal, timeoutMs: 5_000 },
      );
      setTimeout(() => abortCtrl.abort(), 30);
      await expect(hangPromise).rejects.toBeInstanceOf(McpAbortError);

      // Give child a moment to flush cancelled file
      const deadline = Date.now() + 1_000;
      let cancelledContent = "";
      while (Date.now() < deadline) {
        try {
          cancelledContent = await readFile(cancelFile, "utf8");
          if (cancelledContent.length > 0) break;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      expect(cancelledContent.length).toBeGreaterThan(0);

      await manager.shutdown("quit");
      await logger.flush();
      const logText = await readFile(logger.logPath, "utf8");
      expect(logText).toContain("[inline] [notification:info:inline] echo-called");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("deduplicates concurrent HTTP 404 session-expiry re-initializations without dropping queue or tools", async () => {
    let connectCount = 0;
    const toolChanges: number[] = [];

    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      onToolsChanged: (_srv, tools) => {
        toolChanges.push(tools.length);
      },
      createConnection: async () => {
        connectCount += 1;
        const connIndex = connectCount;
        if (connIndex === 2) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return createFakeConnection({
          tools: [makeTool("a"), makeTool("b")],
          callToolImpl: async (params) => {
            if (connIndex === 1) {
              throw new McpSessionExpiredError("expired-sess-1");
            }
            return { content: [{ type: "text", text: `${params.name}:conn-${connIndex}` }] };
          },
        }).connection;
      },
    });

    await manager.start(new Map([["http-concurrent", makeHttpConfig("http-concurrent")]]));
    expect(connectCount).toBe(1);
    expect(toolChanges).toEqual([2]);

    // Fire 2 concurrent calls that both hit verified 404 on generation 1
    const [resA, resB] = await Promise.all([
      manager.callTool("http-concurrent", { name: "a" }),
      manager.callTool("http-concurrent", { name: "b" }),
    ]);

    expect(resA.content).toEqual([{ type: "text", text: "a:conn-2" }]);
    expect(resB.content).toEqual([{ type: "text", text: "b:conn-2" }]);
    // Re-initialized only ONCE for both concurrent 404s, and never cleared tools to 0
    expect(connectCount).toBe(2);
    expect(toolChanges.every((count) => count > 0)).toBe(true);

    await manager.shutdown("quit");
  });

  test("progress notification resets inactivity timer to full baseTimeoutMs even after waiting in queue", async () => {
    const waiterStarted = Promise.withResolvers<void>();
    const blockerAnswer = Promise.withResolvers<CallToolResult>();
    const waiterAnswer = Promise.withResolvers<CallToolResult>();
    let sendProgress: (() => void) | undefined;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      maxPerServerInflight: 1,
      maxCallTotalTimeoutMs: 10_000,
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () =>
        createFakeConnection({
          callToolImpl: (params, { signal, onprogress }) => {
            if (params.name === "blocker") return blockerAnswer.promise;
            signal.addEventListener("abort", () => waiterAnswer.reject(signal.reason), {
              once: true,
            });
            sendProgress = () => onprogress?.({ progress: 1, total: 2, message: "halfway" });
            waiterStarted.resolve();
            return waiterAnswer.promise;
          },
        }).connection,
    });

    await manager.start(new Map([["q-srv", makeStdioConfig("q-srv")]]));

    // The clock moves only when the test advances it, so a slow host cannot change the outcome.
    jest.useFakeTimers();
    onTestFinished(() => {
      jest.useRealTimers();
    });

    const blocker = manager.callTool("q-srv", { name: "blocker" }, { timeoutMs: 5_000 });
    const waiter = manager.callTool("q-srv", { name: "waiter" }, { timeoutMs: 1_000 });

    // The waiter spends 600 ms of its 1000 ms in the queue, and sends progress at 900 ms.
    jest.advanceTimersByTime(600);
    blockerAnswer.resolve({ content: [{ type: "text", text: "done-blocker" }] });
    await waiterStarted.promise;
    jest.advanceTimersByTime(300);
    sendProgress?.();

    // 900 ms more is past the first deadline (1000 ms) and past a reset to the 400 ms that were
    // left after the queue (1300 ms), but inside a reset to the full 1000 ms (1900 ms).
    jest.advanceTimersByTime(900);
    waiterAnswer.resolve({ content: [{ type: "text", text: "done-waiter" }] });

    const [bRes, wRes] = await Promise.all([blocker, waiter]);
    expect(bRes.content).toEqual([{ type: "text", text: "done-blocker" }]);
    expect(wRes.content).toEqual([{ type: "text", text: "done-waiter" }]);

    jest.useRealTimers();
    await manager.shutdown("quit");
  });

  test("closes created connection when initial listTools() throws so no process leaks", async () => {
    let fake!: FakeConnectionControls;
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () => {
        fake = createFakeConnection({
          listToolsImpl: async () => {
            throw new Error("listTools failed");
          },
        });
        return fake.connection;
      },
    });

    await manager.start(new Map([["leak-check", makeStdioConfig("leak-check")]]));
    expect(manager.getServerSnapshot("leak-check")?.state).toBe("failed");
    expect(fake.closed()).toBe(true);

    await manager.shutdown("quit");
  });

  test("reads InsufficientScopeError.requiredScope when transitioning to auth_required", async () => {
    const manager = new McpClientManager({
      home: "/tmp/unused",
      loadSdk: async () => ({}) as McpClientSdk,
      createConnection: async () =>
        createFakeConnection({
          callToolImpl: async () => {
            const err = new Error("Insufficient scope") as Error & { requiredScope?: string };
            err.name = "InsufficientScopeError";
            err.requiredScope = "tools:write";
            throw err;
          },
        }).connection,
    });

    await manager.start(new Map([["scope-srv", makeHttpConfig("scope-srv")]]));
    await expect(manager.callTool("scope-srv", { name: "ping" })).rejects.toThrow(
      /Insufficient scope/,
    );
    const snap = manager.getServerSnapshot("scope-srv");
    expect(snap?.state).toBe("auth_required");
    expect(snap?.requiredScope).toBe("tools:write");

    await manager.shutdown("quit");
  });

  test("aligns McpTimeoutError and McpAbortError with CDA-510 mapMcpError", () => {
    const activeSignal = new AbortController().signal;
    const timeoutMapped = mapMcpError(new McpTimeoutError("srv"), {
      action: "tools/call on srv",
      signal: activeSignal,
      redact: (t) => t,
    });
    expect(timeoutMapped.code).toBe("TIMEOUT");

    const abortMapped = mapMcpError(new McpAbortError("srv"), {
      action: "tools/call on srv",
      signal: activeSignal,
      redact: (t) => t,
    });
    expect(abortMapped.code).toBe("SIGNAL");
  });

  test("real SDK v2 Client + McpStdioTransport falls back to legacy initialize when server exits on server/discover", async () => {
    const home = await mkdtemp(join(tmpdir(), "coding-agent-mcp-legacy-exit-"));
    try {
      const legacyExitScript = `
        let buf = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "server/discover") {
              process.exit(1);
            } else if (msg.method === "initialize") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "strict-legacy", version: "1.0.0" },
                },
              }) + "\\n");
            } else if (msg.method === "tools/list") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [{ name: "legacy_tool", description: "Works", inputSchema: { type: "object", properties: {} } }],
                },
              }) + "\\n");
            }
          }
        });
      `;

      const manager = new McpClientManager({ home });
      await manager.start(
        new Map([
          [
            "strict-legacy",
            makeStdioConfig("strict-legacy", {
              command: process.execPath,
              args: ["-e", legacyExitScript],
            }),
          ],
        ]),
      );

      const snap = manager.getServerSnapshot("strict-legacy");
      expect(snap?.state).toBe("connected");
      expect(snap?.tools.map((t) => t.name)).toEqual(["legacy_tool"]);
      await manager.shutdown("quit");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
