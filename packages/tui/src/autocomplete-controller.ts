import {
  type AutocompleteRow,
  type AutocompleteView,
  autocompleteRows,
  autocompleteView,
  enterCompletion,
  parseSlashPrompt,
  sameSlashCommands,
  tabCompletionText,
} from "./autocomplete.ts";
import type { Editor } from "./editor.ts";
import { type KeyPress, routeAutocompleteKey } from "./input.ts";
import type { TuiArgumentCompletionItem, TuiSlashCommand } from "./types.ts";

// Structured cache key for an in-flight or resolved Extension Command argument completion query,
// avoiding delimiter-joined string keys.
interface ArgumentQuery {
  readonly version: number;
  readonly commandName: string;
  readonly argumentPrefix: string;
}

function sameArgumentQuery(a: ArgumentQuery | undefined, b: ArgumentQuery): boolean {
  return (
    a !== undefined &&
    a.version === b.version &&
    a.commandName === b.commandName &&
    a.argumentPrefix === b.argumentPrefix
  );
}

export type ArgumentCompletionRequester = (
  command: string,
  argumentPrefix: string,
  signal: AbortSignal,
) => Promise<readonly TuiArgumentCompletionItem[] | null>;

export interface AutocompleteHost {
  readonly isPromptActive: () => boolean;
  readonly isUnmounted: () => boolean;
  readonly prompt: () => Editor;
  readonly visibleRows: () => number;
  readonly onKeyConsumed: () => void;
  readonly onReplacePrompt: (text: string) => void;
  readonly onSubmit: () => void;
  readonly onDraw: () => void;
  readonly onRequestArgumentCompletions?: ArgumentCompletionRequester;
}

export interface AutocompleteController {
  currentView(): AutocompleteView | undefined;
  layoutRows(
    view: AutocompleteView | undefined,
    height: number,
    columns: number,
  ): readonly AutocompleteRow[];
  syncArgumentCompletions(): void;
  updateSlashCommands(next: readonly TuiSlashCommand[]): void;
  handleKey(text: string, key: KeyPress): boolean;
  suppressFor(text: string): void;
  reset(): void;
  dispose(): void;
}

// Owns Slash-command autocomplete selection, scrolling window, dismissal/suppression, and async
// argument completion cancellation outside mountTui (ADR 0014 §5).
export function createAutocompleteController(
  initialCommands: readonly TuiSlashCommand[],
  host: AutocompleteHost,
): AutocompleteController {
  let slashCommands = initialCommands;
  let slashCommandsVersion = 0;
  let selected = 0;
  let windowStart = 0;
  let lastText = "";
  let dismissedFor: string | undefined;
  let argQuery: ArgumentQuery | undefined;
  let argItems: readonly TuiArgumentCompletionItem[] | undefined;
  let argAbort: AbortController | undefined;
  let argRequestId = 0;

  function abortArgumentCompletions() {
    argRequestId++;
    argAbort?.abort();
    argAbort = undefined;
    argQuery = undefined;
    argItems = undefined;
  }

  function resetSelection(text: string) {
    selected = 0;
    windowStart = 0;
    lastText = text;
  }

  function currentView(): AutocompleteView | undefined {
    if (!host.isPromptActive()) {
      return undefined;
    }
    const prompt = host.prompt();
    if (dismissedFor === prompt.text) {
      return undefined;
    }
    if (dismissedFor !== undefined) {
      dismissedFor = undefined;
    }
    if (prompt.text !== lastText) {
      resetSelection(prompt.text);
    }
    return autocompleteView(slashCommands, prompt.text, prompt.cursor, selected, argItems);
  }

  function layoutRows(
    view: AutocompleteView | undefined,
    height: number,
    columns: number,
  ): readonly AutocompleteRow[] {
    const laidOut = autocompleteRows(view, height, columns, windowStart);
    windowStart = laidOut.start;
    return laidOut.rows;
  }

  function syncArgumentCompletions() {
    const prompt = host.prompt();
    if (!host.isPromptActive() || dismissedFor === prompt.text) {
      abortArgumentCompletions();
      return;
    }
    const parsed = parseSlashPrompt(prompt.text, prompt.cursor);
    if (parsed?.phase !== "argument") {
      abortArgumentCompletions();
      return;
    }
    const command = slashCommands.find((entry) => entry.name === parsed.commandName);
    if (
      command === undefined ||
      command.source.kind !== "extension" ||
      host.onRequestArgumentCompletions === undefined
    ) {
      abortArgumentCompletions();
      return;
    }
    const nextQuery: ArgumentQuery = {
      version: slashCommandsVersion,
      commandName: command.name,
      argumentPrefix: parsed.argumentPrefix,
    };
    if (sameArgumentQuery(argQuery, nextQuery)) {
      return;
    }
    abortArgumentCompletions();
    argQuery = nextQuery;
    const expectedId = argRequestId;
    const expectedText = prompt.text;
    const expectedCursor = prompt.cursor;
    const expectedVersion = slashCommandsVersion;
    const controller = new AbortController();
    argAbort = controller;
    let pending: Promise<readonly TuiArgumentCompletionItem[] | null>;
    try {
      pending = host.onRequestArgumentCompletions(
        command.name,
        parsed.argumentPrefix,
        controller.signal,
      );
    } catch {
      return;
    }
    pending.then(
      (raw) => {
        const current = host.prompt();
        if (
          host.isUnmounted() ||
          expectedId !== argRequestId ||
          controller.signal.aborted ||
          !host.isPromptActive() ||
          current.text !== expectedText ||
          current.cursor !== expectedCursor ||
          slashCommandsVersion !== expectedVersion ||
          dismissedFor === current.text
        ) {
          return;
        }
        if (argAbort === controller) {
          argAbort = undefined;
        }
        argItems = normalizeArgumentCompletions(raw);
        selected = 0;
        windowStart = 0;
        host.onDraw();
      },
      () => {
        if (argAbort === controller) {
          argAbort = undefined;
        }
      },
    );
  }

  function updateSlashCommands(next: readonly TuiSlashCommand[]) {
    if (sameSlashCommands(slashCommands, next)) {
      return;
    }
    slashCommands = next;
    slashCommandsVersion++;
    abortArgumentCompletions();
    selected = 0;
    windowStart = 0;
  }

  function applyInsertedText(
    nextText: string,
    options: { readonly dismiss?: boolean; readonly submit?: boolean },
  ) {
    host.onReplacePrompt(nextText);
    if (options.submit === true) {
      host.onSubmit();
      host.onDraw();
      return;
    }
    resetSelection(nextText);
    if (options.dismiss === true) {
      dismissedFor = nextText;
      abortArgumentCompletions();
    } else {
      syncArgumentCompletions();
    }
    host.onDraw();
  }

  // Handles Up/Down, Tab, Enter, and Esc ahead of the Key table while Slash-command autocomplete
  // is open (ADR 0014 §5.3).
  function handleKey(text: string, key: KeyPress): boolean {
    if (!host.isPromptActive()) {
      return false;
    }
    const view = currentView();
    if (view === undefined || host.visibleRows() <= 0) {
      return false;
    }
    const action = routeAutocompleteKey(text, key);
    if (action === undefined) {
      return false;
    }
    switch (action.kind) {
      case "close":
        host.onKeyConsumed();
        dismissedFor = host.prompt().text;
        abortArgumentCompletions();
        host.onDraw();
        return true;
      case "move":
        host.onKeyConsumed();
        if (view.phase !== "hint") {
          const total = view.items.length;
          selected = (view.selected + action.direction + total) % total;
          host.onDraw();
        }
        return true;
      case "tab": {
        host.onKeyConsumed();
        const next = tabCompletionText(view);
        if (next !== undefined) {
          applyInsertedText(next.text, { dismiss: next.dismiss });
        }
        return true;
      }
      case "enter": {
        const accepted = enterCompletion(view);
        if (accepted === undefined) {
          return false;
        }
        host.onKeyConsumed();
        applyInsertedText(accepted.text, { submit: accepted.submit });
        return true;
      }
    }
  }

  function suppressFor(text: string) {
    if (text.startsWith("/")) {
      dismissedFor = text;
      abortArgumentCompletions();
    }
  }

  function reset() {
    resetSelection("");
    dismissedFor = undefined;
    abortArgumentCompletions();
  }

  return {
    currentView,
    layoutRows,
    syncArgumentCompletions,
    updateSlashCommands,
    handleKey,
    suppressFor,
    reset,
    dispose: abortArgumentCompletions,
  };
}

function normalizeArgumentCompletions(
  raw: unknown,
): readonly TuiArgumentCompletionItem[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: TuiArgumentCompletionItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const candidate = entry as {
      value?: unknown;
      label?: unknown;
      description?: unknown;
    };
    if (typeof candidate.value !== "string") {
      continue;
    }
    items.push({
      value: candidate.value,
      ...(typeof candidate.label === "string" ? { label: candidate.label } : {}),
      ...(typeof candidate.description === "string" ? { description: candidate.description } : {}),
    });
  }
  return items.length === 0 ? undefined : items;
}
