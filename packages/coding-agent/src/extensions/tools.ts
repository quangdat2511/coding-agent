import type {
  ExecutableTool,
  ExecuteContext,
  PrepareContext,
  PreparedCall,
  PrepareOutcome,
  ToolErrorCode,
  ToolMutation,
  ToolOutcome,
  ToolRegistry,
} from "@coding-agent/agent-core";
import { BUILT_IN_TOOL_NAMES, boundToolOutput } from "@coding-agent/tools";
import type { TObject, TSchema } from "typebox";
import { Value } from "typebox/value";
import { extractErrorFirstLine, sanitizeErrorMessage } from "./errors.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionStyledLine,
  ExtensionToolDefinition,
  ExtensionToolExecuteContext,
  ExtensionToolRenderResultOptions,
  ExtensionToolWrapper,
  JsonValue,
  WrappedToolBase,
} from "./public.ts";

const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_SUMMARY_MAX_CHARS = 200;
const BUILT_IN_TOOL_NAME_SET: ReadonlySet<string> = new Set(BUILT_IN_TOOL_NAMES);
// Keep Built-in Tool mutation floors active even when the Built-in Tool is unselected or
// unavailable on this platform, so an Extension cannot register a read-only `bash`/`powershell`.
const BUILT_IN_MUTATION_FLOOR: Readonly<Partial<Record<string, ToolMutation>>> = {
  write: "mutating",
  edit: "mutating",
  bash: "mutating",
  powershell: "mutating",
};

const VALID_JSON_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);

const VALID_TOOL_ERROR_CODES = {
  SCHEMA_VIOLATION: true,
  NOT_FOUND: true,
  IS_DIRECTORY: true,
  NOT_A_DIRECTORY: true,
  PATH_OUTSIDE_REPO: true,
  PERMISSION_DENIED: true,
  NO_MATCH: true,
  AMBIGUOUS_MATCH: true,
  OVERLAPPING_EDITS: true,
  NO_CHANGE: true,
  PARENT_CREATION_FAILED: true,
  TIMEOUT: true,
  SIGNAL: true,
  NON_ZERO_EXIT: true,
  APPROVAL_DENIED: true,
  TOOL_INTERNAL_ERROR: true,
} satisfies Record<ToolErrorCode, true>;

export interface ExtensionToolOwner {
  readonly extensionId: string;
  readonly kind: "builtin" | "user";
  readonly replaceable?: boolean;
}

export interface ExtensionToolDiagnostic {
  readonly level: "warning" | "error";
  readonly extensionId: string;
  readonly toolName: string;
  readonly message: string;
}

export interface ExtensionToolPromptMetadata {
  readonly name: string;
  readonly promptSnippet: string;
  readonly promptGuidelines?: readonly string[];
  // Wrapping a Built-in Tool leaves its registration source unchanged.
  readonly registeredByExtension?: boolean;
}

// The renderers an Extension gave its own tool (ADR 0011 §5.3), which Coding Agent's projection
// runs. Each function keeps the `extensionId` of the Extension that supplied it, so a wrapper that
// overrides only one renderer does not misattribute diagnostics from the inherited one.
export interface ExtensionToolCallRenderer {
  readonly extensionId: string;
  readonly render: (args: unknown) => string;
}

export interface ExtensionToolResultRenderer {
  readonly extensionId: string;
  readonly render: (
    details: Readonly<Record<string, JsonValue>> | undefined,
    options: ExtensionToolRenderResultOptions,
  ) => readonly ExtensionStyledLine[];
}

export interface ExtensionToolRenderers {
  readonly renderCall?: ExtensionToolCallRenderer;
  readonly renderResult?: ExtensionToolResultRenderer;
}

export interface ExtensionToolSnapshot {
  readonly registry: ToolRegistry;
  readonly promptMetadata: readonly ExtensionToolPromptMetadata[];
  readonly revision: number;
}

export type ExtensionToolAPI = Pick<ExtensionAPI, "registerTool" | "wrapTool" | "unregisterTool">;

export interface ExtensionToolLoadTransaction {
  readonly api: ExtensionToolAPI;
  /**
   * Commits staged registrations and wrappers atomically. `assertAfterWrappers`, if provided, runs
   * after synchronous `wrapTool` factories execute and before tool state mutates. If any staged
   * operation throws (for example, an invalid wrapper or mutation downgrade), the transaction
   * automatically rolls back and transitions to the rolled-back state without mutating the registry.
   */
  commit(assertAfterWrappers?: () => void): void;
  rollback(): void;
}

export interface CreateExtensionToolManagerOptions {
  readonly baseTools: ToolRegistry;
  getToolContext(extensionId: string, signal: AbortSignal): ExtensionContext;
  redact(text: string): string;
  onDiagnostic?(diagnostic: ExtensionToolDiagnostic): void;
  onRegistryChanged?(): void;
}

export interface ExtensionToolBatchUpdate {
  readonly owner: ExtensionToolOwner;
  readonly unregister?: readonly string[];
  readonly register?: readonly ExtensionToolDefinition<TObject>[];
}

export interface ExtensionToolManager {
  beginExtensionLoad(owner: ExtensionToolOwner): ExtensionToolLoadTransaction;
  /**
   * Internal atomic batch update for Built-in Extensions such as `builtin:mcp`. Not exposed on
   * public `ExtensionAPI`. Stages all unregistrations and registrations on a cloned map, validates
   * every entry first, and only on full success atomically swaps `entries`, publishes the new
   * `currentSnapshot`, and increments `revision` once. Never overwrites tools owned by core or
   * another Extension.
   */
  applyBatchUpdate(update: ExtensionToolBatchUpdate): void;
  // Whether core or an Extension other than `extensionId` owns the tool.
  isForeignTool(extensionId: string, toolName: string): boolean;
  /**
   * Registers a core tool in the base layer after Extension `setup()` (for example, `read_skill`
   * when readable Skills cross `0 -> >= 1` during `resources_discover`, ADR 0015 §6.4).
   * Never overrides an existing core or Extension-registered tool of the same name.
   */
  ensureCoreTool(tool: ExecutableTool): void;
  snapshot(): ExtensionToolSnapshot;
  // The renderers of the tool as it is registered now, absent for a tool that has none, such as the
  // built-in ones.
  renderersOf(toolName: string): ExtensionToolRenderers | undefined;
  invalidate(): void;
}

interface RegisteredToolEntry {
  readonly tool: ExecutableTool;
  readonly source: "core" | "builtin" | "user";
  readonly ownerId: string | undefined;
  readonly replaceable: boolean;
  readonly previousCoreEntry?: RegisteredToolEntry;
  /** Minimum mutation level inherited from an overridden core or replaceable Built-in Extension tool. */
  readonly inheritedMutationFloor?: ToolMutation;
  readonly wrappedBy: readonly string[];
  readonly promptMetadata?: ExtensionToolPromptMetadata;
  readonly renderers?: ExtensionToolRenderers;
}

interface CommitContext {
  readonly entries: Map<string, RegisteredToolEntry>;
  readonly diagnostics: ExtensionToolDiagnostic[];
  readonly skippedRegistrations: Set<string>;
}

interface AdapterRuntime {
  readonly extensionId: string;
  getToolContext(extensionId: string, signal: AbortSignal): ExtensionContext;
  redact(text: string): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidToolErrorCode(code: unknown): code is ToolErrorCode {
  return typeof code === "string" && Object.hasOwn(VALID_TOOL_ERROR_CODES, code);
}

function isValidMutation(value: unknown): value is ToolMutation {
  return value === "read_only" || value === "mutating";
}

function isValidSchemaType(typeValue: unknown): boolean {
  if (typeof typeValue === "string") {
    return VALID_JSON_SCHEMA_TYPES.has(typeValue);
  }
  if (Array.isArray(typeValue) && typeValue.length > 0) {
    return typeValue.every(
      (entry) => typeof entry === "string" && VALID_JSON_SCHEMA_TYPES.has(entry),
    );
  }
  return false;
}

function isValidSchemaMap(value: unknown, seen: Set<object>): boolean {
  if (!isRecord(value)) return false;
  for (const child of Object.values(value)) {
    if (!isValidSchemaNode(child, seen)) return false;
  }
  return true;
}

function isValidSchemaArray(value: unknown, seen: Set<object>, allowEmpty = false): boolean {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) return false;
  return value.every((child) => isValidSchemaNode(child, seen));
}

function isValidSchemaNode(node: unknown, seen: Set<object>): boolean {
  if (!isRecord(node)) return false;
  if (seen.has(node)) return false;
  seen.add(node);

  try {
    if (node.type !== undefined && !isValidSchemaType(node.type)) return false;
    if (node.properties !== undefined && !isValidSchemaMap(node.properties, seen)) return false;
    if (node.patternProperties !== undefined && !isValidSchemaMap(node.patternProperties, seen)) {
      return false;
    }
    if (
      node.additionalProperties !== undefined &&
      typeof node.additionalProperties !== "boolean" &&
      !isValidSchemaNode(node.additionalProperties, seen)
    ) {
      return false;
    }
    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        if (!isValidSchemaArray(node.items, seen, true)) return false;
      } else if (!isValidSchemaNode(node.items, seen)) {
        return false;
      }
    }
    if (node.prefixItems !== undefined && !isValidSchemaArray(node.prefixItems, seen, true)) {
      return false;
    }
    if (node.anyOf !== undefined && !isValidSchemaArray(node.anyOf, seen)) return false;
    if (node.oneOf !== undefined && !isValidSchemaArray(node.oneOf, seen)) return false;
    if (node.allOf !== undefined && !isValidSchemaArray(node.allOf, seen)) return false;
    if (node.not !== undefined && !isValidSchemaNode(node.not, seen)) return false;
    if (
      node.required !== undefined &&
      (!Array.isArray(node.required) || !node.required.every((item) => typeof item === "string"))
    ) {
      return false;
    }
    if (node.enum !== undefined && !Array.isArray(node.enum)) return false;
    if (node.$defs !== undefined && !isValidSchemaMap(node.$defs, seen)) return false;
    if (node.definitions !== undefined && !isValidSchemaMap(node.definitions, seen)) return false;
    return true;
  } finally {
    seen.delete(node);
  }
}

export function isValidTypeBoxObjectSchema(schema: unknown): schema is TObject {
  if (!isRecord(schema)) return false;
  if (schema.type !== "object") return false;
  if (!isValidSchemaNode(schema, new Set())) return false;
  try {
    Value.Check(schema as TSchema, {});
  } catch {
    return false;
  }
  return true;
}

function validateCommonFields(
  label: string,
  fields: Record<string, unknown>,
  required: boolean,
): void {
  const { description, parameters, mutation, prepare, execute, renderCall, renderResult } = fields;
  if (
    (required || description !== undefined) &&
    (typeof description !== "string" || description.trim().length === 0)
  ) {
    throw new Error(`Invalid ${label}: description must be a non-empty string`);
  }
  if ((required || parameters !== undefined) && !isValidTypeBoxObjectSchema(parameters)) {
    throw new Error(`Invalid ${label}: parameters must be a valid TypeBox object schema`);
  }
  if ((required || mutation !== undefined) && !isValidMutation(mutation)) {
    throw new Error(`Invalid ${label}: mutation must be "read_only" or "mutating"`);
  }
  if (prepare !== undefined && typeof prepare !== "function") {
    throw new Error(`Invalid ${label}: prepare must be a function when provided`);
  }
  if ((required || execute !== undefined) && typeof execute !== "function") {
    throw new Error(`Invalid ${label}: execute must be a function`);
  }
  if (renderCall !== undefined && typeof renderCall !== "function") {
    throw new Error(`Invalid ${label}: renderCall must be a function when provided`);
  }
  if (renderResult !== undefined && typeof renderResult !== "function") {
    throw new Error(`Invalid ${label}: renderResult must be a function when provided`);
  }
}

function renderersOfRegistration(
  extensionId: string,
  source: {
    renderCall?(args: never): string;
    readonly renderResult?: ExtensionToolResultRenderer["render"];
  },
  inherited?: ExtensionToolRenderers,
): ExtensionToolRenderers | undefined {
  const renderCallFn = source.renderCall as ((args: unknown) => string) | undefined;
  const { renderResult: renderResultFn } = source;
  const renderCall =
    renderCallFn !== undefined ? { extensionId, render: renderCallFn } : inherited?.renderCall;
  const renderResult =
    renderResultFn !== undefined
      ? { extensionId, render: renderResultFn }
      : inherited?.renderResult;
  if (renderCall === undefined && renderResult === undefined) return undefined;
  return {
    ...(renderCall !== undefined ? { renderCall } : {}),
    ...(renderResult !== undefined ? { renderResult } : {}),
  };
}

function validateToolDefinition(definition: unknown): ExtensionToolDefinition<TObject> {
  if (!isRecord(definition)) {
    throw new Error("Extension tool definition must be an object");
  }
  const { name } = definition;
  if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid extension tool name ${JSON.stringify(name)}: must match ${TOOL_NAME_PATTERN.source}`,
    );
  }
  validateCommonFields(`extension tool "${name}"`, definition, true);
  return definition as unknown as ExtensionToolDefinition<TObject>;
}

function validateToolWrapper(name: string, wrapper: unknown): ExtensionToolWrapper {
  if (!isRecord(wrapper)) {
    throw new Error(`Invalid wrapper for tool "${name}": wrapper factory must return an object`);
  }
  validateCommonFields(`wrapper for tool "${name}"`, wrapper, false);
  return wrapper as unknown as ExtensionToolWrapper;
}

function formatDefaultSummary(toolName: string, input: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(input) ?? "{}";
  } catch {
    serialized = "{}";
  }
  const full = `${toolName} ${serialized}`;
  if (full.length <= DEFAULT_SUMMARY_MAX_CHARS) return full;
  return `${full.slice(0, DEFAULT_SUMMARY_MAX_CHARS - 1)}…`;
}

function buildPromptMetadata(
  name: string,
  promptSnippet: string,
  promptGuidelines: readonly string[] | undefined,
): ExtensionToolPromptMetadata {
  return {
    name,
    promptSnippet,
    ...(promptGuidelines !== undefined ? { promptGuidelines: [...promptGuidelines] } : {}),
  };
}

function createMergedExecuteContext(
  extCtx: ExtensionContext,
  execCtx: ExecuteContext,
): ExtensionToolExecuteContext {
  // Preserve getters and prototype methods on ExtensionContext (e.g. stale-handle checks).
  return Object.create(extCtx, {
    workspace: { value: execCtx.workspace, enumerable: true },
    signal: { value: execCtx.signal, enumerable: true },
    onProgress: { value: execCtx.onProgress, enumerable: true },
  }) as ExtensionToolExecuteContext;
}

function buildErrorOutcome(
  code: ToolErrorCode,
  message: string,
  contentSource: string,
  alreadyTruncated: boolean,
  exitCode?: number,
): ToolOutcome {
  const bounded = boundToolOutput(contentSource);
  const truncated = alreadyTruncated || bounded.truncated;
  return {
    isError: true,
    content: bounded.content,
    error: { code, message },
    ...(truncated ? { truncated: true } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
  };
}

function invalidOutcome(redact: (text: string) => string): ToolOutcome {
  const message = redact("Extension tool execute returned an invalid outcome");
  return buildErrorOutcome("TOOL_INTERNAL_ERROR", message, message, false);
}

function normalizeOutcome(raw: unknown, redact: (text: string) => string): ToolOutcome {
  if (!isRecord(raw) || typeof raw.isError !== "boolean") {
    return invalidOutcome(redact);
  }
  // A wrapped `bash` or `powershell` keeps the exit code of its command (ADR 0025 §6). A value
  // that is not an integer is dropped, like the other fields this normalizes.
  const exitCode = Number.isSafeInteger(raw.exitCode) ? (raw.exitCode as number) : undefined;

  if (raw.isError) {
    const rawContent = typeof raw.content === "string" ? raw.content : "";
    const rawError = raw.error;

    if (isRecord(rawError) && isValidToolErrorCode(rawError.code)) {
      const code = rawError.code;
      // Redact full error content before truncation so secrets straddling the cut boundary are redacted.
      const redactedRawContent = redact(rawContent);
      const message =
        typeof rawError.message === "string" && rawError.message.trim().length > 0
          ? redact(rawError.message)
          : extractErrorFirstLine(redactedRawContent);
      const contentSource = redactedRawContent.length > 0 ? redactedRawContent : message;
      return buildErrorOutcome(code, message, contentSource, Boolean(raw.truncated), exitCode);
    }

    // Missing or invalid errorCode: normalize to TOOL_INTERNAL_ERROR with sanitized single-line
    // message (no raw stack traces in message or content, per ADR 0011 §3.5).
    const candidate =
      isRecord(rawError) && typeof rawError.message === "string" ? rawError.message : rawContent;
    const message = sanitizeErrorMessage(candidate, redact);
    return buildErrorOutcome(
      "TOOL_INTERNAL_ERROR",
      message,
      message,
      Boolean(raw.truncated),
      exitCode,
    );
  }

  if (typeof raw.content !== "string") {
    return invalidOutcome(redact);
  }

  const bounded = boundToolOutput(raw.content);
  const truncated = Boolean(raw.truncated) || bounded.truncated;
  return {
    isError: false,
    content: bounded.content,
    ...(truncated ? { truncated: true } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(raw.details !== undefined
      ? { details: raw.details as Readonly<Record<string, never>> }
      : {}),
  };
}

async function runPrepareSafely(
  prepareFn: (input: unknown, ctx: PrepareContext) => Promise<PrepareOutcome<TSchema>>,
  input: unknown,
  ctx: PrepareContext,
  redact: (text: string) => string,
): Promise<PrepareOutcome<TSchema>> {
  try {
    return await prepareFn(input, {
      workspace: ctx.workspace,
      signal: ctx.signal,
    });
  } catch (error) {
    return {
      ok: false,
      code: "TOOL_INTERNAL_ERROR",
      message: sanitizeErrorMessage(error, redact),
    };
  }
}

async function runExecuteSafely(
  executeFn: (
    prepared: PreparedCall<TSchema>,
    ctx: ExtensionToolExecuteContext,
  ) => Promise<ToolOutcome>,
  prepared: PreparedCall<TSchema>,
  ctx: ExecuteContext,
  runtime: AdapterRuntime,
): Promise<ToolOutcome> {
  try {
    const extCtx = runtime.getToolContext(runtime.extensionId, ctx.signal);
    const mergedCtx = createMergedExecuteContext(extCtx, ctx);
    const raw = await executeFn(prepared, mergedCtx);
    return normalizeOutcome(raw, runtime.redact);
  } catch (error) {
    const message = sanitizeErrorMessage(error, runtime.redact);
    return buildErrorOutcome("TOOL_INTERNAL_ERROR", message, message, false);
  }
}

function adaptExtensionTool(
  definition: ExtensionToolDefinition<TObject>,
  runtime: AdapterRuntime,
): ExecutableTool {
  const { name, description, parameters, mutation } = definition;

  return {
    name,
    description,
    parameters,
    mutation,
    prepare(input: unknown, ctx: PrepareContext): Promise<PrepareOutcome<TSchema>> {
      if (definition.prepare === undefined) {
        return Promise.resolve({
          ok: true,
          prepared: {
            input,
            paths: [],
            summary: formatDefaultSummary(name, input),
          },
        });
      }
      const prepareFn = definition.prepare;
      return runPrepareSafely(
        (val, prepCtx) => prepareFn(val as Record<string, unknown>, prepCtx),
        input,
        ctx,
        runtime.redact,
      );
    },
    execute(prepared: PreparedCall<TSchema>, ctx: ExecuteContext): Promise<ToolOutcome> {
      return runExecuteSafely(
        (prep, execCtx) => definition.execute(prep as PreparedCall<TObject>, execCtx),
        prepared,
        ctx,
        runtime,
      );
    },
  };
}

function checkMutationNonDowngrade(
  toolName: string,
  existingMutation: ToolMutation,
  nextMutation: ToolMutation,
): void {
  if (existingMutation === "mutating" && nextMutation === "read_only") {
    throw new Error(
      `Cannot downgrade mutation of tool "${toolName}" from "mutating" to "read_only"`,
    );
  }
}

function checkMutationFloor(
  toolName: string,
  existingFloor: ToolMutation | undefined,
  nextMutation: ToolMutation,
): void {
  const floor = existingFloor ?? BUILT_IN_MUTATION_FLOOR[toolName];
  if (floor !== undefined) {
    checkMutationNonDowngrade(toolName, floor, nextMutation);
  }
}

function createWrappedToolBase(baseTool: ExecutableTool): WrappedToolBase {
  return Object.freeze({
    name: baseTool.name,
    description: baseTool.description,
    parameters: baseTool.parameters,
    mutation: baseTool.mutation,
    prepare(input: unknown, ctx: PrepareContext): Promise<PrepareOutcome<TSchema>> {
      return baseTool.prepare(input, ctx);
    },
    execute(prepared: PreparedCall<TSchema>, ctx: ExecuteContext): Promise<ToolOutcome> {
      return baseTool.execute(prepared, ctx);
    },
  });
}

function adaptWrappedTool(
  baseTool: ExecutableTool,
  wrapper: ExtensionToolWrapper,
  runtime: AdapterRuntime,
): ExecutableTool {
  const description = wrapper.description ?? baseTool.description;
  const parameters = wrapper.parameters ?? baseTool.parameters;
  const mutation = wrapper.mutation ?? baseTool.mutation;
  checkMutationNonDowngrade(baseTool.name, baseTool.mutation, mutation);

  const normalizeArguments =
    wrapper.parameters === undefined && baseTool.normalizeArguments !== undefined
      ? baseTool.normalizeArguments.bind(baseTool)
      : undefined;

  return {
    name: baseTool.name,
    description,
    parameters,
    mutation,
    ...(normalizeArguments !== undefined ? { normalizeArguments } : {}),
    prepare(input: unknown, ctx: PrepareContext): Promise<PrepareOutcome<TSchema>> {
      if (wrapper.prepare === undefined) {
        return baseTool.prepare(input, ctx);
      }
      return runPrepareSafely(wrapper.prepare, input, ctx, runtime.redact);
    },
    execute(prepared: PreparedCall<TSchema>, ctx: ExecuteContext): Promise<ToolOutcome> {
      if (wrapper.execute === undefined) {
        return baseTool.execute(prepared, ctx);
      }
      return runExecuteSafely(wrapper.execute, prepared, ctx, runtime);
    },
  };
}

function canOverrideDuringLoad(owner: ExtensionToolOwner, existing: RegisteredToolEntry): boolean {
  return (
    owner.kind === "user" &&
    (existing.source === "core" || (existing.source === "builtin" && existing.replaceable))
  );
}

export function createExtensionToolManager(
  options: CreateExtensionToolManagerOptions,
): ExtensionToolManager {
  const { redact } = options;
  const emitDiagnostic = (diagnostic: ExtensionToolDiagnostic): void => {
    options.onDiagnostic?.(diagnostic);
  };

  let entries = new Map<string, RegisteredToolEntry>();

  for (const tool of options.baseTools.list()) {
    entries.set(tool.name, {
      tool,
      source: "core",
      ownerId: undefined,
      replaceable: true,
      wrappedBy: [],
    });
  }

  let revision = 0;
  let invalidated = false;

  const ensureNotInvalidated = (extensionId: string): void => {
    if (invalidated) {
      throw new Error(`Extension API handle for "${extensionId}" is stale after Extension Reload`);
    }
  };

  const notifyRegistryChanged = (): void => {
    const callback = options.onRegistryChanged;
    if (callback === undefined) return;
    try {
      callback();
    } catch {
      // Isolate callback errors so a throwing listener never corrupts or rolls back the committed snapshot.
    }
  };

  const buildSnapshotFrom = (
    sourceEntries: ReadonlyMap<string, RegisteredToolEntry>,
    snapshotRevision: number,
  ): ExtensionToolSnapshot => {
    const list: ExecutableTool[] = [];
    const byName = new Map<string, ExecutableTool>();
    const promptMetadata: ExtensionToolPromptMetadata[] = [];

    for (const [name, entry] of sourceEntries) {
      list.push(entry.tool);
      byName.set(name, entry.tool);
      if (entry.promptMetadata !== undefined) {
        promptMetadata.push(
          entry.source === "core"
            ? entry.promptMetadata
            : { ...entry.promptMetadata, registeredByExtension: true },
        );
      }
    }

    const frozenList = Object.freeze(list);
    return Object.freeze({
      registry: Object.freeze({
        get: (name: string) => byName.get(name),
        list: () => frozenList,
      }),
      promptMetadata: Object.freeze(promptMetadata),
      revision: snapshotRevision,
    });
  };

  let currentSnapshot = buildSnapshotFrom(entries, revision);

  const commitEntries = (nextEntries: Map<string, RegisteredToolEntry>): void => {
    const nextRevision = revision + 1;
    const nextSnapshot = buildSnapshotFrom(nextEntries, nextRevision);
    entries = nextEntries;
    revision = nextRevision;
    currentSnapshot = nextSnapshot;
  };

  const pushNotOwnedWarning = (
    targetDiagnostics: ExtensionToolDiagnostic[],
    extensionId: string,
    toolName: string,
  ): void => {
    targetDiagnostics.push({
      level: "warning",
      extensionId,
      toolName,
      message: `Cannot unregister tool "${toolName}": not owned by extension "${extensionId}"`,
    });
  };

  const pushDroppedWrappersWarning = (
    targetDiagnostics: ExtensionToolDiagnostic[],
    extensionId: string,
    toolName: string,
    wrappedBy: readonly string[],
    reason: string,
  ): void => {
    const externalWrappers = wrappedBy.filter((wrapperId) => wrapperId !== extensionId);
    if (externalWrappers.length === 0) return;
    targetDiagnostics.push({
      level: "warning",
      extensionId,
      toolName,
      message: `Tool "${toolName}" ${reason}; dropped wrappers from: ${externalWrappers.join(", ")}`,
    });
  };

  const removeOwnedEntry = (
    targetEntries: Map<string, RegisteredToolEntry>,
    toolName: string,
    existing: RegisteredToolEntry,
  ): void => {
    if (existing.previousCoreEntry !== undefined) {
      targetEntries.set(toolName, existing.previousCoreEntry);
    } else {
      targetEntries.delete(toolName);
    }
  };

  const writeToolEntryForOwner = (
    owner: ExtensionToolOwner,
    runtime: AdapterRuntime,
    targetEntries: Map<string, RegisteredToolEntry>,
    definition: ExtensionToolDefinition<TObject>,
    existing: RegisteredToolEntry | undefined,
  ): void => {
    const adapted = adaptExtensionTool(definition, runtime);
    const promptMetadata = buildPromptMetadata(
      definition.name,
      definition.promptSnippet ?? definition.description,
      definition.promptGuidelines,
    );
    const previousCoreEntry = existing?.source === "core" ? existing : existing?.previousCoreEntry;
    const inheritedMutationFloor =
      existing?.inheritedMutationFloor ??
      (existing !== undefined &&
      (existing.source === "core" || (existing.source === "builtin" && existing.replaceable))
        ? existing.tool.mutation
        : BUILT_IN_MUTATION_FLOOR[definition.name]);

    const renderers = renderersOfRegistration(owner.extensionId, definition);
    targetEntries.set(definition.name, {
      tool: adapted,
      source: owner.kind,
      ownerId: owner.extensionId,
      replaceable: owner.kind === "builtin" ? Boolean(owner.replaceable) : false,
      ...(previousCoreEntry !== undefined ? { previousCoreEntry } : {}),
      ...(inheritedMutationFloor !== undefined ? { inheritedMutationFloor } : {}),
      wrappedBy: [],
      promptMetadata,
      ...(renderers !== undefined ? { renderers } : {}),
    });
  };

  return {
    beginExtensionLoad(owner: ExtensionToolOwner): ExtensionToolLoadTransaction {
      ensureNotInvalidated(owner.extensionId);
      let phase: "loading" | "committed" | "rolled_back" = "loading";

      const runtime: AdapterRuntime = {
        extensionId: owner.extensionId,
        getToolContext: options.getToolContext,
        redact,
      };

      const stagedNames = new Set<string>();
      const stagedOps: Array<
        | { readonly kind: "register"; readonly definition: ExtensionToolDefinition<TObject> }
        | {
            readonly kind: "wrap";
            readonly name: string;
            readonly wrapper: (base: WrappedToolBase) => ExtensionToolWrapper;
          }
      > = [];

      const assertUsable = (action: string): void => {
        ensureNotInvalidated(owner.extensionId);
        if (phase === "rolled_back") {
          throw new Error(`Extension "${owner.extensionId}" failed to load and cannot ${action}`);
        }
      };

      const emitNotOwned = (toolName: string): void => {
        const pending: ExtensionToolDiagnostic[] = [];
        pushNotOwnedWarning(pending, owner.extensionId, toolName);
        for (const diagnostic of pending) emitDiagnostic(diagnostic);
      };

      const emitDroppedWrappers = (
        toolName: string,
        wrappedBy: readonly string[],
        reason: string,
        targetDiagnostics: ExtensionToolDiagnostic[],
      ): void => {
        pushDroppedWrappersWarning(
          targetDiagnostics,
          owner.extensionId,
          toolName,
          wrappedBy,
          reason,
        );
      };

      const pushDuplicateWarning = (
        targetDiagnostics: ExtensionToolDiagnostic[],
        toolName: string,
      ): void => {
        targetDiagnostics.push({
          level: "warning",
          extensionId: owner.extensionId,
          toolName,
          message: `Tool "${toolName}" is already registered; skipping duplicate from "${owner.extensionId}"`,
        });
      };

      const writeToolEntry = (
        targetEntries: Map<string, RegisteredToolEntry>,
        definition: ExtensionToolDefinition<TObject>,
        existing: RegisteredToolEntry | undefined,
      ): void => {
        writeToolEntryForOwner(owner, runtime, targetEntries, definition, existing);
      };

      const applyLoadRegistration = (
        commitCtx: CommitContext,
        definition: ExtensionToolDefinition<TObject>,
      ): boolean => {
        if (commitCtx.skippedRegistrations.has(definition.name)) {
          pushDuplicateWarning(commitCtx.diagnostics, definition.name);
          return false;
        }
        const existing = commitCtx.entries.get(definition.name);
        checkMutationFloor(definition.name, existing?.tool.mutation, definition.mutation);
        if (existing !== undefined) {
          emitDroppedWrappers(
            definition.name,
            existing.wrappedBy,
            "was overridden during load",
            commitCtx.diagnostics,
          );
        }

        writeToolEntry(commitCtx.entries, definition, existing);
        return true;
      };

      const applyDynamicRegistration = (
        targetEntries: Map<string, RegisteredToolEntry>,
        definition: ExtensionToolDefinition<TObject>,
        pendingDiagnostics: ExtensionToolDiagnostic[],
      ): boolean => {
        const existing = targetEntries.get(definition.name);
        if (existing !== undefined) {
          if (existing.ownerId !== owner.extensionId) {
            pushDuplicateWarning(pendingDiagnostics, definition.name);
            return false;
          }
          // Per ADR 0011 §3.3, an owner may update its own dynamic tool's mutation (e.g. MCP
          // list_changed), unless it is overriding a built-in core or replaceable Built-in
          // Extension tool whose mutation cannot be downgraded.
          if (existing.inheritedMutationFloor !== undefined) {
            checkMutationNonDowngrade(
              definition.name,
              existing.inheritedMutationFloor,
              definition.mutation,
            );
          }
          emitDroppedWrappers(
            definition.name,
            existing.wrappedBy,
            "was re-registered dynamically",
            pendingDiagnostics,
          );
        } else {
          checkMutationFloor(definition.name, undefined, definition.mutation);
        }

        writeToolEntry(targetEntries, definition, existing);
        return true;
      };

      const applyWrap = (
        commitCtx: CommitContext,
        name: string,
        wrapperFactory: (base: WrappedToolBase) => ExtensionToolWrapper,
      ): boolean => {
        if (commitCtx.skippedRegistrations.has(name)) {
          commitCtx.diagnostics.push({
            level: "warning",
            extensionId: owner.extensionId,
            toolName: name,
            message: `Skipping wrapTool("${name}") because "${owner.extensionId}"'s registration of "${name}" was skipped due to conflict`,
          });
          return false;
        }
        const existing = commitCtx.entries.get(name);
        if (existing === undefined) {
          if (BUILT_IN_TOOL_NAME_SET.has(name)) {
            return false;
          }
          commitCtx.diagnostics.push({
            level: "error",
            extensionId: owner.extensionId,
            toolName: name,
            message: `Cannot wrap non-existent tool "${name}"`,
          });
          return false;
        }
        const baseHandle = createWrappedToolBase(existing.tool);
        const rawWrapper = wrapperFactory(baseHandle);
        const validatedWrapper = validateToolWrapper(name, rawWrapper);
        const wrappedTool = adaptWrappedTool(existing.tool, validatedWrapper, runtime);

        let nextPromptMetadata = existing.promptMetadata;
        if (
          validatedWrapper.promptSnippet !== undefined ||
          validatedWrapper.promptGuidelines !== undefined
        ) {
          nextPromptMetadata = buildPromptMetadata(
            name,
            validatedWrapper.promptSnippet ??
              existing.promptMetadata?.promptSnippet ??
              // A guidelines-only wrapper keeps the Built-in PowerShell tool's bare list entry.
              (name === "powershell" && validatedWrapper.description === undefined
                ? ""
                : wrappedTool.description),
            validatedWrapper.promptGuidelines ?? existing.promptMetadata?.promptGuidelines,
          );
        }

        const nextWrappedBy = existing.wrappedBy.includes(owner.extensionId)
          ? existing.wrappedBy
          : [...existing.wrappedBy, owner.extensionId];

        const nextRenderers = renderersOfRegistration(
          owner.extensionId,
          validatedWrapper,
          existing.renderers,
        );
        commitCtx.entries.set(name, {
          ...existing,
          tool: wrappedTool,
          wrappedBy: nextWrappedBy,
          promptMetadata: nextPromptMetadata,
          ...(nextRenderers !== undefined ? { renderers: nextRenderers } : {}),
        });
        return true;
      };

      const rollback = (): void => {
        if (phase !== "loading") return;
        stagedNames.clear();
        stagedOps.length = 0;
        phase = "rolled_back";
      };

      const api: ExtensionToolAPI = {
        registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>): void {
          assertUsable("register tools");
          const validated = validateToolDefinition(definition);

          if (phase === "loading") {
            if (stagedNames.has(validated.name)) {
              throw new Error(
                `Duplicate tool name "${validated.name}" registered by extension "${owner.extensionId}"`,
              );
            }
            const existing = entries.get(validated.name);
            if (existing === undefined) {
              checkMutationFloor(validated.name, undefined, validated.mutation);
            } else if (canOverrideDuringLoad(owner, existing)) {
              checkMutationNonDowngrade(validated.name, existing.tool.mutation, validated.mutation);
            }
            stagedNames.add(validated.name);
            stagedOps.push({ kind: "register", definition: validated });
            return;
          }

          // Post-load dynamic registerTool (restricted to new names or tools owned by this extension)
          const pendingDiagnostics: ExtensionToolDiagnostic[] = [];
          const nextEntries = new Map(entries);
          const changed = applyDynamicRegistration(nextEntries, validated, pendingDiagnostics);
          for (const diagnostic of pendingDiagnostics) emitDiagnostic(diagnostic);
          if (changed) {
            commitEntries(nextEntries);
            notifyRegistryChanged();
          }
        },

        wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper): void {
          assertUsable("wrap tools");
          if (phase !== "loading") {
            throw new Error(
              `Extension "${owner.extensionId}" cannot call wrapTool("${name}") after load has completed`,
            );
          }
          if (typeof name !== "string" || name.length === 0) {
            throw new Error("wrapTool requires a non-empty tool name");
          }
          if (typeof wrapper !== "function") {
            throw new Error(`wrapTool("${name}") requires a wrapper function`);
          }

          stagedOps.push({ kind: "wrap", name, wrapper });
        },

        unregisterTool(name: string): void {
          assertUsable("unregister tools");
          if (typeof name !== "string" || name.length === 0) {
            return;
          }

          if (phase === "loading") {
            if (!stagedNames.has(name)) {
              emitNotOwned(name);
              return;
            }
            stagedNames.delete(name);
            // Remove both the staged registration and any staged wraps targeting this tool.
            for (let index = stagedOps.length - 1; index >= 0; index -= 1) {
              const stagedOp = stagedOps[index];
              if (
                (stagedOp?.kind === "register" && stagedOp.definition.name === name) ||
                (stagedOp?.kind === "wrap" && stagedOp.name === name)
              ) {
                stagedOps.splice(index, 1);
              }
            }
            return;
          }

          const existing = entries.get(name);
          if (existing === undefined || existing.ownerId !== owner.extensionId) {
            emitNotOwned(name);
            return;
          }

          const pendingDiagnostics: ExtensionToolDiagnostic[] = [];
          emitDroppedWrappers(name, existing.wrappedBy, "was unregistered", pendingDiagnostics);
          for (const diagnostic of pendingDiagnostics) emitDiagnostic(diagnostic);

          const nextEntries = new Map(entries);
          removeOwnedEntry(nextEntries, name, existing);
          commitEntries(nextEntries);
          notifyRegistryChanged();
        },
      };

      return {
        api,
        commit(assertAfterWrappers): void {
          ensureNotInvalidated(owner.extensionId);
          if (phase !== "loading") return;

          const precomputedSkipped = new Set<string>();
          for (const stagedOp of stagedOps) {
            if (stagedOp.kind !== "register") continue;
            const existing = entries.get(stagedOp.definition.name);
            if (existing !== undefined && !canOverrideDuringLoad(owner, existing)) {
              precomputedSkipped.add(stagedOp.definition.name);
            }
          }

          const commitCtx: CommitContext = {
            entries: new Map(entries),
            diagnostics: [],
            skippedRegistrations: precomputedSkipped,
          };

          try {
            for (const stagedOp of stagedOps) {
              if (stagedOp.kind === "register") {
                applyLoadRegistration(commitCtx, stagedOp.definition);
              } else {
                applyWrap(commitCtx, stagedOp.name, stagedOp.wrapper);
              }
            }
            assertAfterWrappers?.();
          } catch (error) {
            rollback();
            throw error;
          }

          commitEntries(commitCtx.entries);

          for (const diagnostic of commitCtx.diagnostics) emitDiagnostic(diagnostic);

          phase = "committed";
        },
        rollback,
      };
    },

    applyBatchUpdate(update: ExtensionToolBatchUpdate): void {
      const { owner } = update;
      ensureNotInvalidated(owner.extensionId);

      const runtime: AdapterRuntime = {
        extensionId: owner.extensionId,
        getToolContext: options.getToolContext,
        redact,
      };

      const stagedEntries = new Map(entries);
      const pendingDiagnostics: ExtensionToolDiagnostic[] = [];
      let changed = false;

      for (const name of update.unregister ?? []) {
        if (typeof name !== "string" || name.length === 0) continue;
        const existing = stagedEntries.get(name);
        if (existing === undefined || existing.ownerId !== owner.extensionId) {
          pushNotOwnedWarning(pendingDiagnostics, owner.extensionId, name);
          continue;
        }
        pushDroppedWrappersWarning(
          pendingDiagnostics,
          owner.extensionId,
          name,
          existing.wrappedBy,
          "was unregistered",
        );
        removeOwnedEntry(stagedEntries, name, existing);
        changed = true;
      }

      const seenInBatch = new Set<string>();
      for (const definition of update.register ?? []) {
        const validated = validateToolDefinition(definition);
        if (seenInBatch.has(validated.name)) {
          throw new Error(
            `Duplicate tool name "${validated.name}" in batch update for extension "${owner.extensionId}"`,
          );
        }
        seenInBatch.add(validated.name);

        const existing = stagedEntries.get(validated.name);
        if (existing !== undefined && existing.ownerId !== owner.extensionId) {
          throw new Error(
            `Cannot overwrite tool "${validated.name}" owned by core or another extension from "${owner.extensionId}"`,
          );
        }
        checkMutationFloor(validated.name, existing?.inheritedMutationFloor, validated.mutation);
        if (existing !== undefined) {
          pushDroppedWrappersWarning(
            pendingDiagnostics,
            owner.extensionId,
            validated.name,
            existing.wrappedBy,
            "was re-registered dynamically",
          );
        }
        writeToolEntryForOwner(owner, runtime, stagedEntries, validated, existing);
        changed = true;
      }

      if (!changed) {
        for (const diagnostic of pendingDiagnostics) emitDiagnostic(diagnostic);
        return;
      }

      commitEntries(stagedEntries);
      for (const diagnostic of pendingDiagnostics) emitDiagnostic(diagnostic);
      notifyRegistryChanged();
    },

    isForeignTool(extensionId: string, toolName: string): boolean {
      const existing = entries.get(toolName);
      return existing !== undefined && existing.ownerId !== extensionId;
    },

    ensureCoreTool(tool: ExecutableTool): void {
      if (invalidated || entries.has(tool.name)) return;
      const nextEntries = new Map(entries);
      nextEntries.set(tool.name, {
        tool,
        source: "core",
        ownerId: undefined,
        replaceable: true,
        wrappedBy: [],
      });
      commitEntries(nextEntries);
      notifyRegistryChanged();
    },

    snapshot(): ExtensionToolSnapshot {
      return currentSnapshot;
    },

    renderersOf(toolName: string): ExtensionToolRenderers | undefined {
      return entries.get(toolName)?.renderers;
    },

    invalidate(): void {
      invalidated = true;
    },
  };
}
