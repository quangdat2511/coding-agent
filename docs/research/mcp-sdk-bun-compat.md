# CDA-490: MCP SDK vs custom client on Bun and cross-platform builds

## Snapshot and scope

This note investigates whether `builtin:mcp` should depend on the official TypeScript MCP SDK or
implement a custom lightweight JSON-RPC client, grounded in primary sources and empirical tests on
this repository's pinned Bun runtime and build pipeline. It documents facts that inform map
`CDA-488` (specifically `CDA-491` and `CDA-493`).

All sources and measurements were captured on **2026-12-21** at these pins:

- **Repository**: current `HEAD` (`packages/coding-agent`, `packages/agent-core`, `packages/tools`,
  `packages/ai`, `scripts/build-artifact.ts`).
- **Bun runtime**: `1.4.2` (Linux x64 host; `.bun-version` pinned).
- **TypeBox**: `1.4.10` (`"typebox": "^1.0.0"` in `packages/agent-core` and `packages/coding-agent`).
- **MCP specification**: `modelcontextprotocol/modelcontextprotocol` (`main`), covering revisions
  `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`, and `2026-07-28`.
- **Official TypeScript SDK**:
  - v2 split client package: `@modelcontextprotocol/client@2.6.0` + `@modelcontextprotocol/core@2.6.0`
    (published 2026-12-17, `modelcontextprotocol/typescript-sdk` `main`).
  - v1 monolithic package: `@modelcontextprotocol/sdk@1.32.3` (published 2026-12-17,
    `modelcontextprotocol/typescript-sdk` `v1.x`).

## Question

Should `builtin:mcp` depend on the official `@modelcontextprotocol/sdk` (or its v2 split package
`@modelcontextprotocol/client`) or implement a custom lightweight JSON-RPC client? Specifically:

1. Official MCP specification version and wire/transport requirements (stdio, Streamable HTTP,
   legacy SSE).
2. SDK compatibility with Bun runtime and single-file compiled executables (`bun build --compile` /
   `bun run build:artifact`) across Linux, macOS, and Windows.
3. Bundle size impact, transitive dependencies, license compatibility, and known Windows stdio
   subprocess quirks.
4. How MCP JSON Schema tool input definitions and `ToolAnnotations` (`readOnlyHint`,
   `destructiveHint`, `idempotentHint`, `openWorldHint`) interact with TypeBox and Agent Core's
   Schema Validation.

## Short answer

- **Recommendation: Use `@modelcontextprotocol/client` (v2, `^2.6.0`), NOT v1 (`@modelcontextprotocol/sdk`) and NOT a full custom client.** Pair it with a thin custom stdio `Transport` (implementing the SDK's `Transport` interface) if/when full Windows process-tree cleanup and credential-scrubbed child environments are required.
- **Why not v1 (`@modelcontextprotocol/sdk@1.32.3`):** v1 is in maintenance mode with bug-fix/security support ending ~6 months after v2's 2026-07-27 release (~January 2027), only implements up to spec `2025-11-25` (no `2026-07-28` stateless era), and drags 92 packages (34.5 MB in `node_modules`, including `express`, `hono`, and `ajv`) into install trees even for client-only use.
- **Why not a custom client:** MCP now spans two wire eras—legacy handshake-based (`2024-11-05` through `2025-11-25`, including deprecated HTTP+SSE fallback and `MCP-Session-Id` lifecycle) and modern stateless (`2026-07-28`, per-request `_meta`, `UnsupportedProtocolVersionError` `-32022` negotiation, `Mcp-Param-*` header mirroring, `subscriptions/listen`, `InputRequiredResult`). Re-implementing dual-era protocol negotiation, Streamable HTTP SSE resumability (`Last-Event-ID`, `retry`), and legacy HTTP+SSE fallback in a custom client is high maintenance for ~508 KB of savings.
- **Bun & compiled executable compatibility:** Both v1 and v2 bundle and compile cleanly with `bun build --compile` using the repo's exact `AUTOLOAD_FLAGS` (`--no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json`). `@modelcontextprotocol/client@2.6.0` adds **+971 KB** (~1.2%) to the 81.3 MB compiled binary and passed an end-to-end stdio `initialize` → `tools/list` → `tools/call` smoke test inside a compiled binary on Bun 1.4.2.
- **License:** `@modelcontextprotocol/client@2.6.0` is **Apache-2.0** (v1 `@modelcontextprotocol/sdk` is **MIT**). Both are permissive and compatible with this repo; adding the SDK requires adding its notice entry to `THIRD_PARTY_NOTICES.md` (which `scripts/build-artifact.ts` copies into every evaluation artifact).
- **Windows stdio quirks:** The SDK's `StdioClientTransport` uses `cross-spawn` (`shell: false`, `windowsHide: true`) and closes by ending `stdin` → `SIGTERM` (2 s) → `SIGKILL` on the direct child PID only. It does **not** kill process trees (neither POSIX `-pid` nor Windows `taskkill /T /F /PID`), so `.cmd`/`npx` shims on Windows can leave orphaned `node.exe` grandchildren. `packages/tools/src/process-run.ts` already solves this pattern for the repo.
- **TypeBox & Agent Core Schema Validation:** `typebox@1.4.10` (`Value.Check` / `Value.Errors`) passed **22/23** real-world MCP JSON Schema Draft 2020-12 / Draft-07 cases natively (including `$schema`, `$defs`/`$ref`, recursive `$ref`, `type: ["string", "null"]`, `oneOf`/`anyOf`, `prefixItems`, `format: "uri"`, `x-mcp-header`, and empty `{ type: "object" }`). The only failure was non-standard OpenAPI `nullable: true`. Two concrete seams in `packages/coding-agent/src/extensions/tools.ts` must be addressed in `CDA-493`:
  1. `TOOL_NAME_PATTERN` (`/^[a-zA-Z0-9_-]{1,64}$/`) rejects dots (`.`) and names >64 chars, whereas MCP permits `.` and up to 128 chars.
  2. `isValidSchemaNode` rejects boolean subschemas everywhere except `additionalProperties`.
- **ToolAnnotations:** MCP's `ToolAnnotations` (`readOnlyHint` default `false`, `destructiveHint` default `true`, `idempotentHint` default `false`, `openWorldHint` default `true`) are explicitly **untrusted hints** per the spec. Mapping `readOnlyHint === true` to Agent Core's `ToolMutation = "read_only"` vs `"mutating"` is a trust/approval-policy decision for `CDA-493` (defaulting to `"mutating"` when omitted or from untrusted servers aligns with both MCP's defaults and Agent Core's non-downgrade invariant).

---

## 1. Official MCP specification version and transport requirements

Source: [`modelcontextprotocol/modelcontextprotocol`](https://github.com/modelcontextprotocol/modelcontextprotocol/tree/main/docs/specification).

Published specification revisions: `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`, and
**`2026-07-28`** (current stable), plus `draft`.

### 1.1 Two protocol eras (dual-era interoperability)

Per [`docs/specification/2026-07-28/basic/versioning.mdx`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/versioning.mdx):

| Era | Revisions | Session & version negotiation | Notable changes |
| :--- | :--- | :--- | :--- |
| **Legacy** | `2024-11-05` .. `2025-11-25` | Connection-scoped `initialize` handshake + `notifications/initialized`. `MCP-Session-Id` & `MCP-Protocol-Version` HTTP headers (from `2025-03-26` / `2025-06-18`). Server may initiate JSON-RPC requests. | `2024-11-05`: stdio + HTTP+SSE. `2025-03-26`: Streamable HTTP + `ToolAnnotations`. `2025-06-18`: JSON Schema 2020-12 default + `outputSchema`. `2025-11-25`: tasks/elicitation updates. |
| **Modern** | `2026-07-28` | **Stateless**: no `initialize` handshake. Every request carries `_meta.io.modelcontextprotocol/{protocolVersion, clientInfo, clientCapabilities}`. Server rejects unknown versions with `UnsupportedProtocolVersionError` (`-32022`) listing `supported` versions; `server/discover` optional up-front probe. | Servers no longer initiate JSON-RPC requests; multi-round-trip uses `InputRequiredResult`. `tools/list_changed` uses `subscriptions/listen`. `x-mcp-header` mirrors primitive tool args into `Mcp-Param-{name}` HTTP headers. |

Any client shipping in late 2026 must be **dual-era**: most existing MCP servers speak `2025-03-26`
through `2025-11-25` (handshake-based), while newer servers target `2026-07-28`.

### 1.2 Standard transports and wire requirements

Sources: [`docs/specification/2025-11-25/basic/transports.mdx`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/basic/transports.mdx)
and [`docs/specification/2026-07-28/basic/transports/index.mdx`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/transports/index.mdx).

1. **`stdio` (local subprocess)** — clients **SHOULD** support stdio whenever possible:
   - UTF-8 encoded JSON-RPC 2.0 messages on `stdin`/`stdout`, delimited by `\n` (no embedded newlines).
   - `stdout` **MUST** contain only valid MCP messages; `stderr` is free-form UTF-8 logging and **SHOULD NOT** be treated as an error indicator.
   - Cancellation: client sends `notifications/cancelled`.
   - Teardown: close `stdin`, wait briefly, then terminate subprocess.
2. **Streamable HTTP (single MCP endpoint, e.g. `https://example.com/mcp`)**:
   - Every client-to-server JSON-RPC message is an HTTP `POST` with `Accept: application/json, text/event-stream`.
   - For notifications/responses, server returns `202 Accepted` (empty body).
   - For requests, server returns either `Content-Type: application/json` (single JSON-RPC response) or `Content-Type: text/event-stream` (request-scoped SSE stream that may emit server notifications/requests before the final JSON-RPC response).
   - Resumability: servers may prime SSE streams with an event ID + empty `data` and close the HTTP connection early with a `retry` field; clients **MUST** respect `retry` and reconnect using `Last-Event-ID`.
   - Legacy era (`2025-03-26`..`2025-11-25`) also requires `MCP-Session-Id` propagation, re-initializing on HTTP `404`, `HTTP DELETE` on close (tolerating `405`), `MCP-Protocol-Version` header, and optional `GET` SSE listener stream.
   - Modern era (`2026-07-28`) adds `Mcp-Param-{name}` header mirroring for `x-mcp-header` properties and cancels in-flight HTTP requests by closing the response stream.
3. **Legacy HTTP+SSE (`2024-11-05`, deprecated)**:
   - Separate `GET` SSE endpoint that delivers a `POST` endpoint URL via an initial `endpoint` event.
   - Backwards-compatibility algorithm (spec `2025-11-25`): client attempts Streamable HTTP `POST InitializeRequest` first; if the server responds with `400`/`404`/`405`, client falls back to `GET` SSE.

---

## 2. Official SDK v1 vs v2 and Bun / `bun build --compile` compatibility

Sources: [`modelcontextprotocol/typescript-sdk` README (`main`)](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/README.md),
npm registry metadata for `@modelcontextprotocol/sdk@1.32.3`, `@modelcontextprotocol/client@2.6.0`,
and `@modelcontextprotocol/core@2.6.0`, and empirical probes on Bun `1.4.2`.

### 2.1 SDK release lines

- **v2 (`@modelcontextprotocol/client@2.6.0`, `main` branch)**:
  - Official stable release line; implements `2026-07-28` AND dual-era backwards compatibility with
    legacy handshake servers.
  - README explicitly states: *"It runs on Node.js, Bun, and Deno."*
  - Split client/server packages: `@modelcontextprotocol/client` exposes `.` (`Client`,
    `StreamableHTTPClientTransport`, `SSEClientTransport`, OAuth helpers) and `./stdio`
    (`StdioClientTransport`).
  - License: **Apache-2.0**.
- **v1.x (`@modelcontextprotocol/sdk@1.32.3`, `v1.x` branch)**:
  - Monolithic package (bundles both server and client).
  - Supports protocol versions `["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]`
    only (no `2026-07-28`).
  - Maintenance-only: README states *"continues to receive bug fixes and security updates for at
    least six months after the v2 release (2026-07-27)"* — i.e., **maintenance window ends ~January 2027**.
  - License: **MIT**.

### 2.2 Empirical Bun 1.4.2 bundle and `bun build --compile` benchmarks

Measured on Linux x64 with Bun `1.4.2` using the exact `AUTOLOAD_FLAGS` from
`scripts/build-artifact.ts` (`--no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json`).
Entry points imported `Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`, and
`SSEClientTransport`.

| Metric | Baseline (`console.log`) | `@modelcontextprotocol/sdk@1.32.3` (v1) | `@modelcontextprotocol/client@2.6.0` (v2) |
| :--- | ---: | ---: | ---: |
| License | — | MIT | Apache-2.0 |
| `node_modules` packages | 0 | 92 | 19 |
| `node_modules` disk size | 0 KB | 34,488 KB (~33.7 MB) | 22,388 KB (~21.9 MB) |
| Minified JS bundle (`bun build --target=bun --minify`) | — | 328,308 B (321 KB) | 507,500 B (496 KB; 216 modules) |
| Compiled binary size (`bun build --compile`) | 81,315,296 B | 81,954,272 B | 82,286,048 B |
| **Compiled binary delta** | 0 B | **+638,976 B (+624 KB / +0.79%)** | **+970,752 B (+948 KB / +1.19%)** |
| Compiled binary smoke test | Pass | Pass | Pass (incl. end-to-end stdio `initialize` + `tools/list` + `tools/call`) |

**Key observations for `build:artifact` and cross-platform builds:**
- Neither package contains native C++/N-API addons—all dependencies are pure JS/TS plus Node built-in
  modules (`node:child_process`, `node:stream`, `node:process`, `node:crypto`, Web `fetch`).
- Bun's tree-shaker removes unused server dependencies (`express`, `hono`, `ajv`) from v1 at bundle
  time, but they still inflate `bun install`, `bun.lock`, and supply-chain surface.
- In an end-to-end test, a `bun build --compile` executable using `@modelcontextprotocol/client@2.6.0`
  and `@modelcontextprotocol/client/stdio` spawned a mock stdio MCP server (`2025-11-25` legacy
  handshake), completed `initialize`, called `listTools()`, invoked `callTool()`, and closed cleanly.
- Cross-platform compilation (`scripts/build-artifact.ts` compiles `bun-linux-x64-baseline` and
  `bun-linux-arm64`; Windows/macOS run compiled binaries or `bun` directly per `AGENTS.md`) requires
  no platform-specific native bindings.

---

## 3. Transitive dependencies, license compatibility, and Windows stdio quirks

### 3.1 Transitive dependencies

- **`@modelcontextprotocol/client@2.6.0`** direct dependencies (npm metadata):
  - `@modelcontextprotocol/core@2.6.0` (Apache-2.0; depends on `zod@^4.2.0`)
  - `zod@^4.2.0` (MIT) — used internally by the SDK for protocol message parsing; does **not**
    conflict with this repo's `typebox@^1.0.0`, and `builtin:mcp` does not need to expose `zod` on
    any `@coding-agent/*` public API.
  - `cross-spawn@^7.0.5` (MIT; patches CVE-2024-21538)
  - `eventsource@^3.0.2` & `eventsource-parser@^3.0.8` (MIT)
  - `jose@^6.1.3` (MIT) & `pkce-challenge@^5.0.0` (MIT) — OAuth/PKCE helpers
  - `@opentelemetry/api@~1.9.0` (Apache-2.0) — no-op API surface unless an OTel SDK is registered
- **`@modelcontextprotocol/sdk@1.32.3`** additionally pulls `express@^5.2.1`, `hono@^4.11.4`,
  `@hono/node-server`, `cors`, `raw-body`, `express-rate-limit`, `content-type`, `ajv@^8.17.1`,
  `ajv-formats@^3.0.1`, `zod-to-json-schema`, `json-schema-typed`, plus peer `zod@^3.25 || ^4.0`.

### 3.2 License compatibility

- Both **Apache-2.0** (`@modelcontextprotocol/client`, `@modelcontextprotocol/core`,
  `@opentelemetry/api`) and **MIT** (`zod`, `cross-spawn`, `jose`, `eventsource*`, `pkce-challenge`)
  are permissive and compatible with this repository.
- Per `scripts/build-artifact.ts:16-18` and `THIRD_PARTY_NOTICES.md`, every bundled third-party
  dependency whose license requires attribution must be recorded in `THIRD_PARTY_NOTICES.md` (which
  is copied alongside the compiled executables into `dist/artifact/`).

### 3.3 Windows stdio subprocess quirks (verified in SDK source)

Source: [`packages/client/src/client/stdio.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/client/src/client/stdio.ts)
(v2) and [`src/client/stdio.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/client/stdio.ts)
(v1.x).

1. **`.cmd` / `.bat` shims (`npx`, `uvx`, npm bin shims)**:
   - Both v1 and v2 spawn via `cross-spawn` with `shell: false` and `windowsHide: process.platform === 'win32'`.
   - `cross-spawn` resolves `.cmd`/`.bat` shims on Windows by invoking `cmd.exe /d /s /c ...` under the
     hood while hiding the console window (`windowsHide: true`).
2. **Process-tree cleanup gap (orphaned grandchildren)**:
   - In both v1 and v2, `StdioClientTransport.close()` ends `stdin` (2 s wait), then calls
     `processToClose.kill('SIGTERM')` (2 s wait), then `processToClose.kill('SIGKILL')`.
   - It does **not** set `detached: true` on POSIX, does **not** signal `-pid` (POSIX process group),
     and does **not** run `taskkill /T /F /PID <pid>` on Windows.
   - Consequence: on Windows, killing a `cmd.exe` shim (e.g., `npx.cmd`) can leave the spawned
     `node.exe` MCP server process orphaned in the background, holding open handles and working
     directories (`EBUSY` on cleanup).
   - Compare with this repo's own `packages/tools/src/process-run.ts:76-82,224-258`, which explicitly
     uses `detached: posix` + `process.kill(-child.pid, signal)` on POSIX and
     `taskkill /T /F /PID <pid>` on Windows.
3. **Environment variable inheritance & Windows case sensitivity**:
   - v1's `DEFAULT_INHERITED_ENV_VARS` on Windows omitted `COMSPEC`, `PATHEXT`, `WINDIR`,
     `PROGRAMDATA`, `PROGRAMFILES(X86)`, and `PROGRAMW6432`, and did not normalize `Path` vs `PATH`
     casing when merging `server.env`.
   - v2 fixed both (added those Windows vars and normalizes `name.toUpperCase()` against defaults).
   - **Credential isolation**: the SDK's `getDefaultEnvironment()` is an allowlist (it does not
     inherit `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc. by default), which aligns well with
     `packages/tools/src/child-environment.ts`—provided `builtin:mcp` does not blindly pass
     `...process.env` into `StdioServerParameters.env`.
4. **Clean mitigation via SDK `Transport` interface**:
   - Because `@modelcontextprotocol/client`'s `Client.connect(transport)` accepts any object
     implementing the `Transport` interface (`start`, `send`, `close`, `onmessage`, `onerror`,
     `onclose`), `builtin:mcp` can either:
     - **(a)** use a ~100-line custom `BunStdioClientTransport` implementing `Transport` using
       `Bun.spawn` + `process-run.ts`'s tree-kill logic (`-pid` on POSIX, `taskkill /T /F /PID` on
       Windows) + `cross-spawn`-equivalent `.cmd` resolution on Windows, OR
     - **(b)** wrap `StdioClientTransport` and run `taskkill /T /F /PID <transport.pid>` as a fallback
       on Windows in `close()` when `transport.pid` is still alive.

---

## 4. MCP JSON Schema & `ToolAnnotations` vs TypeBox and Agent Core

Sources: [`docs/specification/2026-07-28/server/tools.mdx`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/tools.mdx),
[`schema/2026-07-28/schema.ts`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts),
`packages/coding-agent/src/extensions/tools.ts`, `packages/agent-core/src/tool-call-preflight.ts`,
`packages/ai/src/api/{anthropic-responses,openai-responses,google-generate-content}.ts`.

### 4.1 How Agent Core and `packages/ai` consume tool schemas

- `packages/coding-agent/src/extensions/tools.ts:251-261` validates extension tool `parameters` at
  registration time with `isValidTypeBoxObjectSchema(schema)`:
  1. `schema.type === "object"`
  2. Recursive structural walk `isValidSchemaNode(schema, new Set())`
  3. Smoke check `Value.Check(schema as TSchema, {})` must not throw.
- `packages/agent-core/src/tool-call-preflight.ts:110-128` validates every LLM tool call's parsed
  JSON arguments with `Value.Check(tool.parameters, input)` and formats failures via
  `Value.Errors(tool.parameters, input)`.
- `packages/ai/src/api/` passes `t.parameters` directly to provider SDKs (`input_schema` for
  Anthropic, `parameters` for OpenAI, `parametersJsonSchema` for Google) without re-wrapping.

### 4.2 Empirical TypeBox `1.4.10` compatibility with MCP `inputSchema`

MCP specifies that `inputSchema` is a JSON Schema object defaulting to **Draft 2020-12** if `$schema`
is omitted. We probed `typebox@1.4.10`'s `Value.Check` / `Value.Errors` directly against 23 real-world
MCP JSON Schema constructs:

| JSON Schema construct | `Value.Check` result | Notes |
| :--- | :---: | :--- |
| `{ type: "object" }` (no `properties`) | Pass | Accepts `{}` and arbitrary objects (per MCP spec). |
| `{ type: "object", additionalProperties: false }` | Pass | Recommended MCP no-arg schema; rejects extra keys. |
| `$schema: "https://json-schema.org/draft/2020-12/schema"` | Pass | Ignored cleanly during validation. |
| `type: ["string", "null"]` | Pass | Accepts `string` and `null`, rejects numbers. |
| `anyOf` / `oneOf` | Pass | Validated accurately. |
| `$defs` + `$ref` (2020-12) & `definitions` + `$ref` (Draft-07) | Pass | Both valid and invalid inputs checked accurately. |
| Recursive `$ref` (`Node -> next: $ref #/$defs/Node`) | Pass | Resolves without throwing or infinite recursion. |
| `format: "uri"` (valid & invalid) | Pass | TypeBox 1.x enforces built-in formats; rejects `"not-a-uri"`. |
| Unknown `format` (e.g. `"custom-xyz"`) | Pass | Does not throw; treats as valid string. |
| `const`, `prefixItems` (2020-12 tuples), `patternProperties`, `integer` | Pass | All validated per Draft 2020-12 semantics. |
| Custom extension keywords (`"x-mcp-header": "Region"`) | Pass | Ignored cleanly during validation. |
| `nullable: true` (OpenAPI 3.0, non-standard JSON Schema) | **Diff** | TypeBox ignores `nullable: true` and rejects `null`. Requires normalization to `type: [T, "null"]` if legacy OpenAPI-derived MCP servers are supported. |

**Conclusion:** TypeBox `1.4.10` can validate MCP JSON Schemas directly with **no need to add `ajv`**
to `agent-core` or `coding-agent`—a thin schema-normalization pass in `builtin:mcp` before calling
`api.registerTool()` suffices.

### 4.3 Concrete seams in `packages/coding-agent/src/extensions/tools.ts` (for `CDA-493`)

1. **Tool name pattern (`tools.ts:28`)**:
   - Extension registry enforces `TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/`.
   - MCP (`2026-07-28/server/tools.mdx`) permits `A-Z`, `a-z`, `0-9`, `_`, `-`, **and `.`**, up to
     **128 characters** (e.g. `admin.tools.list`), and notes that multi-server clients should prefix
     tool names with a server identifier (not `serverInfo.name`, which is not guaranteed unique).
   - Therefore `builtin:mcp` must sanitize/namespace MCP tool names (e.g. replacing `.` and bounding
     total length to ≤64 chars, or coordinating with provider tool-name limits—Anthropic/OpenAI also
     cap tool names at 64 chars `[a-zA-Z0-9_-]`).
2. **Boolean subschemas in `isValidSchemaNode` (`tools.ts:204-249`)**:
   - `isValidSchemaNode` requires `isRecord(node)` for all child schemas except `additionalProperties`.
   - JSON Schema Draft-07 / 2020-12 allows boolean schemas (`true` / `false`) in `properties`,
     `items`, `not`, etc. If an MCP server emits a boolean subschema outside `additionalProperties`,
     `isValidTypeBoxObjectSchema` will reject the tool registration unless `builtin:mcp` normalizes
     boolean subschemas (`true` → `{}`, `false` → `{ not: {} }`) or `isValidSchemaNode` is relaxed.
3. **Missing `description` (`tools.ts:269-274`)**:
   - Extension registration requires `description` to be a non-empty string, whereas MCP makes
     `Tool.description` optional. `builtin:mcp` must synthesize a fallback description (e.g. from
     `title` or server/tool name) when absent.

### 4.4 `ToolAnnotations` and Agent Core's `ToolMutation`

From [`schema/2026-07-28/schema.ts`](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts)
(identical in `2025-11-25`):

| Annotation | Default if omitted | Meaning |
| :--- | :---: | :--- |
| `readOnlyHint` | `false` | If `true`, tool does not modify its environment. |
| `destructiveHint` | `true` | Only meaningful when `readOnlyHint === false`; if `true`, may perform destructive updates. |
| `idempotentHint` | `false` | Only meaningful when `readOnlyHint === false`; repeated calls with same args have no extra effect. |
| `openWorldHint` | `true` | If `true`, interacts with an open world of external entities. |
| `title` | — | Optional human-readable display title. |

**Spec security warning (`tools.mdx`):**
> *"For trust & safety and security, clients **MUST** consider tool annotations to be untrusted unless they come from trusted servers."*

**Interaction with Agent Core (`packages/agent-core/src/tool.ts`, `packages/coding-agent/src/extensions/tools.ts:778-787`):**
- Agent Core models mutation as a binary `ToolMutation = "read_only" | "mutating"`, which drives the
  Approval Policy (`"ask"` vs `"auto-approve"`).
- `tools.ts:778-787` explicitly anticipates dynamic MCP `list_changed` updates: an extension owning a
  dynamic tool may update its `mutation` on re-registration (unless it overrode a core/replaceable
  built-in tool).
- Because `ToolAnnotations` are untrusted hints and `readOnlyHint` defaults to `false`:
  - `mutation` **MUST** default to `"mutating"` when `annotations` or `readOnlyHint` is absent.
  - Whether `readOnlyHint === true` (and/or `openWorldHint === false`) can ever map to `"read_only"`
    without explicit server trust or user approval is a policy decision for `CDA-493`.
  - `destructiveHint`, `idempotentHint`, and `openWorldHint` have no direct field on `ExecutableTool`,
    so if surfaced to users during approval prompts, `builtin:mcp` can include them in `prepare()`'s
    `summary` or custom `renderCall` / prompt metadata.

---

## 5. Decision matrix: SDK v2 vs SDK v1 vs custom client

| Criterion | `@modelcontextprotocol/client` (v2.6.0) | `@modelcontextprotocol/sdk` (v1.32.3) | Custom JSON-RPC client |
| :--- | :--- | :--- | :--- |
| Protocol coverage | `2026-07-28` + legacy (`2025-11-25`..`2024-11-05`) | Legacy only (`2025-11-25`..`2024-10-07`) | Whatever we build & maintain |
| Maintenance horizon | Active stable line | Maintenance-only (~EOL Jan 2027) | Permanent internal maintenance |
| Transports included | stdio, Streamable HTTP, legacy SSE, OAuth/PKCE | stdio, Streamable HTTP, legacy SSE, OAuth/PKCE | Must build framing, SSE resumability, HTTP fallback |
| Bun `1.4.2` + `--compile` | Verified pass (+948 KB binary delta) | Verified pass (+624 KB binary delta) | Pass (~10–30 KB) |
| `node_modules` footprint | 19 pkgs / 21.9 MB | 92 pkgs / 33.7 MB (includes Express/Hono/Ajv) | 0 extra pkgs |
| License | Apache-2.0 (needs `THIRD_PARTY_NOTICES.md`) | MIT (needs `THIRD_PARTY_NOTICES.md`) | Repo license |
| Windows stdio tree-kill | Gap in `StdioClientTransport`; easy to override via `Transport` interface | Same gap + missing Windows env vars | Full control from day 1 |
| **Verdict** | **Recommended** (with custom/wrapped stdio `Transport` if tree-kill is required) | **Avoid** (approaching EOL, heavy server deps) | **Avoid** (high dual-era + SSE/OAuth complexity) |
