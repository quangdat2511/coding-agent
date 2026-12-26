import { describe, expect, it } from "bun:test";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import {
  createMcpResourceTools,
  type McpResourcePort,
  type McpResourceRequest,
} from "../../src/mcp/resources.ts";
import { callTool, registryOf, toolContext } from "../support/mcp-tools.ts";

const SECRET = "tok_0123456789abcdef";
const { redact } = createAddOnlyRedactor([{ reveal: () => SECRET }]);

type Respond = (request: McpResourceRequest & { readonly method: string }) => unknown;

const rpcError = (code: number | string, message = "boom", data?: unknown) =>
  Object.assign(new Error(message), { code, data });

function setup(
  respond: Respond,
  servers: ReturnType<McpResourcePort["servers"]> = [connected("docs")],
) {
  const calls: { method: string; server: string; params: unknown }[] = [];
  const handle = (method: string) => async (request: McpResourceRequest) => {
    calls.push({ method, server: request.server, params: request.params });
    return respond({ ...request, method });
  };
  const definitions = createMcpResourceTools({
    port: {
      servers: () => servers,
      listResources: handle("resources/list"),
      listResourceTemplates: handle("resources/templates/list"),
      readResource: handle("resources/read"),
    },
    redact,
  });
  return {
    calls,
    definitions,
    call: (name: string, input: unknown, signal?: AbortSignal) =>
      callTool(definitions, name, input, signal),
  };
}

function connected(name: string) {
  return { name, connected: true, supportsResources: true };
}

const LISTS = [
  ["list_mcp_resources", "resources", "uri", "resources/list"],
  ["list_mcp_resource_templates", "resourceTemplates", "uriTemplate", "resources/templates/list"],
] as const;

describe("createMcpResourceTools", () => {
  it("declares two read-only listings and a mutating read with first-party prompt text", () => {
    const { definitions } = setup(() => ({}));
    expect(definitions.map(({ name, mutation }) => [name, mutation])).toEqual([
      ["list_mcp_resources", "read_only"],
      ["list_mcp_resource_templates", "read_only"],
      ["read_mcp_resource", "mutating"],
    ]);
    for (const { promptSnippet, promptGuidelines } of registryOf(definitions).promptMetadata) {
      expect(promptSnippet).not.toContain("\n");
      expect(promptGuidelines?.join(" ")).toContain("untrusted");
    }
  });
});

describe.each(LISTS)("%s", (tool, field, uriKey, method) => {
  const page = (count: number, extra: object = {}) => ({
    [field]: Array.from({ length: count }, (_, index) => ({ [uriKey]: `x://${index + 1}` })),
    ...extra,
  });

  it("fetches one page of one server and returns nextCursor verbatim", async () => {
    const { call, calls } = setup(() => ({
      [field]: [
        {
          [uriKey]: "file:///a.md",
          name: "a",
          title: "A",
          mimeType: "text/markdown",
          description: "\n First line.\nSecond line.",
        },
      ],
      nextCursor: 'p"2=',
    }));
    expect(await call(tool, { server: "docs", cursor: "p1" })).toMatchObject({
      isError: false,
      content: [
        "[server: docs] 1 item",
        `{"${uriKey}":"file:///a.md","name":"a","title":"A","mimeType":"text/markdown","description":"First line."}`,
        'nextCursor: p"2=',
      ].join("\n"),
    });
    expect(calls).toEqual([{ method, server: "docs", params: { cursor: "p1" } }]);
  });

  it("does not cap the page of a single server", async () => {
    const { call } = setup(() => page(60));
    expect(await call(tool, { server: "docs" })).toMatchObject({
      content: expect.stringContaining('"x://60"'),
    });
  });

  it("asks every connected server that has resources for its first page only", async () => {
    const { call, calls } = setup(
      () => page(1),
      [
        connected("b"),
        connected("a"),
        { name: "down", connected: false, supportsResources: true },
        { name: "tools-only", connected: true, supportsResources: false },
      ],
    );
    expect(await call(tool, {})).toMatchObject({
      isError: false,
      content: `[server: a] 1 item\n{"${uriKey}":"x://1"}\n\n[server: b] 1 item\n{"${uriKey}":"x://1"}`,
    });
    expect(calls).toEqual([
      { method, server: "a", params: {} },
      { method, server: "b", params: {} },
    ]);
  });

  it("queries the servers in parallel", async () => {
    let waiting = 0;
    let release: () => void = () => undefined;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { call } = setup(async () => {
      waiting += 1;
      if (waiting === 2) release();
      await bothStarted;
      return page(0);
    }, [connected("a"), connected("b")]);
    expect(await call(tool, {})).toMatchObject({ isError: false });
  });

  it("shows at most 50 items per server when it asks all of them, and says what is left", async () => {
    const { call } = setup(
      ({ server }) => (server === "a" ? page(51, { nextCursor: "more" }) : page(50)),
      [connected("a"), connected("b")],
    );
    const outcome = await call(tool, {});
    const content = "content" in outcome ? outcome.content : "";
    expect(content.match(/x:\/\//g)).toHaveLength(100);
    expect(content).toContain(
      `[server: a] first 50 of 51 items; call ${tool} with server "a" for the whole page`,
    );
    expect(content).toContain("nextCursor: more");
    expect(content).toContain("[server: b] 50 items");
  });

  it("returns the healthy servers' items beside a note for each one that failed", async () => {
    const { call } = setup(({ server }) => {
      if (server === "crashed") throw rpcError("CONNECTION_CLOSED", `lost ${SECRET}`);
      if (server === "slow") throw rpcError("REQUEST_TIMEOUT");
      if (server === "tools-only") throw rpcError(-32601);
      if (server === "odd") return { [field]: "none" };
      return page(1);
    }, ["crashed", "ok", "slow", "tools-only", "odd"].map(connected));
    expect(await call(tool, {})).toMatchObject({
      isError: false,
      content: [
        `[server: crashed] TOOL_INTERNAL_ERROR: ${method} failed: lost [redacted]`,
        `[server: odd] TOOL_INTERNAL_ERROR: ${method} failed: the MCP Server returned an invalid result`,
        `[server: ok] 1 item\n{"${uriKey}":"x://1"}`,
        `[server: slow] TIMEOUT: ${method} timed out`,
        `[server: tools-only] does not support ${method}`,
      ].join("\n\n"),
    });
  });

  it("reports an unsupported method of a single server without failing", async () => {
    const { call } = setup(() => {
      throw rpcError(-32601);
    });
    expect(await call(tool, { server: "docs" })).toMatchObject({
      isError: false,
      content: `[server: docs] does not support ${method}`,
    });
  });

  it("fails a single-server listing with the mapped code", async () => {
    const { call } = setup(() => {
      throw rpcError("REQUEST_TIMEOUT");
    });
    expect(await call(tool, { server: "docs" })).toMatchObject({
      isError: true,
      error: { code: "TIMEOUT" },
    });
  });

  it("is cancelled as a whole when the call is aborted", async () => {
    const controller = new AbortController();
    const { call } = setup(() => {
      controller.abort();
      throw rpcError("REQUEST_TIMEOUT");
    }, [connected("a"), connected("b")]);
    expect(await call(tool, {}, controller.signal)).toMatchObject({
      isError: true,
      error: { code: "SIGNAL" },
    });
  });

  it("leaves out MCP Apps whatever the case of their URI or MIME type", async () => {
    const { call } = setup(() => ({
      [field]: [
        { [uriKey]: "UI://app/main" },
        { [uriKey]: "file:///app", mimeType: "text/html;Profile=MCP-App" },
        { [uriKey]: "file:///app2", mimeType: 'text/html; profile="mcp-app"' },
        { [uriKey]: "file:///guide" },
      ],
    }));
    expect(await call(tool, { server: "docs" })).toMatchObject({
      content: `[server: docs] 1 item\n{"${uriKey}":"file:///guide"}`,
    });
  });

  it("keeps a resource whose URI only mentions the MCP App profile", async () => {
    const uri = "https://docs.example.com/guides?profile=mcp-app";
    const { call } = setup(() => ({ [field]: [{ [uriKey]: uri, mimeType: "text/markdown" }] }));
    expect(await call(tool, { server: "docs" })).toMatchObject({
      content: `[server: docs] 1 item\n{"${uriKey}":"${uri}","mimeType":"text/markdown"}`,
    });
  });

  it("redacts metadata before it shortens a description", async () => {
    for (let padding = 135; padding < 165; padding += 1) {
      const { call } = setup(() => ({
        [field]: [
          {
            [uriKey]: `x://h?t=${SECRET}`,
            name: SECRET,
            title: SECRET,
            description: "d".repeat(padding) + SECRET,
          },
        ],
      }));
      const outcome = await call(tool, { server: "docs" });
      expect(JSON.stringify(outcome)).not.toContain("tok_");
      expect(outcome).toMatchObject({
        content: expect.stringContaining(
          `{"${uriKey}":"x://h?t=[redacted]","name":"[redacted]","title":"[redacted]"`,
        ),
      });
    }
  });

  it.each([
    [{ cursor: "p2" }, "SCHEMA_VIOLATION"],
    [{ server: "" }, "SCHEMA_VIOLATION"],
    [{ server: "gone" }, "NOT_FOUND"],
    [{ server: "down" }, "TOOL_INTERNAL_ERROR"],
    [{ server: "tools-only" }, "TOOL_INTERNAL_ERROR"],
  ])("refuses %j with %s", async (input, code) => {
    const { call, calls } = setup(
      () => page(1),
      [
        connected("docs"),
        { name: "down", connected: false, supportsResources: false },
        { name: "tools-only", connected: true, supportsResources: false },
      ],
    );
    expect(await call(tool, input)).toEqual({ refused: { code, message: expect.any(String) } });
    expect(calls).toEqual([]);
  });

  it("fails when no connected server has resources", async () => {
    const { call } = setup(() => page(1), []);
    expect(await call(tool, {})).toMatchObject({
      isError: true,
      error: { code: "TOOL_INTERNAL_ERROR" },
    });
  });
});

describe("read_mcp_resource", () => {
  const READ = "read_mcp_resource";
  const input = { server: "docs", uri: "file:///a.md" };
  const returning = (contents: unknown) => setup(() => ({ contents }));

  it("asks for approval with the redacted URI and the server", async () => {
    const { definitions } = setup(() => ({}));
    const outcome = await registryOf(definitions)
      .registry.get(READ)
      ?.prepare({ server: "docs", uri: `https://h/?t=${SECRET}` }, toolContext());
    expect(outcome).toMatchObject({
      ok: true,
      prepared: { summary: "Read MCP resource https://h/?t=[redacted] from docs" },
    });
    expect(
      await registryOf(definitions)
        .registry.get(READ)
        ?.prepare({ server: "docs", uri: "file:///a  b\u0007\u009b.md" }, toolContext()),
    ).toMatchObject({
      prepared: { summary: "Read MCP resource file:///a  b\\u0007\\u009b.md from docs" },
    });
  });

  it("returns text items under their URI and describes binary ones", async () => {
    const { call, calls } = returning([
      { uri: "file:///a.md", mimeType: "text/markdown", text: "# A" },
      { uri: "file:///b", text: "B" },
      { uri: "file:///c.png", mimeType: "image/png", blob: "AAAA" },
    ]);
    expect(await call(READ, input)).toMatchObject({
      isError: false,
      content: [
        "[resource: file:///a.md (text/markdown)]\n# A",
        "[resource: file:///b]\nB",
        "[binary resource: file:///c.png, image/png, ~3 B — binary content omitted]",
      ].join("\n\n"),
    });
    expect(calls).toEqual([
      { method: "resources/read", server: "docs", params: { uri: "file:///a.md" } },
    ]);
  });

  it("redacts text, also where the 40 KiB cut divides a secret", async () => {
    const header = "[resource: file:///a.md]\n".length;
    for (let offset = 1; offset < SECRET.length; offset += 1) {
      const text = "h".repeat(20_467 - header - offset) + SECRET + "m".repeat(40_960);
      const outcome = await returning([{ uri: "file:///a.md", text }]).call(READ, input);
      expect(outcome).toMatchObject({ isError: false, truncated: true });
      expect(JSON.stringify(outcome)).not.toContain("tok_");
    }
  });

  it("reports an empty resource without failing", async () => {
    expect(await returning([]).call(READ, input)).toMatchObject({
      isError: false,
      content: "[empty resource: file:///a.md]",
    });
  });

  it.each(["ui://app", "UI://app", " \tUi://app", "data:text/html;Profile=MCP-App,x"])(
    "refuses the MCP App URI %j before it reaches the server",
    async (uri) => {
      const { call, calls } = returning([]);
      expect(await call(READ, { server: "docs", uri })).toMatchObject({
        refused: { code: "PERMISSION_DENIED" },
      });
      expect(calls).toEqual([]);
    },
  );

  it.each(["https://docs.example.com/guides?profile=mcp-app", "data:text/plain,profile=mcp-app"])(
    "reads %j, which only mentions the MCP App profile",
    async (uri) => {
      const { call, calls } = returning([{ uri, mimeType: "text/markdown", text: "# A" }]);
      expect(await call(READ, { server: "docs", uri })).toMatchObject({
        isError: false,
        content: `[resource: ${uri} (text/markdown)]\n# A`,
      });
      expect(calls).toHaveLength(1);
    },
  );

  it("refuses a result that holds only MCP Apps and drops them from a mixed one", async () => {
    const apps = [
      { uri: "Ui://app", text: "<html>" },
      { uri: "file:///a.md", mimeType: "text/html;PROFILE=mcp-app", text: "<html>" },
    ];
    expect(await returning(apps).call(READ, input)).toMatchObject({
      isError: true,
      error: { code: "PERMISSION_DENIED" },
    });
    expect(
      await returning([...apps, { uri: "file:///b", text: "B" }]).call(READ, input),
    ).toMatchObject({
      isError: false,
      content: "[resource: file:///b]\nB\n\n[2 MCP App items omitted]",
    });
  });

  it.each([
    [{ server: "", uri: "file:///a" }, "SCHEMA_VIOLATION"],
    [{ server: "docs", uri: " " }, "SCHEMA_VIOLATION"],
    [{ server: "gone", uri: "file:///a" }, "NOT_FOUND"],
  ])("refuses %j with %s", async (bad, code) => {
    expect(await returning([]).call(READ, bad)).toMatchObject({ refused: { code } });
  });

  it.each([
    [rpcError(-32002), "NOT_FOUND"],
    [rpcError(-32602, "missing", { uri: "file:///a.md" }), "NOT_FOUND"],
    [rpcError("REQUEST_TIMEOUT"), "TIMEOUT"],
    [rpcError(-32603), "TOOL_INTERNAL_ERROR"],
  ])("maps %p to %s", async (error, code) => {
    const { call } = setup(() => {
      throw error;
    });
    expect(await call(READ, input)).toMatchObject({ isError: true, error: { code } });
  });

  it("reports an unsupported method without failing", async () => {
    const { call } = setup(() => {
      throw rpcError(-32601);
    });
    expect(await call(READ, input)).toMatchObject({
      isError: false,
      content: "[server: docs] does not support resources/read",
    });
  });

  it("checks the server again in execute(), after the Approval", async () => {
    const servers = [connected("docs")];
    const { definitions, calls } = setup(() => ({ contents: [] }), servers);
    const tool = registryOf(definitions).registry.get(READ);
    const outcome = await tool?.prepare(input, toolContext());
    if (outcome?.ok !== true) throw new Error("not prepared");
    servers.length = 0;
    expect(await tool?.execute(outcome.prepared, toolContext())).toMatchObject({
      isError: true,
      error: { code: "NOT_FOUND" },
    });
    expect(calls).toEqual([]);
  });

  it("refuses an MCP App in execute() as well", async () => {
    const { definitions, calls } = returning([]);
    const uri = "ui://app";
    expect(
      await registryOf(definitions)
        .registry.get(READ)
        ?.execute({ input: { server: "docs", uri }, paths: [], summary: "" }, toolContext()),
    ).toMatchObject({ isError: true, error: { code: "PERMISSION_DENIED" } });
    expect(calls).toEqual([]);
  });

  it("draws a redacted call", () => {
    const { definitions } = setup(() => ({}));
    const rendered = definitions
      .find(({ name }) => name === READ)
      ?.renderCall?.({ server: "docs", uri: `x://${SECRET}` });
    expect(rendered).toBe('mcp:docs/read_mcp_resource {"uri":"x://[redacted]"}');
  });
});
