import { afterEach, describe, expect, it } from "bun:test";
import { rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finalizeClientMcpServers, parseClientMcpServers } from "../../src/mcp/config.ts";
import { McpAuthRequiredError } from "../../src/mcp/http-transport.ts";
import { createProjectTrust } from "../../src/trust/project-trust.ts";
import {
  fakeServer,
  http,
  type McpHarness,
  type McpHarnessOptions,
  mcpHarness,
  needsAuth,
  saveTokens,
  stdio,
  tool,
  until,
} from "../support/mcp-extension.ts";
import { toolContext } from "../support/mcp-tools.ts";

const opened: McpHarness[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.dispose();
});

async function open(options: McpHarnessOptions = {}): Promise<McpHarness> {
  const harness = await mcpHarness(options);
  opened.push(harness);
  return harness;
}

const RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

describe("builtin:mcp startup", () => {
  it("loads no SDK and shows nothing without configured servers", async () => {
    const mcp = await open();
    await mcp.runtime.dispatchSessionStart("startup");

    expect(mcp.sdkLoads()).toBe(0);
    expect(mcp.status()).toBeUndefined();
    expect(mcp.notices).toEqual([]);
    expect(mcp.toolNames()).toEqual([]);
  });

  it("connects in the background, then registers each server's tools at once and silently", async () => {
    const release = Promise.withResolvers<void>();
    const slow = fakeServer({ tools: [tool("a"), tool("b")], onConnect: () => release.promise });
    const mcp = await open({
      servers: { docs: slow, off: fakeServer() },
      globalConfig: { docs: stdio(), off: stdio({ enabled: false }) },
    });

    await mcp.runtime.dispatchSessionStart("startup");
    expect(mcp.status()).toEqual({ text: "MCP: 0/1", tone: "meta" });
    expect(mcp.toolNames()).toEqual([]);

    release.resolve();
    await until(() => mcp.toolNames().length > 0, "the tools");
    expect(mcp.toolNames()).toEqual(["mcp__docs__a", "mcp__docs__b"]);
    expect(mcp.registryChanges()).toBe(1);
    expect(mcp.status()).toEqual({ text: "MCP: 1/1", tone: "meta" });
    expect(mcp.connected).toEqual(["docs"]);
    expect(mcp.notices).toEqual([]);
  });

  it("reads the Repository MCP Configuration File only when the repository is trusted", async () => {
    const options = {
      servers: { local: fakeServer({ tools: [tool("t")] }) },
      repoConfig: { local: stdio() },
    };
    const untrusted = await open(options);
    await untrusted.runtime.dispatchSessionStart("startup");
    expect(untrusted.connected).toEqual([]);
    expect(untrusted.notices).toEqual([
      "warning: Repository MCP Configuration File skipped: this repository is not trusted (run /trust or pass --trust-project)",
    ]);

    const trusted = await open({ ...options, trusted: true });
    await trusted.runtime.dispatchSessionStart("startup");
    await until(() => trusted.toolNames().length === 1, "the tool");
    expect(trusted.notices).toEqual([]);
  });

  it("reports a configuration problem without its values and still connects healthy servers", async () => {
    const mcp = await open({
      servers: { good: fakeServer({ tools: [tool("t")] }) },
      globalConfig: { good: stdio(), bad: { command: "x", url: "https://secret.example.com" } },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");

    expect(mcp.notices).toHaveLength(1);
    expect(mcp.notices[0]).toContain('server "bad"');
    expect(mcp.notices[0]).not.toContain("secret.example.com");
  });
});

describe("the notice of a skipped Repository MCP Configuration File", () => {
  const SKIPPED =
    "warning: Repository MCP Configuration File skipped: this repository is not trusted (run /trust or pass --trust-project)";

  // A real Project Trust that still asks, as when the Trust dialog is open at startup.
  async function openUndecided(repoConfig?: Readonly<Record<string, unknown>>) {
    const projectTrust = createProjectTrust({
      repoRoot: "/repo",
      store: {
        path: "/trust.json",
        read: async () => ({ kind: "loaded", roots: new Map() }),
        save: async (_root, decision) => ({
          ok: true,
          saved: { decision, decidedAt: "2026-01-01T00:00:00.000Z" },
        }),
      },
      defaultProjectTrust: () => "ask",
    });
    // Two Gated Resources, so the dialog also opens without a Repository MCP Configuration File.
    projectTrust.registerResource({
      id: "settings",
      label: "settings",
      detect: async () => ["settings.json"],
    });
    let filePresent = repoConfig !== undefined;
    projectTrust.registerResource({
      id: "mcp",
      label: "MCP servers",
      detect: async () => (filePresent ? ["mcp.json"] : []),
    });
    await projectTrust.refresh();
    const mcp = await open({
      servers: { local: fakeServer() },
      projectTrust,
      ...(repoConfig === undefined ? {} : { repoConfig }),
    });
    await mcp.runtime.dispatchSessionStart("startup");
    return {
      mcp,
      projectTrust,
      removeFile: async () => {
        filePresent = false;
        await rm(mcp.repoPath);
      },
    };
  }

  it("waits for Esc in the Trust dialog, then comes once", async () => {
    const { mcp, projectTrust } = await openUndecided({ local: stdio() });
    expect(mcp.notices).toEqual([]);

    await projectTrust.decide("later");
    expect(mcp.notices).toEqual([SKIPPED]);
    await projectTrust.decide("later");
    await projectTrust.refresh();
    expect(mcp.notices).toEqual([SKIPPED]);
    expect(mcp.connected).toEqual([]);
  });

  it("comes once for each /reload while the repository stays undecided", async () => {
    const { mcp, projectTrust } = await openUndecided({ local: stdio() });
    await projectTrust.decide("later");
    await projectTrust.refresh();
    await mcp.runtime.reload("session-1");
    expect(mcp.notices).toEqual([SKIPPED, SKIPPED]);
  });

  it("leaves a saved answer to the reload that follows it", async () => {
    const { mcp, projectTrust } = await openUndecided({ local: stdio() });
    await projectTrust.decide("distrust");
    expect(mcp.notices).toEqual([]);
    await mcp.runtime.reload("session-1");
    expect(mcp.notices).toEqual([SKIPPED]);
  });

  it("stays away without the file, after the file is gone, and after quit", async () => {
    const without = await openUndecided();
    await without.projectTrust.decide("later");
    expect(without.mcp.notices).toEqual([]);

    const removed = await openUndecided({ local: stdio() });
    await removed.removeFile();
    await removed.projectTrust.refresh();
    await removed.projectTrust.decide("later");
    expect(removed.mcp.notices).toEqual([]);

    const quit = await openUndecided({ local: stdio() });
    await quit.mcp.runtime.shutdown("quit");
    await quit.projectTrust.decide("later");
    expect(quit.mcp.notices).toEqual([]);
  });
});

describe("the MCP footer status", () => {
  it("counts failed servers in the error tone, those that need auth in the warning tone", async () => {
    const mcp = await open({
      servers: {
        ok: fakeServer(),
        auth: fakeServer({ onConnect: () => needsAuth("auth") }),
      },
      globalConfig: { ok: stdio(), auth: http() },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.status()?.tone === "warning", "the auth status");
    expect(mcp.status()).toEqual({ text: "MCP: 1/2 (1 auth)", tone: "warning" });
    expect(mcp.notices).toEqual([
      'warning: MCP server "auth" requires authentication. Run /mcp login auth.',
    ]);

    const failing = await open({
      servers: {
        auth: fakeServer({ onConnect: () => needsAuth("auth") }),
        broken: fakeServer({
          onConnect: () => {
            throw new Error("secret detail");
          },
        }),
      },
      globalConfig: { auth: http(), broken: stdio() },
    });
    await failing.runtime.dispatchSessionStart("startup");
    await until(() => failing.notices.length === 2, "both notices");
    expect(failing.status()).toEqual({ text: "MCP: 0/2 (1 err, 1 auth)", tone: "error" });
    expect(failing.notices.join("\n")).not.toContain("secret detail");
  });

  it("shows how many servers are disabled when all of them are", async () => {
    const mcp = await open({
      globalConfig: { a: stdio({ enabled: false }), b: stdio({ enabled: false }) },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    expect(mcp.status()).toEqual({ text: "MCP: 0/0 (2 disabled)", tone: "meta" });
    expect(mcp.sdkLoads()).toBe(0);
  });
});

describe("the tools of builtin:mcp", () => {
  it("swaps only what tools/list_changed changed, in one update", async () => {
    const server = fakeServer({ tools: [tool("keep"), tool("drop"), tool("edit")] });
    const mcp = await open({ servers: { docs: server }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 3, "the tools");
    const before = mcp.registryChanges();
    const kept = mcp.active.snapshot().registry.get("mcp__docs__keep");
    const edited = mcp.active.snapshot().registry.get("mcp__docs__edit");

    server.tools = [tool("keep"), tool("edit", { description: "changed" }), tool("new")];
    server.listChanged();
    await until(() => mcp.toolNames().includes("mcp__docs__new"), "the new tool");

    expect(mcp.toolNames().sort()).toEqual([
      "mcp__docs__edit",
      "mcp__docs__keep",
      "mcp__docs__new",
    ]);
    expect(mcp.registryChanges()).toBe(before + 1);
    expect(mcp.active.snapshot().registry.get("mcp__docs__edit")?.description).toBe("changed");
    expect(mcp.active.snapshot().registry.get("mcp__docs__keep")?.description).toBe(
      kept?.description ?? "",
    );
    expect(mcp.notices).toEqual(['info: MCP server "docs" updated tools (+1, -1)']);

    // An Agent Run that still holds the old definition must not reach the server with it.
    const outcome = await edited?.prepare({}, toolContext());
    expect(outcome).toMatchObject({ ok: false, code: "TOOL_INTERNAL_ERROR" });
  });

  it("offers the resource tools only while a connected server has resources", async () => {
    const docs = fakeServer({ resources: true });
    const mcp = await open({
      servers: { docs, plain: fakeServer({ tools: [tool("t")] }) },
      globalConfig: { docs: stdio(), plain: stdio() },
      extension: { clientManager: { reconnectBackoffMs: [60_000] } },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 4, "the tools");
    expect(mcp.toolNames()).toEqual(expect.arrayContaining(RESOURCE_TOOLS));

    docs.drop();
    expect(mcp.toolNames()).toEqual(["mcp__plain__t"]);
    expect(mcp.status()).toEqual({ text: "MCP: 1/2", tone: "meta" });
  });

  it("never takes a tool name that another Extension owns", async () => {
    const mcp = await open({
      servers: { docs: fakeServer({ resources: true, tools: [tool("t")] }) },
      globalConfig: { docs: stdio() },
      otherBuiltins: [
        {
          id: "builtin:other",
          setup: (_api, host) => {
            host.updateTools({
              register: [
                {
                  name: "read_mcp_resource",
                  description: "someone else's",
                  parameters: { type: "object", properties: {} } as never,
                  mutation: "mutating",
                  execute: async () => ({ isError: false, content: "" }),
                },
              ],
            });
          },
        },
      ],
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 4, "the tools");
    const taken = mcp.active.snapshot().registry.get("read_mcp_resource");
    expect(taken?.description).toBe("someone else's");
    expect(mcp.notices).toEqual([
      'warning: The tool "read_mcp_resource" was skipped: another Extension owns the name',
    ]);
  });

  it("sends a call to its server and shows progress without touching another Extension's message", async () => {
    const release = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    const docs = fakeServer({
      tools: [tool("search")],
      call: async (params, { onprogress }) => {
        calls.push(params);
        onprogress?.({ progress: 2, total: 5, message: "Indexing" });
        await release.promise;
        return { content: [{ type: "text", text: "found" }] };
      },
    });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");
    const search = mcp.active.snapshot().registry.get("mcp__docs__search");
    const prepared = await search?.prepare({}, toolContext());
    if (search === undefined || prepared?.ok !== true) throw new Error("not prepared");

    const outcome = search.execute(prepared.prepared, toolContext());
    await until(() => mcp.ui.state().workingMessage !== undefined, "the progress");
    expect(mcp.ui.state().workingMessage).toBe("MCP docs/search: Indexing (40%)");

    mcp.ui.contextFor("other").setWorkingMessage("Other work");
    release.resolve();
    expect(await outcome).toMatchObject({ isError: false, content: "found" });
    expect(mcp.ui.state().workingMessage).toBe("Other work");
    expect(calls).toEqual([{ name: "search", arguments: {} }]);
  });
});

describe("MCP progress next to another Extension's working message", () => {
  it("leaves a message that was there first", async () => {
    const docs = fakeServer({
      tools: [tool("t")],
      call: async (_params, { onprogress }) => {
        onprogress?.({ progress: 1, total: 2 });
        return { content: [] };
      },
    });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");
    mcp.ui.contextFor("other").setWorkingMessage("Other work");
    const seen: (string | undefined)[] = [];
    mcp.ui.subscribe(() => seen.push(mcp.ui.state().workingMessage));
    const call = mcp.active.snapshot().registry.get("mcp__docs__t");
    const prepared = await call?.prepare({}, toolContext());
    if (call === undefined || prepared?.ok !== true) throw new Error("not prepared");
    await call.execute(prepared.prepared, toolContext());
    expect(seen.filter((text) => text !== "Other work")).toEqual([]);
    expect(mcp.ui.state().workingMessage).toBe("Other work");
  });
});

describe("the lifecycle of builtin:mcp", () => {
  it("keeps connections and status across /new, and cancels the old Session's requests", async () => {
    const docs = fakeServer({
      tools: [tool("wait")],
      call: (_params, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");
    const wait = mcp.active.snapshot().registry.get("mcp__docs__wait");
    const prepared = await wait?.prepare({}, toolContext());
    if (wait === undefined || prepared?.ok !== true) throw new Error("not prepared");
    const outcome = wait.execute(prepared.prepared, toolContext());
    await Bun.sleep(5);

    await mcp.runtime.onSessionShutdown("new");
    expect(await outcome).toMatchObject({ isError: true, error: { code: "SIGNAL" } });
    await mcp.runtime.onSessionStart("new", "session-2");

    expect(mcp.status()).toEqual({ text: "MCP: 1/1", tone: "meta" });
    expect([docs.connects, docs.closes]).toEqual([1, 0]);
    expect(mcp.toolNames()).toEqual(["mcp__docs__wait"]);
  });

  it("closes every server on /reload and reads the configuration again", async () => {
    const docs = fakeServer({ tools: [tool("a")] });
    const extra = fakeServer({ tools: [tool("b")] });
    const mcp = await open({ servers: { docs, extra }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");

    await writeFile(mcp.globalPath, JSON.stringify({ mcpServers: { extra: stdio() } }));
    await mcp.runtime.reload("session-1");
    await until(() => mcp.toolNames().includes("mcp__extra__b"), "the new server's tool");

    expect(mcp.toolNames()).toEqual(["mcp__extra__b"]);
    expect(docs.closes).toBe(1);
    expect(mcp.notices).toEqual([]);
  });

  it("closes every server on quit without a late status or notice", async () => {
    const docs = fakeServer({ tools: [tool("a")] });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");
    await mcp.runtime.shutdown("quit");
    expect(docs.closes).toBe(1);
    expect(mcp.status()).toBeUndefined();
    expect(mcp.notices).toEqual([]);
  });

  it("reconnects a server that needs auth once another process saved its tokens", async () => {
    let signedIn = false;
    const remote = fakeServer({
      tools: [tool("t")],
      onConnect: () => {
        if (!signedIn) needsAuth("remote");
      },
    });
    const mcp = await open({ servers: { remote }, globalConfig: { remote: http() } });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.status()?.tone === "warning", "the auth status");

    mcp.turnStarted();
    await Bun.sleep(30);
    expect(remote.connects).toBe(1);

    signedIn = true;
    await saveTokens(mcp.home, "remote", "token-from-elsewhere");
    // Some file systems keep the time in whole seconds.
    const later = new Date(Date.now() + 5_000);
    await utimes(join(mcp.home, "mcp-auth.json"), later, later);
    mcp.turnStarted();
    await until(() => mcp.toolNames().length === 1, "the reconnect");
    expect(remote.connects).toBe(2);

    mcp.turnStarted();
    await Bun.sleep(30);
    expect(remote.connects).toBe(2);
  });
});

describe("a server that asks for more scope", () => {
  it("waits for a token with that scope, whatever else changes the MCP Auth Store", async () => {
    const remote = fakeServer({
      tools: [tool("t")],
      call: async () => {
        throw new McpAuthRequiredError({
          reason: "insufficient_scope",
          requiredScope: "docs:write",
          notice: "more scope",
        });
      },
    });
    const mcp = await open({ servers: { remote }, globalConfig: { remote: http() } });
    await saveTokens(mcp.home, "remote", "narrow-token", "docs:read");
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");
    const call = mcp.active.snapshot().registry.get("mcp__remote__t");
    const prepared = await call?.prepare({}, toolContext());
    if (call === undefined || prepared?.ok !== true) throw new Error("not prepared");
    await call.execute(prepared.prepared, toolContext());
    await until(() => mcp.status()?.tone === "warning", "the auth status");

    const authStore = join(mcp.home, "mcp-auth.json");
    let seconds = 0;
    const turnAfter = async (save: Promise<unknown>) => {
      await save;
      // Some file systems keep the time in whole seconds.
      seconds += 5;
      const later = new Date(Date.now() + seconds * 1_000);
      await utimes(authStore, later, later);
      mcp.turnStarted();
      await Bun.sleep(30);
    };
    await turnAfter(saveTokens(mcp.home, "another", "another-token"));
    await turnAfter(saveTokens(mcp.home, "remote", "refreshed-token", "docs:read"));
    expect(remote.connects).toBe(1);

    await turnAfter(saveTokens(mcp.home, "remote", "wide-token", "docs:read docs:write"));
    expect(remote.connects).toBe(2);
    expect(mcp.status()).toEqual({ text: "MCP: 1/1", tone: "meta" });
  });
});

describe("replacing builtin:mcp", () => {
  it("skips its setup completely when a User Extension replaces it", async () => {
    const docs = fakeServer({ tools: [tool("a")] });
    const mcp = await open({
      servers: { docs },
      globalConfig: { docs: stdio() },
      cliExtension:
        'export default { id: "replaces-mcp", replaces: ["builtin:mcp"], setup() {} };\n',
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await Bun.sleep(20);

    expect(mcp.runtime.listLoadedExtensionIds()).toEqual(["replaces-mcp"]);
    expect(mcp.runtime.listCommands()).toEqual([]);
    expect([mcp.sdkLoads(), docs.connects]).toEqual([0, 0]);
    expect(mcp.status()).toBeUndefined();
    expect(mcp.notices).toEqual([]);
    expect(mcp.mcp.snapshot()).toBeUndefined();
  });
});

describe("the snapshot of builtin:mcp", () => {
  it("describes servers without their environment, headers or arguments", async () => {
    const mcp = await open({
      servers: { docs: fakeServer({ tools: [tool("a")] }) },
      globalConfig: { docs: stdio({ args: ["--key", "arg-secret"], env: { K: "env-secret" } }) },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 1, "the tool");

    const snapshot = mcp.mcp.snapshot();
    expect(snapshot).toMatchObject({
      logFilePath: join(mcp.home, "logs", "mcp.log"),
      configDiagnostics: [],
      servers: [
        { name: "docs", transport: "stdio", state: "connected", enabled: true, toolCount: 1 },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain("secret");
  });
});

describe("client MCP servers lifecycle", () => {
  it("keeps Client servers across /reload and never saves them to mcp.json", async () => {
    const parsed = parseClientMcpServers({ client_docs: { command: "fake-mcp" } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const clientServers = finalizeClientMcpServers(parsed.entries);

    const docs = fakeServer({ tools: [tool("a")] });
    const extra = fakeServer({ tools: [tool("b")] });
    const mcp = await open({
      servers: { client_docs: docs, extra },
      globalConfig: { extra: stdio() },
      extension: { clientServers },
    });
    await mcp.runtime.dispatchSessionStart("startup");
    await until(() => mcp.toolNames().length === 2, "both tools");

    await writeFile(mcp.globalPath, JSON.stringify({ mcpServers: {} }));
    await mcp.runtime.reload("session-1");
    await until(() => mcp.toolNames().includes("mcp__client_docs__a"), "client tool after reload");

    expect(mcp.toolNames()).toEqual(["mcp__client_docs__a"]);
    expect(docs.connects).toBe(2);
    expect(docs.closes).toBe(1);
    expect(JSON.parse(await Bun.file(mcp.globalPath).text())).toEqual({ mcpServers: {} });
  });
});
