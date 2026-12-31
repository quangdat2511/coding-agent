// The wait for MCP Servers before an Agent Run, in every Client except the TUI (ADR 0025 §8).
import { afterEach, describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import type { McpServerSnapshot } from "../../src/mcp/client-manager.ts";
import type { McpServerConfig } from "../../src/mcp/config.ts";
import { createMcpServersWait } from "../../src/mcp/wait.ts";
import {
  fakeServer,
  http,
  type McpHarness,
  type McpHarnessOptions,
  mcpHarness,
  needsAuth,
  stdio,
  tool,
  until,
} from "../support/mcp-extension.ts";

const opened: McpHarness[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.dispose();
});

async function open(options: McpHarnessOptions = {}): Promise<McpHarness> {
  const harness = await mcpHarness(options);
  opened.push(harness);
  return harness;
}

// Whether `wait` has settled after the pending callbacks ran.
async function settled(wait: Promise<void>): Promise<boolean> {
  let done = false;
  void wait.then(() => {
    done = true;
  });
  await Bun.sleep(20);
  return done;
}

const neverSignal = () => new AbortController().signal;

describe("the wait of builtin:mcp", () => {
  it("lasts until a slow server has connected, and its tools are there when it ends", async () => {
    const release = Promise.withResolvers<void>();
    const docs = fakeServer({ tools: [tool("echo")], onConnect: () => release.promise });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");

    const wait = mcp.mcp.waitForServers(neverSignal());
    if (wait === undefined) throw new Error("no wait");
    expect(await settled(wait)).toBe(false);

    release.resolve();
    await wait;
    expect(mcp.toolNames()).toEqual(["mcp__docs__echo"]);
    expect(mcp.mcp.waitForServers(neverSignal())).toBeUndefined();
  });

  it("ends at once for a server that failed, with the notice of the failure", async () => {
    const broken = fakeServer({
      onConnect: () => {
        throw new Error("no such command");
      },
    });
    const mcp = await open({ servers: { broken }, globalConfig: { broken: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");

    await mcp.mcp.waitForServers(neverSignal());

    expect(mcp.notices).toEqual([
      'error: MCP server "broken" failed to connect. Run /mcp status broken for details.',
    ]);
    expect(mcp.mcp.waitForServers(neverSignal())).toBeUndefined();
  });

  it("does not wait for a server that needs sign-in, or for a disabled one", async () => {
    const mcp = await open({
      servers: { auth: fakeServer({ onConnect: () => needsAuth("auth") }) },
      globalConfig: { auth: http(), off: stdio({ enabled: false }) },
    });
    await mcp.runtime.dispatchSessionStart("startup");

    await mcp.mcp.waitForServers(neverSignal());

    expect(mcp.notices).toEqual([
      'warning: MCP server "auth" requires authentication. Run /mcp login auth.',
    ]);
  });

  it("names the servers it waits for once the notice time has passed", async () => {
    const release = Promise.withResolvers<void>();
    const mcp = await open({
      servers: {
        slow: fakeServer({ onConnect: () => release.promise }),
        quick: fakeServer(),
      },
      globalConfig: { slow: stdio(), quick: stdio() },
      extension: { waitNoticeMs: 50 },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    const wait = mcp.mcp.waitForServers(neverSignal());
    if (wait === undefined) throw new Error("no wait");

    await until(() => mcp.notices.length > 0, "the notice");
    expect(mcp.notices).toEqual(["info: Waiting for MCP servers to connect: slow."]);

    release.resolve();
    await wait;
    expect(mcp.notices).toHaveLength(1);
  });

  it("ends when its signal aborts, while the server goes on connecting", async () => {
    const release = Promise.withResolvers<void>();
    const docs = fakeServer({ tools: [tool("echo")], onConnect: () => release.promise });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    const cancel = new AbortController();
    const wait = mcp.mcp.waitForServers(cancel.signal);
    if (wait === undefined) throw new Error("no wait");

    cancel.abort();
    await wait;
    expect(mcp.toolNames()).toEqual([]);
    release.resolve();
    await until(() => mcp.toolNames().length === 1, "the tool");
  });

  it("waits again for the servers of a /reload", async () => {
    const docs = fakeServer({ tools: [tool("a")] });
    const release = Promise.withResolvers<void>();
    const extra = fakeServer({ tools: [tool("b")], onConnect: () => release.promise });
    const mcp = await open({ servers: { docs, extra }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await mcp.mcp.waitForServers(neverSignal());

    await writeFile(mcp.globalPath, JSON.stringify({ mcpServers: { extra: stdio() } }));
    await mcp.runtime.reload("session-1");
    const wait = mcp.mcp.waitForServers(neverSignal());
    if (wait === undefined) throw new Error("no wait after the reload");
    expect(await settled(wait)).toBe(false);

    release.resolve();
    await wait;
    expect(mcp.toolNames()).toEqual(["mcp__extra__b"]);
  });

  it("has nothing to wait for without servers, or when a User Extension replaces builtin:mcp", async () => {
    const none = await open();
    await none.runtime.dispatchSessionStart("startup");
    expect(none.mcp.waitForServers(neverSignal())).toBeUndefined();

    const replaced = await open({
      servers: { docs: fakeServer({ onConnect: () => new Promise(() => undefined) }) },
      globalConfig: { docs: stdio() },
      cliExtension: `export default { replaces: ["builtin:mcp"], setup() {} };`,
    });
    await replaced.runtime.dispatchSessionStart("startup");
    expect(replaced.mcp.waitForServers(neverSignal())).toBeUndefined();
  });

  it("has nothing to wait for when the MCP Configuration Files cannot be read", async () => {
    const mcp = await open({
      servers: { docs: fakeServer({ onConnect: () => new Promise(() => undefined) }) },
      globalConfig: { docs: stdio() },
      projectTrust: {
        isTrusted: () => {
          throw new Error("the trust store is unreadable");
        },
        state: () => ({ decision: "undecided", source: "saved", ask: false, resources: [] }),
        subscribe: () => () => undefined,
      },
    });

    await mcp.runtime.dispatchSessionStart("startup").catch(() => undefined);

    expect(mcp.mcp.waitForServers(neverSignal())).toBeUndefined();
  });
});

describe("a server that needs sign-in where nobody can sign in", () => {
  it("counts as failed, and the notice says so instead of asking for /mcp login", async () => {
    const mcp = await open({
      servers: { auth: fakeServer({ onConnect: () => needsAuth("auth") }) },
      globalConfig: { auth: http() },
      extension: { signInPossible: false },
    });
    await mcp.runtime.dispatchSessionStart("startup");

    await mcp.mcp.waitForServers(neverSignal());

    expect(mcp.notices).toEqual([
      'error: MCP server "auth" needs sign-in, which is not possible here, so it counts as failed. Sign in with /mcp login auth in the TUI.',
    ]);
  });
});

describe("the limit of the wait", () => {
  const config = (name: string, connectTimeout?: number): McpServerConfig =>
    ({
      name,
      transport: "stdio",
      command: "fake-mcp",
      enabled: true,
      source: "global",
      ...(connectTimeout === undefined ? {} : { connectTimeout }),
    }) as unknown as McpServerConfig;
  const snapshot = (
    server: McpServerConfig,
    state: McpServerSnapshot["state"],
  ): McpServerSnapshot => ({ name: server.name, config: server, state }) as McpServerSnapshot;

  it("counts a queued server's connectTimeout from when it began to connect", async () => {
    let clock = 1_000_000;
    const first = config("first", 2);
    const queued = config("queued", 2);
    let queuedState: McpServerSnapshot["state"] = "disconnected";
    const wait = createMcpServersWait({
      servers: () => [snapshot(first, "connecting"), snapshot(queued, queuedState)],
      onWaiting: () => undefined,
      now: () => clock,
    });
    wait.connecting();
    const waiting = wait.wait(neverSignal());
    if (waiting === undefined) throw new Error("no wait");

    // The first server's limit passes while the second still waits in the queue.
    clock += 2_500;
    wait.changed();
    expect(await settled(waiting)).toBe(false);
    queuedState = "connecting";
    wait.changed();
    clock += 1_500;
    wait.changed();
    expect(await settled(waiting)).toBe(false);

    clock += 600;
    wait.changed();
    expect(await settled(waiting)).toBe(true);
  });

  it("is each server's own connectTimeout, counted from when it began to connect", async () => {
    let clock = 1_000_000;
    const quick = config("quick", 2);
    const slow = config("slow", 5);
    const waited: string[][] = [];
    const wait = createMcpServersWait({
      servers: () => [snapshot(quick, "connecting"), snapshot(slow, "connecting")],
      onWaiting: (names) => waited.push([...names]),
      noticeAfterMs: 3_000,
      now: () => clock,
    });
    wait.connecting();
    const waiting = wait.wait(neverSignal());
    if (waiting === undefined) throw new Error("no wait");

    clock += 2_500;
    wait.changed();
    expect(await settled(waiting)).toBe(false);
    clock += 1_000;
    wait.changed();
    expect(await settled(waiting)).toBe(false);
    expect(waited).toEqual([["slow"]]);

    clock += 1_500;
    wait.changed();
    expect(await settled(waiting)).toBe(true);
  });

  it("waits while the files are read and for servers that have not begun to connect", async () => {
    const queued = config("queued");
    let state: McpServerSnapshot["state"] = "disconnected";
    const wait = createMcpServersWait({
      servers: () => [snapshot(queued, state)],
      onWaiting: () => undefined,
    });
    wait.loading();
    const waiting = wait.wait(neverSignal());
    if (waiting === undefined) throw new Error("no wait while loading");

    wait.connecting();
    expect(await settled(waiting)).toBe(false);
    state = "connected";
    wait.changed();
    expect(await settled(waiting)).toBe(true);
  });

  it("sleeps until a change while the files are read past the notice time", async () => {
    const docs = config("docs");
    let state: McpServerSnapshot["state"] = "connecting";
    let looks = 0;
    const waited: string[][] = [];
    const wait = createMcpServersWait({
      servers: () => [snapshot(docs, state)],
      onWaiting: (names) => waited.push([...names]),
      noticeAfterMs: 5,
      now: () => {
        looks += 1;
        return Date.now();
      },
    });
    wait.loading();
    const waiting = wait.wait(neverSignal());
    if (waiting === undefined) throw new Error("no wait while loading");

    await Bun.sleep(100);
    // Without a change it looked at most once at the start and once at the notice time.
    expect(looks).toBeLessThan(6);
    expect(waited).toEqual([]);

    wait.connecting();
    await until(() => waited.length > 0, "the notice");
    expect(waited).toEqual([["docs"]]);
    state = "connected";
    wait.changed();
    expect(await settled(waiting)).toBe(true);
  });

  it("ends when the load stops", async () => {
    const wait = createMcpServersWait({
      servers: () => [snapshot(config("docs"), "connecting")],
      onWaiting: () => undefined,
    });
    wait.connecting();
    const waiting = wait.wait(neverSignal());
    if (waiting === undefined) throw new Error("no wait");

    wait.stop();
    expect(await settled(waiting)).toBe(true);
    expect(wait.wait(neverSignal())).toBeUndefined();
  });
});
