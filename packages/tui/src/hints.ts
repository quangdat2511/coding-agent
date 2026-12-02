import { ALLOW_KEY, DENY_KEY, FIXED_CANCEL_KEYS, FIXED_SUBMIT_KEY } from "./input.ts";
import {
  type BindingId,
  firstKeyLabel,
  type HintStyle,
  type KeyBindings,
  keyLabel,
} from "./keys.ts";

// The key hints of each mode, for the bottom border (ADR 0009 §8.8). Each hint shows a binding's
// first key, so a second key such as Ctrl+J, or Alt+Enter on Windows, stays unlisted. The modes list
// their hints in §8.8's order, for the bindings that exist; the queue selection mode and the
// Session picker add theirs with their tickets.

// "prompt" with a run shown, "idle" with none. The Approval overlay and its deny reason keep fixed
// keys outside the key table, and "denyOnly" is the overlay with no room to show what would be
// allowed.
export type HintMode = "prompt" | "idle" | "approval" | "denyOnly" | "reason";

const SEPARATOR = " · ";

export function keyHints(mode: HintMode, bindings: KeyBindings, style: HintStyle): string {
  const binding = (id: BindingId, label: string) => {
    const key = firstKeyLabel(bindings, "prompt", id, style);
    return key === undefined ? undefined : `${key} ${label}`;
  };
  const fixed = (keyString: string, label: string) => `${keyLabel(keyString, style)} ${label}`;
  let hints: (string | undefined)[];
  switch (mode) {
    case "prompt":
      hints = [
        binding("prompt.submit", "steer"),
        binding("prompt.followUp", "follow-up"),
        binding("run.cancel", "cancel"),
        binding("prompt.newLine", "new line"),
      ];
      break;
    case "idle": {
      // Quit takes the cancel key twice.
      const cancel = firstKeyLabel(bindings, "prompt", "run.cancel", style);
      hints = [
        binding("prompt.submit", "run"),
        cancel === undefined ? undefined : `${cancel} ${cancel} quit`,
      ];
      break;
    }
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
    default: {
      const unhandled: never = mode;
      throw new Error(`Unhandled hint mode: ${JSON.stringify(unhandled)}`);
    }
  }
  return hints.filter((hint) => hint !== undefined).join(SEPARATOR);
}
