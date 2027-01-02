import {
  ALLOW_KEY,
  DENY_KEY,
  DIALOG_DISMISS_KEY,
  DIALOG_NEW_LINE_KEYS,
  DIALOG_SUBMIT_KEY,
  FIXED_CANCEL_KEYS,
  FIXED_SUBMIT_KEY,
  SETTINGS_KEYS,
} from "./input.ts";
import {
  type ContextBindings,
  firstKeyLabel,
  type HintStyle,
  type KeyBindings,
  type KeyContext,
  keyLabel,
} from "./keys.ts";
import type { DetailsView } from "./rows.ts";
import type { SettingsMode } from "./settings-state.ts";

// The key hints of each mode, for the bottom border (ADR 0009 §8.8). Each hint shows a binding's
// first key, so a second key such as Ctrl+J, or Alt+Enter on Windows, stays unlisted. The modes list
// their hints in §8.8's order. The Prompt names the queue key only while something is queued, since
// it selects nothing otherwise.

// "prompt" with a run shown, "idle" with none, and the same for the queue selection mode, whose
// cancel key cancels the run, the Manual Compaction or the routing shown, with none of them stops
// the Extension Commands that run, and with nothing to stop is a Quit press. /settings, the
// Approval overlay and its deny reason keep fixed keys outside the key table, and "denyOnly" is the
// overlay with no room to show what would be allowed. An Extension Dialog has the hints of what it
// asks for, and "dialogHidden" is a dialog with no room on the terminal, which only Esc closes.
export type HintMode =
  | "prompt"
  | "idle"
  | "autocomplete"
  | "queue"
  | "queueIdle"
  | "edit"
  | "picker"
  | "modelSelector"
  | "modelSelectorAll"
  | "thinkingLevel"
  | "scopedModels"
  | "scopedModelsInspect"
  | SettingsMode
  | "approval"
  | "denyOnly"
  | "reason"
  | "dialogConfirm"
  | "dialogSelect"
  | "dialogInput"
  | "dialogEditor"
  | "dialogSignIn"
  | "dialogHidden"
  | "trust"
  | "trustHidden"
  | "trustIdle"
  | "trustIdleHidden";

// The bottom-border hints shown while Slash-command autocomplete is open (ADR 0014 §5.2).
export const AUTOCOMPLETE_HINTS = "↑↓ choose · Tab complete · Enter run · Esc close";

const SEPARATOR = " · ";
// The arrows that move in the queue selection mode, the Session picker and /settings, outside the key
// table.
const UP_KEY = "up";
const DOWN_KEY = "down";

// `queued` says whether anything is queued, for the Prompt's queue hint. `details` is how the Tool
// Calls and the compaction rows show their output and notes, absent while the Session view holds no
// Tool Call and no compaction row with notes. The details hint comes last, so a narrow terminal
// cuts it first. `thinking.toggle` has no hint (ADR 0017 §3). `cancellable` is what the cancel key
// stops while no run is shown, and the modes that read the key table name it in place of Quit. For a
// Manual Compaction, a routing or an Extension Reload the Prompt names only that key. While an
// Extension Command runs it keeps its other keys, since a Coding Task can still start.
export function keyHints(
  mode: HintMode,
  bindings: KeyBindings,
  style: HintStyle,
  queued = false,
  details?: DetailsView,
  cancellable?: "compaction" | "routing" | "command" | "reload",
): string {
  const bound = <C extends KeyContext>(context: C, id: ContextBindings[C], label: string) => {
    const key = firstKeyLabel(bindings, context, id, style);
    return key === undefined ? undefined : `${key} ${label}`;
  };
  const binding = (id: ContextBindings["prompt"], label: string) => bound("prompt", id, label);
  // Quit takes the cancel key twice.
  const quit = (context: KeyContext) => {
    const cancel = firstKeyLabel(bindings, context, "run.cancel", style);
    return cancel === undefined ? undefined : `${cancel} ${cancel} quit`;
  };
  const cancelShown = (context: KeyContext) =>
    cancellable === undefined
      ? undefined
      : bound(
          context,
          "run.cancel",
          cancellable === "routing" ? "cancel" : `cancel ${cancellable}`,
        );
  const queue = queued ? binding("queue.select", "queue") : undefined;
  const detailsHint =
    details === undefined
      ? undefined
      : binding("details.toggle", details === "expanded" ? "hide details" : "details");
  const fixed = (keyString: string, label: string) => `${keyLabel(keyString, style)} ${label}`;
  const move = `${keyLabel(UP_KEY, style)}/${keyLabel(DOWN_KEY, style)} move`;
  let hints: (string | undefined)[];
  switch (mode) {
    case "prompt":
      hints = [
        binding("prompt.submit", "steer"),
        binding("prompt.followUp", "follow-up"),
        queue,
        binding("run.cancel", "cancel"),
        binding("prompt.newLine", "new line"),
        detailsHint,
      ];
      break;
    case "idle":
      if (cancellable !== undefined && cancellable !== "command") {
        hints = [cancelShown("prompt")];
        break;
      }
      // The command cancel comes right after "run", so a narrow terminal does not cut it.
      hints = [
        binding("prompt.submit", "run"),
        cancelShown("prompt"),
        queue,
        binding("picker.open", "resume"),
        binding("model.open", "model"),
        binding("session.new", "new"),
        cancellable === "command" ? undefined : quit("prompt"),
        detailsHint,
      ];
      break;
    case "autocomplete":
      return AUTOCOMPLETE_HINTS;
    case "queue":
    case "queueIdle":
      hints = [
        bound("queue", "queue.sendNow", "send now"),
        bound("queue", "queue.edit", "edit"),
        bound("queue", "queue.delete", "delete"),
        move,
        bound("queue", "mode.leave", "back"),
        mode === "queue"
          ? bound("queue", "run.cancel", "cancel run")
          : (cancelShown("queue") ?? quit("queue")),
      ];
      break;
    case "edit":
      hints = [
        bound("edit", "queue.editEnd", "save"),
        bound("edit", "prompt.newLine", "new line"),
        bound("edit", "mode.leave", "keep old text"),
        cancelShown("edit"),
      ];
      break;
    case "picker":
      hints = [
        bound("picker", "session.resume", "open"),
        move,
        bound("picker", "mode.leave", "close"),
        cancelShown("picker"),
      ];
      break;
    case "modelSelector":
    case "modelSelectorAll":
      hints = [
        bound("modelSelector", "model.select", "select"),
        move,
        bound(
          "modelSelector",
          "model.toggleAll",
          mode === "modelSelectorAll" ? "available only" : "all models",
        ),
        bound("modelSelector", "mode.leave", "close"),
      ];
      break;
    case "thinkingLevel":
      hints = [
        bound("thinkingLevel", "thinking.set", "select"),
        move,
        bound("thinkingLevel", "mode.leave", "close"),
      ];
      break;
    case "scopedModels":
      hints = [move, bound("scopedModels", "mode.leave", "close")];
      break;
    // The terminal is too short for the whole text, so the keys that show the rest come first.
    case "scopedModelsInspect":
      hints = [
        `${keyLabel("pageup", style)}/${keyLabel("pagedown", style)} more`,
        bound("scopedModels", "mode.leave", "close"),
        move,
      ];
      break;
    case "settings":
      hints = [
        fixed(SETTINGS_KEYS.edit[0], "edit"),
        fixed(SETTINGS_KEYS.switchScope[0], "scope"),
        fixed(SETTINGS_KEYS.unset[0], "unset"),
        fixed(SETTINGS_KEYS.filter[0], "filter"),
        fixed(SETTINGS_KEYS.leave[0], "back"),
        fixed(SETTINGS_KEYS.editGlobal[0], "global"),
        fixed(SETTINGS_KEYS.editRepo[0], "repo"),
        move,
      ];
      break;
    case "settingsFilter":
      hints = [
        fixed(SETTINGS_KEYS.submit[0], "done"),
        move,
        fixed(SETTINGS_KEYS.leave[0], "clear"),
      ];
      break;
    case "settingsEdit":
      hints = [fixed(SETTINGS_KEYS.submit[0], "save"), fixed(SETTINGS_KEYS.leave[0], "cancel")];
      break;
    case "approval":
      hints = [
        fixed(ALLOW_KEY, "allow"),
        fixed(DENY_KEY, "deny"),
        fixed(FIXED_CANCEL_KEYS[0], "cancel"),
      ];
      break;
    case "denyOnly":
      hints = [fixed(DENY_KEY, "deny"), fixed(FIXED_CANCEL_KEYS[0], "cancel")];
      break;
    case "reason":
      hints = [fixed(FIXED_SUBMIT_KEY, "deny"), fixed(FIXED_CANCEL_KEYS[0], "cancel")];
      break;
    case "dialogConfirm":
      hints = [fixed("y", "yes"), fixed("n", "no"), fixed(DIALOG_DISMISS_KEY, "dismiss")];
      break;
    case "dialogSelect":
      hints = [move, fixed(DIALOG_SUBMIT_KEY, "choose"), fixed(DIALOG_DISMISS_KEY, "dismiss")];
      break;
    case "dialogInput":
      hints = [fixed(DIALOG_SUBMIT_KEY, "submit"), fixed(DIALOG_DISMISS_KEY, "dismiss")];
      break;
    case "dialogEditor":
      hints = [
        fixed(DIALOG_SUBMIT_KEY, "submit"),
        fixed(DIALOG_NEW_LINE_KEYS[0], "new line"),
        fixed(DIALOG_DISMISS_KEY, "dismiss"),
      ];
      break;
    case "dialogSignIn":
      hints = [fixed(DIALOG_SUBMIT_KEY, "send code"), fixed(DIALOG_DISMISS_KEY, "cancel")];
      break;
    case "dialogHidden":
      hints = ["enlarge to answer", fixed(DIALOG_DISMISS_KEY, "dismiss")];
      break;
    case "trust":
      hints = [move, fixed(DIALOG_SUBMIT_KEY, "choose"), fixed(DIALOG_DISMISS_KEY, "decide later")];
      break;
    case "trustHidden":
      hints = ["enlarge to answer", fixed(DIALOG_DISMISS_KEY, "decide later")];
      break;
    case "trustIdle":
      hints = [move, fixed(DIALOG_SUBMIT_KEY, "choose"), fixed(DIALOG_DISMISS_KEY, "close")];
      break;
    case "trustIdleHidden":
      hints = ["enlarge to answer", fixed(DIALOG_DISMISS_KEY, "close")];
      break;
    default: {
      const unhandled: never = mode;
      throw new Error(`Unhandled hint mode: ${JSON.stringify(unhandled)}`);
    }
  }
  return hints.filter((hint) => hint !== undefined).join(SEPARATOR);
}
