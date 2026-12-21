# CDA-489: Pi MCP Server Architecture and Conventions

## Snapshot and scope

This note documents how Pi implements Model Context Protocol (MCP) client support and compares it
against Coding Agent's existing architectural seams ([ADR 0011](../adr/0011-extensions-api.md),
[ADR 0016](../adr/0016-settings-manager.md), [ADR 0020](../adr/0020-project-trust.md)). It gathers
verified primary-source facts to inform map **CDA-488** (*Wayfinder: Stage 5 Group 2, MCP*) and its
decision tickets (**CDA-491**, **CDA-492**). It decides nothing.

All primary sources were read directly on **2026-12-21** at these exact pins:

- **Pi repository**: [`earendil-works/pi`](https://github.com/earendil-works/pi) `main` at commit
  [`cb949fca58561ea96b943f63355de2b2bac8df27`](https://github.com/earendil-works/pi/tree/cb949fca58561ea96b943f63355de2b2bac8df27)
  (`@earendil-works/pi-coding-agent` `1.10.0` and `@earendil-works/pi-mcp` `1.10.0`).
- **Provenance note**: The original `mariozechner/pi-mono` (`badlogic/pi-mono`) deliberately
  excluded built-in MCP support in favor of third-party extensions (such as `pi-mcp-adapter`).
  Native MCP client support — including `packages/coding-agent/src/core/mcp-servers.ts`, the
  built-in extension `packages/coding-agent/src/extensions/mcp/`, and the standalone protocol
  package `packages/mcp/` (`@earendil-works/pi-mcp`) — lives in `earendil-works/pi`.
- **Files verified**:
  - `packages/coding-agent/docs/mcp.md`
  - `packages/coding-agent/src/core/mcp-servers.ts`
  - `packages/coding-agent/src/core/mcp-config-schema.ts`
  - `packages/coding-agent/src/extensions/mcp/{index,config,runtime,tools,resources,oauth,ui,cli,log}.ts`
  - `packages/mcp/package.json`, `packages/mcp/src/{client,config,naming,input-schema,output-limit}.ts`,
    and `packages/mcp/src/protocol/types.ts`

---

## Short answer

- **Layered architecture, no `@modelcontextprotocol/sdk`**: Pi splits MCP into a standalone
  zero-SDK protocol package (`@earendil-works/pi-mcp`, depending only on `@earendil-works/pi-schema`
  and `cross-spawn`), a thin core validation/registry module (`src/core/mcp-servers.ts`), and a
  replaceable built-in extension (`src/extensions/mcp/`, `builtin:mcp`) that lazy-loads the runtime
  only when servers are configured.
- **Capabilities**: Full **Tools** (`tools/list`, `tools/call`, progress, `structuredContent`,
  `annotations`, `isError`), **Resources** (via 3 Codex/OpenCode-compatible meta-tools:
  `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), dynamic
  `notifications/tools/list_changed` (plus `subscriptions/listen` on stateless `2026-07-28`),
  `roots/list` (session `cwd`), and `notifications/message` logging (`mcp.log`). **Prompts**
  (`prompts/list`, `prompts/get`), **Sampling**, **Elicitation**, and **MCP Apps** (`ui://` /
  `profile=mcp-app`) are **not supported**.
- **Transports & auth**: **stdio** and **Streamable HTTP** only; **legacy SSE is explicitly
  rejected**. Supports static headers/env (`${VAR}` and `!command` expansion), full OAuth 2.1 +
  PKCE (`~/.pi/agent/mcp-auth.json`, CIMD on `pi.dev`, DCR, pre-registered clients, loopback
  callback + pasted redirect URL for SSH), and Pi provider token forwarding (`auth: { provider }`,
  global-only).
- **Config & trust**: Dedicated `mcp.json` (`~/.pi/agent/mcp.json` global, `<cwd>/.pi/mcp.json`
  project, gated by `ctx.isProjectTrusted()`). Project entries either replace a global entry or
  override only `enabled`, `exposure`, and `toolExposure` when `command`/`url`/`type` are omitted.
- **Tool naming & exposure**: `mcp__<server>__<tool>` sanitized to `[A-Za-z0-9_]`, 64-char limit
  with deterministic 8-hex SHA-256 suffix on overflow or collision. Default exposure is `"codemode"`
  (not declared to the model; reached via `codemode` scripts), alongside `"deferred"` (via
  `tool_search`), `"direct"`, and `"hidden"`.
- **Lifecycle**: Background connect on `session_start`; first prompt waits up to 10s only for
  `direct` servers; indirect servers wait on demand in `tool_call`. Default per-request timeout is
  60s (reset by progress notifications). Dropped connections reconnect lazily on the next call.
- **UI & CLI**: `/mcp` interactive TUI manager (built on `ctx.ui.custom()`), non-TUI `/mcp
  login|logout|reconnect`, and standalone shell commands `pi mcp add|remove|list|login|logout`.

---

## 1. Architecture and package split

Pi divides MCP into three layers:

1. **`@earendil-works/pi-mcp` (`packages/mcp/`)**: Standalone MCP client library (`McpClient`,
   `StdioTransport`, `StreamableHttpTransport`, OAuth 2.1 flow/discovery/loopback, config base
   validation, tool naming, input schema normalization, 20 KiB middle-truncation). It does **not**
   depend on `@modelcontextprotocol/sdk`; its only runtime dependencies are
   `@earendil-works/pi-schema` and `cross-spawn` (`packages/mcp/package.json:58-61`).
2. **Core registration & schema (`packages/coding-agent/src/core/mcp-servers.ts` &
   `mcp-config-schema.ts`)**: Defines Pi-specific config fields (`exposure`, `toolExposure`,
   `auth`, `autoEnableCodemode`), validates entries via `validateMcpServerConfig()`, exports tool
   pattern matching and resource tool name constants, and provides `McpServerRegistry` for
   `pi.registerMcpServer()`. Core only validates and stores registrations; it never opens
   connections (`src/core/mcp-servers.ts:4-8`).
3. **Built-in extension (`packages/coding-agent/src/extensions/mcp/`)**: Implements `builtin:mcp`
   via `ExtensionAPI`. It lazy-loads `runtime.ts` through `runtime.lazy.ts` only when at least one
   enabled server is configured, so sessions without MCP pay zero import cost
   (`src/extensions/mcp/index.ts:1219-1221`). Any third-party extension registering `/mcp` (e.g.
   `pi-mcp-adapter`) replaces `builtin:mcp`; users can also disable it via
   `"extensions": ["-builtin:mcp"]` or `--no-mcp` (`docs/mcp.md:293-297`).

---

## 2. Supported MCP capabilities

Verified in `packages/mcp/src/client.ts`, `packages/mcp/src/protocol/types.ts`, and
`packages/coding-agent/src/extensions/mcp/{runtime,tools,resources,log}.ts`:

| Capability | Status | Implementation details |
| --- | --- | --- |
| **Tools** (`tools/list`, `tools/call`) | Supported | Paginates `tools/list` via `nextCursor` (`client.ts:496`). Only called if `serverCapabilities.tools` is present (`runtime.ts:426`). Passes `AbortSignal`, `timeoutMs`, and `onProgress` callbacks (`tools.ts:151-159`). Preserves `structuredContent` for codemode scripts and maps `isError` to error results (`tools.ts:86-108`). |
| **Dynamic `notifications/tools/list_changed`** | Supported | On stateful revisions, subscribes to `notifications/tools/list_changed` and calls `refreshTools()` (`runtime.ts:420-422`). On stateless `2026-07-28`, opens a `subscriptions/listen` stream (`{ toolsListChanged: true }`) and reopens with backoff `[1s, 5s, 30s]` (`runtime.ts:63, 437-439, 478-500`). |
| **Resources** (`resources/list`, `resources/templates/list`, `resources/read`) | Supported (via meta-tools) | Exposed via 3 Codex/OpenCode-compatible tools: `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` (`resources.ts:258-344`). Not listed at connect time (`hasResources = client.serverCapabilities?.resources !== undefined`, `runtime.ts:161-165, 431`). Filters out MCP Apps (`ui://` URIs and `profile=mcp-app` MIME types) and strips `icons` and `_meta` (`resources.ts:49-58`). Servers returning JSON-RPC `methodNotFound` for templates are treated as having empty templates (`runtime.ts:141-153`). |
| **Prompts** (`prompts/list`, `prompts/get`) | **Not supported** | Neither `McpClient` nor `extensions/mcp/` implements `prompts/list` or `prompts/get` (only a protocol constant `INPUT_METHODS` in `client.ts:70` mentions `"prompts/get"`). |
| **Roots** (`roots/list`) | Supported | Advertises `capabilities.roots = {}` and answers `roots/list` with the session working directory `[{ uri: pathToFileURL(cwd).href, name: basename(cwd) }]` (`runtime.ts:403`, `client.ts:295, 308-311`). |
| **Logging** (`notifications/message`) | Supported | Appends `<ISO8601> [<server>] <level> <logger>: <message>` to `~/.pi/agent/mcp.log` via synchronous `appendFileSync`, rotating to `mcp.log.1` above 5 MB (`log.ts:10, 25-56`). Requests `logLevel: "info"` on stateless servers (`runtime.ts:405`). |
| **Sampling / Elicitation / MCP Apps** | **Not supported** | Explicitly unsupported; stateless `2026-07-28` tool calls asking for elicitation or sampling fail (`docs/mcp.md:115, 275`). |

**Protocol versions** (`packages/mcp/src/protocol/types.ts:4-16`):

- Stateful revisions accepted: `2025-11-25` (requested by default), `2025-06-18`, `2025-03-26`,
  `2024-11-05`.
- Stateless revision: `2026-07-28` (no `initialize` handshake or session; per-request `_meta`).
- `protocol: "auto"` (default) tries `initialize` first so older servers do not hang on unknown
  methods; if rejected, falls back to `server/discover` and `2026-07-28` (restarting a stdio server
  once if it exited after rejecting `initialize`, with a 10s connect timeout; `runtime.ts:68,
  361-383`, `docs/mcp.md:107-115`).

---

## 3. Transports and authentication

### Transports (`runtime.ts:115-139`, `packages/mcp/src/config.ts:68-82`)

- **stdio (`StdioTransport`)**: Selected when `command` is present (and `type` is omitted or
  `"stdio"`). Fields: `command` (single executable, not a shell string), `args?: string[]`,
  `env?: Record<string, string>`, `cwd?: string`. Leading `~` / `~/` (and `~\` on Windows) expands
  to `homedir()` in `command`, `args`, and `cwd`; relative `cwd` resolves against session `cwd`.
  Uses `stderr: "pipe"` and captures the last 2,000 chars (`STDERR_TAIL_CHARS`) on failure/close
  (`runtime.ts:55, 137, 444, 468`). Shutdown closes stdin, sends `SIGTERM`, then `SIGKILL` to the
  process group (`docs/mcp.md:105`).
- **Streamable HTTP (`StreamableHttpTransport`)**: Selected when `url` is present (and `type` is
  omitted, `"http"`, or `"streamable-http"`). Fields: `url` (`http:` or `https:`),
  `headers?: Record<string, string>`, `oauth?`, `auth?`.
- **Legacy SSE (`type: "sse"`)**: **Explicitly rejected** at validation time with:
  `legacy SSE transport is not supported; use the streamable HTTP URL`
  (`packages/mcp/src/config.ts:68-70`).

### Value expansion (`docs/mcp.md:84`, `runtime.ts:124, 130, 244`)

`env`, `headers`, and `oauth.clientSecret` values pass through `resolveConfigValueOrThrow` /
`resolveHeadersOrThrow`, supporting:

- Environment variable interpolation: `${NAME}`
- Command execution: `!command` (must make up the entire value, e.g.
  `"Authorization": "!echo Bearer $(gh auth token)"`)

### Authentication (`oauth.ts`, `runtime.ts:99-104, 202-217`, `docs/mcp.md:128-217`)

Three mutually-ordered modes for HTTP servers:

1. **Static `Authorization` header**: Configured in `headers`; disables OAuth (`runtime.ts:103`).
2. **Pi provider token forwarding (`auth: { provider }`)**: Sends a Pi `/login` provider's current
   token as `Authorization: Bearer ...`, looked up dynamically on every request via
   `modelRegistry.getApiKeyForProvider(provider)` so refreshes apply without reconnecting
   (`runtime.ts:213-215`, `index.ts:639`). **Security rules**: allowed **only** in the global
   `mcp.json` (rejected in project `.pi/mcp.json`, `config.ts:126-129`) and requires `https://`
   except on loopback (`localhost`, `127.0.0.1`, `[::1]`) (`core/mcp-servers.ts:151-161`).
3. **OAuth 2.1 + PKCE** (default for HTTP servers without `Authorization` header or `auth`):
   - Connections never launch a browser automatically; on 401 they attempt token refresh, and if
     interactive auth is needed they transition to `state = "needs-auth"` (`oauth.ts:4-8`).
   - Discovery uses Protected Resource Metadata (RFC 9728) and Authorization Server Metadata
     (RFC 8414), with an optional `oauth.authServerMetadataUrl` override (`docs/mcp.md:189-202`).
   - Client identification (`oauth.clientRegistration: "auto" | "dcr" | "cimd"`): supports
     pre-registered `clientId`/`clientSecret`, Client ID Metadata Documents (`https://pi.dev/oauth/client.json`),
     and Dynamic Client Registration (`clientName` defaults to `pi`).
   - Sign-in runs a loopback HTTP callback server (`http://127.0.0.1:<port>/callback`, configurable
     via `callbackPort` / `callbackUrl`) and simultaneously accepts a pasted redirect URL for
     remote/SSH sessions (`oauth.ts:184-239`).
   - Token storage: `~/.pi/agent/mcp-auth.json`, keyed by `${mcpNamespace(name)}|${serverUrl}`
     (migrating legacy URL-only keys on first load). Uses `proper-lockfile` per-server refresh
     locks (`mcp-auth-refresh-<sha256>`, 20s stale / 25s wait) so concurrent processes do not race
     on rotating refresh tokens (`oauth.ts:39-42, 60-63, 101-129`).
   - On `turn_start`, if another process (e.g. `pi mcp login`) wrote new tokens to `mcp-auth.json`,
     the session detects the change and reconnects automatically (`index.ts:597-625, 1309-1312`).

---

## 4. Configuration files, schema, layering, and trust gating

### File locations and format (`extensions/mcp/config.ts`, `core/mcp-config-schema.ts`)

- **Global**: `<agentDir>/mcp.json` (`~/.pi/agent/mcp.json`).
- **Project**: `<cwd>/.pi/mcp.json`, read **only** when `ctx.isProjectTrusted()` is `true`
  (`index.ts:1441-1443`, `config.ts:138-149`).
- **Extension registrations**: `pi.registerMcpServer(name, config)` adds in-memory session-only
  servers; any `mcp.json` entry with the same namespace takes precedence over an extension server
  (`index.ts:380-398`).

Top-level schema (`mcp.json`):

```json
{
  "$schema": "https://pi.dev/schemas/mcp.schema.json",
  "autoEnableCodemode": true,
  "mcpServers": {
    "<name>": { "...stdio | http | project-override..." }
  }
}
```

- **Server names**: `^[A-Za-z0-9_-]+$` (`packages/mcp/src/config.ts:51`). Names that differ only
  in `-` vs `_` map to the same `mcpNamespace()` and are rejected as conflicts (`config.ts:121-125`).
- **Shared server fields**: `enabled?: boolean` (default `true`), `timeout?: number` (seconds,
  `> 0`, default `60`), `protocol?: "auto" | "2026-07-28"`, `description?: string`,
  `exposure?: "codemode" | "deferred" | "direct" | "hidden"` (plus deprecated alias
  `"codemode-deferred"` → `"codemode"`), `toolExposure?: Record<string, McpExposure>`.
- **Forward compatibility**: Runtime validators preserve unknown keys; the published JSON Schema
  (`schemas/mcp.schema.json`) uses `additionalProperties: false` so editors flag typos
  (`core/mcp-config-schema.ts:8-11`).
- **Project layering**:
  - A full project entry (with `command`, `url`, or `type`) replaces a global entry of the same
    name.
  - A **project override entry** (omitting `command`, `url`, and `type`) may set **only**
    `enabled`, `exposure`, and `toolExposure`, merging over the global server while preserving its
    credentials/transport (`config.ts:71-72, 101-114`).
  - `autoEnableCodemode` in project `mcp.json` overrides global (`config.ts:98`).
  - `auth: { provider }` is rejected in project `mcp.json` (`config.ts:126-129`).
- **Error isolation**: Invalid JSON or invalid server entries append to `errors[]` and skip only
  the broken file/entry without blocking healthy servers (`config.ts:88-131`).
- **Config writes**: `editMcpServers` reads the file, mutates `parsed.mcpServers`, detects
  existing indentation, and writes via `writeFileSync` (no file lock, no atomic rename)
  (`config.ts:221-235`).

---

## 5. Tool naming, JSON Schema handling, output limits, and safety

### Naming & namespacing (`packages/mcp/src/naming.ts`, `extensions/mcp/index.ts:423-446`)

- **Namespace**: `mcp__<server>` with `-` replaced by `_` (`naming.ts:33-35`).
- **Tool name**: `mcp__<server>__<tool>` with every character outside `[A-Za-z0-9_]` replaced by
  `_` (`naming.ts:23`).
- **64-char limit & collisions**: If the sanitized name exceeds 64 chars or collides with another
  tool (e.g., `a-b` vs `a_b`), Pi appends `_<8-hex-sha256>` of `${server}\0${tool}` and truncates
  the prefix to 55 chars (`naming.ts:24-27`). All tools on the same server that sanitize to the
  same name receive the hash suffix so naming is independent of `tools/list` order
  (`index.ts:429-442`).
- **Withdrawn tools**: Because Pi's Extension API has no `unregisterTool()`, dropped tools or tools
  of a disabled server are re-registered with `exposure: "hidden"` (`index.ts:478-495`).

### JSON Schema handling (`packages/mcp/src/input-schema.ts`, `extensions/mcp/index.ts:154-160`)

- `normalizeMcpInputSchema(schema)` ensures `type: schema.type ?? "object"` and adds
  `properties: {}` when `properties` is absent, keeping all other JSON Schema keywords verbatim
  (`input-schema.ts:7-13`). It is passed directly as a runtime schema object cast to `TSchema`
  (`tools.ts:142`).
- `isMcpInputSchemaDeclarable(schema)` recursively validates that every property key under
  `properties` matches `^[a-zA-Z0-9_.-]{1,64}$` (skipping literal value keywords `const`, `enum`,
  `default`, `examples`). Any `direct` tool failing this check is automatically **demoted** to
  `codemode` with a startup warning so providers like Anthropic do not reject the entire request
  (`input-schema.ts:16-40`, `index.ts:158-160, 718-723`).

### Tool exposure & discovery (`docs/mcp.md:218-264`, `core/mcp-servers.ts:51-65, 124-132`)

- Four exposures: `codemode` (default), `deferred`, `direct`, `hidden`.
- Per-tool `toolExposure` supports exact tool names (highest priority) and `*` glob patterns
  (first match wins).
- Connecting a `codemode` server auto-activates the `codemode` tool (unless
  `autoEnableCodemode: false`); connecting a `deferred` server auto-activates `tool_search`
  (`index.ts:532-569`).
- Resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) take
  the widest exposure among enabled non-hidden servers with resources (`direct > codemode >
  deferred`, else `hidden`; `index.ts:511-524`).
- System prompt section `mcp_servers` (max **4,096 chars**, max **250 chars** per server summary)
  lists indirect servers not already listed in `codemode`'s section, using `config.description` or
  the first non-heading line of `initialize` `instructions` (`index.ts:174-236`, `naming.ts:42-45`).

### Output size limits (`packages/mcp/src/output-limit.ts`, `extensions/mcp/tools.ts:86-108`)

- Model-facing text exceeding **20 KiB** (`MCP_OUTPUT_MAX_BYTES = 20 * 1024`) is middle-truncated
  at UTF-8 character boundaries (`head…N chars truncated…tail`), with full text saved to a temp
  file whose path is appended to the result. Binary non-image resources are also saved to temp
  files.
- Codemode scripts receive the untruncated `CallToolResult` (minus `_meta`) via
  `structuredContent`.

### Safety and approval mapping (`docs/mcp.md:279-284`, `tools.ts:110-120`, `resources.ts:203`)

- Pi has no built-in interactive approval policy for MCP tools; instead, every MCP call flows
  through the standard tool pipeline so extension `tool_call` / `tool_result` hooks and permission
  extensions intercept them.
- Pi copies MCP tool `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) onto `ToolDefinition.annotations` so permission extensions can inspect them via
  `pi.getAllTools()`. The three resource tools set `annotations: { readOnlyHint: true }`.

---

## 6. Connection lifecycle, timeouts, reload, and error isolation

- **Startup & connect strategy (`index.ts:1195-1255`)**:
  - `session_start` loads `mcp.json` synchronously, activates `codemode`/`tool_search` from config,
    and if enabled servers exist, defers `loadMcpRuntime()` by one `setImmediate` turn so the TUI
    renders first, then connects all enabled servers in parallel in the background.
  - On the first prompt (`before_agent_start`), Pi waits up to **10 seconds** (`startupWaitMs`)
    only for servers with `direct` tools.
  - Indirect servers (`codemode` / `deferred`) register pending namespaces
    (`pi.registerPendingNamespace`); `tool_call` waits on demand for the specific server of an MCP
    tool call, or for all enabled servers before `tool_search` or resource tools run
    (`index.ts:577-591, 1289-1307`).
- **Timeouts & retries (`runtime.ts:54-68, 295-318, 357-393`)**:
  - Default per-request timeout: **60 seconds** (`timeout` config in seconds); progress
    notifications reset the timer.
  - HTTP connect retries transient errors (`TypeError` network errors, HTTP `408`, `429`, `5xx`
    except `501`) twice with delays `[250 ms, 1000 ms]`.
  - Read-only resource requests retry once after `250 ms` on transient HTTP errors; **tool calls
    are never retried on transient errors** (may have side effects), except once on
    `McpSessionExpiredError` (HTTP 404 session expired, meaning the server did not execute it).
  - Unexpected transport drops set `state = "disconnected"` (preserving stderr tail) and reconnect
    lazily on the next call (`runtime.ts:254-261, 464-471`).
- **Reload & shutdown (`index.ts:1350-1356`, `runtime.ts:515-525`)**:
  - `/reload` runs `session_shutdown` followed by a fresh `session_start`.
  - `session_shutdown` aborts the session `AbortController`, closes every `McpServerConnection`
    (closing transports and cancelling in-flight connects/retries), awaits `backgroundActions`, and
    awaits `authProvider.settled()` so in-flight token refreshes finish persisting rotated refresh
    tokens before exit.
- **Error isolation (`index.ts:712-730, 1222-1231`)**:
  - Config errors, failed connections, `needs-auth` servers, and demoted tools never abort the
    session; they are aggregated into a single warning notification once startup connections settle.

---

## 7. User-facing commands and TUI

- **Interactive `/mcp` (`extensions/mcp/index.ts:867-1093`, `ui.ts`)**:
  - Opens `McpManagerView` via `ctx.ui.custom()`. Servers are sorted by `attentionRank`
    (`needs-auth` → `failed` → `disconnected` → `connecting` → `connected` → `disabled`) and live-
    update as connections settle.
  - Per-server actions: `Sign in` (shows copyable URL + pasteable redirect input), `Tools`
    (inspect offered tools and effective exposures), `Reconnect`, `Sign out`, `Exposure` picker,
    `Enable`/`Disable`, and (for global servers in a trusted project) `Enable/Disable in this
    project` (writes a project override to `.pi/mcp.json`).
  - Displays full error messages and stdio stderr tail.
- **Non-TUI `/mcp` and subcommands (`index.ts:1098-1193, 1358-1437`)**:
  - `/mcp` without TUI prints plain-text server status.
  - `/mcp login [server]`, `/mcp logout [server]`, `/mcp reconnect [server]` work directly with
    tab-completion (`getArgumentCompletions`) and interactive server picker if omitted.
- **Standalone CLI (`extensions/mcp/cli.ts`)**:
  - `pi mcp add <server> [options] -- <cmd> [args...]` / `--url <url>` (`-l/--local` for project
    `.pi/mcp.json`)
  - `pi mcp remove <server> [-l]`
  - `pi mcp list [--json]` (connects to all enabled servers, prints status/tools/errors, exits `1`
    on any invalid config or unconnected enabled server)
  - `pi mcp login <server> [-l] [--timeout <seconds>]` (default 300s)
  - `pi mcp logout <server> [-l]`
  - Note: `pi mcp` shell commands do not load extensions.
- **Session CLI flags (`docs/mcp.md:257, 295`)**: `--no-mcp`, `--tools` (keeps MCP tools unless an
  entry starts with `mcp__`), `--exclude-tools` (supports `mcp__<server>__*` globs).

---

## 8. Comparison with Coding Agent's local seams

| Design axis | Pi (`earendil-works/pi` `cb949fc`) | Coding Agent local seams | Implications for CDA-491 / CDA-492 |
| --- | --- | --- | --- |
| **Extension placement & replacement** | Built-in extension `builtin:mcp` (`src/extensions/mcp/`), replaced by any extension registering `/mcp` or disabled via `-builtin:mcp`. | [ADR 0011 §1.3, §2.2](../adr/0011-extensions-api.md) already reserves `builtin:mcp` as a `replaceable: true` Built-in Extension (replaced via `replaces: ["builtin:mcp"]`). | Fits `ADR 0011` directly. Our `builtin:mcp` can dogfood `ExtensionAPI` and `ExtensionRunner`. |
| **Dynamic tool removal** | No `unregisterTool()`; withdrawn tools are re-registered as `exposure: "hidden"`. | [ADR 0011 §3.1, §3.6](../adr/0011-extensions-api.md) **already supports** post-load `api.registerTool()` and `api.unregisterTool()` (taking effect on the next Agent Run and marking the system prompt for rebuild). | Cleaner than Pi: `notifications/tools/list_changed` and disabled servers can genuinely `unregisterTool()` instead of hiding zombies. |
| **Approval & safety classification** | No built-in approval policy; exposes MCP `annotations` to permission extensions via `getAllTools()`. | [ADR 0001](../adr/0001-tool-contracts-and-safety-policy.md) & [ADR 0011 §3.3](../adr/0011-extensions-api.md) require static `mutation: "read_only" \| "mutating"` per tool, enforced by Agent Core's `Approval Policy` (`"ask"` / `"auto-approve"`). External tools return `paths: []` (ADR 0011 §3.4). | Must decide how MCP `annotations.readOnlyHint` maps to `mutation` (e.g., default `"mutating"` fail-safe, or `"read_only"` only when `readOnlyHint === true` / trusted). Note: MCP annotations are untrusted server hints. |
| **Tool exposure / discovery** | Defaults to `exposure: "codemode"` (requires built-in `codemode` or `tool_search` tools). | Coding Agent has neither `codemode` nor `tool_search` today; all registered tools are declared directly to the model. | Must decide whether Stage 5 MCP declares tools directly (`direct`) or introduces deferred discovery; Pi's `codemode` default cannot be copied verbatim without `codemode`. |
| **Output budget** | 20 KiB middle-cut + temp file for model; full `CallToolResult` for scripts. | [ADR 0011 §3.5](../adr/0011-extensions-api.md) automatically caps Extension Tool `content` at **40 KiB UTF-8** via `boundToolOutput` (`truncated: true`) and `details` at 40 KiB JSON. | Adapter already enforces 40 KiB; decide whether MCP tools rely on that directly or also spill to temp files. |
| **Lifecycle hooks** | Uses `session_start`, `before_agent_start`, `tool_call`, `turn_start`, `session_shutdown`, `mcp_servers_change`. | [ADR 0011 §4.1](../adr/0011-extensions-api.md) intentionally **excludes** `before_agent_start` and `turn_start` (to preserve prompt caching and transcript reproducibility); provides `session_start`, `session_shutdown`, `tool_call`, `run_event`, `input`, and build-time `registerSystemPromptSection`. | Readiness gating can use `tool_call` (already async inside `RunLimits`) and `session_start`/`session_shutdown`, with system prompt listing via `registerSystemPromptSection` (rebuilt when tools register/unregister). |
| **Config files, locking, and redaction** | Dedicated `mcp.json` (separate from `settings.json`), `writeFileSync` without locks, echoes `JSON.parse` errors. | [ADR 0016](../adr/0016-settings-manager.md) uses native async `wx` locks + atomic rename + **value-free redacted diagnostics** (ADR 0013 §5). Supports static `SettingsSectionDescriptor`s in `settings.json` or separate config files. | Dedicated `mcp.json` (`<CODING_AGENT_HOME>/mcp.json` + `<repoRoot>/.coding-agent/mcp.json`) matches ecosystem portability (Claude/Cursor/Pi), but persistence & diagnostics must follow ADR 0016's `wx` lock, atomic rename, path containment (`realpath` inside `repoRoot`), and value-free error rules (never echoing secrets or `JSON.parse` snippets). |
| **Project Trust integration** | Trust resolved once at startup; `/trust` requires restarting Pi. | [ADR 0020 §5, §7.1](../adr/0020-project-trust.md) already defines `GatedResource` (`id: "mcp"`, `label: "MCP servers"`, `detect(repoRoot)`) and `isTrusted("mcp")`. `/trust` triggers `/reload` immediately, and `ProjectTrust.subscribe` runs before resources reload. | Superior to Pi: registering `"mcp"` on `ProjectTrust` lets `/trust` connect or tear down repo MCP servers in the same session via `/reload` with no restart. Headless `coding-agent run` and `--profile terminalbench` stay completely insulated (`ADR 0020 §4`, `ADR 0005 §5`). |
| **TUI manager (`/mcp`)** | Built inside the extension using `ctx.ui.custom()` with full Ink/TUI component access. | [ADR 0011 §5.1–5.2](../adr/0011-extensions-api.md) forbids `ctx.ui.custom()` and Ink/React in Extensions; Extensions only have declarative dialogs (`select`, `confirm`, `input`, `editor`), statuses, widgets, and notifications. | `/mcp` can either use declarative Extension Dialogs (staying 100% inside `ExtensionAPI`), or — if a rich live-updating panel like `/settings` (ADR 0016) or `/trust` (ADR 0020) is desired — use JSON-only `Session Controller` Actions projected into `@coding-agent/tui`. |
| **Protocol library choice** | Custom `@earendil-works/pi-mcp` (zero SDK dependency, supports draft stateless `2026-07-28`). | Coding Agent runs on Bun with 5 fixed workspace packages ([ADR 0004](../adr/0004-package-apis-and-dependency-direction.md), zero new workspace packages preferred). | CDA-491 should weigh `@modelcontextprotocol/sdk` (standard, well-tested on Bun) vs. a minimal custom client inside `packages/coding-agent`, noting Pi's custom package also carries stateless `2026-07-28` and CIMD OAuth complexity that may be out of scope for Stage 5. |
