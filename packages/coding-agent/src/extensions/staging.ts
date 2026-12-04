import type { TObject } from "typebox";
import type {
  ExtensionAPI,
  ExtensionShortcutOptions,
  ExtensionSystemPromptSection,
  ExtensionToolDefinition,
  ExtensionToolWrapper,
  JsonValue,
  WrappedToolBase,
} from "./public.ts";

export type ExtensionHookEventName =
  | "session_start"
  | "session_shutdown"
  | "input"
  | "tool_call"
  | "run_event";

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
  readonly entries: readonly ExtensionEntryRegistration[];
}

export interface ExtensionTransaction {
  readonly api: ExtensionAPI;
  commit(): ExtensionRegistrations;
  rollback(): void;
  invalidate(): void;
}

/**
 * Stages ExtensionAPI registrations for a single Extension's setup transaction so they can be
 * committed atomically on success or discarded with stale-handle invalidation on failure/timeout.
 * Domain-specific registration validation (tool names, section ids, shortcut patterns) belongs to
 * the tool/hook/UI adapters (CDA-233, CDA-237–CDA-240).
 */
export function createStagingTransaction(extensionId: string): ExtensionTransaction {
  let stale = false;
  const hooks: ExtensionHookRegistration[] = [];
  const tools: ExtensionToolDefinition[] = [];
  const toolWrappers: ExtensionToolWrapperRegistration[] = [];
  const unregisteredTools: string[] = [];
  const systemPromptSections: ExtensionSystemPromptSection[] = [];
  const shortcuts: ExtensionShortcutRegistration[] = [];
  const entries: ExtensionEntryRegistration[] = [];

  function assertActive(): void {
    if (stale) {
      throw new Error(`Extension "${extensionId}" API handle is stale`);
    }
  }

  const api: ExtensionAPI = {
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
    appendEntry(customType: string, data: JsonValue) {
      assertActive();
      entries.push({ customType, data });
    },
  };

  return {
    api,
    commit(): ExtensionRegistrations {
      return {
        hooks: [...hooks],
        tools: [...tools],
        toolWrappers: [...toolWrappers],
        unregisteredTools: [...unregisteredTools],
        systemPromptSections: [...systemPromptSections],
        shortcuts: [...shortcuts],
        entries: [...entries],
      };
    },
    rollback(): void {
      stale = true;
      hooks.length = 0;
      tools.length = 0;
      toolWrappers.length = 0;
      unregisteredTools.length = 0;
      systemPromptSections.length = 0;
      shortcuts.length = 0;
      entries.length = 0;
    },
    invalidate(): void {
      stale = true;
    },
  };
}
