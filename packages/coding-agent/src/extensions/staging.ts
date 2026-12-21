import type { TObject } from "typebox";
import { beginExtensionProviderTransaction } from "./providers.ts";
import type {
  ExtensionAPI,
  ExtensionCommandOptions,
  ExtensionSettingsSnapshot,
  ExtensionShortcutOptions,
  ExtensionSystemPromptSection,
  ExtensionToolDefinition,
  ExtensionToolWrapper,
  JsonValue,
  WrappedToolBase,
} from "./public.ts";
import { extensionSettingsSnapshot } from "./settings.ts";

export const EXTENSION_COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type ExtensionHookEventName =
  | "session_start"
  | "session_shutdown"
  | "input"
  | "tool_call"
  | "run_event"
  | "cache_warming_decision"
  | "resources_discover";

export interface ExtensionHookRegistration {
  readonly event: ExtensionHookEventName;
  readonly handler: (...args: never[]) => unknown;
}

export interface ExtensionToolWrapperRegistration {
  readonly name: string;
  readonly wrapper: (base: WrappedToolBase) => ExtensionToolWrapper;
}

export interface ExtensionShortcutRegistration {
  readonly name: string;
  readonly options: ExtensionShortcutOptions;
}

export interface ExtensionCommandRegistration {
  readonly name: string;
  readonly options: ExtensionCommandOptions;
}

export interface ExtensionEntryRegistration {
  readonly customType: string;
  readonly data: JsonValue;
}

export interface ExtensionRegistrations {
  readonly hooks: readonly ExtensionHookRegistration[];
  readonly tools: readonly ExtensionToolDefinition[];
  readonly toolWrappers: readonly ExtensionToolWrapperRegistration[];
  readonly unregisteredTools: readonly string[];
  readonly systemPromptSections: readonly ExtensionSystemPromptSection[];
  readonly shortcuts: readonly ExtensionShortcutRegistration[];
  readonly commands: readonly ExtensionCommandRegistration[];
  readonly entries: readonly ExtensionEntryRegistration[];
}

export interface ExtensionTransaction {
  readonly api: ExtensionAPI;
  commit(): ExtensionRegistrations;
  rollback(): void;
  invalidate(): void;
}

export function validateExtensionCommand(
  extensionId: string,
  name: unknown,
  options: unknown,
): ExtensionCommandRegistration {
  if (typeof name !== "string" || !EXTENSION_COMMAND_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid extension command name ${JSON.stringify(name)} for extension "${extensionId}": must match ${EXTENSION_COMMAND_NAME_PATTERN.source}`,
    );
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error(`Extension "${extensionId}" command "${name}" options must be an object`);
  }
  const record = options as Record<string, unknown>;
  if (typeof record.description !== "string" || record.description.trim().length === 0) {
    throw new Error(
      `Extension "${extensionId}" command "${name}" description must be a non-empty string`,
    );
  }
  if (record.argumentHint !== undefined && typeof record.argumentHint !== "string") {
    throw new Error(
      `Extension "${extensionId}" command "${name}" argumentHint must be a string when provided`,
    );
  }
  if (
    record.getArgumentCompletions !== undefined &&
    typeof record.getArgumentCompletions !== "function"
  ) {
    throw new Error(
      `Extension "${extensionId}" command "${name}" getArgumentCompletions must be a function when provided`,
    );
  }
  if (typeof record.handler !== "function") {
    throw new Error(
      `Extension "${extensionId}" command "${name}" must define a handler(args, ctx) function`,
    );
  }
  return {
    name,
    options: {
      description: record.description,
      ...(record.argumentHint !== undefined ? { argumentHint: record.argumentHint } : {}),
      ...(record.getArgumentCompletions !== undefined
        ? {
            getArgumentCompletions:
              record.getArgumentCompletions as ExtensionCommandOptions["getArgumentCompletions"],
          }
        : {}),
      handler: record.handler as ExtensionCommandOptions["handler"],
    },
  };
}

export function assertCommandRegistrationAllowed(extensionId: string, committed: boolean): void {
  if (committed) {
    throw new Error(`Extension "${extensionId}" cannot call registerCommand after setup()`);
  }
}

export function addUniqueExtensionCommand(
  target: Map<string, ExtensionCommandOptions>,
  extensionId: string,
  name: unknown,
  options: unknown,
): ExtensionCommandRegistration {
  const validated = validateExtensionCommand(extensionId, name, options);
  if (target.has(validated.name)) {
    throw new Error(
      `Duplicate command name "${validated.name}" registered by extension "${extensionId}"`,
    );
  }
  target.set(validated.name, validated.options);
  return validated;
}

export interface CreateStagingTransactionOptions {
  /**
   * When false, assumes an outer adapter (such as `ExtensionRunner`) has already validated
   * `registerCommand` calls and only records them for the committed snapshot. Defaults to true.
   */
  readonly validateCommands?: boolean;
  /**
   * Reads the Effective Settings behind `api.getSettings()` (ADR 0016 §5.2). Left out,
   * `api.getSettings()` throws, so a composition that forgets the port fails at once.
   */
  readonly getSettings?: () => ExtensionSettingsSnapshot;
}

/**
 * Stages ExtensionAPI registrations for a single Extension's setup transaction so they can be
 * committed atomically on success or discarded with stale-handle invalidation on failure/timeout.
 * Domain-specific registration validation for tools, sections, and shortcuts belongs to their
 * adapters; command validation defaults to enabled here so standalone `loadExtensions()` enforces
 * ADR 0014 §3.1, and composite transactions can disable it (`validateCommands: false`) so
 * `ExtensionRunner` validates once.
 */
export function createStagingTransaction(
  extensionId: string,
  options?: CreateStagingTransactionOptions,
): ExtensionTransaction {
  const validateCommands = options?.validateCommands ?? true;
  const readSettings = options?.getSettings;
  const providers = beginExtensionProviderTransaction(extensionId, undefined, () => undefined);
  let stale = false;
  let committed = false;
  const hooks: ExtensionHookRegistration[] = [];
  const tools: ExtensionToolDefinition[] = [];
  const toolWrappers: ExtensionToolWrapperRegistration[] = [];
  const unregisteredTools: string[] = [];
  const systemPromptSections: ExtensionSystemPromptSection[] = [];
  const shortcuts: ExtensionShortcutRegistration[] = [];
  const commands: ExtensionCommandRegistration[] = [];
  const stagedCommands = new Map<string, ExtensionCommandOptions>();
  const entries: ExtensionEntryRegistration[] = [];

  function assertActive(): void {
    if (stale) {
      throw new Error(`Extension "${extensionId}" API handle is stale`);
    }
  }

  const api: ExtensionAPI = {
    ...providers.api,
    on(event: ExtensionHookEventName, handler: (...args: never[]) => unknown) {
      assertActive();
      hooks.push({ event, handler });
    },
    registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>) {
      assertActive();
      tools.push(definition as unknown as ExtensionToolDefinition);
    },
    wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper) {
      assertActive();
      toolWrappers.push({ name, wrapper });
    },
    unregisterTool(name: string) {
      assertActive();
      unregisteredTools.push(name);
    },
    registerSystemPromptSection(section: ExtensionSystemPromptSection) {
      assertActive();
      systemPromptSections.push(section);
    },
    registerShortcut(name: string, options: ExtensionShortcutOptions) {
      assertActive();
      shortcuts.push({ name, options });
    },
    registerCommand(name: string, options: ExtensionCommandOptions) {
      assertActive();
      if (validateCommands) {
        assertCommandRegistrationAllowed(extensionId, committed);
        const validated = addUniqueExtensionCommand(stagedCommands, extensionId, name, options);
        commands.push(validated);
      } else {
        commands.push({ name, options });
      }
    },
    appendEntry(customType: string, data: JsonValue) {
      assertActive();
      entries.push({ customType, data });
    },
    getSettings() {
      assertActive();
      if (readSettings === undefined) {
        throw new Error(`Extension "${extensionId}" cannot read the Settings here`);
      }
      return extensionSettingsSnapshot(readSettings());
    },
  };

  return {
    api,
    commit(): ExtensionRegistrations {
      providers.assertCommittable();
      providers.commit();
      committed = true;
      return {
        hooks: [...hooks],
        tools: [...tools],
        toolWrappers: [...toolWrappers],
        unregisteredTools: [...unregisteredTools],
        systemPromptSections: [...systemPromptSections],
        shortcuts: [...shortcuts],
        commands: [...commands],
        entries: [...entries],
      };
    },
    rollback(): void {
      providers.invalidate();
      stale = true;
      hooks.length = 0;
      tools.length = 0;
      toolWrappers.length = 0;
      unregisteredTools.length = 0;
      systemPromptSections.length = 0;
      shortcuts.length = 0;
      commands.length = 0;
      stagedCommands.clear();
      entries.length = 0;
    },
    invalidate(): void {
      providers.invalidate();
      stale = true;
    },
  };
}
