import type { Model } from "@coding-agent/ai";
import type { CompactionSettings } from "./settings.ts";

// The Context Window of an Agent Run's model (ADR 0013 §4). This is the only place that turns a
// model into a Context Window. `Model` has no window of its own yet, so the function ignores the
// model and returns the configured Context Window. Once CDA-255 gives `Model` a `contextWindow`,
// it returns the model's value when there is one, and the setting otherwise.
export function contextWindowFor(
  _model: Model,
  settings: Pick<CompactionSettings, "contextWindow">,
): number {
  return settings.contextWindow;
}
