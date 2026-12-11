import type { Model } from "@coding-agent/ai";
import type { CompactionSettings } from "./settings.ts";

// The Context Window of an Agent Run's model (ADR 0013 §4). This is the only place that turns a
// model into a Context Window. The model's own `contextWindow` wins over the setting when it is a
// whole number above zero (CDA-255 §1). A model without a valid one gets the configured Context
// Window, and so does every Custom Provider's model, whose configuration cannot declare a window
// yet. A declaration site rejects a wrong value before it gets here, but a `Model` can also be
// built in code, so a value of 0, NaN or a fraction falls back to the setting instead of making a
// compaction due before every Model Turn or never. A wrong catalog value is corrected in
// `models.json`, not in the setting.
export function contextWindowFor(
  model: Model,
  settings: Pick<CompactionSettings, "contextWindow">,
): number {
  const own = model.contextWindow;
  return own !== undefined && Number.isSafeInteger(own) && own > 0 ? own : settings.contextWindow;
}
