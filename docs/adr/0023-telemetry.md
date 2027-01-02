# Telemetry

Status: accepted

Date: 2026-12-27

## Context

Item 23 of the Pi feature gap asks for structured telemetry, install/update telemetry policy, and
provider attribution headers. Coding Agent operates under strict architectural constraints:
[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §8 forbids leaking credentials or sensitive
data in diagnostics and logs; [ADR 0004](./0004-package-apis-and-dependency-direction.md) §1 locks
a 5-package dependency graph (`ai` and `tui` are leaf packages, `agent-core` imports `ai` for types
only, and `packages/ai` is the only package compiled by `tsc`);
[ADR 0005](./0005-terminalbench-evaluation-protocol.md) keeps headless `coding-agent run` and
`--profile terminalbench` isolated and deterministic (`events.jsonl` `schemaVersion: 2`, closed
exit codes); [ADR 0011](./0011-extensions-api.md) §8.1 locks 2 runtime exports on
`@coding-agent/coding-agent/extensions`; and [ADR 0016](./0016-settings-manager.md) governs
two-tier settings, `globalOnly: true` spend/security keys, and value-free diagnostics.

Unlike Pi's `pi.dev/api/report-install` phone-home endpoint, Coding Agent ships no hard-coded
external telemetry collector or OTLP SDK dependency. Instead, Stage 6 delivers a vendor-neutral
Structured Span Telemetry contract, typed schema DSL, runner-agnostic conformance suite, live span
instrumentation across `ai`, `agent-core`, and `coding-agent`, an opt-in local redacted JSONL span
sink, a pure no-op Install Telemetry DI seam, and telemetry-gated Provider Attribution headers.

This record consolidates the `#23` decisions of
[Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518):

- [CDA-519](https://datn-fit-hcmus.atlassian.net/browse/CDA-519) researched Pi's telemetry package,
  schema DSL, conformance suite, install telemetry, and provider attribution (`earendil-works/pi` @
  `936aff009`, `docs/research/telemetry-pi-architecture.md` on `research/telemetry-pi-architecture`
  @ `6c92214`).
- [CDA-521](https://datn-fit-hcmus.atlassian.net/browse/CDA-521) settled the package boundary,
  core callback contract, passivity invariants, typed schema DSL, conformance suite, and clean-room
  naming audit (§§1–3, §8).
- [CDA-522](https://datn-fit-hcmus.atlassian.net/browse/CDA-522) settled the 9-span
  `coding_agent.*` catalog, privacy rules, live instrumentation seams, opt-in local JSONL sink,
  `/debug` metadata, and generated schema documentation (§§4–5).
- [CDA-523](https://datn-fit-hcmus.atlassian.net/browse/CDA-523) settled Install Telemetry policy,
  Settings Manager integration, Provider Attribution headers, functional headers, and headless /
  TerminalBench isolation (§6).
- [CDA-528](https://datn-fit-hcmus.atlassian.net/browse/CDA-528) settled cross-platform
  verification, compiled-binary smoke probes, runner-agnostic conformance wiring, schema-doc drift
  checks, and static import/Biome guards (§7).

## Decision

### 1. Package Boundary and ADR 0004 Alignment

- **Co-location inside `@coding-agent/ai` (no 6th workspace package)**: place the runtime-neutral
  Structured Span Telemetry contract, reference implementations, typed schema DSL, and testing suite
  under `packages/ai/src/telemetry/`. This preserves ADR 0004 §1's 5-package graph and avoids a
  second `tsc`-built package that `@coding-agent/telemetry` would force because
  `packages/ai/tsconfig.build.json` sets `allowImportingTsExtensions: false` and `rootDir: "./src"`.
- **Subpath exports (`packages/ai/package.json`)**:
  - `"./telemetry": "./src/telemetry/index.ts"` — core callback contract, `NOOP_TELEMETRY_CONTEXT`,
    `InMemoryTelemetryContext`, typed schema DSL, and `AI_TELEMETRY_SCHEMA`.
  - `"./telemetry/testing": "./src/telemetry/testing/index.ts"` — runner-agnostic adapter
    conformance suite (`createTelemetryAdapterConformance`) and test-only schema validator
    (`validateRecordedSpans`, `assertRecordedSpansMatchSchemas`), using pure TypeScript assertions
    (zero `node:*` and zero `bun:test` imports).
  - Main entry `packages/ai/src/index.ts` re-exports **only**
    `export type { TelemetryContext } from "./telemetry/index.ts"` (so `StreamOptions` stays typed
    without pulling runtime telemetry symbols into callers that do not need them). All runtime
    telemetry exports live exclusively on `@coding-agent/ai/telemetry` and
    `@coding-agent/ai/telemetry/testing`.
- **Build (`packages/ai/tsconfig.build.json`)**: keep `include: ["src/**/*.ts"]` so `bun run build`
  emits both `dist/telemetry/` and `dist/telemetry/testing/`.
- **`@coding-agent/agent-core` type-only consumption**: `OpenRunConfig`, `ModelPort.stream`, and
  `TranscriptCompactor.compact` accept optional `readonly telemetry?: TelemetryContext` via
  `import type` from `@coding-agent/ai/telemetry`. `agent-core` declares `AGENT_CORE_TELEMETRY_SCHEMA`
  as a plain `as const satisfies TelemetrySchemaDefinition` object and uses thin internal typed
  helpers constrained via `import type` — preserving zero runtime sibling imports.
- **Locked adjacent boundaries**:
  - `@coding-agent/coding-agent/extensions` keeps its exact 2 runtime exports (`defineExtension`,
    `Type`, ADR 0011 §8.1). Neither `ExtensionAPI` nor `ExtensionContext` exposes telemetry
    registration or handles in Stage 6.
  - **Non-persistence invariant**: `TelemetryContext` and `TelemetrySpan` handles are strictly
    process-local and are never persisted into `Session file`, `AgentState`, `RunEvent`, or
    headless `events.jsonl`.

### 2. Core Callback Contract and Reference Implementations

#### 2.1 Core Types (`@coding-agent/ai/telemetry`)

```ts
export type AttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export interface SpanAttributes {
  [name: string]: AttributeValue | undefined;
}

export interface SpanOptions {
  readonly name: string;
  readonly attributes?: SpanAttributes;
}

export interface SpanErrorInfo {
  readonly name: string;
  readonly code?: string;
}

export type SpanStatus =
  | { readonly status: "ok" }
  | { readonly status: "error"; readonly error?: SpanErrorInfo };

export interface TelemetryContext {
  readonly disabled?: true;
  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T>;
}

export interface TelemetrySpan extends TelemetryContext {
  addEvent(name: string, attributes?: SpanAttributes): void;
  setAttributes(attributes: SpanAttributes): void;
  setStatus(status: SpanStatus): void;
}
```

#### 2.2 Core Invariants

- **Explicit parent propagation**: `TelemetrySpan extends TelemetryContext` (no `AsyncLocalStorage`,
  no global ambient state).
- **Scoped settlement**: no public `end()` method; `startSpan` owns span settlement when the
  callback's return value or returned Promise settles.
- **Zero timestamps or clocks in core**: neither the contract nor `InMemoryTelemetryContext`
  records wall-clock or monotonic timestamps; ordering is expressed deterministically via `id`,
  `parentId`, `settled`, and 1-based `endSequence`. Adapters that need durations (such as
  `JsonlFileTelemetryContext`) inject a `Clock` outside core.
- **Safe-by-construction error status (ADR 0001 §8)**: free-form `message` is excluded from
  `SpanStatus`. Automatic error capture on uncaught throw/rejection (when `explicitStatus ===
  false`) checks `error instanceof Error` inside `try/catch` and records **only** `{ status:
  "error", error: { name: error.name } }` when `error.name` is a non-empty string (never reads
  `error.message` or third-party `error.code`). When Coding Agent code explicitly calls
  `setStatus({ status: "error", error: { name, code } })`, `name` is a stable low-cardinality
  domain error class name (for example `"AiRequestError"`, `"AgentRunError"`, `"ModelTurnError"`,
  `"ToolCallError"`, `"ApprovalError"`, `"VerificationError"`, `"CompactionError"`,
  `"ExtensionHookError"`, `"SessionWriteError"`, or a caught `Error.name`), paired with the closed
  low-cardinality `code` from §4.2. Non-Error throws and unreadable proxies record
  `{ status: "error" }`.
- **Seven passivity & settlement invariants**:
  1. Synchronous single admission of `callback` before any `await`.
  2. Exact reference identity (`===`) preserved for both resolved values and synchronous or
     asynchronous rejections (including non-Error values, `undefined`, and unreadable proxies).
  3. Async spans remain open (`settled: false`, `endSequence: undefined`) until their Promise
     settles.
  4. Default `{ status: "ok" }`; explicit `setStatus` is last-write-wins and prevents automatic
     error overwrite even if the callback subsequently throws or rejects.
  5. `setAttributes` merges keys (later defined values overwrite earlier ones; `undefined` values
     are ignored without deleting prior keys). Core `InMemoryTelemetryContext` preserves
     `typeof === "number"` (non-finite numbers are flagged by the test schema validator and dropped
     by persistent sinks).
  6. Atomic passive failure suppression: recording methods never throw; unreadable attributes
     discard the entire update atomically (no partial merge); unreadable `SpanStatus` does not flip
     `explicitStatus`; unreadable `SpanOptions` falls back to `NOOP_TELEMETRY_CONTEXT.startSpan` so
     the callback still runs once and zero corrupt spans are recorded.
  7. Post-settlement inertness: after settlement, `addEvent`, `setAttributes`, and `setStatus` are
     no-ops, and `span.startSpan` delegates to `NOOP_TELEMETRY_CONTEXT.startSpan` (runs callback
     once, records no child span).

#### 2.3 Reference Implementations

- **`disabled`**: `NOOP_TELEMETRY_CONTEXT` sets this flag to `true`. Other adapters may set
  it only for no-op contexts. Recording contexts must omit it because callers may bypass
  `startSpan` entirely.
- **`NOOP_TELEMETRY_CONTEXT`**: frozen singleton; invokes `callback` synchronously once inside
  `try/catch` (`Promise.resolve` / `Promise.reject`), never reads or retains `options`,
  `attributes`, `events`, or `status`.
- **`InMemoryTelemetryContext`**: exposes `startSpan(...)`,
  `getSpans(): readonly RecordedTelemetrySpan[]`, and `clear(): void` (clears spans and resets
  1-based `nextSpanId` / `nextEndSequence` counters to `1`).
  - `RecordedTelemetrySpan`: `{ readonly id: number; readonly parentId: number | null; readonly
    name: string; readonly attributes: Readonly<Record<string, AttributeValue>>; readonly events:
    readonly RecordedTelemetryEvent[]; readonly status: SpanStatus; readonly settled: boolean;
    readonly endSequence?: number }`.
  - `RecordedTelemetryEvent`: `{ readonly name: string; readonly attributes: Readonly<Record<string,
    AttributeValue>> }`.
  - Deep-copies attribute arrays/objects both on ingestion and on `getSpans()` snapshot return.

### 3. Typed Schema DSL and Testing Suite (`@coding-agent/ai/telemetry/testing`)

- **Compile-time-only Typed Schema DSL (`@coding-agent/ai/telemetry`)**:
  - Plain JSON-serializable `TelemetrySchemaDefinition` (`version`, `spans`, `description`,
    `parents` (`any | root_or_external | spans`), `startAttributes` with explicit `required`,
    `endAttributes` always optional, optional `events`, `status: { default: "ok"; errorWhen }`,
    attribute metadata `description`, `cardinality?: "low" | "high"`, `sensitive?: boolean`, closed
    `values` / `elementValues`, `examples`).
  - `defineTelemetrySchema` (identity helper), `ExactTelemetryAttributes` (rejects excess keys
    including typed variables), `UniqueTelemetrySchemas` (compile-time rejection of duplicate span
    names across composed schemas), `SchemaTelemetrySpan`, and
    `createTypedSpanStarter(telemetryContext, _schemas)` with uniform 3-argument signature `(name,
    attributes, callback)` using `UnionToIntersection` per-span overloads and **zero runtime schema
    inspection**.
- **10-case Adapter Conformance Suite (`@coding-agent/ai/telemetry/testing`)**:
  - Runner-agnostic `createTelemetryAdapterConformance(factory)` returning
    `readonly TelemetryAdapterConformanceCase[]` (`{ readonly group: string; readonly name: string;
    run(): Promise<void> }`), using pure TypeScript assertions (zero `node:*` or `bun:test`
    imports).
  - Fixture contract `TelemetryAdapterFixture`: `{ readonly context: TelemetryContext; getSpans():
    Promise<readonly RecordedTelemetrySpan[]>; dispose(): Promise<void> }`, cleaned up via explicit
    `try / finally` (`dispose()`).
  - Covers all 9 Pi passivity, lifecycle, status, recording, and parentage cases **plus Case #10
    (ADR 0001 §8 Error Privacy)**: throws `new Error("secret-api-key-sk-live-12345")` both
    synchronously and asynchronously, asserts `===` rejection identity for the caller, and asserts
    the recorded status is `{ status: "error", error: { name: "Error" } }` with no `message` field
    and zero occurrences of the secret string in the serialized span.
- **Test-only Schema Validator (`@coding-agent/ai/telemetry/testing`)**:
  - `validateRecordedSpans(spans, schemas): readonly TelemetrySchemaViolation[]` and
    `assertRecordedSpansMatchSchemas(spans, schemas)` (pure TypeScript assertions).
  - Enforces 6 rules at test time (zero production overhead):
    1. All span names exist in schemas (rejecting duplicate span names across supplied schemas).
    2. All `required: true` `startAttributes` are present; no undeclared keys outside
       `startAttributes ∪ endAttributes`.
    3. Exact scalar/array value types, `Number.isFinite` on numbers, and closed
       `values`/`elementValues` membership where declared.
    4. `parentId` satisfies `parents` (`root_or_external` -> `parentId === null`; `spans` -> parent
       span name in allowlist; `any` -> unconstrained).
    5. Every recorded `Span Event` is declared under the span's `events` and satisfies its
       attribute rules.
    6. Every recorded span has `settled === true`.

### 4. Domain Span Catalog (`coding_agent.*`, `version: 1`) and Privacy Rules

#### 4.1 Per-Package Schema Ownership

- Namespace prefix: `coding_agent.*` for all span names and attribute names (clean-room, avoids
  `pi.*` collision under ADR 0004 §8; OpenTelemetry `gen_ai.*` mapping belongs in external OTLP
  adapters).
- Ownership across the 5-package graph:
  - `AI_TELEMETRY_SCHEMA` (`version: 1`, 1 span): owned and exported by `@coding-agent/ai/telemetry`.
  - `AGENT_CORE_TELEMETRY_SCHEMA` (`version: 1`, 6 spans): owned and exported by
    `@coding-agent/agent-core` via `import type`.
  - `CODING_AGENT_TELEMETRY_SCHEMA` (`version: 1`, 2 spans): owned by `@coding-agent/coding-agent`,
    alongside the composed tuple
    `CODING_AGENT_TELEMETRY_SCHEMAS = [AI_TELEMETRY_SCHEMA, AGENT_CORE_TELEMETRY_SCHEMA, CODING_AGENT_TELEMETRY_SCHEMA] as const`.
- Pi-only concepts absent from Coding Agent (`navigation`, `checkpoint`, `lane.name`,
  `tool.replay`, `tool.recovery`, `deferred`, `generate_images`, `step`, `sleep`, high-frequency
  `event_handler`) are omitted. Coding Agent adds first-class `approval` and `verification` spans
  and unifies Automatic + Manual Compaction under `coding_agent.compaction`.

#### 4.2 Complete 9-Span Catalog

1. **`coding_agent.ai.request`** (`AI_TELEMETRY_SCHEMA`) — One **Model Interaction** via
   `Provider.stream`.
   - **Parents**: `{ kind: "any" }`.
   - **Start**: `coding_agent.ai.provider` (`string`, req, `low`), `coding_agent.ai.model`
     (`string`, req, `low`), `coding_agent.ai.api` (`string`, req, closed `ApiVariant`: `messages |
     chat_completions | generate_content | responses | interactions`), `coding_agent.ai.streaming`
     (`boolean`, req), `coding_agent.ai.purpose` (`string`, opt: `model_turn | compaction_summary |
     session_naming | cache_warming | routing | other`, supplied via `StreamOptions.telemetryPurpose?`),
     `coding_agent.ai.cache_retention` (`string`, opt: `none | short | long`),
     `coding_agent.ai.thinking_level` (`string`, opt: `off | low | medium | high | max`).
   - **End**: `coding_agent.ai.response.model` (`string`), `coding_agent.ai.response.id` (`string`,
     `high`), `coding_agent.ai.response.finish_reason` (closed `NormalizedFinishReason`: `end_turn |
     max_output_tokens | tool_call | stop_sequence | content_filter | context_overflow | error |
     other`), `coding_agent.ai.http.status_code` (`number`, including `200`),
     `coding_agent.ai.retry_count` (`number`), `coding_agent.ai.usage.input_tokens`,
     `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cache_write_1h_tokens`,
     `reasoning_tokens`, `cost_usd` (`number`), `coding_agent.ai.stream.chunk_count` (`number`),
     `coding_agent.ai.stream.time_to_first_chunk_ms` (`number`, rounded non-negative integer ms via
     `performance.now()` inside `packages/ai/src/api/*` only when `telemetry` is active),
     `coding_agent.ai.error.type` (`low`, closed: `auth | rate_limit | context_overflow | timeout |
     network | server_error | invalid_request | aborted | protocol_error | unknown`).
   - **Events**: `transport.retry` (`coding_agent.ai.retry.attempt` req `number`,
     `coding_agent.ai.http.status_code` opt `number`, `coding_agent.ai.error.type` req closed AI
     error set) — captured uniformly across Anthropic/OpenAI (custom `fetch` wrapper around
     `fetchWithoutAuthRetry`) and Google (explicit retry loop).
   - **Status**: `error` (with low-cardinality `error.code`) when stream emits `type: "error"`,
     finishes with `finishReason.reason` of `"error" | "context_overflow"`, is aborted
     (`error.type: "aborted"`), or throws.

2. **`coding_agent.run`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — One **Agent Run**.
   - **Parents**: `{ kind: "root_or_external" }`.
   - **Start**: `coding_agent.run.id` (req, `high`), `coding_agent.run.approval_policy` (`ask |
     auto-approve`, req), `coding_agent.run.carried_messages` (`number`, req),
     `coding_agent.ai.provider` (req, `low`), `coding_agent.ai.model` (req, `low`). (No `session.id`
     in `agent-core`.)
   - **End**: `coding_agent.run.outcome` (`succeeded | failed | cancelled`),
     `coding_agent.run.model_turns` (`number`), `coding_agent.run.tool_calls` (`number`),
     `coding_agent.run.workspace_changed` (`boolean`), `coding_agent.error.code` (`AgentFailureCode`),
     `coding_agent.limit.kind` (`maxModelTurns | maxToolCalls | maxDurationMs |
     maxConsecutiveRecoverableFailures | maxCostUsd`).
   - **Events**: `limit.reached` (`coding_agent.limit.kind` req), `cancellation.requested`
     (`coding_agent.run.phase` req `CancellablePhase`).
   - **Status**: `error` when `outcome === "failed"` (`error.code = failure.code`) or thrown; `ok`
     when `succeeded` or `cancelled`.

3. **`coding_agent.turn`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — One **Model Turn** (Overflow Recovery
   is modeled via turn attributes + `compaction` `reason: "overflow"`).
   - **Parents**: `{ kind: "spans", spans: ["coding_agent.run"] }`.
   - **Start**: `coding_agent.run.id` (req, `high`), `coding_agent.turn.id` (req, `high`),
     `coding_agent.turn.index` (`number`, req, 0-based), `coding_agent.ai.provider` (req, `low`),
     `coding_agent.ai.model` (req, `low`), `coding_agent.turn.after_overflow_recovery` (`boolean`,
     opt).
   - **End**: `coding_agent.turn.outcome` (`completed | failed | cancelled`),
     `coding_agent.turn.tool_call_count` (`number`), `coding_agent.turn.skipped_tool_call_count`
     (`number`), `coding_agent.turn.overflow_recovery_triggered` (`boolean`),
     `coding_agent.error.code` (`AgentFailureCode`).
   - **Status**: `error` when `outcome === "failed"` or thrown.

4. **`coding_agent.tool`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — One executed/rejected **Tool Call**
   (Built-in Tools, `read_skill`, Extension Tools, `builtin:mcp` tools; Skipped Tool Calls do not
   open spans and are counted in `coding_agent.turn.skipped_tool_call_count`).
   - **Parents**: `{ kind: "spans", spans: ["coding_agent.turn"] }`.
   - **Start**: `coding_agent.run.id` (req, `high`), `coding_agent.turn.id` (req, `high`),
     `coding_agent.tool.call_id` (req, `high`), `coding_agent.tool.name` (req, `low`).
   - **End**: `coding_agent.tool.mutation` (`read_only | mutating`), `coding_agent.tool.outcome`
     (`succeeded | failed | denied | cancelled`), `coding_agent.tool.is_error` (`boolean`),
     `coding_agent.tool.truncated` (`boolean`), `coding_agent.tool.error_code` (`ToolErrorCode`).
   - **Status**: `error` when `outcome === "failed"` or thrown (`denied` and `cancelled` remain
     `ok`).

5. **`coding_agent.approval`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — One **Approval** wait or policy
   auto-approval (isolates human wait latency from tool execution latency).
   - **Parents**: `{ kind: "spans", spans: ["coding_agent.tool"] }`.
   - **Start**: `coding_agent.approval.id` (req, `high`), `coding_agent.tool.call_id` (req, `high`),
     `coding_agent.tool.name` (req, `low`), `coding_agent.approval.policy` (`ask | auto-approve`,
     req).
   - **End**: `coding_agent.approval.status` (`allowed | denied | auto_approved | cancelled`),
     `coding_agent.approval.decided_by` (`user | policy`).
   - **Status**: default `ok`; `error` only if approval machinery throws.

6. **`coding_agent.verification`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — One **Verification** phase.
   - **Parents**: `{ kind: "spans", spans: ["coding_agent.run"] }`.
   - **Start**: `coding_agent.run.id` (req, `high`), `coding_agent.verification.id` (req, `high`),
     `coding_agent.verification.workspace_changed` (`boolean`, req).
   - **End**: `coding_agent.verification.outcome` (`succeeded | continue | failed | cancelled`),
     `coding_agent.verification.evidence_count` (`number`),
     `coding_agent.verification.has_system_failure` (`boolean`). Never records command strings,
     stdout, or stderr.
   - **Status**: `error` when `outcome === "failed"` or Verification Policy throws.

7. **`coding_agent.compaction`** (`AGENT_CORE_TELEMETRY_SCHEMA`) — Unified span for **Automatic
   Compaction** (in `agent-core` under `coding_agent.run`) and **Manual Compaction** (in
   `coding-agent` at root/external), avoiding duplicate span names under `UniqueTelemetrySchemas`.
   - **Parents**: `{ kind: "any" }`.
   - **Start**: `coding_agent.compaction.reason` (`threshold | overflow | manual`, req),
     `coding_agent.compaction.id` (opt, `high`), `coding_agent.run.id` (opt, `high`),
     `coding_agent.session.id` (opt, `high`), `coding_agent.compaction.has_focus` (`boolean`, opt —
     never records focus text).
   - **End**: `coding_agent.compaction.outcome` (`completed | failed | cancelled |
     nothing_to_compact`), `coding_agent.compaction.cut_point` (`number`),
     `coding_agent.compaction.messages_before` (`number`),
     `coding_agent.compaction.messages_after` (`number`).
   - **Status**: `error` when `outcome === "failed"` or thrown.

8. **`coding_agent.extension.hook`** (`CODING_AGENT_TELEMETRY_SCHEMA`) — One actionable Extension
   invocation (excludes high-frequency `run_event` observers).
   - **Parents**: `{ kind: "any" }`.
   - **Start**: `coding_agent.extension.id` (req, `low`), `coding_agent.extension.hook` (req,
     closed 10 values: `session_start | session_shutdown | input | tool_call |
     cache_warming_decision | resources_discover | system_prompt_section | command | shortcut |
     command_completion`), `coding_agent.session.id` (opt, `high`).
   - **End**: `coding_agent.extension.outcome` (`completed | blocked | timed_out | failed | cancelled`),
     `coding_agent.error.type` (`timeout | exception | invalid_result`, `low`).
   - **Status**: `error` when `outcome === "failed" | "timed_out"` or thrown.
     A caller abort settles the hook as `cancelled` with status `ok` and no error type.

9. **`coding_agent.session.write`** (`CODING_AGENT_TELEMETRY_SCHEMA`) — One actual disk append to
   a **Session file** (skips in-memory `held` buffering).
   - **Parents**: `{ kind: "any" }`.
   - **Start**: `coding_agent.session.id` (req, `high`), `coding_agent.session.record_type` (req,
     closed 15 `SessionFileRecord["record"]` values), `coding_agent.session.event_type` (opt,
     closed 22 `RunEventType` values when `record_type === "event"`).
   - **End**: `coding_agent.session.bytes` (`number`), `coding_agent.session.retry_count`
     (`number`, Windows `EBUSY`/`EPERM` retries), `coding_agent.error.code` (low: `ENOSPC | EACCES
     | EPERM | EBUSY | ENOENT | OTHER`).
   - **Status**: `error` when disk write fails.

#### 4.3 Privacy Invariants (ADR 0001 §8)

- Built-in schemas declare zero `sensitive: true` attributes and structurally exclude prompts /
  Coding Tasks, Assistant Message / Reasoning text, tool arguments / outputs, file contents,
  `repoRoot` / file paths, shell / verification command strings, HTTP headers / URLs, credentials,
  and raw `error.message` / free-form error text.
- Allowed structural identifiers: `provider`, `model`, `api`, `tool.name` (including MCP tool
  names), and `extension.id` (consistent with ADR 0022), plus opaque IDs (`session.id`, `run.id`,
  `turn.id`, `tool.call_id`, `ai.response.id`) tagged `cardinality: "high"`.
- Every `error.type` and `error.code` maps to a closed low-cardinality set.

### 5. Live Instrumentation Seams, Local JSONL Sink, and Generated Schema Docs

#### 5.1 Live Threading, Settlement, and Zero-Overhead Fast Path

- **Optional threading across packages**:
  - `@coding-agent/ai`: `StreamOptions` adds `telemetry?: TelemetryContext` and
    `telemetryPurpose?: AiRequestPurpose`.
  - `@coding-agent/agent-core`: `OpenRunConfig`, `ModelPort.stream(context, request)`, and
    `TranscriptCompactor.compact(request, ctx)` add optional `readonly telemetry?: TelemetryContext`
    so `agent-core` passes its active `turn` or `compaction` span as parent of
    `coding_agent.ai.request` (backward-compatible with existing test doubles).
  - `@coding-agent/coding-agent`: `AgentRunsConfig`, `AgentRunRequest`, `SessionController`
    options, and `HeadlessOptions` accept optional `telemetry?: TelemetryContext` (clean DI seam
    for `#19 RPC and SDK` and tests).
- **Zero-overhead fast path**: when `telemetry === undefined || telemetry.disabled === true`, skip
  attribute-bag allocation, `performance.now()` calls, and retry telemetry fetch wrapping
  entirely. The flag lets Agent Core detect a no-op context
  without importing a runtime value from AI.
- **Async IIFE settlement (`packages/ai/src/api/*`)**: wrap the streaming async IIFE inside
  `startAiSpan(...)` so the span opens synchronously at `Provider.stream()` call time and settles
  when `eventStream.end()` finishes; attach `.catch(() => {})` on the outer promise since all
  stream failures emit `{ type: "error" }` events without changing `ModelStream` behavior.
- **Sync-throw wrapper for `session-file.ts`**: because `SessionFile` methods return `void` and
  callers expect synchronous disk throws while `TelemetryContext.startSpan` converts sync throws
  into rejected Promises, wrap disk appends with `runSyncSpan(...)` which catches any thrown error
  inside the callback, calls `span.setStatus({ status: "error", ... })`, returns cleanly, and
  rethrows synchronously immediately after `startSpan` returns.
- **Deterministic cancellation & Cache Warming**: all long-running `agent-core` operations run
  under `runUnderDeadline`, ensuring nested spans settle in deterministic `endSequence` on
  cancellation or `CANCELLATION_TIMEOUT`. `WarmableModelRequest.replay()` binds
  `telemetryPurpose: "cache_warming"` to the Session-level root `telemetry` rather than the
  already-settled `turn` span.

#### 5.2 Opt-In Local JSONL Sink (`JsonlFileTelemetryContext`)

- Lives in `packages/coding-agent/src/telemetry/jsonl-sink.ts`. Injects `Clock` (`now()` for
  `startedAt`, `monotonicMs()` for `durationMs` and event `offsetMs`) outside core.
- Writes one `schemaVersion: 1` JSON line per settled span (`spanId`, `parentSpanId`,
  `endSequence`, `name`, `startedAt`, `durationMs`, `status`, `attributes`, `events`), opening the
  file lazily on first span write.
- Runs a defensive redaction pass (`withoutControls` -> process-wide `AddOnlyRedactor` -> sensitive
  header/query/path scrubbing `<REPO>`, `<CODING_AGENT_HOME>`, `<HOME>`) on every string attribute
  and event value, and drops non-finite numbers (`NaN`/`Infinity`) before writing.
- **Default path & retention**:
  `<CODING_AGENT_HOME>/logs/telemetry-<YYYYMMDDTHHMMSSsssZ>-<pid>-<rand4hex>.jsonl`, created `0o600`
  via `createOwnerOnlyFile`. Caps file size at **10 MiB** (disables sink passively once exceeded)
  and retains newest **10** `telemetry-*.jsonl` files (never touching `crash-*.json`,
  `debug-*.json`, or MCP logs).
- **Custom path (`CODING_AGENT_TELEMETRY_FILE=<path>`)**: interactive only; creates `0o600` if
  absent and appends; implicitly enables local tracing unless `CODING_AGENT_TELEMETRY_TRACE=0`
  explicitly disables it. Invalid/unwritable paths emit a value-free diagnostic to
  `DiagnosticStore` and fall back to `NOOP_TELEMETRY_CONTEXT`.
- **Strict passivity**: runtime I/O failures (including `EBUSY`/`EPERM`, no blocking retry loop)
  disable the sink silently without throwing, passing all 10 cases of
  `createTelemetryAdapterConformance`.
- **Settings Manager (`ADR 0016`)**: `enableLocalTelemetryTrace` in the `Telemetry` section of
  `SETTINGS_CATALOG` (after `enableInstallTelemetry`): `defaultValue: false`, `globalOnly: true`,
  `headlessRelevant: false`, `applies: "next_run"`, `envOverride: CODING_AGENT_TELEMETRY_TRACE`
  (`true | 1 | yes | false | 0 | no`, value-free diagnostic on invalid string), omitted from
  `ExtensionSettingsSnapshot`. `/settings` UI: `label: "Local telemetry trace"`, `description:
  "Write redacted local JSONL telemetry spans under the logs folder for interactive sessions. Off
  by default and disabled in headless runs."`, `kind: "boolean"`.
- **`/debug` vs Bug Report**: Debug Logs (`ADR 0022` §8.4) include lightweight
  `telemetry: { localTraceEnabled: boolean, activeTracePath?: string }` (path scrubbed; never raw
  spans). Bug Reports omit this section.
- **Generated schema documentation**: `scripts/generate-telemetry-schema-doc.ts` (`--check` flag,
  npm scripts `update:telemetry-schema` and `check:telemetry-schema`) generates
  `docs/telemetry-schema.md` from `CODING_AGENT_TELEMETRY_SCHEMAS` with `\r\n` -> `\n`
  normalization, enforced in CI `quality` and `scripts/tests/telemetry-schema-doc.test.ts`.

### 6. Install Telemetry Policy, Provider Attribution, and Headless Isolation

#### 6.1 Opt-Out Policy, `CODING_AGENT_TELEMETRY`, and `CODING_AGENT_OFFLINE`

- **Setting key**: top-level boolean `enableInstallTelemetry` in the `Global Settings File`,
  defaulting to `true` (opt-out, Pi parity). Governs both the Install Telemetry seam and Provider
  Attribution headers.
- **`SettingsManager` (`ADR 0016`)**: dedicated `Telemetry` section (`id: "telemetry"`, `title:
  "Telemetry"`) at the end of `SETTINGS_CATALOG` (after `Project Trust`) containing
  `enableInstallTelemetry` and `enableLocalTelemetryTrace`. Both keys are `globalOnly: true`,
  `headlessRelevant: false`, `applies: "next_run"`, value-free on diagnostics, and omitted from
  `ExtensionSettingsSnapshot`.
  - `/settings` UI for `enableInstallTelemetry`: `label: "Install & attribution telemetry"`,
    `description: "Send provider attribution headers on model requests (such as OpenRouter) and
    allow future install/update telemetry. Disabled in headless runs."`, `kind: "boolean"`.
- **`CODING_AGENT_TELEMETRY` env override**: trimmed case-insensitive boolean accepting `true | 1 |
  yes` (`true`) and `false | 0 | no` (`false`); blank values are unset; invalid non-blank values
  emit a value-free diagnostic and fall back through `SettingsManager`'s `resolve.ts` tier chain.
- **`CODING_AGENT_OFFLINE`**: no `--offline` CLI flag is added (preserving ADR 0005 and ADR 0010).
  When truthy (`1 | true | yes`, case-insensitive), suppresses **only** the Install Telemetry
  startup ping seam (even if `CODING_AGENT_TELEMETRY=1`); Provider Attribution headers remain
  governed solely by `enableInstallTelemetry` / `CODING_AGENT_TELEMETRY`.

#### 6.2 Pure No-Op Install Telemetry DI Seam

- Define `isInstallTelemetryEnabled(...)` and an injectable `InstallTelemetryReporter` /
  `reportInstallTelemetry(...)` seam inside `@coding-agent/coding-agent` whose production default
  reporter/endpoint is `undefined` (pure no-op: zero `fetch()` calls, zero `lastVersion` file on
  disk, no user-facing endpoint env var).
- **Gate order**:
  1. Interactive mode only (never in `coding-agent run`, `models`, `sessions`, `export`, or
     `bug-report`).
  2. Startup of a **fresh Session** only (skipped on `--continue`, `--resume`, or `--session`, and
     never re-fired on `/reload`).
  3. `CODING_AGENT_OFFLINE` is not truthy.
  4. `isInstallTelemetryEnabled(settingsManager, env)` is `true`.
  5. A reporter/endpoint is explicitly configured.
- **Future endpoint safety contract**: if an endpoint is ever configured later, it must be
  non-blocking fire-and-forget with a bounded timeout (`5_000 ms`), silently swallow all errors,
  and send strictly non-sensitive runtime metadata (`version`, `platform`, `arch`, `runtime`) —
  never credentials, paths, repo names, prompts, or `sessionId` (ADR 0001 §8).

#### 6.3 Provider Attribution Headers vs Functional Headers

- **Move OpenRouter attribution out of `@coding-agent/ai`**: remove hardcoded `HTTP-Referer` and
  `X-Title` from `packages/ai/src/providers/openrouter.ts` (keeping `@coding-agent/ai` pure and
  settings-free) and centralize attribution in `packages/coding-agent/src/provider-attribution.ts`.
- **OpenRouter attribution header set** (interactive mode only when `enableInstallTelemetry ===
  true`):
  - `HTTP-Referer: https://github.com/quangdat2511/coding-agent`
  - `X-OpenRouter-Title: Coding Agent` (skipped if `binding.headers` already defines `x-title`
    case-insensitively, preventing duplicate title headers)
  - `X-OpenRouter-Categories: cli-agent`
- **Declarative rule table & strict hostname matching** (extensible for `#18 More providers`):
  matches by `providerId` or parsed `new URL(endpoint).hostname` (`hostname === "openrouter.ai" ||
  hostname.endsWith(".openrouter.ai")`, ignoring invalid URLs). Ships active rules only for current
  providers (`openrouter` attribution + optional `opencode.ai` session fallback).
- **Functional headers (ungated by telemetry)**:
  - `x-opencode-session`: remains ungated per-instance UUID in `packages/ai/src/providers/opencode.ts`
    (ADR 0007 §6), plus an ungated fallback in `provider-attribution.ts` injecting
    `x-opencode-session: <sessionId>` for Custom/Extension Providers targeting `opencode.ai`
    (`hostname === "opencode.ai" || hostname.endsWith(".opencode.ai")`) that do not already supply
    it.
  - `user-agent: coding-agent/<version>`: remains ungated (required by OpenCode Go per ADR 0007
    §6), fixing spread order in `packages/coding-agent/src/model-port.ts` so caller/provider
    headers override it case-insensitively.
- **Case-insensitive header merge precedence in `model-port.ts`** (lowest -> highest):
  1. Default client `user-agent: coding-agent/<version>` (ungated).
  2. Telemetry-gated **Provider Attribution** headers (interactive only when
     `enableInstallTelemetry === true`).
  3. Ungated functional **Provider Session** headers (Custom/Extension `opencode.ai` fallback).
  4. `binding.headers` (built-in provider headers, Models File overrides, Custom Provider and
     Extension Provider `headers` — user/caller overrides always win case-insensitively, even when
     `enableInstallTelemetry === false`).

#### 6.4 Headless (`coding-agent run`) and `--profile terminalbench` Isolation (ADR 0005)

- Install Telemetry, Provider Attribution headers, `enableLocalTelemetryTrace`,
  `CODING_AGENT_TELEMETRY_TRACE`, and `CODING_AGENT_TELEMETRY_FILE` are **unconditionally disabled
  / ignored** in all headless runs (`--profile default` and `--profile terminalbench`).
- Only programmatic `HeadlessOptions.telemetry?` (for tests and future `#19 SDK`) can inject a
  `TelemetryContext`.
- Functional OpenCode Go headers (`x-opencode-session` and `user-agent`) remain active in headless
  and `--profile terminalbench` to preserve prompt-cache reuse and cost assumptions (ADR 0007 §6).
- Zero changes to `coding-agent run` CLI flags, exit codes, `run.json`, `events.jsonl`
  (`schemaVersion: 2`), or `result.json`.

### 7. Cross-Platform Verification and Static Boundary Wiring

- **Conformance and NOOP tests**: register all 10 cases of `createTelemetryAdapterConformance`
  for recording adapters only — `InMemoryTelemetryContext` in
  `packages/ai/tests/telemetry-conformance.test.ts` and `JsonlFileTelemetryContext` in
  `packages/coding-agent/tests/telemetry-jsonl-conformance.test.ts`. `NOOP_TELEMETRY_CONTEXT` is
  not run through the 10-case recording suite (its `getSpans()` is always empty by design); it has
  dedicated unit tests verifying single synchronous callback admission, exact `===` result and
  sync/async rejection identity, and zero inspection of `options`, `attributes`, `events`, or
  `status`.
- **Live instrumentation & privacy tests**: integration tests cover all 9 spans and pass
  `assertRecordedSpansMatchSchemas`; privacy tests inject synthetic credentials, prompts, paths,
  shell commands, and secret-bearing errors and verify zero occurrences in both
  `InMemoryTelemetryContext` and `JsonlFileTelemetryContext` output.
- **3-OS isolation & compiled binary smoke**:
  - `bun test` across `ubuntu-24.04`, `macos-26`, and `windows-2025` runs a local `127.0.0.1` fake
    HTTP provider Agent Run under `--profile terminalbench` asserting zero Provider Attribution
    headers, zero trace files, and `events.jsonl` strictly `schemaVersion: 2`.
  - `scripts/smoke-compiled-binary.ts` (Linux `build:artifact` + final `test (windows-2025)`
    compiled-`.exe` step) probes `coding-agent run --profile terminalbench` with
    `CODING_AGENT_TELEMETRY=1`, `CODING_AGENT_TELEMETRY_TRACE=1`, and
    `CODING_AGENT_TELEMETRY_FILE=<tmp>/trace.jsonl`, asserting exit `2` (missing API key) and zero
    trace files.
  - All `#23` tests construct explicit isolated `env` objects (immune to CI's ambient
    `CODING_AGENT_OFFLINE=1`); `0o600` assertions use `it.skipIf(noModeBits)`.
- **Schema-doc drift check**: `bun run check:telemetry-schema` runs in CI `quality` and
  `scripts/tests/telemetry-schema-doc.test.ts` runs in `bun test`.
- **Static guards**:
  - `scripts/check-runtime-imports.ts` (CI `runtime-imports`): `@coding-agent/ai/telemetry`
    forbids sibling packages (`@coding-agent/*`), provider SDKs (`@anthropic-ai/*`, `openai`,
    `typebox`), and I/O builtins (`node:*`, `bun`, `bun:*`); `@coding-agent/ai/telemetry/testing`
    forbids the same set plus `bun:test`.
  - `biome.json`: override for `packages/ai/src/telemetry/**` mirrors `packages/agent-core/**`
    (forbidding sibling packages, provider SDKs, imports from `packages/ai/src/` outside
    `telemetry/`, `node:*`/`bun*`, and denied globals `Bun`, `process`, `fetch`, `console`,
    `WebSocket`, `XMLHttpRequest`, `EventSource`, `globalThis`, `require`).

### 8. Relationship to Pi (`936aff009`) and Clean-Room Naming Audit (ADR 0004 §8)

- **Clean-room authorship**: all implementation files are authored clean-room over Coding Agent's
  contracts (no Pi source copied; no MIT copyright header required unless a future file adapts Pi
  code, in which case it must carry `Copyright (c) 2026 Earendil Inc.`).
- **Audited against Pi `936aff009`**:
  - Standard OpenTelemetry / domain names kept with rationale: `TelemetryContext`, `TelemetrySpan`,
    `SpanOptions`, `SpanAttributes`, `AttributeValue`, `SpanStatus` (diverged: omits free-form
    `error.message`, adds low-cardinality `code?`), `NOOP_TELEMETRY_CONTEXT`,
    `InMemoryTelemetryContext` (adds `clear()` and safe-by-construction error capture),
    `RecordedTelemetrySpan`, `RecordedTelemetryEvent`, `defineTelemetrySchema`,
    `createTypedSpanStarter`, `TypedSpanStarter`, `TelemetrySchemaDefinition`,
    `TelemetrySpanDefinition`, `TelemetryAttributeType`, `TelemetryAttributeMetadata`,
    `TelemetryAttributeDefinition`, `TelemetryStartAttributeDefinition`,
    `TelemetryEventAttributeDefinition`, `TelemetryEventDefinition`, `TelemetryParentDefinition`,
    `SchemaTelemetrySpan`, `ExactTelemetryAttributes`, `createTelemetryAdapterConformance` (10
    cases, `dispose()` teardown, pure TS assertions), `TelemetryAdapterFixture`,
    `TelemetryAdapterFixtureFactory`, `TelemetryAdapterConformanceCase`, and settings key
    `enableInstallTelemetry` (Pi parity).
  - Coding Agent-specific exports (zero Pi collision): `SpanErrorInfo`, `validateRecordedSpans`,
    `assertRecordedSpansMatchSchemas`, `TelemetrySchemaViolation`, `AI_TELEMETRY_SCHEMA`,
    `AGENT_CORE_TELEMETRY_SCHEMA`, `CODING_AGENT_TELEMETRY_SCHEMA`, `CODING_AGENT_TELEMETRY_SCHEMAS`,
    `JsonlFileTelemetryContext`, `enableLocalTelemetryTrace`, `InstallTelemetryReporter`.

### 9. Amendments to Earlier ADRs

- **[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §7, §8**: safe-by-construction
  `SpanStatus` omitting free-form `error.message`, structural zero-PII span schemas, defensive
  redaction in `JsonlFileTelemetryContext`, and future Install Telemetry payload limits.
- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10**: `@coding-agent/ai/telemetry`
  and `@coding-agent/ai/telemetry/testing` subpaths, `StreamOptions.telemetry?` /
  `telemetryPurpose?`, `OpenRunConfig` / `ModelPort.stream` / `TranscriptCompactor.compact`
  `telemetry?`, `AGENT_CORE_TELEMETRY_SCHEMA`, moving OpenRouter attribution out of
  `@coding-agent/ai`, Pi `936aff009` clean-room naming audit, and `check:runtime-imports` /
  `biome.json` guards.
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md) §10**: headless / `--profile
  terminalbench` unconditionally disables Install Telemetry, Provider Attribution, and local JSONL
  telemetry traces with zero changes to CLI flags, exit codes, or `events.jsonl` `schemaVersion: 2`.
- **[ADR 0007](./0007-evaluation-provider-and-model.md)**: clarifies `x-opencode-session` and
  `user-agent` as ungated functional headers (not Provider Attribution) and notes case-insensitive
  `User-Agent` override precedence.
- **[ADR 0011](./0011-extensions-api.md) §9**: no `ExtensionAPI` / `ExtensionContext` telemetry
  surface in Stage 6; `enableInstallTelemetry` and `enableLocalTelemetryTrace` omitted from
  `ExtensionSettingsSnapshot`.
- **[ADR 0016](./0016-settings-manager.md) §8**: new `Telemetry` section in `SETTINGS_CATALOG`
  with `enableInstallTelemetry` and `enableLocalTelemetryTrace` (`globalOnly: true`,
  `headlessRelevant: false`, `applies: "next_run"`, `CODING_AGENT_TELEMETRY` /
  `CODING_AGENT_TELEMETRY_TRACE`, omitted from `ExtensionSettingsSnapshot`).

### 10. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0027](./0027-sdk.md)) amended this record:

- **Telemetry outside the TUI** (§5.2, §6.1, §6.2, §6.3): what this record calls interactive holds
  for RPC mode, the SDK, the ACP agent and one-shot mode too. Only `coding-agent run` stays isolated
  (§6.4). See ADR 0025 §7.5.
- **No seam in the SDK** (§5.1, §6.4): the SDK has no `telemetry` option, because it talks to a
  child process and callbacks cannot reach it. A program sets `CODING_AGENT_TELEMETRY_FILE` in the
  environment of the child instead. The internal options stay for tests. See ADR 0027 §6.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **`--offline` CLI flag** (§6.1): supersedes "no `--offline` CLI flag is added". Coding Agent adds
  `--offline` alongside `CODING_AGENT_OFFLINE`; both disable Install Telemetry and network package
  operations. See ADR 0030 §2.4.

On 2027-01-01, [CDA-541](https://datn-fit-hcmus.atlassian.net/browse/CDA-541) amended this record:

- **Shared recorder** (§2.3, §8): `@coding-agent/ai/telemetry` also exports `TelemetryRecorder` and
  `TelemetryRecorderObserver`, the span lifecycle behind both `InMemoryTelemetryContext` and
  `JsonlFileTelemetryContext`, so that the passivity rules of §2.2 exist once. The recorder keeps no
  span and reads no clock: an adapter stores and times spans in its observer.
- **Live `disabled` flag** (§2.3, §5.2): supersedes "Recording contexts must omit it" for the Local
  Telemetry Trace, which sets `disabled` while the setting is off and once the sink has stopped.
  Long-lived callers therefore read the flag at each operation. An Agent Run reads it once, at its
  start. Session writes and Extension hooks outside its spans follow a `/settings` edit at once.
- **Custom path limits** (§5.2): the 10 MiB cap also holds for `CODING_AGENT_TELEMETRY_FILE`, and a
  file that is already full is reported like one that cannot be written. So are a path that ends like
  a folder (`name/`, `name/.`) and a file with content that cannot be read, because a new line could
  join its last one. Each process checks the cap before it writes, without a lock, so processes that
  share a file can pass it by one line each. A lock that never waits would end the trace of every
  process that met a busy one, and a waiting lock would block the Session.
  A last line without its line end gets one at the offset where the file ended, also without a lock,
  so that processes that find it at once leave no blank line.

## Considered Options

- **Creating a 6th workspace package (`@coding-agent/telemetry`)**: would force a second `tsc`
  build step and build-order coupling for `packages/ai/tsconfig.build.json`, complicating ADR 0004
  §1's 5-package graph. Rejected for co-locating behind `@coding-agent/ai/telemetry`.
- **Using `AsyncLocalStorage` for implicit span parentage**: introduces Node/Bun runtime coupling
  inside the leaf contract and hides parent flow. Rejected for explicit `TelemetrySpan extends
  TelemetryContext`.
- **Shipping an OTLP SDK dependency or hard-coded install phone-home URL**: adds heavyweight
  dependencies and unrequested network traffic. Rejected for a zero-dependency callback contract,
  opt-in local JSONL sink, and pure no-op Install Telemetry DI seam.
- **Recording raw `error.message` in `SpanStatus` or emitting `run_event` Extension Hook spans**:
  risks leaking secrets/prompt fragments (ADR 0001 §8) or flooding traces on token deltas. Rejected
  for closed low-cardinality error codes and excluding `run_event`.
- **Exposing `TelemetryContext` on `ExtensionAPI` in Stage 6**: risks breaking passivity and
  expands the locked 2-export public SDK surface before `#19 RPC and SDK`. Deferred beyond Stage 6.

## Consequences

- Coding Agent gains full live Structured Span Telemetry across `ai`, `agent-core`, and
  `coding-agent`, an opt-in redacted local JSONL sink, a clean DI seam for future OTLP/SDK
  adapters, and centralized Provider Attribution — with zero overhead when disabled and zero
  impact on TerminalBench Evaluation.
- `packages/ai/CONTEXT.md` gains **Telemetry Context**, **Telemetry Span**, **Span Event**, and
  **Span Schema**; `packages/coding-agent/CONTEXT.md` gains **Install Telemetry**, **Provider
  Attribution**, and **Local Telemetry Trace**; `CONTEXT-MAP.md` remains unchanged (5 contexts).
- `docs/telemetry-schema.md` stays synchronized with `CODING_AGENT_TELEMETRY_SCHEMAS` via CI and
  unit tests.
