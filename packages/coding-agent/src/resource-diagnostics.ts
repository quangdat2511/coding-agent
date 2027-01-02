import { homedir } from "node:os";
import type { AssistantMessageDiagnostic } from "@coding-agent/ai";
import { diagnostic, type Redact, sanitizeStage3, withoutControls } from "./diagnostics.ts";
import type { DiscoveryDiagnostic } from "./extensions/discovery.ts";
import type { FailedExtension, SkippedExtension } from "./extensions/loader.ts";
import type { ExtensionProviderConflictDetail } from "./extensions/providers.ts";
import type {
  ExtensionProviderProblem,
  ExtensionVirtualModelsProblem,
} from "./extensions/public.ts";
import type { ExtensionDiagnostic } from "./extensions/runner.ts";
import type { ExtensionToolDiagnostic } from "./extensions/tools.ts";
import type { McpConfigDiagnostic } from "./mcp/config.ts";
import type { McpDiagnosticEvent } from "./mcp/extension.ts";
import type { ModelsFileProblem } from "./models-file.ts";
import type { ListingProblem } from "./models-listing.ts";
import type { ProjectionDiagnostic } from "./projection.ts";
import type { PromptTemplateDiagnostic } from "./prompt-templates.ts";
import type { DirectoryProblem } from "./provider-directory.ts";
import type { SessionNoticeInput } from "./session-controller.ts";
import { shownPath } from "./session-lock.ts";
import type { SettingsError } from "./settings/errors.ts";
import { formatSkillDiagnostic, type SkillDiagnostic } from "./skills.ts";
import type { SlashCommandNotice } from "./slash-commands.ts";
import { redactStoredValue } from "./stored-events.ts";
import type {
  SkillCatalogTruncationDiagnostic,
  SkippedProjectInstructions,
} from "./system-prompt.ts";
import {
  describeKeyBindingProblem,
  describeShortcutConflict,
  type KeyBindingProblem,
  type ShortcutConflict,
} from "./tui-adapter.ts";

// Unified internal ResourceDiagnostic, ResourceCollision, DiagnosticStore, adapters over all 15
// subsystem diagnostic types, and TUI / headless presentation helpers (ADR 0022 §§5, 7).

export type DiagnosticSeverity = "info" | "warning" | "error";
export type DiagnosticPhase = "startup" | "reload" | "runtime";
export type DiagnosticSubsystem =
  | "extension"
  | "skill"
  | "prompt"
  | "command"
  | "settings"
  | "keybindings"
  | "models"
  | "instructions"
  | "projection"
  | "mcp"
  | "package"
  | "ai"
  | "runtime";

// `"theme"` is intentionally excluded (ADR 0022 §5.2).
export type ResourceCollisionType =
  | "extension"
  | "skill"
  | "prompt"
  | "command"
  | "shortcut"
  | "provider"
  | "mcp";

export interface ResourceCollision {
  readonly resourceType: ResourceCollisionType;
  readonly name: string;
  readonly winnerPath?: string;
  readonly loserPath?: string;
  readonly winnerLabel?: string;
  readonly loserLabel?: string;
  readonly winnerSource?: string;
  readonly loserSource?: string;
  readonly resolution?: "skipped" | "renamed";
  readonly renamedTo?: string;
}

export interface ResourceDiagnostic {
  readonly id: string;
  readonly timestamp: number;
  readonly severity: DiagnosticSeverity;
  readonly phase: DiagnosticPhase;
  readonly subsystem: DiagnosticSubsystem;
  readonly code?: string;
  readonly message: string;
  readonly path?: string;
  readonly source?: string;
  readonly origin?: string;
  readonly sessionId?: string;
  readonly fatal?: boolean;
  readonly tool?: "bun" | "git";
  readonly exitCode?: number | null;
  readonly collision?: ResourceCollision;
  readonly ai?: AssistantMessageDiagnostic;
}

export type ResourceDiagnosticInput = Omit<ResourceDiagnostic, "id" | "timestamp"> & {
  readonly timestamp?: number;
};

export interface DiagnosticStoreSnapshot {
  readonly resourceDiagnostics: readonly ResourceDiagnostic[];
  readonly runtimeDiagnostics: readonly ResourceDiagnostic[];
  readonly droppedResourceCount: number;
  readonly droppedRuntimeCount: number;
}

export interface DiagnosticStore {
  replaceResourceDiagnostics(
    items: readonly ResourceDiagnosticInput[],
  ): readonly ResourceDiagnostic[];
  recordResourceDiagnostic(item: ResourceDiagnosticInput): ResourceDiagnostic | undefined;
  recordRuntimeDiagnostic(item: ResourceDiagnosticInput): ResourceDiagnostic;
  snapshot(): DiagnosticStoreSnapshot;
  all(): readonly ResourceDiagnostic[];
}

export interface DiagnosticStoreOptions {
  readonly redact?: Redact;
  readonly now?: () => number;
  readonly maxResourceEntries?: number;
  readonly maxRuntimeEntries?: number;
}

export const MAX_RESOURCE_DIAGNOSTICS = 500;
export const MAX_RUNTIME_DIAGNOSTICS = 200;
export const TUI_STARTUP_NOTICE_CAP = 8;

const IDENTITY_REDACT: Redact = (text) => text;

function sanitizeText(text: string, redact: Redact): string {
  return sanitizeStage3(redact(withoutControls(text)));
}

function sanitizeCollision(collision: ResourceCollision, redact: Redact): ResourceCollision {
  return {
    resourceType: collision.resourceType,
    name: sanitizeText(collision.name, redact),
    ...(collision.winnerPath === undefined
      ? {}
      : { winnerPath: sanitizeText(collision.winnerPath, redact) }),
    ...(collision.loserPath === undefined
      ? {}
      : { loserPath: sanitizeText(collision.loserPath, redact) }),
    ...(collision.winnerLabel === undefined
      ? {}
      : { winnerLabel: sanitizeText(collision.winnerLabel, redact) }),
    ...(collision.loserLabel === undefined
      ? {}
      : { loserLabel: sanitizeText(collision.loserLabel, redact) }),
    ...(collision.winnerSource === undefined
      ? {}
      : { winnerSource: sanitizeText(collision.winnerSource, redact) }),
    ...(collision.loserSource === undefined
      ? {}
      : { loserSource: sanitizeText(collision.loserSource, redact) }),
    ...(collision.resolution === undefined ? {} : { resolution: collision.resolution }),
    ...(collision.renamedTo === undefined
      ? {}
      : { renamedTo: sanitizeText(collision.renamedTo, redact) }),
  };
}

function sanitizeDiagnostic(
  item: ResourceDiagnosticInput,
  id: string,
  timestamp: number,
  redact: Redact,
): ResourceDiagnostic {
  const scrub = (text: string) => sanitizeText(text, redact);
  return {
    id,
    timestamp,
    severity: item.severity,
    phase: item.phase,
    subsystem: item.subsystem,
    ...(item.code === undefined ? {} : { code: item.code }),
    message: scrub(item.message),
    ...(item.path === undefined ? {} : { path: scrub(item.path) }),
    ...(item.source === undefined ? {} : { source: scrub(item.source) }),
    ...(item.origin === undefined ? {} : { origin: scrub(item.origin) }),
    ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
    ...(item.fatal === undefined ? {} : { fatal: item.fatal }),
    ...(item.tool === undefined ? {} : { tool: item.tool }),
    ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
    ...(item.collision === undefined
      ? {}
      : { collision: sanitizeCollision(item.collision, redact) }),
    ...(item.ai === undefined ? {} : { ai: redactStoredValue(item.ai, scrub) }),
  };
}

export function createDiagnosticStore(options: DiagnosticStoreOptions = {}): DiagnosticStore {
  const redact = options.redact ?? IDENTITY_REDACT;
  const now = options.now ?? (() => Date.now());
  const maxResourceEntries = Math.max(0, options.maxResourceEntries ?? MAX_RESOURCE_DIAGNOSTICS);
  const maxRuntimeEntries = Math.max(1, options.maxRuntimeEntries ?? MAX_RUNTIME_DIAGNOSTICS);

  let nextSequence = 0;
  let resourceDiagnostics: ResourceDiagnostic[] = [];
  let droppedResourceCount = 0;
  const runtimeDiagnostics: ResourceDiagnostic[] = [];
  let droppedRuntimeCount = 0;

  const createEntry = (item: ResourceDiagnosticInput): ResourceDiagnostic => {
    nextSequence += 1;
    return sanitizeDiagnostic(item, `diag-${nextSequence}`, item.timestamp ?? now(), redact);
  };

  return {
    replaceResourceDiagnostics(items) {
      const kept = items.slice(0, maxResourceEntries).map(createEntry);
      resourceDiagnostics = kept;
      droppedResourceCount = Math.max(0, items.length - maxResourceEntries);
      return [...resourceDiagnostics];
    },
    recordResourceDiagnostic(item) {
      if (resourceDiagnostics.length >= maxResourceEntries) {
        droppedResourceCount += 1;
        return undefined;
      }
      const entry = createEntry(item);
      resourceDiagnostics.push(entry);
      return entry;
    },
    recordRuntimeDiagnostic(item) {
      const entry = createEntry({ ...item, phase: "runtime" });
      if (runtimeDiagnostics.length >= maxRuntimeEntries) {
        runtimeDiagnostics.shift();
        droppedRuntimeCount += 1;
      }
      runtimeDiagnostics.push(entry);
      return entry;
    },
    snapshot() {
      return {
        resourceDiagnostics: [...resourceDiagnostics],
        runtimeDiagnostics: [...runtimeDiagnostics],
        droppedResourceCount,
        droppedRuntimeCount,
      };
    },
    all() {
      return [...resourceDiagnostics, ...runtimeDiagnostics];
    },
  };
}

// --- Subsystem adapters (all 15 existing strongly-typed diagnostic types + AI & MCP runtime) ---

export interface CollisionWinnerContext {
  readonly path?: string;
  readonly label?: string;
  readonly source?: string;
}

export type ExtensionProviderConflict = ExtensionProviderConflictDetail;

const DUPLICATE_EXTENSION_ID_PATTERN = /Duplicate (?:built-in )?extension id "([^"]+)"/;

function extractQuotedName(message: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(message);
  return match?.[1];
}

export function extractDuplicateExtensionId(message: string): string | undefined {
  return extractQuotedName(message, DUPLICATE_EXTENSION_ID_PATTERN);
}

function extensionCollisionOf(
  code: string,
  text: string,
  path: string,
  source: string,
  winner?: CollisionWinnerContext,
): ResourceCollision | undefined {
  if (code !== "duplicate_extension_id") return undefined;
  return {
    resourceType: "extension",
    name: extractDuplicateExtensionId(text) ?? path,
    ...(winner?.path === undefined ? {} : { winnerPath: winner.path }),
    ...(winner?.label === undefined ? {} : { winnerLabel: winner.label }),
    ...(winner?.source === undefined ? {} : { winnerSource: winner.source }),
    loserPath: path,
    loserSource: source,
    resolution: "skipped",
  };
}

// 1. Extensions discovery (`DiscoveryDiagnostic`)
export function fromDiscoveryDiagnostic(
  diag: DiscoveryDiagnostic,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  const message = diag.message.includes(diag.path)
    ? diag.message
    : `Extension candidate ${diag.path} ${diag.fatal || phase === "reload" ? "failed to load" : "skipped"}: ${diag.message}`;
  return {
    severity: diag.fatal ? "error" : "warning",
    phase,
    subsystem: "extension",
    code: diag.code,
    message,
    path: diag.path,
    source: diag.source,
    fatal: diag.fatal,
  };
}

// 2. Extensions loader (`FailedExtension`, `SkippedExtension`, `replacedBuiltins`)
export function fromFailedExtension(
  entry: FailedExtension,
  phase: "startup" | "reload",
  winner?: CollisionWinnerContext,
): ResourceDiagnosticInput {
  const collision = extensionCollisionOf(
    entry.code,
    entry.message,
    entry.path,
    resourceSourceLabel(entry),
    winner,
  );
  const message = entry.message.includes(entry.path)
    ? entry.message
    : `Extension ${entry.path} failed to load and was skipped: ${entry.message}`;
  return {
    severity: "error",
    phase,
    subsystem: "extension",
    code: entry.code,
    message,
    path: entry.path,
    source: resourceSourceLabel(entry),
    fatal: entry.fatal,
    ...(collision === undefined ? {} : { collision }),
  };
}

export function fromSkippedExtension(
  entry: SkippedExtension,
  phase: "startup" | "reload",
  winner?: CollisionWinnerContext,
): ResourceDiagnosticInput {
  const collision = extensionCollisionOf(
    entry.code,
    entry.reason,
    entry.path,
    resourceSourceLabel(entry),
    winner,
  );
  const message = entry.reason.includes(entry.path)
    ? entry.reason
    : `Extension ${entry.path} skipped: ${entry.reason}`;
  return {
    severity: "warning",
    phase,
    subsystem: "extension",
    code: entry.code,
    message,
    path: entry.path,
    source: resourceSourceLabel(entry),
    ...(collision === undefined ? {} : { collision }),
  };
}

export function fromReplacedBuiltin(
  builtinId: string,
  phase: "startup" | "reload",
  replacedBy?: string,
): ResourceDiagnosticInput {
  return {
    severity: "info",
    phase,
    subsystem: "extension",
    code: "replaced_builtin",
    message:
      replacedBy === undefined
        ? `Built-in extension "${builtinId}" was replaced by a User Extension.`
        : `Built-in extension "${builtinId}" was replaced by "${replacedBy}".`,
    source: "builtin",
    origin: builtinId,
  };
}

// 3. Extensions runner (`ExtensionDiagnostic`)
export function fromExtensionDiagnostic(
  diag: ExtensionDiagnostic,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: diag.level,
    phase: "runtime",
    subsystem: "extension",
    code: diag.hook,
    message: diag.message,
    origin: diag.extensionId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

// 4. Extensions tools (`ExtensionToolDiagnostic`)
export function fromExtensionToolDiagnostic(
  diag: ExtensionToolDiagnostic,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: diag.level,
    phase: "runtime",
    subsystem: "extension",
    code: "tool_diagnostic",
    message: `tool "${diag.toolName}": ${diag.message}`,
    origin: diag.extensionId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

// 5. Extensions providers (`ExtensionProviderProblem`, `ExtensionVirtualModelsProblem`, provider conflict)
function fromExtensionModelProblem(
  problem: ExtensionProviderProblem | ExtensionVirtualModelsProblem,
  extensionId: string,
  phase: DiagnosticPhase,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: "error",
    phase,
    subsystem: "models",
    code: problem.code,
    message: problem.path ? `${problem.path}: ${problem.message}` : problem.message,
    source: "extension",
    origin: extensionId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

export function fromExtensionProviderProblem(
  problem: ExtensionProviderProblem,
  extensionId: string,
  phase: DiagnosticPhase,
  sessionId?: string,
): ResourceDiagnosticInput {
  return fromExtensionModelProblem(problem, extensionId, phase, sessionId);
}

export function fromExtensionVirtualModelsProblem(
  problem: ExtensionVirtualModelsProblem,
  extensionId: string,
  phase: DiagnosticPhase,
  sessionId?: string,
): ResourceDiagnosticInput {
  return fromExtensionModelProblem(problem, extensionId, phase, sessionId);
}

export function fromExtensionProviderConflict(
  conflict: ExtensionProviderConflict,
  phase: DiagnosticPhase,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "models",
    code: "provider_conflict",
    message: conflict.message,
    source: "extension",
    origin: conflict.loserExtensionId,
    ...(sessionId === undefined ? {} : { sessionId }),
    collision: {
      resourceType: "provider",
      name: conflict.providerId,
      winnerLabel: conflict.winnerExtensionId,
      loserLabel: conflict.loserExtensionId,
      resolution: "skipped",
    },
  };
}

// 6. Projection (`ProjectionDiagnostic`)
export function fromProjectionDiagnostic(
  diag: ProjectionDiagnostic,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase: "runtime",
    subsystem: "projection",
    code: "tool_renderer",
    message: `tool "${diag.toolName}": ${diag.message}`,
    origin: diag.extensionId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

// A Package's resource is named by its redacted Canonical Identity (ADR 0030 §7.1).
export function resourceSourceLabel(resource: {
  readonly source: string;
  readonly packageOrigin?: { readonly id: string };
}): string {
  return resource.packageOrigin === undefined
    ? resource.source
    : `package:${resource.packageOrigin.id}`;
}

// 7. Skills (`SkillDiagnostic`)
export function fromSkillDiagnostic(
  diag: SkillDiagnostic,
  phase: "startup" | "reload",
  winnerSource?: string,
): ResourceDiagnosticInput {
  const skillName =
    diag.code === "collision"
      ? (extractQuotedName(diag.message, /^Skill "([^"]+)"/) ?? diag.path)
      : undefined;
  return {
    severity: diag.severity,
    phase,
    subsystem: "skill",
    code: diag.code,
    message: formatSkillDiagnostic(diag),
    path: diag.path,
    source: resourceSourceLabel(diag),
    ...(diag.extensionId === undefined ? {} : { origin: diag.extensionId }),
    fatal: diag.fatal,
    ...(skillName === undefined
      ? {}
      : {
          collision: {
            resourceType: "skill",
            name: skillName,
            ...(diag.winnerPath === undefined ? {} : { winnerPath: diag.winnerPath }),
            loserPath: diag.path,
            ...(winnerSource === undefined ? {} : { winnerSource }),
            loserSource: resourceSourceLabel(diag),
            resolution: "skipped",
          },
        }),
  };
}

// 8. Skill Catalog truncation (`SkillCatalogTruncationDiagnostic`)
export function fromSkillCatalogTruncationDiagnostic(
  diag: SkillCatalogTruncationDiagnostic,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "skill",
    code: "skill_catalog_truncated",
    message: diag.message,
  };
}

// 9. Skipped Project Instructions (`SkippedProjectInstructions`)
export function fromSkippedProjectInstructions(
  skipped: SkippedProjectInstructions,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "instructions",
    code: "skipped_project_instructions",
    message: `Project Instructions candidate ${skipped.path} skipped: ${skipped.reason}`,
    path: skipped.path,
  };
}

// 10. Prompt Templates (`PromptTemplateDiagnostic`)
export function fromPromptTemplateDiagnostic(
  diag: PromptTemplateDiagnostic,
  phase: "startup" | "reload",
  winnerSource?: string,
): ResourceDiagnosticInput {
  const templateName =
    diag.code === "collision"
      ? (extractQuotedName(diag.message, /^Prompt Template \/([^\s]+)/) ?? diag.path)
      : undefined;
  return {
    severity: diag.fatal ? "error" : "warning",
    phase,
    subsystem: "prompt",
    code: diag.code,
    message: diag.message,
    path: diag.path,
    source: resourceSourceLabel(diag),
    fatal: diag.fatal,
    ...(templateName === undefined
      ? {}
      : {
          collision: {
            resourceType: "prompt",
            name: `/${templateName}`,
            ...(diag.winnerPath === undefined ? {} : { winnerPath: diag.winnerPath }),
            loserPath: diag.path,
            ...(winnerSource === undefined ? {} : { winnerSource }),
            loserSource: resourceSourceLabel(diag),
            resolution: "skipped",
          },
        }),
  };
}

// 11. Slash Commands (`SlashCommandNotice`)
export function fromSlashCommandNotice(
  notice: SlashCommandNotice,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  let collision: ResourceCollision | undefined;
  switch (notice.code) {
    case "extension_shadowed_by_builtin":
      collision = {
        resourceType: "command",
        name: `/${notice.name}`,
        winnerLabel: `built-in /${notice.name}`,
        loserLabel: notice.extensionId ?? "extension",
        resolution: "skipped",
      };
      break;
    case "extension_renamed":
      collision = {
        resourceType: "command",
        name: `/${notice.name}`,
        winnerLabel: `/${notice.name}`,
        loserLabel: notice.extensionId ?? "extension",
        resolution: "renamed",
        ...(notice.renamedTo === undefined ? {} : { renamedTo: `/${notice.renamedTo}` }),
      };
      break;
    case "skill_shadowed":
      collision = {
        resourceType: "command",
        name: `/skill:${notice.name}`,
        winnerLabel: "earlier command",
        loserLabel: `Skill /skill:${notice.name}`,
        resolution: "skipped",
      };
      break;
    case "prompt_shadowed":
      collision = {
        resourceType: "command",
        name: `/${notice.name}`,
        winnerLabel: "earlier command",
        loserLabel: `Prompt Template /${notice.name}`,
        resolution: "skipped",
      };
      break;
    case "invalid_name":
      break;
  }
  return {
    severity: "warning",
    phase,
    subsystem: "command",
    code: notice.code,
    message: notice.message,
    ...(notice.extensionId === undefined ? {} : { origin: notice.extensionId }),
    ...(collision === undefined ? {} : { collision }),
  };
}

// 12. Settings (`SettingsError`)
export function fromSettingsError(
  error: SettingsError,
  phase: DiagnosticPhase,
  path?: string,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: error.kind === "write" ? "error" : "warning",
    phase,
    subsystem: "settings",
    code: error.kind,
    message: error.message,
    ...(path === undefined ? {} : { path }),
    ...(error.scope === undefined ? {} : { source: error.scope }),
    ...(error.key === undefined ? {} : { origin: error.key }),
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

// 13. Keybindings & Shortcuts (`KeyBindingProblem`, `ShortcutConflict`, Keybindings file notice)
export function fromKeyBindingProblem(
  problem: KeyBindingProblem,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "keybindings",
    code: problem.kind,
    message: describeKeyBindingProblem(problem),
    ...(problem.kind === "conflict"
      ? {
          collision: {
            resourceType: "shortcut",
            name: `${problem.key} (${problem.context})`,
            winnerLabel: problem.winner,
            loserLabel: problem.loser,
            resolution: "skipped",
          },
        }
      : {}),
  };
}

export function fromShortcutConflict(
  conflict: ShortcutConflict,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  const isCollision = conflict.reason === "builtin" || conflict.reason === "fixed";
  return {
    severity: "warning",
    phase,
    subsystem: "keybindings",
    code: conflict.reason,
    message: describeShortcutConflict(conflict),
    origin: conflict.command,
    ...(isCollision
      ? {
          collision: {
            resourceType: "shortcut",
            name: conflict.key,
            winnerLabel:
              conflict.winner ?? (conflict.reason === "fixed" ? "reserved Prompt key" : "built-in"),
            loserLabel: conflict.command,
            resolution: "skipped",
          },
        }
      : {}),
  };
}

export function fromKeybindingsFileNotice(
  notice: string,
  path: string,
  phase: "startup" | "reload",
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "keybindings",
    code: "keybindings_file",
    message: notice,
    path,
    source: "user",
  };
}

// 14. Models / Directory / Listing (`ModelsFileProblem`, `DirectoryProblem`, `ListingProblem`)
export function fromModelsFileProblem(
  problem: ModelsFileProblem,
  phase: "startup" | "reload" = "startup",
): ResourceDiagnosticInput {
  return {
    severity: "error",
    phase,
    subsystem: "models",
    code: problem.code,
    message: problem.message,
    path: problem.path,
    source: "user",
    ...(problem.providerId === undefined ? {} : { origin: problem.providerId }),
  };
}

export function fromDirectoryProblem(
  problem: DirectoryProblem,
  phase: "startup" | "reload" = "startup",
): ResourceDiagnosticInput {
  return {
    severity: problem.blocking ? "error" : "warning",
    phase,
    subsystem: "models",
    code: problem.code,
    message: problem.message,
    source: problem.source,
    ...(problem.providerId === undefined ? {} : { origin: problem.providerId }),
    fatal: problem.blocking,
  };
}

export function fromListingProblem(
  problem: ListingProblem,
  phase: "startup" | "reload" = "startup",
): ResourceDiagnosticInput {
  return {
    severity: problem.severity,
    phase,
    subsystem: "models",
    code: problem.code,
    message: problem.message,
    source: problem.source,
    ...(problem.provider === null ? {} : { origin: problem.provider }),
    fatal: problem.blocking,
  };
}

// 15. MCP (`McpConfigDiagnostic` + runtime `McpDiagnosticEvent`)
export function fromMcpConfigDiagnostic(
  diag: McpConfigDiagnostic,
  phase: "startup" | "reload",
  path?: string,
): ResourceDiagnosticInput {
  return {
    severity: "warning",
    phase,
    subsystem: "mcp",
    code: "mcp_config",
    message: diag.message,
    source: diag.scope,
    ...(diag.server === undefined ? {} : { origin: diag.server }),
    ...(path === undefined ? {} : { path }),
  };
}

export function fromMcpDiagnosticEvent(
  event: McpDiagnosticEvent,
  sessionId?: string,
): ResourceDiagnosticInput {
  return {
    severity: event.severity,
    phase: event.phase,
    subsystem: "mcp",
    code: event.code,
    message: event.message,
    ...(event.scope === undefined ? {} : { source: event.scope }),
    ...(event.server === undefined ? {} : { origin: event.server }),
    ...(event.path === undefined ? {} : { path: event.path }),
    ...(sessionId === undefined || event.phase !== "runtime" ? {} : { sessionId }),
  };
}

// 16. Package manager (`PackageDiagnosticInput`, ADR 0030 §7.1)
export interface PackageDiagnosticInput {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly source?: string;
  readonly origin?: string;
  readonly fatal?: boolean;
  readonly tool?: "bun" | "git";
  readonly exitCode?: number | null;
}

export function fromPackageDiagnostic(
  diag: PackageDiagnosticInput,
  phase: DiagnosticPhase,
): ResourceDiagnosticInput {
  return {
    severity: diag.severity,
    phase,
    subsystem: "package",
    code: diag.code,
    message: diag.message,
    ...(diag.path === undefined ? {} : { path: diag.path }),
    ...(diag.source === undefined ? {} : { source: diag.source }),
    ...(diag.origin === undefined ? {} : { origin: diag.origin }),
    ...(diag.fatal === undefined ? {} : { fatal: diag.fatal }),
    ...(diag.tool === undefined ? {} : { tool: diag.tool }),
    ...(diag.exitCode === undefined ? {} : { exitCode: diag.exitCode }),
  };
}

// AI diagnostics (`AssistantMessageDiagnostic` from `@coding-agent/ai`, ADR 0022 §6)
export function fromAssistantMessageDiagnostic(
  diag: AssistantMessageDiagnostic,
  sessionId?: string,
): ResourceDiagnosticInput {
  const provider = typeof diag.details?.provider === "string" ? diag.details.provider : undefined;
  return {
    severity: diag.error !== undefined ? "error" : "warning",
    phase: "runtime",
    subsystem: "ai",
    code: diag.type,
    message: diag.error?.message ?? diag.type,
    ...(provider === undefined ? {} : { origin: provider }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ai: diag,
  };
}

// --- TUI & Headless presentation (ADR 0022 §7) ---

const COLLISION_TYPE_LABELS: Readonly<Record<ResourceCollisionType, string>> = {
  extension: "Extension",
  skill: "Skill",
  prompt: "Prompt Template",
  command: "Slash Command",
  shortcut: "Shortcut",
  provider: "Model Provider",
  mcp: "MCP Server",
};

function formatEndpoint(
  path: string | undefined,
  label: string | undefined,
  source: string | undefined,
  fallback: string,
  homeDir: string,
  platform: NodeJS.Platform,
): string {
  const base = path !== undefined ? shownPath(path, homeDir, platform) : (label ?? fallback);
  return source !== undefined && source.length > 0 ? `${base} [${source}]` : base;
}

interface GroupedCollision {
  readonly resourceType: ResourceCollisionType;
  readonly name: string;
  readonly severity: "warning" | "error";
  readonly entries: ResourceCollision[];
}

function formatCollisionGroup(
  group: GroupedCollision,
  homeDir: string,
  platform: NodeJS.Platform,
): SessionNoticeInput {
  const first = group.entries[0];
  const header = `${COLLISION_TYPE_LABELS[group.resourceType]} "${group.name}" collision:`;
  const lines: string[] = [header];

  const winner =
    first === undefined
      ? group.name
      : formatEndpoint(
          first.winnerPath,
          first.winnerLabel,
          first.winnerSource,
          group.name,
          homeDir,
          platform,
        );
  lines.push(`  ✓ ${winner}`);

  const seenLosers = new Set<string>();
  for (const entry of group.entries) {
    const loser = formatEndpoint(
      entry.loserPath,
      entry.loserLabel,
      entry.loserSource,
      group.name,
      homeDir,
      platform,
    );
    const suffix =
      entry.resolution === "renamed" && entry.renamedTo !== undefined
        ? `(renamed -> ${entry.renamedTo})`
        : "(skipped)";
    const line = `  ✗ ${loser} ${suffix}`;
    if (seenLosers.has(line)) continue;
    seenLosers.add(line);
    lines.push(line);
  }

  return { text: lines.join("\n"), tone: "warning" };
}

export interface FormatTuiNoticesOptions {
  readonly homeDir?: string;
  readonly cap?: number;
  readonly platform?: NodeJS.Platform;
}

export function formatTuiDiagnosticNotices(
  diagnostics: readonly ResourceDiagnostic[],
  options: FormatTuiNoticesOptions = {},
): readonly SessionNoticeInput[] {
  const homeDir = options.homeDir ?? homedir();
  const cap = Math.max(0, options.cap ?? TUI_STARTUP_NOTICE_CAP);
  const platform = options.platform ?? process.platform;

  const errorNotices: SessionNoticeInput[] = [];
  const warningNotices: SessionNoticeInput[] = [];
  const collisionGroups = new Map<string, GroupedCollision>();
  const collisionOrder: string[] = [];

  for (const item of diagnostics) {
    if (item.severity === "info") continue;
    if (item.collision !== undefined) {
      const key = `${item.collision.resourceType}\0${item.collision.name}`;
      const existing = collisionGroups.get(key);
      if (existing === undefined) {
        collisionGroups.set(key, {
          resourceType: item.collision.resourceType,
          name: item.collision.name,
          severity: item.severity,
          entries: [item.collision],
        });
        collisionOrder.push(key);
      } else {
        existing.entries.push(item.collision);
        if (item.severity === "error" && existing.severity !== "error") {
          collisionGroups.set(key, { ...existing, severity: "error" });
        }
      }
      continue;
    }
    if (item.severity === "error") {
      errorNotices.push({ text: item.message, tone: "error" });
    } else {
      warningNotices.push({ text: item.message, tone: "warning" });
    }
  }

  const collisionNotices: SessionNoticeInput[] = [];
  for (const key of collisionOrder) {
    const group = collisionGroups.get(key);
    if (group !== undefined) collisionNotices.push(formatCollisionGroup(group, homeDir, platform));
  }

  // Priority order (ADR 0022 §7.1): error -> collision -> warning (`info` hidden).
  const ordered = [...errorNotices, ...collisionNotices, ...warningNotices];
  if (ordered.length <= cap) return ordered;

  const omitted = ordered.length - cap;
  return [
    ...ordered.slice(0, cap),
    {
      text: `... and ${omitted} more diagnostics (run /debug to view all)`,
      tone: "meta",
    },
  ];
}

const singleLine = (text: string): string => text.replace(/[\r\n\t\u2028\u2029]+/g, " ").trim();

export interface FormatHeadlessDiagnosticOptions {
  readonly redact?: Redact;
}

export function formatHeadlessDiagnosticLine(
  item: Pick<ResourceDiagnostic, "severity" | "message">,
  options: FormatHeadlessDiagnosticOptions = {},
): string | undefined {
  if (item.severity === "info") return undefined;
  const redact = options.redact ?? IDENTITY_REDACT;
  const cleaned = singleLine(sanitizeText(item.message, redact));
  return cleaned.length === 0 ? undefined : diagnostic(cleaned);
}
