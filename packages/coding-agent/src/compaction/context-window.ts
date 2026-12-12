import type { Model } from "@coding-agent/ai";
import type { CompactionSettings } from "./settings.ts";

// The Context Window of an Agent Run's model (ADR 0013 §4). This is the only place that turns a
// model into a Context Window. It currently returns the configured Context Window. CDA-320 will
// make it prefer the model's known value and use the setting when that value is unknown.
export function contextWindowFor(
  _model: Model,
  settings: Pick<CompactionSettings, "contextWindow">,
): number {
  return settings.contextWindow;
}
