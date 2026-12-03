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

const SHORTCUT_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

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

export function createStagingTransaction(extensionId: string): ExtensionTransaction {
  let stale = false;
  const hooks: ExtensionHookRegistration[] = [];
  const tools: ExtensionToolDefinition[] = [];
  const registeredToolNames = new Set<string>();
  const toolWrappers: ExtensionToolWrapperRegistration[] = [];
  const unregisteredTools: string[] = [];
  const systemPromptSections: ExtensionSystemPromptSection[] = [];
  const registeredSectionIds = new Set<string>();
  const shortcuts: ExtensionShortcutRegistration[] = [];
  const registeredShortcutNames = new Set<string>();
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
      if (registeredToolNames.has(definition.name)) {
        throw new Error(
          `Extension "${extensionId}" registered duplicate tool name "${definition.name}"`,
        );
      }
      registeredToolNames.add(definition.name);
      tools.push(definition as unknown as ExtensionToolDefinition);
    },
    wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper) {
      assertActive();
      toolWrappers.push({ name, wrapper });
    },
    unregisterTool(name: string) {
      assertActive();
      registeredToolNames.delete(name);
      unregisteredTools.push(name);
    },
    registerSystemPromptSection(section: ExtensionSystemPromptSection) {
      assertActive();
      if (registeredSectionIds.has(section.id)) {
        throw new Error(
          `Extension "${extensionId}" registered duplicate system prompt section "${section.id}"`,
        );
      }
      registeredSectionIds.add(section.id);
      systemPromptSections.push(section);
    },
    registerShortcut(name: string, options: ExtensionShortcutOptions) {
      assertActive();
      if (!SHORTCUT_NAME_PATTERN.test(name)) {
        throw new Error(
          `Extension "${extensionId}" registered invalid shortcut name "${name}": must match ${SHORTCUT_NAME_PATTERN.source}`,
        );
      }
      if (registeredShortcutNames.has(name)) {
        throw new Error(`Extension "${extensionId}" registered duplicate shortcut name "${name}"`);
      }
      registeredShortcutNames.add(name);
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
      registeredToolNames.clear();
      toolWrappers.length = 0;
      unregisteredTools.length = 0;
      systemPromptSections.length = 0;
      registeredSectionIds.clear();
      shortcuts.length = 0;
      registeredShortcutNames.clear();
      entries.length = 0;
    },
    invalidate(): void {
      stale = true;
    },
  };
}
