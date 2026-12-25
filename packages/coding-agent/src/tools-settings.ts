import { BUILT_IN_TOOL_NAMES, DEFAULT_TOOL_NAMES } from "@coding-agent/tools";
import type {
  SettingKeyDescriptor,
  SettingsSectionDescriptor,
  SettingValidation,
} from "./settings/descriptors.ts";

function isToolDelta(entry: string): boolean {
  return entry.startsWith("+") || entry.startsWith("-");
}

function validateDefaultTools(value: unknown): SettingValidation<readonly string[]> {
  if (!Array.isArray(value)) return { ok: false, rule: "must be an array" };

  const entries: readonly unknown[] = value;
  const written: string[] = [];
  const seen = new Set<string>();
  let form: "explicit" | "delta" | undefined;
  for (const [index, entry] of entries.entries()) {
    const position = `entry ${index + 1}`;
    if (typeof entry !== "string") {
      return { ok: false, rule: `must contain a string at ${position}` };
    }
    const prefix = entry[0];
    const isDelta = isToolDelta(entry);
    const name = isDelta ? entry.slice(1) : entry;
    if (!BUILT_IN_TOOL_NAMES.some((tool) => tool === name)) {
      return { ok: false, rule: `must name a canonical Built-in Tool at ${position}` };
    }
    const entryForm = isDelta ? "delta" : "explicit";
    if (form !== undefined && form !== entryForm) {
      return { ok: false, rule: `must use the same selection form at ${position}` };
    }
    if (isDelta && seen.has(`${prefix === "+" ? "-" : "+"}${name}`)) {
      return { ok: false, rule: `must not add and remove the same Built-in Tool at ${position}` };
    }
    form = entryForm;
    seen.add(entry);
    written.push(entry);
  }
  return { ok: true, value: written };
}

function combineDefaultTools(
  base: readonly string[] | undefined,
  tier: readonly string[],
): readonly string[] {
  if (!isToolDelta(tier[0] ?? "")) {
    return BUILT_IN_TOOL_NAMES.filter((name) => tier.includes(name));
  }

  const selected = new Set(base);
  for (const entry of tier) {
    const name = entry.slice(1);
    if (entry.startsWith("+")) selected.add(name);
    else selected.delete(name);
  }
  return BUILT_IN_TOOL_NAMES.filter((name) => selected.has(name));
}

export const DEFAULT_TOOLS_SETTING = {
  key: "defaultTools",
  defaultValue: DEFAULT_TOOL_NAMES,
  globalOnly: false,
  headlessRelevant: false,
  applies: "next_run",
  validate: validateDefaultTools,
  combine: combineDefaultTools,
  ui: {
    label: "Default Tools",
    description: "--tools can override the Built-in Tool selection.",
    kind: "readonly",
    showListValues: true,
    readOnlyReason: "Edit defaultTools in the Settings File.",
  },
} satisfies SettingKeyDescriptor<readonly string[]>;

export const TOOLS_SECTION: SettingsSectionDescriptor = {
  id: "tools",
  title: "Tools",
  keys: [DEFAULT_TOOLS_SETTING],
};
