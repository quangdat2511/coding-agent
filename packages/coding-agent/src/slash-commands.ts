// The SlashCommandRegistry (ADR 0014 §1): one immutable snapshot of every Slash Command a Session
// can dispatch, built on startup and on each Extension Reload.

import type { ThinkingLevel } from "@coding-agent/ai";
import type { ResolvedPackageInfo } from "./packages/manager.ts";
import { isValidHardName, type SkillSource } from "./skills.ts";
import { isThinkingLevel, orderedThinkingLevels } from "./thinking-level.ts";

export type PromptTemplateOrigin = "cli" | "user" | "repo" | "package";

// `"skill"` sits in slot 3 between Extension Commands and Prompt Templates (ADR 0014 §1.1,
// ADR 0015 §4.3).
export type SlashCommandSource =
  | { readonly kind: "builtin" }
  | { readonly kind: "extension"; readonly extensionId: string }
  | {
      readonly kind: "skill";
      readonly origin: SkillSource;
      // Set only when true: the model cannot load the Skill itself (ADR 0015 §4.4).
      readonly disableModelInvocation?: boolean;
    }
  | { readonly kind: "prompt"; readonly origin: PromptTemplateOrigin };

export interface SlashCommandEntry {
  readonly name: string;
  readonly source: SlashCommandSource;
  readonly description: string;
  readonly argumentHint?: string;
}

export type BuiltinSlashCommandName =
  | "new"
  | "resume"
  | "compact"
  | "export"
  | "debug"
  | "bug-report"
  | "reload"
  | "packages"
  | "model"
  | "thinking"
  | "scoped-models"
  | "settings"
  | "login"
  | "logout"
  | "trust"
  | "hotkeys"
  | "help"
  | "quit";

// A base command name: lowercase ASCII, 1 to 64 characters; `:` is kept for namespaces and the
// cross-extension suffixes (ADR 0014 §1.1).
const COMMAND_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SKILL_COMMAND_PREFIX = "skill:";
const SKILL_ARGUMENT_HINT = "[args]";

const BUILTIN_SOURCE: SlashCommandSource = Object.freeze({ kind: "builtin" });

// In the order of ADR 0014 §1.2 and its amendments, with no aliases. Frozen, since every snapshot
// shares these objects.
const BUILTINS: readonly SlashCommandEntry[] = Object.freeze(
  [
    { name: "new", description: "Start a new Session" },
    { name: "resume", description: "Resume a saved Session" },
    { name: "compact", description: "Compact the Session context", argumentHint: "[focus]" },
    { name: "export", description: "Export the Session as an HTML page", argumentHint: "[path]" },
    { name: "debug", description: "Write a Debug Log for this computer" },
    {
      name: "bug-report",
      description: "Write a redacted Bug Report to share",
      argumentHint: "[path]",
    },
    {
      name: "reload",
      description:
        "Reload Settings, Extensions, Skills, Prompt Templates, and the Keybindings File",
    },
    { name: "packages", description: "List the configured Packages" },
    { name: "model", description: "Select a model", argumentHint: "[reference]" },
    { name: "thinking", description: "Set the Thinking Level", argumentHint: "[level|default]" },
    { name: "scoped-models", description: "Show the Scoped Models" },
    { name: "settings", description: "View and edit Coding Agent settings" },
    { name: "login", description: "Sign in to a Model Provider", argumentHint: "[provider]" },
    {
      name: "logout",
      description: "Remove a stored sign-in from this computer",
      argumentHint: "[provider]",
    },
    { name: "trust", description: "Show or change whether this repository is trusted" },
    { name: "hotkeys", description: "List the keys in effect" },
    { name: "help", description: "List the available Slash Commands" },
    { name: "quit", description: "Quit Coding Agent" },
  ].map((builtin) => entryOf(builtin.name, BUILTIN_SOURCE, builtin)),
);

// A warning for the Session notice and the diagnostics when a command is skipped or renamed. Every
// notice is a warning, so it carries no level.
export interface SlashCommandNotice {
  readonly code:
    | "invalid_name"
    | "extension_shadowed_by_builtin"
    | "extension_renamed"
    | "skill_shadowed"
    | "prompt_shadowed";
  // The command name as the Extension, Skill, or Prompt Template gave it.
  readonly name: string;
  // Set when the command is an Extension Command.
  readonly extensionId?: string;
  // Set on `extension_renamed`: the `<name>:<n>` it now dispatches under.
  readonly renamedTo?: string;
  readonly message: string;
}

// What a submitted text resolves to. `fallthrough` means it is no Slash Command and goes on as
// normal prompt text: an unknown `/...` such as `/etc/hosts` is never an error (ADR 0014 §1.1).
export type SlashCommandLookup =
  | { readonly kind: "fallthrough" }
  | {
      readonly kind: "builtin";
      readonly name: BuiltinSlashCommandName;
      // Only `/compact` has a focus, only `/export` a path, only `/model` a reference, and only
      // `/login` and `/logout` a provider id.
      readonly focus?: string;
      readonly path?: string;
      readonly reference?: string;
      readonly provider?: string;
      readonly thinkingLevel?: ThinkingLevel | null;
    }
  | { readonly kind: "invalid_args"; readonly command: string; readonly message: string }
  | {
      readonly kind: "extension";
      // The name the command dispatches under, `<name>:1` after a cross-extension rename.
      readonly name: string;
      readonly extensionId: string;
      // The name the Extension passed to `registerCommand`, which finds its handler.
      readonly registeredName: string;
      readonly args: string;
    }
  | {
      readonly kind: "skill";
      readonly name: string;
      readonly origin: SkillSource;
      readonly args: string;
    }
  | {
      readonly kind: "unknown_skill";
      readonly name: string;
      readonly message: string;
    }
  | {
      readonly kind: "prompt";
      readonly name: string;
      readonly origin: PromptTemplateOrigin;
      readonly args: string;
    }
  | {
      readonly kind: "ambiguous_command";
      readonly command: string;
      readonly candidates: readonly string[];
      readonly message: string;
    };

export interface SlashCommandRegistry {
  readonly entries: readonly SlashCommandEntry[];
  lookup(text: string): SlashCommandLookup;
}

// An Extension Command as `api.registerCommand` recorded it (ADR 0014 §3.1).
export interface ExtensionCommandRegistration {
  readonly extensionId: string;
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
}

// A loaded Skill registered into slot 3 as `/skill:<name>` (ADR 0015 §4.3).
export interface SkillRegistration {
  readonly name: string;
  readonly description: string;
  readonly origin: SkillSource;
  readonly disableModelInvocation?: boolean;
}

// A Prompt Template that won among the templates (ADR 0014 §4.5); its body stays with the loader.
export interface PromptTemplateRegistration {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly origin: PromptTemplateOrigin;
}

export interface SlashCommandRegistryInputs {
  // In Extension load order, which decides the `:1`, `:2` suffixes (ADR 0014 §3.2).
  readonly extensionCommands?: readonly ExtensionCommandRegistration[];
  // In Skill discovery precedence order (`cli` → `user` → `repo` → `extension`, ADR 0015 §4.3).
  readonly skills?: readonly SkillRegistration[];
  readonly promptTemplates?: readonly PromptTemplateRegistration[];
}

type Target =
  | { readonly kind: "builtin"; readonly name: BuiltinSlashCommandName }
  | {
      readonly kind: "extension";
      readonly name: string;
      readonly command: ExtensionCommandRegistration;
    }
  // A bare name two or more Extensions registered: reserved, and refused (ADR 0014 §3.2).
  | { readonly kind: "ambiguous"; readonly candidates: string[] }
  | { readonly kind: "skill"; readonly skill: SkillRegistration }
  | { readonly kind: "prompt"; readonly template: PromptTemplateRegistration };

export function buildSlashCommandRegistry(inputs: SlashCommandRegistryInputs): {
  readonly registry: SlashCommandRegistry;
  readonly notices: readonly SlashCommandNotice[];
} {
  const entries: SlashCommandEntry[] = [...BUILTINS];
  const targets = new Map<string, Target>(
    BUILTINS.map((entry) => [
      entry.name,
      { kind: "builtin", name: entry.name as BuiltinSlashCommandName },
    ]),
  );
  const notices: SlashCommandNotice[] = [];
  const extensionCommands: ExtensionCommandRegistration[] = [];
  for (const command of inputs.extensionCommands ?? []) {
    if (!COMMAND_NAME.test(command.name)) {
      notices.push(invalidName(command.name, command.extensionId));
      continue;
    }
    if (targets.get(command.name)?.kind === "builtin") {
      notices.push({
        code: "extension_shadowed_by_builtin",
        name: command.name,
        extensionId: command.extensionId,
        message: `Skipped Extension Command /${command.name} from ${command.extensionId}: the Built-in Slash Command /${command.name} takes precedence.`,
      });
      continue;
    }
    extensionCommands.push(command);
  }
  const registrations = new Map<string, number>();
  for (const command of extensionCommands) {
    registrations.set(command.name, (registrations.get(command.name) ?? 0) + 1);
  }
  // Base names hold no `:`, so `<name>:<n>` is free until this loop hands it out in load order.
  const suffixes = new Map<string, number>();
  for (const command of extensionCommands) {
    let name = command.name;
    if ((registrations.get(command.name) ?? 0) > 1) {
      const suffix = (suffixes.get(command.name) ?? 0) + 1;
      suffixes.set(command.name, suffix);
      name = `${command.name}:${suffix}`;
      const reserved = targets.get(command.name);
      if (reserved?.kind === "ambiguous") reserved.candidates.push(name);
      else targets.set(command.name, { kind: "ambiguous", candidates: [name] });
      notices.push({
        code: "extension_renamed",
        name: command.name,
        extensionId: command.extensionId,
        renamedTo: name,
        message: `Renamed Extension Command /${command.name} from ${command.extensionId} to /${name}: /${command.name} is registered more than once.`,
      });
    }
    targets.set(name, { kind: "extension", name, command });
    entries.push(entryOf(name, { kind: "extension", extensionId: command.extensionId }, command));
  }
  for (const skill of inputs.skills ?? []) {
    if (!isValidHardName(skill.name)) {
      notices.push({
        code: "invalid_name",
        name: skill.name,
        message: `Skipped Skill ${JSON.stringify(skill.name)}: a Skill name must be non-empty and cannot contain whitespace, ":" or "/".`,
      });
      continue;
    }
    const commandName = `${SKILL_COMMAND_PREFIX}${skill.name}`;
    const taken = targets.get(commandName);
    if (taken !== undefined) {
      notices.push({
        code: "skill_shadowed",
        name: skill.name,
        message: `Dropped Skill /${commandName}: ${takenBy(taken)} already uses that name.`,
      });
      continue;
    }
    targets.set(commandName, { kind: "skill", skill });
    const source: SlashCommandSource =
      skill.disableModelInvocation === true
        ? { kind: "skill", origin: skill.origin, disableModelInvocation: true }
        : { kind: "skill", origin: skill.origin };
    entries.push(
      entryOf(commandName, source, {
        description: skill.description,
        argumentHint: SKILL_ARGUMENT_HINT,
      }),
    );
  }
  for (const template of inputs.promptTemplates ?? []) {
    if (!COMMAND_NAME.test(template.name)) {
      notices.push(invalidName(template.name));
      continue;
    }
    const taken = targets.get(template.name);
    if (taken !== undefined) {
      notices.push({
        code: "prompt_shadowed",
        name: template.name,
        message: `Dropped Prompt Template /${template.name}: ${takenBy(taken)} already uses that name.`,
      });
      continue;
    }
    targets.set(template.name, { kind: "prompt", template });
    entries.push(entryOf(template.name, { kind: "prompt", origin: template.origin }, template));
  }
  const registry: SlashCommandRegistry = Object.freeze({
    entries: Object.freeze(entries),
    lookup: (text: string) => lookup(targets, text),
  });
  return { registry, notices };
}

function entryOf(
  name: string,
  source: SlashCommandSource,
  from: { readonly description: string; readonly argumentHint?: string },
): SlashCommandEntry {
  const frozenSource = Object.freeze(source);
  return Object.freeze(
    from.argumentHint === undefined
      ? { name, source: frozenSource, description: from.description }
      : {
          name,
          source: frozenSource,
          description: from.description,
          argumentHint: from.argumentHint,
        },
  );
}

// `extensionId` is set for an Extension Command and left out for a Prompt Template.
function invalidName(name: string, extensionId?: string): SlashCommandNotice {
  const what =
    extensionId === undefined ? "Prompt Template" : `Extension Command from ${extensionId}`;
  const message = `Skipped ${what} ${JSON.stringify(name)}: a command name is 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit.`;
  return extensionId === undefined
    ? { code: "invalid_name", name, message }
    : { code: "invalid_name", name, extensionId, message };
}

function takenBy(target: Target): string {
  switch (target.kind) {
    case "builtin":
      return "a Built-in Slash Command";
    case "extension":
      return `the Extension Command from ${target.command.extensionId}`;
    case "ambiguous":
      return "more than one Extension Command";
    case "skill":
      return "an earlier Skill";
    case "prompt":
      return "an earlier Prompt Template";
  }
}

const FALLTHROUGH: SlashCommandLookup = { kind: "fallthrough" };

// Splits `/<token> <args>` after `trimStart()`: the token is the first whitespace-delimited word,
// and the arguments are the rest with their leading whitespace removed.
function parse(text: string): { readonly token: string; readonly args: string } | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/")) return undefined;
  const match = /^\/(\S*)\s*([\s\S]*)$/.exec(trimmed);
  if (match === null) return undefined;
  return { token: match[1] ?? "", args: match[2] ?? "" };
}

function lookup(targets: ReadonlyMap<string, Target>, text: string): SlashCommandLookup {
  const parsed = parse(text);
  if (parsed === undefined) return FALLTHROUGH;
  const target = targets.get(parsed.token);
  if (target === undefined) {
    if (parsed.token.startsWith(SKILL_COMMAND_PREFIX)) {
      const skillName = parsed.token.slice(SKILL_COMMAND_PREFIX.length);
      return {
        kind: "unknown_skill",
        name: skillName,
        message:
          skillName === "" ? "Missing Skill name after /skill:." : `Unknown Skill "${skillName}".`,
      };
    }
    return FALLTHROUGH;
  }
  if (target.kind === "ambiguous") {
    const list = target.candidates.map((candidate) => `/${candidate}`).join(", ");
    return {
      kind: "ambiguous_command",
      command: parsed.token,
      candidates: [...target.candidates],
      message: `/${parsed.token} is registered more than once; use one of ${list}.`,
    };
  }
  if (target.kind === "skill") {
    const { name, origin } = target.skill;
    return { kind: "skill", name, origin, args: parsed.args };
  }
  if (target.kind === "prompt") {
    const { name, origin } = target.template;
    return { kind: "prompt", name, origin, args: parsed.args };
  }
  if (target.kind === "extension") {
    return {
      kind: "extension",
      name: target.name,
      extensionId: target.command.extensionId,
      registeredName: target.command.name,
      args: parsed.args,
    };
  }
  const name = target.name;
  const args = parsed.args.trim();
  if (name === "model") return { kind: "builtin", name, reference: args };
  if (name === "thinking") {
    if (args === "") return { kind: "builtin", name };
    if (args === "default") return { kind: "builtin", name, thinkingLevel: null };
    if (isThinkingLevel(args)) return { kind: "builtin", name, thinkingLevel: args };
    return {
      kind: "invalid_args",
      command: name,
      message: `Choose a Thinking Level: ${[...orderedThinkingLevels, "default"].join(", ")}.`,
    };
  }
  if (name === "compact")
    return args === "" ? { kind: "builtin", name } : { kind: "builtin", name, focus: args };
  if (name === "export" || name === "bug-report")
    return args === "" ? { kind: "builtin", name } : { kind: "builtin", name, path: args };
  if (name === "login" || name === "logout") {
    if (args === "") return { kind: "builtin", name };
    if (/\s/.test(args)) {
      return {
        kind: "invalid_args",
        command: name,
        message: `/${name} takes one Model Provider id.`,
      };
    }
    return { kind: "builtin", name, provider: args };
  }
  if (args !== "") {
    return { kind: "invalid_args", command: name, message: `/${name} takes no arguments.` };
  }
  return { kind: "builtin", name };
}

// Formats `/help` output as ephemeral Session notice rows grouped by source (ADR 0014 §1.2, §4.2,
// ADR 0015 §4.4).
export function formatHelpGroups(entries: readonly SlashCommandEntry[]): readonly string[] {
  const builtins = entries.filter((entry) => entry.source.kind === "builtin");
  const extensions = entries.filter((entry) => entry.source.kind === "extension");
  const skills = entries.filter((entry) => entry.source.kind === "skill");
  const prompts = entries.filter((entry) => entry.source.kind === "prompt");

  const formatEntry = (entry: SlashCommandEntry): string => {
    const usage =
      entry.argumentHint === undefined ? `/${entry.name}` : `/${entry.name} ${entry.argumentHint}`;
    const desc = entry.description === "" ? "" : ` — ${entry.description}`;
    const formatSource = (source: SlashCommandSource): string => {
      switch (source.kind) {
        case "builtin":
          return "";
        case "extension":
          return ` (ext:${source.extensionId})`;
        case "skill":
          return source.disableModelInvocation === true
            ? ` (${source.origin}, manual)`
            : ` (${source.origin})`;
        case "prompt":
          return ` (${source.origin})`;
      }
    };
    return `  ${usage}${desc}${formatSource(entry.source)}`;
  };

  const groups: string[] = [];
  if (builtins.length > 0) {
    groups.push(["Built-in commands:", ...builtins.map(formatEntry)].join("\n"));
  }
  if (extensions.length > 0) {
    groups.push(["Extension commands:", ...extensions.map(formatEntry)].join("\n"));
  }
  if (skills.length > 0) {
    groups.push(["Skills:", ...skills.map(formatEntry)].join("\n"));
  }
  if (prompts.length > 0) {
    groups.push(["Prompt templates:", ...prompts.map(formatEntry)].join("\n"));
  }
  return groups;
}

const PACKAGE_SCOPES = [
  ["global", "Global packages:"],
  ["repository", "Repository packages:"],
  ["temporary", "Temporary packages:"],
] as const;

const PACKAGES_HINT =
  "Change Packages with `coding-agent packages install|remove|update`, then run /reload. `coding-agent packages list` shows what is on disk.";

// Formats `/packages` output as ephemeral Session notice rows grouped by Package Scope (ADR 0030
// §5.1). It reads the resolved snapshot only.
export function formatPackageGroups(packages: readonly ResolvedPackageInfo[]): readonly string[] {
  const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const groups = PACKAGE_SCOPES.flatMap(([scope, heading]) => {
    const rows = packages
      .filter((entry) => entry.scope === scope)
      .map(({ redactedIdentity, status, counts }) => {
        const resources = [
          counted(counts.extensions, "extension"),
          counted(counts.skills, "skill"),
          counted(counts.prompts, "prompt"),
        ].join(", ");
        return `  ${redactedIdentity} — ${status} (${resources})`;
      });
    return rows.length === 0 ? [] : [[heading, ...rows].join("\n")];
  });
  return [...(groups.length === 0 ? ["No Packages are configured."] : groups), PACKAGES_HINT];
}
