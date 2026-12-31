import stringWidth from "string-width";
import {
  type ContextBindings,
  type ExtensionCommand,
  type HintStyle,
  isExtensionCommand,
  type KeyBindings,
  type KeyContext,
  keyBindings,
  keyLabel,
} from "./keys.ts";
import { oneRow } from "./text.ts";

// The text of the `/hotkeys` block (ADR 0017 §3): every binding in effect, by context, then the
// Extension Shortcuts. Each row gives the keys of an action, unlike the hints, which show the
// first, and ends with the id that the Keybindings File names the action by. An action with no key
// has no row.

type BuiltinBinding = Exclude<ContextBindings[KeyContext], ExtensionCommand>;

// The record type makes the compiler ask for the words of an action added to the Key table.
const DESCRIPTIONS: Readonly<Record<BuiltinBinding, string>> = {
  "prompt.submit": "run the Coding Task, or send a Steer during a run",
  "prompt.followUp": "queue a Follow-up",
  "prompt.newLine": "start a new line",
  "queue.select": "select a queued item",
  "queue.dequeue": "put the queue back in the Prompt",
  "session.new": "start a new Session",
  "picker.open": "open the Session picker",
  "model.open": "open the Model selector",
  "model.openScoped": "open the Scoped Models list",
  "model.cycleForward": "select the next Scoped Model",
  "model.cycleBackward": "select the previous Scoped Model",
  "thinking.open": "open the Thinking Level mode",
  "thinking.step": "step to the next Thinking Level",
  "thinking.set": "select the Thinking Level",
  "model.select": "select the model",
  "model.toggleAll": "toggle Available Models and all models",
  "run.cancel": "cancel the run, or quit when pressed twice",
  "details.toggle": "show or hide Tool Call outputs and Compaction notes",
  "thinking.toggle": "show or collapse the reasoning",
  "queue.sendNow": "send the item now",
  "queue.edit": "edit the item",
  "queue.delete": "delete the item",
  "queue.editEnd": "save the edit",
  "session.resume": "resume the Session",
  "mode.leave": "go back",
};

// In the order the block shows them.
const CONTEXT_TITLES: Readonly<Record<KeyContext, string>> = {
  prompt: "Prompt",
  queue: "Queue selection mode",
  edit: "Edit of a queued item",
  picker: "Session picker",
  modelSelector: "Model selector",
  thinkingLevel: "Thinking Level mode",
  scopedModels: "Scoped Models list",
};

// Many terminals send Ctrl+Shift+P as Ctrl+P, so naming that default second key would send a person
// to the next Scoped Model instead of the previous one (ADR 0017 §3). Keys the Keybindings File
// changed are all named.
const DEFAULT_BACKWARD = keyBindings("standard").prompt["model.cycleBackward"] ?? [];

function listedKeys(id: string, bound: readonly string[]): readonly string[] {
  const isDefault = bound.join() === DEFAULT_BACKWARD.join();
  return id === "model.cycleBackward" && isDefault ? bound.slice(0, 1) : bound;
}

interface HotkeyRow {
  readonly keys: string;
  readonly text: string;
}

export function formatHotkeys(bindings: KeyBindings, style: HintStyle): string {
  const groups: { readonly title: string; readonly rows: readonly HotkeyRow[] }[] = [];
  const extensions: HotkeyRow[] = [];
  for (const context of Object.keys(CONTEXT_TITLES) as KeyContext[]) {
    const rows: HotkeyRow[] = [];
    for (const [id, bound] of Object.entries(bindings[context]) as [string, readonly string[]][]) {
      if (bound.length === 0) {
        continue;
      }
      const keys = listedKeys(id, bound)
        .map((key) => keyLabel(key, style))
        .join(" / ");
      if (isExtensionCommand(id)) {
        extensions.push({ keys, text: oneRow(id) });
      } else {
        rows.push({ keys, text: `${DESCRIPTIONS[id as BuiltinBinding]} (${id})` });
      }
    }
    groups.push({ title: CONTEXT_TITLES[context], rows });
  }
  groups.push({ title: "Extensions", rows: extensions });

  const shown = groups.filter(({ rows }) => rows.length > 0);
  // One column for the keys of every group, by terminal width, so the texts line up.
  const widest = Math.max(
    0,
    ...shown.flatMap(({ rows }) => rows.map(({ keys }) => stringWidth(keys))),
  );
  return shown
    .flatMap(({ title, rows }) => [
      `${title}:`,
      ...rows.map(
        ({ keys, text }) => `  ${keys}${" ".repeat(widest - stringWidth(keys))}  ${text}`,
      ),
    ])
    .join("\n");
}
