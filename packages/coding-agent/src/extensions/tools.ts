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
import { boundToolOutput } from "@coding-agent/tools";
import type { TObject, TSchema } from "typebox";
import { Value } from "typebox/value";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolDefinition,
  ExtensionToolExecuteContext,
  ExtensionToolWrapper,
  WrappedToolBase,
} from "./public.ts";

const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_SUMMARY_MAX_CHARS = 200;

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
}

export interface ExtensionToolSnapshot {
  readonly registry: ToolRegistry;
  readonly promptMetadata: readonly ExtensionToolPromptMetadata[];
  readonly revision: number;
}

export type ExtensionToolAPI = Pick<ExtensionAPI, "registerTool" | "wrapTool" | "unregisterTool">;

export interface ExtensionToolLoadTransaction {
  readonly api: ExtensionToolAPI;
  commit(): void;
  rollback(): void;
}

export interface CreateExtensionToolManagerOptions {
  readonly baseTools: ToolRegistry;
  getExtensionContext(extensionId: string): ExtensionContext;
  redact?(text: string): string;
  onDiagnostic?(diagnostic: ExtensionToolDiagnostic): void;
  onRegistryChanged?(): void;
}

export interface ExtensionToolManager {
  beginExtensionLoad(owner: ExtensionToolOwner): ExtensionToolLoadTransaction;
  snapshot(): ExtensionToolSnapshot;
  invalidate(): void;
}

interface RegisteredToolEntry {
  readonly tool: ExecutableTool;
  readonly source: "core" | "builtin" | "user";
  readonly ownerId: string | undefined;
  readonly replaceable: boolean;
  readonly previousCoreEntry?: RegisteredToolEntry;
  readonly promptMetadata?: ExtensionToolPromptMetadata;
}

interface AdapterRuntime {
  readonly extensionId: string;
  getExtensionContext(extensionId: string): ExtensionContext;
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

function isValidTypeBoxObjectSchema(schema: unknown): schema is TObject {
  if (!isRecord(schema)) return false;
  if (schema.type !== "object") return false;
  if (schema.properties !== undefined && !isRecord(schema.properties)) return false;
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
  const { description, parameters, mutation, prepare, execute } = fields;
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

function sanitizeErrorMessage(error: unknown, redact: (text: string) => string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const message = firstLine.length > 0 ? firstLine : "internal error";
  return redact(message);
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

function normalizeOutcome(raw: unknown, redact: (text: string) => string): ToolOutcome {
  if (!isRecord(raw) || typeof raw.isError !== "boolean") {
    const message = redact("Extension tool execute returned an invalid outcome");
    return {
      isError: true,
      content: message,
      error: { code: "TOOL_INTERNAL_ERROR", message },
    };
  }

  const rawContent = typeof raw.content === "string" ? raw.content : "";

  if (raw.isError) {
    // Redact full error content before truncation so secrets straddling the cut boundary are redacted.
    const redactedRawContent = redact(rawContent);
    const rawError = raw.error;
    let code: ToolErrorCode = "TOOL_INTERNAL_ERROR";
    let message: string;
    if (isRecord(rawError) && isValidToolErrorCode(rawError.code)) {
      code = rawError.code;
      message =
        typeof rawError.message === "string" && rawError.message.trim().length > 0
          ? redact(rawError.message)
          : sanitizeErrorMessage(redactedRawContent, redact);
    } else {
      const candidate =
        isRecord(rawError) && typeof rawError.message === "string"
          ? rawError.message
          : redactedRawContent;
      message = sanitizeErrorMessage(candidate, redact);
    }
    const contentSource = redactedRawContent.length > 0 ? redactedRawContent : message;
    const bounded = boundToolOutput(contentSource);
    const truncated = Boolean(raw.truncated) || bounded.truncated;
    return {
      isError: true,
      content: bounded.content,
      error: { code, message },
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const bounded = boundToolOutput(rawContent);
  const truncated = Boolean(raw.truncated) || bounded.truncated;
  return {
    isError: false,
    content: bounded.content,
    ...(truncated ? { truncated: true } : {}),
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
    const extCtx = runtime.getExtensionContext(runtime.extensionId);
    const mergedCtx = createMergedExecuteContext(extCtx, ctx);
    const raw = await executeFn(prepared, mergedCtx);
    return normalizeOutcome(raw, runtime.redact);
  } catch (error) {
    const message = sanitizeErrorMessage(error, runtime.redact);
    return {
      isError: true,
      content: message,
      error: { code: "TOOL_INTERNAL_ERROR", message },
    };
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
  const redact = options.redact ?? ((text: string) => text);
  const emitDiagnostic = (diagnostic: ExtensionToolDiagnostic): void => {
    options.onDiagnostic?.(diagnostic);
  };

  const entries = new Map<string, RegisteredToolEntry>();

  for (const tool of options.baseTools.list()) {
    entries.set(tool.name, {
      tool,
      source: "core",
      ownerId: undefined,
      replaceable: true,
    });
  }

  let revision = 0;
  let invalidated = false;

  const ensureNotInvalidated = (extensionId: string): void => {
    if (invalidated) {
      throw new Error(`Extension API handle for "${extensionId}" is stale after Extension Reload`);
    }
  };

  const buildSnapshot = (): ExtensionToolSnapshot => {
    const list: ExecutableTool[] = [];
    const byName = new Map<string, ExecutableTool>();
    const promptMetadata: ExtensionToolPromptMetadata[] = [];

    for (const [name, entry] of entries) {
      list.push(entry.tool);
      byName.set(name, entry.tool);
      if (entry.promptMetadata !== undefined) {
        promptMetadata.push(entry.promptMetadata);
      }
    }

    const frozenList = Object.freeze(list);
    return {
      registry: {
        get: (name) => byName.get(name),
        list: () => frozenList,
      },
      promptMetadata: Object.freeze(promptMetadata),
      revision,
    };
  };

  return {
    beginExtensionLoad(owner: ExtensionToolOwner): ExtensionToolLoadTransaction {
      ensureNotInvalidated(owner.extensionId);
      let phase: "loading" | "committed" | "rolled_back" = "loading";

      const runtime: AdapterRuntime = {
        extensionId: owner.extensionId,
        getExtensionContext: options.getExtensionContext,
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

      const applyRegistration = (
        targetEntries: Map<string, RegisteredToolEntry>,
        definition: ExtensionToolDefinition<TObject>,
        pendingDiagnostics: ExtensionToolDiagnostic[],
        isDynamic: boolean,
      ): boolean => {
        const existing = targetEntries.get(definition.name);
        if (existing !== undefined) {
          const allowed = isDynamic
            ? existing.ownerId === owner.extensionId
            : canOverrideDuringLoad(owner, existing);
          if (!allowed) {
            pendingDiagnostics.push({
              level: "warning",
              extensionId: owner.extensionId,
              toolName: definition.name,
              message: `Tool "${definition.name}" is already registered; skipping duplicate from "${owner.extensionId}"`,
            });
            return false;
          }
          checkMutationNonDowngrade(definition.name, existing.tool.mutation, definition.mutation);
        }

        const adapted = adaptExtensionTool(definition, runtime);
        const promptMetadata: ExtensionToolPromptMetadata = {
          name: definition.name,
          promptSnippet: definition.promptSnippet ?? definition.description,
          ...(definition.promptGuidelines !== undefined
            ? { promptGuidelines: [...definition.promptGuidelines] }
            : {}),
        };

        const previousCoreEntry =
          existing?.source === "core" ? existing : existing?.previousCoreEntry;

        targetEntries.set(definition.name, {
          tool: adapted,
          source: owner.kind,
          ownerId: owner.extensionId,
          replaceable: owner.kind === "builtin" ? Boolean(owner.replaceable) : false,
          ...(previousCoreEntry !== undefined ? { previousCoreEntry } : {}),
          promptMetadata,
        });
        return true;
      };

      const applyWrap = (
        targetEntries: Map<string, RegisteredToolEntry>,
        name: string,
        wrapperFactory: (base: WrappedToolBase) => ExtensionToolWrapper,
        pendingDiagnostics: ExtensionToolDiagnostic[],
      ): boolean => {
        const existing = targetEntries.get(name);
        if (existing === undefined) {
          pendingDiagnostics.push({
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
          nextPromptMetadata = {
            name,
            promptSnippet:
              validatedWrapper.promptSnippet ??
              existing.promptMetadata?.promptSnippet ??
              wrappedTool.description,
            ...(validatedWrapper.promptGuidelines !== undefined
              ? { promptGuidelines: [...validatedWrapper.promptGuidelines] }
              : existing.promptMetadata?.promptGuidelines !== undefined
                ? { promptGuidelines: existing.promptMetadata.promptGuidelines }
                : {}),
          };
        }

        targetEntries.set(name, {
          ...existing,
          tool: wrappedTool,
          promptMetadata: nextPromptMetadata,
        });
        return true;
      };

      const api: ExtensionToolAPI = {
        registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>): void {
          ensureNotInvalidated(owner.extensionId);
          if (phase === "rolled_back") {
            throw new Error(
              `Extension "${owner.extensionId}" failed to load and cannot register tools`,
            );
          }

          const validated = validateToolDefinition(definition);

          if (phase === "loading") {
            if (stagedNames.has(validated.name)) {
              throw new Error(
                `Duplicate tool name "${validated.name}" registered by extension "${owner.extensionId}"`,
              );
            }
            const existing = entries.get(validated.name);
            if (existing !== undefined && canOverrideDuringLoad(owner, existing)) {
              checkMutationNonDowngrade(validated.name, existing.tool.mutation, validated.mutation);
            }
            stagedNames.add(validated.name);
            stagedOps.push({ kind: "register", definition: validated });
            return;
          }

          // Post-load dynamic registerTool (restricted to new names or tools owned by this extension)
          const pendingDiagnostics: ExtensionToolDiagnostic[] = [];
          const changed = applyRegistration(entries, validated, pendingDiagnostics, true);
          for (const d of pendingDiagnostics) emitDiagnostic(d);
          if (changed) {
            revision += 1;
            options.onRegistryChanged?.();
          }
        },

        wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper): void {
          ensureNotInvalidated(owner.extensionId);
          if (phase === "rolled_back") {
            throw new Error(
              `Extension "${owner.extensionId}" failed to load and cannot wrap tools`,
            );
          }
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
          ensureNotInvalidated(owner.extensionId);
          if (phase === "rolled_back") {
            throw new Error(
              `Extension "${owner.extensionId}" failed to load and cannot unregister tools`,
            );
          }
          if (typeof name !== "string" || name.length === 0) {
            return;
          }

          if (phase === "loading") {
            if (!stagedNames.has(name)) {
              emitDiagnostic({
                level: "warning",
                extensionId: owner.extensionId,
                toolName: name,
                message: `Cannot unregister tool "${name}": not owned by extension "${owner.extensionId}"`,
              });
              return;
            }
            stagedNames.delete(name);
            for (let i = stagedOps.length - 1; i >= 0; i -= 1) {
              const op = stagedOps[i];
              if (op?.kind === "register" && op.definition.name === name) {
                stagedOps.splice(i, 1);
                break;
              }
            }
            return;
          }

          const existing = entries.get(name);
          if (existing === undefined || existing.ownerId !== owner.extensionId) {
            emitDiagnostic({
              level: "warning",
              extensionId: owner.extensionId,
              toolName: name,
              message: `Cannot unregister tool "${name}": not owned by extension "${owner.extensionId}"`,
            });
            return;
          }

          if (existing.previousCoreEntry !== undefined) {
            entries.set(name, existing.previousCoreEntry);
          } else {
            entries.delete(name);
          }
          revision += 1;
          options.onRegistryChanged?.();
        },
      };

      return {
        api,
        commit(): void {
          ensureNotInvalidated(owner.extensionId);
          if (phase !== "loading") return;

          const nextEntries = new Map(entries);
          const pendingDiagnostics: ExtensionToolDiagnostic[] = [];

          for (const op of stagedOps) {
            if (op.kind === "register") {
              applyRegistration(nextEntries, op.definition, pendingDiagnostics, false);
            } else {
              applyWrap(nextEntries, op.name, op.wrapper, pendingDiagnostics);
            }
          }

          entries.clear();
          for (const [k, v] of nextEntries) entries.set(k, v);

          for (const d of pendingDiagnostics) emitDiagnostic(d);

          phase = "committed";
          revision += 1;
        },
        rollback(): void {
          if (phase !== "loading") return;
          stagedNames.clear();
          stagedOps.length = 0;
          phase = "rolled_back";
        },
      };
    },

    snapshot(): ExtensionToolSnapshot {
      return buildSnapshot();
    },

    invalidate(): void {
      invalidated = true;
    },
  };
}
