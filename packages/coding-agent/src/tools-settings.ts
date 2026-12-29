import { BUILT_IN_TOOL_NAMES, DEFAULT_TOOL_NAMES } from "@coding-agent/tools";
import type {
  SettingKeyDescriptor,
  SettingsSectionDescriptor,
  SettingValidation,
} from "./settings/descriptors.ts";

export type BuiltInToolName = (typeof BUILT_IN_TOOL_NAMES)[number];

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

export function combineDefaultTools(
  base: readonly string[] | undefined,
  tier: readonly string[],
): readonly BuiltInToolName[] {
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

export type ParseToolsFlagResult =
  | { readonly ok: true; readonly value: readonly string[] }
  | { readonly ok: false; readonly message: string };

/**
 * Parses a `--tools` CLI value (comma-separated, trimmed Built-in Tool names or `+`/`-` deltas).
 * Empty strings and empty entries are rejected.
 */
export function parseToolsFlag(raw: string): ParseToolsFlagResult {
  if (raw.trim() === "") {
    return { ok: false, message: "--tools requires a non-empty comma-separated list" };
  }
  const entries = raw.split(",").map((part) => part.trim());
  for (const [index, entry] of entries.entries()) {
    if (entry === "") {
      return { ok: false, message: `--tools must not have an empty entry at entry ${index + 1}` };
    }
  }
  const validated = validateDefaultTools(entries);
  if (!validated.ok) {
    return { ok: false, message: `--tools ${validated.rule}` };
  }
  return { ok: true, value: validated.value };
}

export interface ResolveBuiltInToolsOptions {
  readonly settingsDefaultTools: readonly string[];
  readonly cliTools?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

export type ResolveBuiltInToolsResult =
  | {
      readonly ok: true;
      readonly tools: readonly BuiltInToolName[];
      readonly notices: readonly string[];
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export const POWERSHELL_CLI_REFUSAL =
  'Tool "powershell" is only available on Windows and cannot be enabled with --tools on this platform.';

export function enablesPowerShell(cliTools: readonly string[]): boolean {
  return cliTools.includes("powershell") || cliTools.includes("+powershell");
}

/**
 * Composes Built-in Tool selection from Effective Settings and optional `--tools`, then applies
 * the post-composition platform filter (ADR 0018 §6).
 */
export function resolveBuiltInTools({
  settingsDefaultTools,
  cliTools,
  platform = process.platform,
}: ResolveBuiltInToolsOptions): ResolveBuiltInToolsResult {
  if (platform !== "win32" && cliTools !== undefined && enablesPowerShell(cliTools)) {
    return {
      ok: false,
      message: POWERSHELL_CLI_REFUSAL,
    };
  }

  const composed =
    cliTools === undefined
      ? BUILT_IN_TOOL_NAMES.filter((name) => settingsDefaultTools.includes(name))
      : combineDefaultTools(settingsDefaultTools, cliTools);

  if (platform === "win32" || !composed.includes("powershell")) {
    return { ok: true, tools: composed, notices: [] };
  }

  const tools = composed.filter((name) => name !== "powershell");
  const notice = tools.includes("bash")
    ? 'Tool "powershell" was omitted because it is only available on Windows.'
    : 'Tool "powershell" was omitted because it is only available on Windows. No shell tool is selected; use --tools=+bash to enable bash.';
  return { ok: true, tools, notices: [notice] };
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
