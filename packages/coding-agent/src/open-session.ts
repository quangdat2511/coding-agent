import { homedir } from "node:os";
import { resolveCacheRetention, type ThinkingLevel } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import type { ChildProcessLauncher, ToolAcquirer } from "@coding-agent/tools";
import {
  type AgentRunExtensionsBinding,
  type AgentRunSkillsBinding,
  type AgentRunsConfig,
  type PreparedAgentRuns,
  prepareAgentRuns as prepareRealAgentRuns,
  type SessionSelection,
  sessionRunModelOf,
  virtualRunModelOf,
} from "./agent-run-factory.ts";
import { writeBugReport, writeDebugLog } from "./bug-report.ts";
import { BUILD_INFO } from "./build-info.ts";
import type { WarmingClock } from "./cache-warmer.ts";
import { systemClock } from "./clock-and-ids.ts";
import { pickLatest } from "./continue-latest.ts";
import { readCredentialsFile } from "./credentials-file.ts";
import { messageOf, type Redact, redactValue } from "./diagnostics.ts";
import { createExtensionUiStore } from "./extension-ui.ts";
import type { StoredExtensionEntry } from "./extensions/entries.ts";
import type {
  ExtensionCommandCompletionItem,
  ExtensionNotifyLevel,
  ExtensionTone,
} from "./extensions/public.ts";
import {
  createStartupExtensionRuntime,
  type ExtensionRuntimeLoadDiagnostics,
  type HostedBuiltinExtension,
  type StartupExtensionRuntime,
} from "./extensions/runtime.ts";
import type { ExtensionToolRenderers } from "./extensions/tools.ts";
import { createProjectExtensionTrustGate } from "./extensions/trust.ts";
import { watchGitBranch } from "./git-branch-watcher.ts";
import { type InstallTelemetryReporter, reportInstallTelemetry } from "./install-telemetry.ts";
import type { InteractiveArgs } from "./interactive-args.ts";
import type { KeybindingsFile } from "./keybindings-file.ts";
import {
  finalizeClientMcpServers,
  type McpServerConfig,
  parseClientMcpServers,
} from "./mcp/config.ts";
import {
  CLIENT_MCP_DISABLED_NOTICE,
  CLIENT_MCP_REPLACED_NOTICE,
  createDisabledMcpDiagnosticsSnapshot,
  createMcpExtension,
  MCP_EXTENSION_ID,
  type McpDiagnosticsSnapshot,
} from "./mcp/extension.ts";
import { createMcpGatedResource } from "./mcp/trust.ts";
import { providerOfModelReference, resolveModelReference } from "./model-reference.ts";
import { keptScopedModelPositions, liveModelSettings } from "./model-settings.ts";
import { openBrowser } from "./open-browser.ts";
import { createSessionPackages, repositoryTrustStatusOf } from "./packages/session-packages.ts";
import { discoverPromptTemplates } from "./prompt-templates.ts";
import {
  findModel,
  modelInventoryOf,
  type ProviderDirectoryStartup,
  prepareDirectoryStartup,
} from "./provider-directory.ts";
import { createProviderLogins, type ProviderLoginsOptions } from "./provider-logins.ts";
import {
  createDiagnosticStore,
  type DiagnosticStore,
  extractDuplicateExtensionId,
  fromAssistantMessageDiagnostic,
  fromDirectoryProblem,
  fromDiscoveryDiagnostic,
  fromExtensionDiagnostic,
  fromExtensionProviderConflict,
  fromExtensionToolDiagnostic,
  fromFailedExtension,
  fromKeybindingsFileNotice,
  fromMcpDiagnosticEvent,
  fromPromptTemplateDiagnostic,
  fromReplacedBuiltin,
  fromSettingsError,
  fromSkillCatalogTruncationDiagnostic,
  fromSkillDiagnostic,
  fromSkippedExtension,
  fromSkippedProjectInstructions,
  type ResourceDiagnosticInput,
  resourceSourceLabel,
} from "./resource-diagnostics.ts";
import { type PickedSession, type ReadSession, resumeSession } from "./resume-session.ts";
import { effectiveTransportRetryBound } from "./retry-settings.ts";
import type { RpcMcpServers } from "./rpc/protocol.ts";
import {
  type CredentialSnapshot,
  type ModelId,
  RUN_LIMITS_BY_PROFILE,
  resolveGivenModel,
  resolveModelSettings,
  resolveWorkspaceSettings,
  type SelectedModel,
  type WorkspaceSettings,
} from "./run-config.ts";
import { savedSessionName } from "./saved-session.ts";
import { createScopedModels, type ScopedModelId, scopedModelsNotice } from "./scoped-models.ts";
import { pickSessionById } from "./session-by-id.ts";
import {
  createSessionController,
  type NamePhysicalSession,
  type OpenedSession,
  type SessionController,
  type SessionNoticeInput,
} from "./session-controller.ts";
import { createSessionExporter } from "./session-export.ts";
import { createSessionFile, noLongerSavedNotice } from "./session-file.ts";
import {
  createSessionLocks,
  type HeldLock,
  otherHoldersNotice,
  ownerRecord,
  type SessionLocks,
  shownPath,
  unsavedSessionsNotice,
} from "./session-lock.ts";
import {
  type CheckedModel,
  type DefaultModel,
  modelProblemMessage,
  type OpeningModel,
  resolveSessionModel,
} from "./session-model.ts";
import { projectSessionModelList } from "./session-model-list.ts";
import { sessionNamer } from "./session-name.ts";
import {
  createSessionSwitcher,
  type InteractiveSessionSwitcher,
  skillCatalogNotice,
  skippedInstructionsNotices,
} from "./session-switcher.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import {
  type DiskSettingsManagerOptions,
  GLOBAL_SETTINGS_LABEL,
  REPO_SETTINGS_LABEL,
  SettingsManager,
} from "./settings/manager.ts";
import { reloadSettingsNotices } from "./settings/reload.ts";
import { createProjectSettingsTrustGate } from "./settings/trust.ts";
import {
  discoverSkills,
  mergeDiscoveredSkills,
  type Skill,
  type SkillDiscoveryResult,
} from "./skills.ts";
import { createLocalTelemetryTrace } from "./telemetry/local-trace.ts";
import {
  openingThinkingLevel,
  requestedOpeningLevel,
  supportedThinkingLevels,
  unsupportedThinkingLevel,
} from "./thinking-level.ts";
import { resolveBuiltInTools } from "./tools-settings.ts";
import { startInteractiveProjectTrust } from "./trust/interactive.ts";
import type { ProjectTrust } from "./trust/project-trust.ts";
import { createVirtualModelRouter } from "./virtual-model-routing.ts";
import { gitThrough, type OpenedWorktree, openWorktree } from "./worktree.ts";
import {
  type ClosedWorktree,
  cleanUpWorktree,
  removalGuardFor,
  waitForRemoval,
} from "./worktree-removal.ts";

// `openSession` (ADR 0025 §2) builds one Session for a Client: everything from the credentials to
// the Session Controller. It prints nothing, reads no terminal and picks no exit code. It returns
// the controller with one `close()`, or a refusal, which has released the lock and stopped what was
// started. It keeps a Worktree that the opening created, except when `--model` or `--thinking` is
// wrong.
//
// The Session runs under the `ask` Approval Policy and applies the default Run Limits to each Agent
// Run. From the Session's creation until it ends, it holds the Session lock in the Repository
// Root's sessions folder under CODING_AGENT_HOME (ADR 0009 §5), and saves the Session to its
// Session file there from its first Coding Task on. With `--worktree`, that root is inside a
// Worktree of its own (ADR 0009 §6), which `close()` removes when nothing in it would be lost. With
// `--continue`, the Session is the newest one saved for that root, and with `--session`, the one
// with that id, whose own root becomes the Repository Root. Either goes on in its own file. With
// `--worktree <name>`, either one, or `--resume`, reads the Worktree's own Sessions, and a Worktree
// whose folder and branch are both gone is refused rather than created (§6.10). The Client can
// switch to a new Session or another saved one of the same root, through the Session Controller.
// Without `--model`, the model comes from the source that ADR 0009 §9.5 picks, and the Session
// opens with no model when no source gives a usable one. One Settings Manager holds the Effective
// Settings from the start until `close()`, and a problem in a Settings File is a startup notice.

// What a Client's own keys come from. A Client without keys gives none.
export interface ClientKeybindings {
  // The Keybindings File as it was at the start.
  readonly file: KeybindingsFile;
  // Reads it again, on each `/reload`.
  readonly reload: () => Promise<KeybindingsFile>;
}

export interface OpenSessionOptions {
  // Replaces the Local Telemetry Trace, for tests.
  readonly telemetry?: TelemetryContext;
  readonly installTelemetryReporter?: InstallTelemetryReporter;
  readonly args: InteractiveArgs;
  // Whether the Client can answer Extension Dialogs, which `ctx.hasUI` says (ADR 0025 §4.2): true
  // for the Full-screen TUI. When it is false, each dialog gets its no-answer value at once.
  readonly hasUI: boolean;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials?: CredentialSnapshot;
  // Aborting it while the Session opens refuses the opening with `cancelled`. Once the Session is
  // open, the Client stops the controller itself, and `close()` keeps the Worktree.
  readonly signal: AbortSignal;
  // Starts every bash and Verification child, so it must come from the hardened entry point.
  readonly launcher: ChildProcessLauncher;
  // One line for a person about what the opening waits for.
  readonly onProgress: (message: string) => void;
  // Called once the starting checkout and the Session flags are resolved, before the lock, the
  // Worktree and the Extensions. A message that it returns refuses the opening with
  // `client_refused`.
  readonly beforeOpening?: () => string | undefined;
  readonly keybindings?: ClientKeybindings;
  // Called each time a `/reload` starts to load the Extensions again.
  readonly onReload?: () => void;
  // Seam for tests: what prepares the Session's Agent Runs.
  readonly prepareAgentRuns?: (
    config: AgentRunsConfig,
    launcher: ChildProcessLauncher,
    env: Readonly<Record<string, string | undefined>>,
    cwd: string,
    extensions?: AgentRunExtensionsBinding,
    skills?: AgentRunSkillsBinding,
  ) => Promise<PreparedAgentRuns>;
  // Issues a new Session's id, which also names its lock. Defaults to a UUIDv4.
  readonly newSessionId?: () => string;
  // Built-in Extensions loaded after `builtin:mcp` and before User Extensions (ADR 0011 §2.2).
  readonly builtins?: readonly HostedBuiltinExtension[];
  readonly createSettingsManager?: (
    options: DiskSettingsManagerOptions,
  ) => Promise<SettingsManager>;
  // Overrides the home directory used for `~/.agents/skills/` discovery, for tests.
  readonly userHome?: string;
  // Schedules Cache Warming refreshes. Defaults to the monotonic system clock.
  readonly cacheWarmingClock?: WarmingClock;
  // Whether the Client shows the dialogs of `/login` and `/logout`. Only the TUI does. Without them,
  // both commands are refused with a sentence that names `coding-agent auth login` (ADR 0025 §9).
  readonly loginDialogs?: boolean;
  // False where the Client keeps one Session for each process, as RPC mode does (ADR 0025 §1):
  // `/new` then reaches the Client as the Client Action `new_session`. Defaults to true.
  readonly switchesSessions?: boolean;
  readonly parentId?: string;
  // Replace the browser and the sign-in flows of `/login`, for tests.
  readonly openBrowser?: ProviderLoginsOptions["openBrowser"];
  readonly loginRunners?: ProviderLoginsOptions["runners"];
  // Seam for cross-platform tests of the post-composition Built-in Tool filter.
  readonly platform?: NodeJS.Platform;
  // Optional central DiagnosticStore seam for inspection and tests (ADR 0022 §5.3).
  readonly diagnosticStore?: DiagnosticStore;
  // Optional callback receiving the redacted MCP diagnostics snapshot reader (ADR 0022 §7.3).
  readonly onMcpDiagnosticsSnapshot?: (getSnapshot: () => McpDiagnosticsSnapshot) => void;
  // Whether each Agent Run waits until every MCP Server has connected or failed, also after a
  // `/reload` (ADR 0025 §8). Every Client except the TUI sets it, and the TUI's runs start at once.
  // With `signIn: false`, for one-shot mode where nobody can run `/mcp login`, a server that needs
  // sign-in counts as failed (ADR 0026 §5).
  readonly waitForMcp?: { readonly signIn: boolean };
  // False where the Client has a UI but cannot show a text field, as ACP in an editor without forms
  // (ADR 0028 §6), so that `/mcp login` waits for the browser instead of cancelling itself
  // (ADR 0025 §8). Defaults to true.
  readonly textFields?: boolean;
  // MCP Servers given by the Client when opening the Session (ADR 0025 §8).
  readonly mcpServers?: RpcMcpServers;
}

export type SessionRefusalCode =
  // The signal was aborted.
  | "cancelled"
  // `beforeOpening` refused.
  | "client_refused"
  | "invalid_root"
  // An MCP Server given by the Client is invalid.
  | "invalid_mcp"
  // The saved Session that a Session flag names cannot be picked or resumed.
  | "session_unavailable"
  | "worktree_failed"
  | "model_unavailable"
  | "unsupported_thinking"
  | "invalid_tools"
  // A `--package` source could not be resolved. The command exits 1 (ADR 0030 §4.3).
  | "package_failed"
  | "extension_failed"
  | "invalid_prompt_template"
  | "invalid_skill"
  // The system prompt or the tools cannot be built.
  | "prepare_failed";

// The Worktree of a Session that ended.
export interface SessionRefusal {
  readonly ok: false;
  readonly code: SessionRefusalCode;
  // For a person, with every credential redacted.
  readonly message: string;
  // Present when the opening had created a Worktree and tried to remove it again.
  readonly worktree?: Required<ClosedWorktree>;
}

// The Session that the Client is on, which a switch changes.
export interface CurrentSession {
  readonly id: string;
  // With every credential redacted.
  readonly name: string;
  // The sessions folder, which holds the Session's file only when something was saved.
  readonly folder: string;
}

export interface ClosedSession {
  // The Session that the Client ended on.
  readonly session: CurrentSession;
  // Present when the Session was opened with `--worktree`.
  readonly worktree?: ClosedWorktree;
}

export interface ComposedSession {
  readonly ok: true;
  readonly controller: SessionController;
  readonly current: () => CurrentSession;
  // Cancels and settles the active Agent Run, stops the Extensions and the MCP Servers, writes the
  // pending settings, cleans up the Worktree and releases the Session lock, in that order. The
  // Worktree stays, without a look, when `signal` was aborted before the call or with
  // `keepWorktree`. An abort during the call keeps it too, and the report says so. A later call
  // gives the report of the first.
  close(options?: { readonly keepWorktree?: boolean }): Promise<ClosedSession>;
  readonly redact: Redact;
  readonly settings: SettingsManager;
  readonly projectTrust: ProjectTrust;
  readonly diagnosticStore: DiagnosticStore;
  // Fetches rg and fd, which a Client can do ahead of the first Tool Call.
  readonly acquirer: ToolAcquirer;
  readonly renderersOf: (toolName: string) => ExtensionToolRenderers | undefined;
  // The names of the Session's tools as they are now: the Built-in Tools, the Extension tools and
  // the tools of the MCP Servers that have connected.
  readonly toolNames: () => readonly string[];
  // The argument completions of an Extension Command (ADR 0014 §3.3), or null when there are none
  // or a `/reload` made them stale.
  readonly completeArguments: (
    command: string,
    argumentPrefix: string,
    signal: AbortSignal,
  ) => Promise<readonly ExtensionCommandCompletionItem[] | null>;
}

// Resolves the home directory for `~/.agents/skills/` (ADR 0015 §2.1), matching `os.homedir()`'s
// precedence (`USERPROFILE` before `HOME` on Windows, `HOME` on POSIX) while allowing tests to
// pass an explicit `userHome` seam.
export function resolveSkillUserHome(
  env: Readonly<Record<string, string | undefined>>,
  override?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (override !== undefined) return override;
  const fromEnv =
    platform === "win32" ? env.USERPROFILE?.trim() || env.HOME?.trim() : env.HOME?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : homedir();
}

const isInteractiveReadableSkill = (skill: Skill): boolean =>
  !skill.disableModelInvocation || skill.kind === "directory";

function collectExtensionLoadDiagnostics(
  load: ExtensionRuntimeLoadDiagnostics | undefined,
  phase: "startup" | "reload",
): ResourceDiagnosticInput[] {
  if (load === undefined) return [];
  const loadedById = new Map(load.loaded.map((entry) => [entry.id, entry]));
  const winnerFor = (message: string) => {
    const id = extractDuplicateExtensionId(message);
    if (id === undefined) return undefined;
    const winner = loadedById.get(id);
    if (winner === undefined) return { label: id };
    return {
      ...(winner.path === undefined ? { label: winner.id } : { path: winner.path }),
      source: resourceSourceLabel(winner),
    };
  };
  const items: ResourceDiagnosticInput[] = [];
  for (const diag of load.discoveryDiagnostics) {
    items.push(fromDiscoveryDiagnostic(diag, phase));
  }
  for (const entry of load.failed) {
    items.push(fromFailedExtension(entry, phase, winnerFor(entry.message)));
  }
  for (const entry of load.skipped) {
    items.push(fromSkippedExtension(entry, phase, winnerFor(entry.reason)));
  }
  if (load.untrustedRepoNotice !== undefined) {
    items.push({
      severity: "warning",
      phase,
      subsystem: "extension",
      code: "untrusted_repo_extension",
      message: load.untrustedRepoNotice,
      source: "repo",
    });
  }
  for (const builtinId of load.replacedBuiltins) {
    items.push(fromReplacedBuiltin(builtinId, phase));
  }
  return items;
}

const refusalOf = (code: SessionRefusalCode, message: string): SessionRefusal => ({
  ok: false,
  code,
  message,
});

export async function openSession(
  options: OpenSessionOptions,
  startup?: ProviderDirectoryStartup,
): Promise<ComposedSession | SessionRefusal> {
  const { signal, keybindings } = options;
  const prepareAgentRuns = options.prepareAgentRuns ?? prepareRealAgentRuns;
  const createSettingsManager = options.createSettingsManager ?? SettingsManager.create;

  // Capture credentials in a closure before scrubbing `process.env` and downstream environments, so
  // User Extensions cannot read keys out of `process.env` while Ctrl+R resume checks still work.
  const {
    credentials,
    env: safeEnv,
    redact,
    startup: effectiveStartup,
  } = await prepareDirectoryStartup(options.env, options.cwd, options.credentials, startup, {
    launcher: options.launcher,
    approvalPolicy: "ask",
  });
  const providerDirectory = effectiveStartup.owner;
  const safeOptions: OpenSessionOptions = { ...options, env: safeEnv, credentials };
  const refuse = (code: SessionRefusalCode, message: string) => refusalOf(code, redact(message));
  const cancelled = refusalOf("cancelled", "Coding Agent was stopped before the Session opened");
  const home = codingAgentHome(safeEnv, options.cwd);
  // The Session's model is chosen only once its file is read.
  const start = await pickStart(safeOptions, home, redact);
  if (!start.ok) return refuse(start.code, start.message);
  let { picked } = start;
  const clientRefusal = options.beforeOpening?.();
  if (clientRefusal !== undefined) return refuse("client_refused", clientRefusal);
  if (signal.aborted) return cancelled;
  // Validate Client MCP Servers before taking a lock or creating a Worktree; finalization (and
  // relative `cwd` resolution) waits until `settings.repoRoot` is final.
  const parsedClientMcp =
    options.mcpServers === undefined ? undefined : parseClientMcpServers(options.mcpServers);
  if (parsedClientMcp !== undefined && !parsedClientMcp.ok) {
    return refuse("invalid_mcp", parsedClientMcp.message);
  }
  const refuseUnsupportedThinking = (selected: SelectedModel): SessionRefusal | undefined => {
    const { thinking } = options.args;
    if (thinking === undefined || thinking === "default") return undefined;
    // The model a Virtual Model picks adjusts the level.
    if (selected.virtual !== undefined) return undefined;
    const reason = unsupportedThinkingLevel(selected.model, thinking, selected.variant);
    return reason === undefined
      ? undefined
      : refuse("unsupported_thinking", `--thinking: ${reason}`);
  };
  // Check references that Extension setup cannot change before taking a lock or opening a Worktree.
  const given = options.args.model;
  const skipExtensions =
    options.args.noExtensions === true &&
    (options.args.extensions?.length ?? 0) === 0 &&
    // `--package` Extensions still load under `--no-extensions` (ADR 0030 §4.1).
    (options.args.packages?.length ?? 0) === 0 &&
    (options.builtins?.length ?? 0) === 0;
  if (given !== undefined) {
    const fixedProvider = providerOfModelReference(
      given.id,
      modelInventoryOf(providerDirectory.reader.snapshot()).providers,
      given.provider,
    );
    if (
      skipExtensions ||
      (fixedProvider !== undefined && effectiveStartup.extensionProviders.isReserved(fixedProvider))
    ) {
      const checked = resolveGivenModel(given.id, given.provider, providerDirectory, credentials);
      if (!checked.ok) return refuse("model_unavailable", checked.message);
      const refused = refuseUnsupportedThinking(checked.value);
      if (refused !== undefined) return refused;
    }
  }

  // A new Session takes its lock as it is created, before its file exists (ADR 0009 §5.1). The lock
  // is released by `close()`, by a refusal or by an error while the Session opens, and in a
  // synchronous `process.on("exit")` for an end that skips them.
  const sessionId = (options.newSessionId ?? (() => crypto.randomUUID()))();
  const createdAt = systemClock.now();
  const lock: { taken?: TakenLock } = {};
  const takeLock = async (root: string) => {
    lock.taken?.lock?.release();
    lock.taken = await takeSessionLock(
      createSessionLocks({ home, repoRoot: root, parentId: options.parentId }),
      sessionId,
      redact,
    );
  };
  // A start that lost the race to create its Worktree looks again for the winner's lock (§5.8).
  const lookAgainForOthers = () => {
    if (lock.taken !== undefined) lock.taken = { ...lock.taken, notices: lock.taken.recheck() };
  };
  // A Session switch replaces the lock, and one taken by a switch the controller has not committed
  // yet is released too.
  let switcher: InteractiveSessionSwitcher | undefined;
  let extensionRuntime: StartupExtensionRuntime | undefined;
  let activeController: SessionController | undefined;
  let worktree: OpenedWorktree | undefined;
  // Set by a refusal after which a Worktree that this opening created must not stay.
  let discardWorktree = false;
  let stopNoticeListening = (): void => undefined;
  let stopSettingsListening = (): void => undefined;
  let stopWatchingBranch = (): void => undefined;
  let flushSettings = async (): Promise<void> => undefined;
  const release = () => {
    switcher?.releasePending();
    lock.taken?.lock?.release();
  };
  process.on("exit", release);

  // Ends whatever has been opened so far. Everything that can still write goes first, so that
  // cleanup sees the Worktree as it stays, and the lock goes last, even when an earlier step throws.
  const shutDown = async (cleanUp: boolean): Promise<ClosedWorktree | undefined> => {
    // A signal keeps the Worktree (ADR 0009 §6.8). One that comes while the rest stops is left to
    // `cleanUpWorktree`, which gives it as the reason.
    const keep = !cleanUp || signal.aborted;
    try {
      activeController?.stop();
      await activeController?.idle();
      stopWatchingBranch();
      stopNoticeListening();
      stopSettingsListening();
      await extensionRuntime?.waitForObservers().catch(() => undefined);
      await extensionRuntime?.shutdown("quit").catch(() => undefined);
      await effectiveStartup.waitForLoginRefreshes();
      await flushSettings();
      if (worktree === undefined) return undefined;
      const { name, path } = worktree;
      if (keep) return { name, path };
      const current = activeController?.sessionId ?? sessionId;
      const cleanup = await cleanUpWorktree({
        git: gitThrough(options.launcher),
        home,
        name,
        path,
        commonDir: worktree.commonDir,
        record: ownerRecord({ repoRoot: worktree.sessionRoot, sessionId: current }),
        signal,
      });
      return redactValue({ name, path, cleanup }, redact);
    } finally {
      release();
      process.off("exit", release);
    }
  };

  const compose = async (): Promise<ComposedSession | SessionRefusal> => {
    let settings = start.settings;
    const diagnosticStore = options.diagnosticStore ?? createDiagnosticStore({ redact });
    const homeDir = resolveSkillUserHome(safeEnv, options.userHome);
    let collectingPhase: "startup" | "reload" | undefined = "startup";
    const startupDiagnostics: ResourceDiagnosticInput[] = [
      ...effectiveStartup.notices.map(
        (message): ResourceDiagnosticInput => ({
          severity: "warning",
          phase: "startup",
          subsystem: "models",
          code: "startup_notice",
          message: redact(message),
        }),
      ),
      ...(keybindings?.file.notices.map((notice) =>
        fromKeybindingsFileNotice(redact(notice), keybindings.file.path, "startup"),
      ) ?? []),
    ];
    const silentStartupDiagnostics: ResourceDiagnosticInput[] = [
      ...providerDirectory.reader
        .snapshot()
        .problems.map((problem) => fromDirectoryProblem(problem, "startup")),
    ];
    let pendingReloadDiagnostics: ResourceDiagnosticInput[] = [];
    let pendingReloadSilentDiagnostics: ResourceDiagnosticInput[] = [];
    const startupNotices: SessionNoticeInput[] = [];
    // Both waits below word a line of standard error, which ends in a newline.
    const sayWaiting = (line: string) => options.onProgress(line.trimEnd());
    // `--worktree` moves the Repository Root into a Worktree of its own (ADR 0009 §6). The first
    // Session lock is taken on that root before the Worktree is looked at.
    if (options.args.worktree !== undefined) {
      const { name } = options.args.worktree;
      const opened = await openWorktree({
        git: gitThrough(options.launcher),
        home,
        repoRoot: settings.repoRoot,
        ...(name === undefined ? {} : { name }),
        ...(resumesWorktree(options.args) ? { resume: true } : {}),
        takeLock,
        afterLostRace: lookAgainForOthers,
        signal,
        stderr: sayWaiting,
      });
      if (!opened.ok) {
        if (opened.cancelled === true || signal.aborted) return cancelled;
        return refuse("worktree_failed", opened.message);
      }
      worktree = opened.worktree;
      const root = opened.worktree.sessionRoot;
      settings = { ...settings, repoRoot: root, givenRepoRoot: root };
      startupNotices.push(opened.worktree.notice);
      if (signal.aborted) return cancelled;
      // The Session flag picks from the Worktree's own list, now that its root exists (§6.10).
      const inWorktree = await pickInWorktree(safeOptions, root, home, redact);
      if (!inWorktree.ok) return refuse("session_unavailable", inWorktree.message);
      picked = inWorktree.picked;
    } else {
      // A Worktree opened without `--worktree` is a plain Repository Root that this process never
      // removes, but it still waits, with its lock taken, while another process removes it, so it
      // cannot land in a Worktree that is going away (§9.8).
      const guard = await removalGuardFor(home, settings.repoRoot);
      if (guard !== undefined) {
        await takeLock(settings.repoRoot);
        const waited = await waitForRemoval({ guard, stderr: sayWaiting, signal });
        if (waited === "cancelled") return cancelled;
      }
    }

    // Only now is the Repository Root final, after `--session` and `--worktree`. Project Trust
    // (ADR 0020 §5) comes before the Settings Manager, whose Settings Trust Gate reads it. Under
    // `--worktree`, the decision is the one of the checkout that started the Session.
    const trust = await startInteractiveProjectTrust({
      home,
      env: safeEnv,
      repoRoot: start.settings.repoRoot,
      sessionRoot: settings.repoRoot,
      flags: {
        trustProject: options.args.trustProject === true,
        noTrustProject: options.args.noTrustProject === true,
        trustRepoExtensions: options.args.trustRepoExtensions === true,
        trustRepoSettings: options.args.trustRepoSettings === true,
      },
      resources: [createMcpGatedResource({ home })],
    });
    const { projectTrust } = trust;
    for (const notice of trust.notices) {
      startupDiagnostics.push({
        severity: "warning",
        phase: "startup",
        subsystem: "settings",
        code: "project_trust",
        message: redact(notice),
      });
    }
    const settingsManager = await createSettingsManager({
      home,
      repoRoot: settings.repoRoot,
      env: safeEnv,
      trustGate: createProjectSettingsTrustGate(projectTrust),
    });
    flushSettings = () => settingsManager.flush();
    const settingsProblems = settingsManager.drainErrors();
    // The Scoped Models problems wait for the Extensions, whose providers an entry can name.
    for (const err of settingsProblems) {
      if (err.key !== "scopedModels") {
        startupDiagnostics.push(fromSettingsError(err, "startup"));
      }
    }
    let scopedModelProblems = settingsProblems
      .filter(({ key }) => key === "scopedModels")
      .map(({ message }) => redact(message));
    const getSettings = () => settingsManager.getSettings();
    const localTrace =
      options.telemetry === undefined
        ? createLocalTelemetryTrace({
            settings: settingsManager,
            env: safeEnv,
            cwd: options.cwd,
            home,
            repoRoot: settings.repoRoot,
            redact,
            diagnosticStore,
          })
        : undefined;
    const telemetry = options.telemetry ?? localTrace?.telemetry;
    const platform = options.platform ?? process.platform;
    const resolveTools = () =>
      resolveBuiltInTools({
        settingsDefaultTools: getSettings().defaultTools,
        ...(options.args.tools === undefined ? {} : { cliTools: options.args.tools }),
        platform,
      });
    const initialTools = resolveTools();
    if (!initialTools.ok) {
      return refuse("invalid_tools", initialTools.message);
    }
    for (const text of initialTools.notices) {
      startupDiagnostics.push({
        severity: "warning",
        phase: "startup",
        subsystem: "settings",
        message: redact(text),
      });
    }
    // Resolved at each call, so an Extension Reload or a sign-in needs no other step.
    const scopedModels = createScopedModels(
      () => ({
        scopedModels: getSettings().scopedModels,
        positions: keptScopedModelPositions(settingsManager.getSourceRaw("scopedModels")),
        snapshot: providerDirectory.reader.snapshot(),
      }),
      redact,
    );
    const scopeFile = () =>
      settingsManager.inspect("scopedModels").source === "repo"
        ? REPO_SETTINGS_LABEL
        : GLOBAL_SETTINGS_LABEL;
    const scopedModelNotices = (): readonly string[] => {
      const notice = scopedModelsNotice(scopedModelProblems, scopedModels.entries(), scopeFile());
      return notice === undefined ? [] : [notice];
    };

    const notifyTone = (level: ExtensionNotifyLevel): ExtensionTone =>
      level === "error" ? "error" : level === "warning" ? "warning" : "accent";

    const currentSessionId = (): string =>
      activeController?.state().session.id ?? picked?.id ?? sessionId;
    const emitExtensionNotice = (message: string, tone?: ExtensionTone): void => {
      const redacted = redact(message);
      if (activeController !== undefined) {
        activeController.notice(redacted, tone);
      } else {
        startupNotices.push(tone === undefined ? redacted : { text: redacted, tone });
      }
    };
    stopNoticeListening = effectiveStartup.addNoticeListener((message) => {
      diagnosticStore.recordRuntimeDiagnostic({
        severity: "warning",
        phase: "runtime",
        subsystem: "models",
        code: "provider_notice",
        message: redact(message),
        sessionId: currentSessionId(),
      });
      emitExtensionNotice(message, "warning");
    });

    const extensionUi = createExtensionUiStore({
      hasUI: options.hasUI,
      loadOrder: () => extensionRuntime?.listLoadedExtensionIds() ?? [],
      onNotify: (extensionId, text, level) => {
        emitExtensionNotice(`[${extensionId}] ${text}`, notifyTone(level));
      },
      onDiagnostic: (extensionId, message) => {
        diagnosticStore.recordRuntimeDiagnostic({
          severity: "warning",
          phase: "runtime",
          subsystem: "extension",
          code: "ui_diagnostic",
          message,
          origin: extensionId,
          sessionId: currentSessionId(),
        });
        emitExtensionNotice(`[${extensionId}] ${message}`, "warning");
      },
    });

    // Commands run only once the Session Controller exists, which is after the runtime is created.
    const commandPort = () => {
      if (activeController === undefined) throw new Error("The Session is not open yet");
      return activeController.commandActions;
    };

    const clientMcpServers: ReadonlyMap<string, McpServerConfig> | undefined =
      parsedClientMcp === undefined
        ? undefined
        : finalizeClientMcpServers(parsedClientMcp.entries, {
            repoRoot: settings.repoRoot,
            homeDir,
            redactor: effectiveStartup.redactor,
          });
    const clientMcpCount = clientMcpServers?.size ?? 0;
    if (options.args.noMcp === true && clientMcpCount > 0) {
      startupNotices.push({ text: CLIENT_MCP_DISABLED_NOTICE, tone: "warning" });
      silentStartupDiagnostics.push({
        severity: "warning",
        phase: "startup",
        subsystem: "mcp",
        code: "client_mcp_ignored",
        message: CLIENT_MCP_DISABLED_NOTICE,
      });
    }
    // The Project Trust registration of "mcp" above stays, so the Trust dialog does not depend on
    // `--no-mcp` or on a User Extension that replaces `builtin:mcp` (ADR 0021 §7.4).
    const mcp =
      options.args.noMcp === true
        ? undefined
        : createMcpExtension({
            home,
            repoRoot: settings.repoRoot,
            projectTrust,
            env: safeEnv,
            redactor: effectiveStartup.redactor,
            clientVersion: BUILD_INFO.version,
            launcher: options.launcher,
            ...(clientMcpServers === undefined ? {} : { clientServers: clientMcpServers }),
            ...(options.openBrowser === undefined ? {} : { launchBrowser: options.openBrowser }),
            ...(options.waitForMcp?.signIn === false ? { signInPossible: false } : {}),
            ...(options.textFields === undefined ? {} : { textFields: options.textFields }),
            currentWorkingMessage: () => extensionUi.state().workingMessage,
            onDiagnostic: (event) => {
              const diag = fromMcpDiagnosticEvent(
                event,
                event.phase === "runtime" ? currentSessionId() : undefined,
              );
              if (event.phase === "runtime") {
                diagnosticStore.recordRuntimeDiagnostic(diag);
              } else if (collectingPhase === "startup" && event.phase === "startup") {
                silentStartupDiagnostics.push(diag);
              } else if (collectingPhase === "reload" && event.phase === "reload") {
                pendingReloadSilentDiagnostics.push(diag);
              } else {
                diagnosticStore.recordResourceDiagnostic(diag);
              }
            },
          });
    options.onMcpDiagnosticsSnapshot?.(() =>
      mcp === undefined
        ? createDisabledMcpDiagnosticsSnapshot()
        : mcp.getDiagnosticsSnapshot({
            replaced:
              extensionRuntime
                ?.getLoadDiagnostics?.()
                .replacedBuiltins.includes(MCP_EXTENSION_ID) ?? false,
            disabledByFlag: false,
          }),
    );

    // Only when nothing has been invalidated; lets callers buffer early changes until activeController is ready.
    let pendingRegistryChanges = 0;
    const sessionPackages = createSessionPackages({
      codingAgentHome: home,
      repoRoot: settings.repoRoot,
      cwd: options.cwd,
      launcher: options.launcher,
      settings: settingsManager,
      projectTrust,
      env: safeEnv,
      redact,
      ...(options.args.packages === undefined ? {} : { temporarySources: options.args.packages }),
      ...(options.args.offline === undefined ? {} : { offline: options.args.offline }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
    const startupPackages = await sessionPackages.resolve("startup", signal, (event) =>
      options.onProgress(event.message),
    );
    if (signal.aborted) return cancelled;
    if (startupPackages.temporaryFailure !== undefined) {
      return refuse("package_failed", startupPackages.temporaryFailure);
    }
    startupDiagnostics.push(...startupPackages.diagnostics);
    silentStartupDiagnostics.push(...startupPackages.silentDiagnostics);

    extensionRuntime = await createStartupExtensionRuntime({
      telemetry,
      mode: "interactive",
      hasUI: options.hasUI,
      sessionId: picked?.id ?? sessionId,
      codingAgentHome: home,
      repoRoot: settings.repoRoot,
      cwd: options.cwd,
      noExtensions: options.args.noExtensions === true,
      packages: sessionPackages.current,
      trustGate: createProjectExtensionTrustGate(projectTrust),
      isProjectTrusted: () => projectTrust.state().decision === "trusted",
      ...(options.args.extensions !== undefined ? { cliExtensions: options.args.extensions } : {}),
      builtins: [...(mcp === undefined ? [] : [mcp.descriptor]), ...(options.builtins ?? [])],
      redact,
      providerDirectory: effectiveStartup.extensionProviders,
      onProviderConflict: (message) => {
        if (collectingPhase === undefined) {
          emitExtensionNotice(message, "warning");
        }
      },
      onProviderConflictDetail: (conflict) => {
        if (collectingPhase === "startup") {
          startupDiagnostics.push(fromExtensionProviderConflict(conflict, "startup"));
        } else if (collectingPhase === "reload") {
          pendingReloadDiagnostics.push(fromExtensionProviderConflict(conflict, "reload"));
        } else {
          diagnosticStore.recordRuntimeDiagnostic(
            fromExtensionProviderConflict(conflict, "runtime", currentSessionId()),
          );
        }
      },
      commandActions: {
        waitForIdle: (signal) => commandPort().waitForIdle(signal),
        newSession: (opts) => commandPort().newSession(opts),
        compact: (focus) => commandPort().compact(focus),
        reload: () => commandPort().reload(),
        sendUserMessage: (text, opts) => commandPort().sendUserMessage(text, opts),
        sendMessage: (id, message, opts) => commandPort().sendMessage(id, message, opts),
      },
      // Unlike the user's cancel, an Extension's `ctx.cancelRun()` leaves the running Extension
      // Commands alone, the one that called it included (ADR 0025 §6).
      cancelRun: async () => (await activeController?.cancelRunForExtension()) ?? false,
      onDiagnostic: (diag) => {
        diagnosticStore.recordRuntimeDiagnostic(fromExtensionDiagnostic(diag, currentSessionId()));
        // The Session Controller reports how an Extension Command ended (ADR 0025 §6).
        if (diag.hook === "command_completion" || diag.hook === "command") return;
        const prefix = `[${diag.extensionId}] `;
        emitExtensionNotice(
          diag.message.startsWith(prefix) ? diag.message : `${prefix}${diag.message}`,
        );
      },
      onToolDiagnostic: (diag) => {
        diagnosticStore.recordRuntimeDiagnostic(
          fromExtensionToolDiagnostic(diag, currentSessionId()),
        );
        emitExtensionNotice(`[${diag.extensionId}] tool "${diag.toolName}": ${diag.message}`);
      },
      getUI: (extensionId) => extensionUi.contextFor(extensionId),
      onRegistryChanged: () => {
        if (activeController !== undefined) {
          activeController.toolRegistryChanged();
        } else {
          pendingRegistryChanges += 1;
        }
      },
      onShortcutsChanged: (shortcuts) => extensionUi.setShortcuts(shortcuts),
      onClearUi: () => extensionUi.clear(),
      // Read at each call, so an Extension sees a `/settings` edit or a `/reload` at once.
      getSettings,
    });
    if (extensionRuntime.fatalError !== undefined) {
      return refuse("extension_failed", extensionRuntime.fatalError);
    }

    // Discover Prompt Templates after repoRoot (including --worktree) is finalized and before
    // the Session opens: explicit --prompt-template failures refuse the start (ADR 0014 §4.7).
    const promptTemplateOptions = {
      codingAgentHome: home,
      repoRoot: settings.repoRoot,
      cwd: options.cwd,
      ...(options.args.promptTemplates !== undefined
        ? { cliPaths: options.args.promptTemplates }
        : {}),
      ...(options.args.noPromptTemplates === true ? { disableAutoDiscovery: true } : {}),
    };
    const initialPromptTemplates = await discoverPromptTemplates({
      ...promptTemplateOptions,
      packagePrompts: sessionPackages.current().prompts,
      mode: "startup",
    });
    const fatalPromptTemplate = initialPromptTemplates.diagnostics.find((diag) => diag.fatal);
    if (fatalPromptTemplate !== undefined) {
      return refuse(
        "invalid_prompt_template",
        `${fatalPromptTemplate.path}: ${fatalPromptTemplate.message}`,
      );
    }
    const promptWinnerSources = new Map<string, string>(
      initialPromptTemplates.templates.map((template) => [
        template.filePath,
        resourceSourceLabel(template),
      ]),
    );
    for (const diag of initialPromptTemplates.diagnostics) {
      startupDiagnostics.push(
        fromPromptTemplateDiagnostic(
          diag,
          "startup",
          diag.winnerPath === undefined ? undefined : promptWinnerSources.get(diag.winnerPath),
        ),
      );
    }

    // Phase-1 static Skill discovery (`cli` -> `user` -> `repo`, ADR 0015 §§1.4, 6.4, 7.2):
    // explicit `--skill` hard errors refuse the start before Extension `setup()` runs. Initial
    // `--skill` / `--no-skills` flags are retained across `/reload`.
    const skillDiscoveryOptions = {
      codingAgentHome: home,
      userHome: resolveSkillUserHome(safeEnv, options.userHome),
      repoRoot: settings.repoRoot,
      cwd: options.cwd,
      ...(options.args.skills !== undefined ? { cliPaths: options.args.skills } : {}),
      ...(options.args.noSkills === true ? { disableAutoDiscovery: true } : {}),
    };

    const staticStartupSkills = await discoverSkills({
      ...skillDiscoveryOptions,
      packageSkills: sessionPackages.current().skills,
      mode: "startup",
    });
    const fatalSkill = staticStartupSkills.diagnostics.find((diag) => diag.fatal);
    if (fatalSkill !== undefined) {
      return refuse("invalid_skill", `${fatalSkill.path}: ${fatalSkill.message}`);
    }
    let finalizedStartupSkills: SkillDiscoveryResult = staticStartupSkills;
    const runtimeForStartup = extensionRuntime;

    // The Session is opened here: its tools and workspace are built once and reused by every Agent
    // Run in it, as is the system prompt of a new one. A failure refuses the start (ADR 0009 §7.7).
    const providerSessionId = () => activeController?.sessionId ?? picked?.id ?? sessionId;
    const prepared = await prepareAgentRuns(
      {
        telemetry,
        ...settings,
        redact,
        approvalPolicy: options.args.approvalPolicy,
        getSettings,
        providerSessionId,
        streamReasoning: true,
        selectedTools: initialTools.tools,
        onAiDiagnostic: (diag, diagSessionId) => {
          diagnosticStore.recordRuntimeDiagnostic(
            fromAssistantMessageDiagnostic(diag, diagSessionId ?? currentSessionId()),
          );
        },
      },
      options.launcher,
      safeEnv,
      options.cwd,
      runtimeForStartup?.binding,
      {
        initialSkills: staticStartupSkills.skills,
        hasReadableSkill: (list) => list.some(isInteractiveReadableSkill),
        finalizeStartupSkills: async () => {
          finalizedStartupSkills = await mergeDiscoveredSkills(
            runtimeForStartup,
            staticStartupSkills,
            "startup",
          );
          return finalizedStartupSkills.skills;
        },
      },
    );
    if (!prepared.ok) {
      return refuse("prepare_failed", prepared.message);
    }
    let mcpWasReplaced = false;
    if (extensionRuntime !== undefined) {
      const startupLoad = extensionRuntime.getLoadDiagnostics?.();
      startupDiagnostics.push(...collectExtensionLoadDiagnostics(startupLoad, "startup"));
      mcpWasReplaced = startupLoad?.replacedBuiltins.includes(MCP_EXTENSION_ID) === true;
      if (mcp !== undefined && clientMcpCount > 0 && mcpWasReplaced) {
        startupNotices.push({ text: CLIENT_MCP_REPLACED_NOTICE, tone: "warning" });
        silentStartupDiagnostics.push({
          severity: "warning",
          phase: "startup",
          subsystem: "mcp",
          code: "client_mcp_ignored",
          message: CLIENT_MCP_REPLACED_NOTICE,
        });
      }
    }
    const skillWinnerSources = new Map<string, string>(
      finalizedStartupSkills.skills.map((skill) => [skill.filePath, resourceSourceLabel(skill)]),
    );
    for (const diag of finalizedStartupSkills.diagnostics) {
      startupDiagnostics.push(
        fromSkillDiagnostic(
          diag,
          "startup",
          diag.winnerPath === undefined ? undefined : skillWinnerSources.get(diag.winnerPath),
        ),
      );
    }
    if (signal.aborted) return cancelled;

    const builtNow = {
      systemPrompt: prepared.systemPrompt,
      toolNames: prepared.toolNames,
      codingAgent: BUILD_INFO,
    };
    const builtNowNotices: SessionNoticeInput[] = [
      ...skippedInstructionsNotices(prepared.skippedInstructions),
      ...skillCatalogNotice(prepared.skillCatalogDiagnostic, redact),
    ];
    let resumed: ReadSession | undefined;
    if (picked === undefined) {
      if (lock.taken === undefined) await takeLock(settings.repoRoot);
    } else {
      const read = await resumeSession({
        telemetry,
        locks: picked.locks,
        sessionId: picked.id,
        builtNow,
        builtNowNotices,
        redact,
      });
      if (read.ok) {
        // A start inside a Worktree already holds a new Session's lock from its wait for a removal.
        lock.taken?.lock?.release();
        lock.taken = takenLock(picked.locks, read.lock, redact);
        resumed = read.read;
      } else if (!signal.aborted) {
        return refuse("session_unavailable", picked.refusalMessage(read.reason));
      }
    }
    if (signal.aborted) return cancelled;

    // Resolve the chosen source under the lock, before writing to the Session file (§9.5).
    const givenModel =
      given === undefined
        ? undefined
        : resolveGivenModel(given.id, given.provider, providerDirectory, credentials);
    const defaultModel = defaultModelOf(settingsManager);
    const chosen: OpeningModel =
      givenModel ??
      (await resolveSessionModel({
        opened: resumed ?? { id: sessionId },
        locks: createSessionLocks({ home, repoRoot: settings.repoRoot }),
        ...(worktree === undefined
          ? {}
          : { startingLocks: createSessionLocks({ home, repoRoot: start.settings.repoRoot }) }),
        ...(defaultModel === undefined ? {} : { defaultModel }),
        owner: providerDirectory,
        redact,
      }));
    // Setup needed the actual Worktree to discover its Extensions, whose providers `--model` can
    // name, so only now is a wrong flag known. Cleanup still keeps what setup wrote.
    const discardOnBadFlag = given !== undefined && worktree?.outcome === "created";
    if (!chosen.ok) {
      discardWorktree = discardOnBadFlag;
      return refuse("model_unavailable", chosen.message);
    }
    const cacheRetention = resolveCacheRetention(undefined, safeEnv);
    const modelSettings = liveModelSettings(getSettings);
    const configuredThinkingLevelFor = (model?: ScopedModelId) =>
      (model === undefined ? undefined : scopedModels.thinkingLevelOf(model)) ??
      modelSettings.defaultThinkingLevel;
    const { thinking } = options.args;
    let thinkingLevel: ThinkingLevel | undefined;
    if (thinking !== undefined && thinking !== "default") {
      // With no physical model, the first one used adjusts the level.
      const refused =
        chosen.value === undefined ? undefined : refuseUnsupportedThinking(chosen.value);
      if (refused !== undefined) {
        discardWorktree = discardOnBadFlag;
        return refused;
      }
      thinkingLevel = thinking;
    }
    const check = (identity: ModelId): CheckedModel => {
      const checked = resolveModelSettings(identity, providerDirectory);
      if (checked.ok) return checked;
      const ref = `${identity.provider}/${identity.id}`;
      if (checked.problem.code === "unknown_model") {
        return { ok: false, code: "not_found", message: modelProblemMessage(ref, checked.problem) };
      }
      return {
        ok: false,
        code: checked.problem.code === "unusable_provider" ? "blocked" : "no_credential",
        message: modelProblemMessage(ref, checked.problem),
      };
    };
    const nameSession: NamePhysicalSession = async (objective, nameSignal, identity) => {
      if (nameSignal.aborted) return undefined;
      const checked = check(identity);
      if (!checked.ok) return undefined;
      const { value } = checked;
      return sessionNamer({ model: () => prepared.withModel(value).model, redact })(
        objective,
        nameSignal,
      );
    };
    const taken = lock.taken;
    let session: OpenedSession;
    let baseNotices: NonNullable<OpenedSession["notices"]>;
    if (resumed === undefined) {
      const promptBuildDiagnostics: ResourceDiagnosticInput[] = [
        ...prepared.skippedInstructions.map((skipped) =>
          fromSkippedProjectInstructions(skipped, "startup"),
        ),
        ...(prepared.skillCatalogDiagnostic === undefined
          ? []
          : [fromSkillCatalogTruncationDiagnostic(prepared.skillCatalogDiagnostic, "startup")]),
      ];
      startupDiagnostics.unshift(...promptBuildDiagnostics);
      const file =
        taken?.lock === undefined
          ? undefined
          : createSessionFile({
              telemetry,
              ...builtNow,
              folder: taken.folder,
              sessionId,
              createdAt,
              repoRoot: settings.repoRoot,
              redact,
            });
      baseNotices = [...(taken?.notices ?? [])];
      session = {
        id: sessionId,
        systemPrompt: prepared.systemPrompt,
        toolNames: prepared.toolNames,
        file,
        nameSession,
      };
    } else {
      for (const skipped of prepared.skippedInstructions) {
        silentStartupDiagnostics.push(fromSkippedProjectInstructions(skipped, "startup"));
      }
      if (prepared.skillCatalogDiagnostic !== undefined) {
        silentStartupDiagnostics.push(
          fromSkillCatalogTruncationDiagnostic(prepared.skillCatalogDiagnostic, "startup"),
        );
      }
      const opened = resumed.open();
      baseNotices = [...(opened.notices ?? []), ...(taken?.notices ?? [])];
      session = opened;
    }
    let startupFile = session.file;
    const saveStartupEntry = (entry: StoredExtensionEntry): void => {
      try {
        startupFile?.saveExtensionEntry(entry);
      } catch (error) {
        if (startupFile !== undefined) {
          startupFile = undefined;
          startupNotices.push(noLongerSavedNotice(messageOf(error)));
        }
      }
    };

    // A model given on the command line is a selection: a saved Session keeps it at once, even if
    // no Coding Task follows (ADR 0009 §4.11).
    let savedSelection = session.savedSelection;
    if (resumed !== undefined && givenModel !== undefined && chosen.value !== undefined) {
      const { provider, id } = chosen.value.virtual ?? chosen.value.model;
      const kind = chosen.value.virtual === undefined ? "physical" : "virtual";
      if (
        savedSelection?.provider !== provider ||
        savedSelection.id !== id ||
        savedSelection.kind !== kind
      ) {
        try {
          startupFile?.saveSelection({
            occurredAt: systemClock.now(),
            provider,
            id,
            kind,
          });
          if (startupFile !== undefined) {
            savedSelection = { provider, id, kind };
          }
        } catch (error) {
          startupFile = undefined;
          startupNotices.push(noLongerSavedNotice(messageOf(error)));
        }
      }
    }

    const unloadedNotices =
      extensionRuntime?.bindSession({
        entries: session.extensionEntries ?? [],
        writeEntry: saveStartupEntry,
        checkUnloaded: resumed !== undefined,
      }) ?? [];
    await extensionRuntime?.dispatchSessionStart(resumed !== undefined ? "resume" : "startup");
    // An Extension can still register a Model Provider at `session_start`, so the Scoped Models
    // resolve only now, for their notice and for the Session's level alike.
    for (const notice of scopedModelNotices()) {
      startupDiagnostics.push({
        severity: "warning",
        phase: "startup",
        subsystem: "models",
        code: "scoped_models",
        message: notice,
      });
    }
    collectingPhase = undefined;
    if (chosen.value === undefined) {
      if (chosen.notice !== undefined) startupNotices.push(chosen.notice);
      if (thinking === undefined) {
        thinkingLevel = requestedOpeningLevel(resumed?.lastTurn, configuredThinkingLevelFor);
      }
    } else if (thinking === undefined && chosen.value.virtual !== undefined) {
      const virtual = chosen.value.virtual;
      thinkingLevel = requestedOpeningLevel(resumed?.lastTurn, () =>
        configuredThinkingLevelFor(virtual),
      );
    } else if (thinking === undefined && chosen.value.virtual === undefined) {
      const carried = openingThinkingLevel(
        chosen.value.model,
        resumed?.lastTurn,
        configuredThinkingLevelFor,
        chosen.value.variant,
      );
      thinkingLevel = carried.thinkingLevel;
      if (carried.notice !== undefined) startupNotices.push(carried.notice);
    }
    const level = thinkingLevel === undefined ? {} : { thinkingLevel };
    const selection: SessionSelection =
      chosen.value === undefined
        ? level
        : chosen.value.virtual === undefined
          ? sessionRunModelOf(prepared.withModel({ ...chosen.value, ...level }))
          : virtualRunModelOf(chosen.value.virtual, thinkingLevel);
    session = {
      ...session,
      file: startupFile,
      ...(savedSelection === undefined ? {} : { savedSelection }),
      notices: [...startupNotices, ...baseNotices, ...unloadedNotices],
    };
    const rootLocks = createSessionLocks({
      home,
      repoRoot: settings.repoRoot,
      parentId: options.parentId,
    });
    // Ctrl+N and Ctrl+R take the new Session's lock first, and the controller releases the
    // previous one once it has switched (§5.5). §5.8's notice is not repeated.
    switcher = createSessionSwitcher({
      telemetry,
      locks: rootLocks,
      prepared,
      check,
      configuredThinkingLevelFor,
      nameSession,
      providerDirectory,
      redact,
      newSessionId: options.newSessionId ?? (() => crypto.randomUUID()),
      onCommit(held) {
        const previous = lock.taken;
        lock.taken = {
          ...(held === undefined ? {} : { lock: held }),
          ...noOtherHolders(rootLocks),
        };
        previous?.lock?.release();
      },
    });
    const runtime = extensionRuntime;
    let extensionProblems = runtime.notices.map(redact);
    let completionGeneration = 0;
    const invalidateCompletions = (): void => {
      completionGeneration += 1;
    };
    const diagnosticInput = () => ({
      home,
      repoRoot: settings.repoRoot,
      env: safeEnv,
      redact,
      diagnostics: diagnosticStore.snapshot(),
      settings: {
        snapshot: settingsManager.getSnapshot(),
        globalRaw: settingsManager.getGlobalRaw(),
        repoRaw: settingsManager.getRepoRaw(),
      },
      packages: sessionPackages.debugSnapshot(),
    });
    const controller = createSessionController({
      telemetry,
      session,
      root: settings.repoRoot,
      ...selection,
      getAutoCompactEnabled: () => getSettings().compaction.enabled,
      getSteeringMode: () => getSettings().steeringMode,
      getFollowUpMode: () => getSettings().followUpMode,
      limits: RUN_LIMITS_BY_PROFILE.default,
      modelSettings,
      settings: settingsManager,
      // Fail-open: a Settings File that cannot be read keeps its last loaded values.
      // Project Trust is read again first, so both gates see a decision that another process saved
      // since startup (ADR 0020 §5).
      // The Trust dialog's choice saves through Project Trust and then runs this same `/reload`
      // (ADR 0020 §7.1).
      projectTrust,
      reloadSettings: () => {
        scopedModels.beginReload();
        return reloadSettingsNotices(settingsManager, redact, {
          refreshProjectTrust: () => trust.refresh(),
          onErrors: (errors) => {
            scopedModelProblems = errors
              .filter(({ key }) => key === "scopedModels")
              .map(({ message }) => redact(message));
          },
        });
      },
      diagnostics: {
        store: diagnosticStore,
        startupDiagnostics,
        silentStartupDiagnostics,
        homeDir,
      },
      models: {
        check,
        thinkingLevels: ({ provider, id }) => {
          const model = findModel(providerDirectory.reader.snapshot(), provider, id);
          return model?.kind !== "physical"
            ? []
            : supportedThinkingLevels(model, providerDirectory.execution.variant(provider));
        },
        prepare: prepared.withModel,
        scopedEntries: scopedModels.entries,
        scopedThinkingLevel: scopedModels.thinkingLevelOf,
        virtual: createVirtualModelRouter({
          telemetry,
          directory: providerDirectory,
          state: runtime.virtualModelState,
          redact,
          providerSessionId,
          enableProviderAttribution: () => getSettings().enableInstallTelemetry,
          transportRetryBound: () => effectiveTransportRetryBound(getSettings().retry),
          graceMs: RUN_LIMITS_BY_PROFILE.default.cancellationGraceMs,
          now: systemClock.now,
          onAiDiagnostic: (diag) => {
            diagnosticStore.recordRuntimeDiagnostic(
              fromAssistantMessageDiagnostic(diag, currentSessionId()),
            );
          },
        }),
        list: (current) => {
          const list = projectSessionModelList(
            providerDirectory.reader.snapshot(),
            current,
            defaultModelOf(settingsManager)?.reference,
            redact,
            { entries: scopedModels.entries(), file: scopeFile() },
          );
          return {
            ...list,
            problems: [...list.problems, ...scopedModelNotices(), ...extensionProblems],
          };
        },
        resolveReference: (reference) => {
          const found = resolveModelReference(
            modelInventoryOf(providerDirectory.reader.snapshot()),
            reference,
          );
          return found.ok ? found.model : undefined;
        },
      },
      ...(options.waitForMcp === undefined || mcp === undefined
        ? {}
        : { waitBeforeRun: (signal: AbortSignal) => mcp.waitForServers(signal) }),
      ...(options.loginDialogs === true
        ? {
            logins: createProviderLogins({
              home,
              startup: effectiveStartup,
              openBrowser:
                options.openBrowser ?? ((url: string) => openBrowser(options.launcher, url)),
              ...(options.loginRunners === undefined ? {} : { runners: options.loginRunners }),
            }),
          }
        : {}),
      redact,
      sessions: switcher,
      ...(options.switchesSessions === false ? { switchesSessions: false } : {}),
      exportSession: createSessionExporter({
        folder: rootLocks.folder,
        cwd: options.cwd,
        renderersOf: runtime.renderersOf,
        redact,
        buildInfo: BUILD_INFO,
        now: systemClock.now,
      }),
      writeDebugLog: (session, tui) =>
        writeDebugLog({
          ...diagnosticInput(),
          entryPoint: "tui:/debug",
          tui,
          session,
          ...(localTrace && { telemetry: localTrace.status() }),
        }),
      writeBugReport: (session, tui, outputPath) =>
        writeBugReport({
          ...diagnosticInput(),
          cwd: options.cwd,
          ...(outputPath === undefined ? {} : { outputPath }),
          entryPoint: "tui:/bug-report",
          tui,
          session,
        }),
      extensionUi,
      ...(keybindings === undefined
        ? {}
        : { keybindings: keybindings.file.overrides, reloadKeybindings: keybindings.reload }),
      providerDirectory: providerDirectory.reader,
      reloadCredentials: async () => {
        const file = await readCredentialsFile(home);
        effectiveStartup.useCredentialsFile(file);
        return file.status === "loaded" ? file.notice : undefined;
      },
      // Only metadata is read while the file is unchanged (ADR 0024 §2).
      checkCredentials: async () => {
        const file = await readCredentialsFile(home);
        if (!effectiveStartup.useChangedCredentialsFile(file)) return { changed: false };
        return file.status === "loaded" && file.notice !== undefined
          ? { changed: true, notice: file.notice }
          : { changed: true };
      },
      skills: finalizedStartupSkills.skills,
      packages: {
        snapshot: () => sessionPackages.current().packages,
        repositoryTrust: () => repositoryTrustStatusOf(projectTrust),
      },
      promptTemplates: initialPromptTemplates.templates,
      reloadPromptTemplates: () =>
        discoverPromptTemplates({
          ...promptTemplateOptions,
          packagePrompts: sessionPackages.current().prompts,
          mode: "reload",
        }),
      cacheRetention,
      systemPromptAndToolsTokens: prepared.systemPromptAndToolsTokens,
      cacheWarming: {
        mode: () => getSettings().cacheWarming,
        decide: (event, signal) => runtime.dispatchCacheWarmingDecision(event, signal),
        ...(options.cacheWarmingClock === undefined ? {} : { clock: options.cacheWarmingClock }),
      },
      extensions: {
        dispatchInput: runtime.dispatchInput,
        runShortcut: runtime.dispatchShortcut,
        listCommands: runtime.listCommands,
        dispatchCommand: (invocation) =>
          runtime.dispatchCommand(
            invocation.extensionId,
            invocation.name,
            invocation.args,
            invocation.invokedName,
            invocation.signal,
          ),
        onSessionShutdown: runtime.onSessionShutdown,
        onSessionStart: runtime.onSessionStart,
        bindSession: runtime.bindSession,
        setEntrySink: runtime.setEntrySink,
        rebuildSystemPrompt: async () => {
          const rebuilt = await prepared.rebuildSystemPrompt("reload");
          if (!rebuilt.ok) {
            return { ok: false, message: rebuilt.message };
          }
          return {
            ok: true,
            systemPrompt: rebuilt.systemPrompt,
            ...(rebuilt.toolNames === undefined ? {} : { toolNames: rebuilt.toolNames }),
          };
        },
        async reload(currentSessionIdArg, control) {
          options.onReload?.();
          collectingPhase = "reload";
          pendingReloadDiagnostics = [];
          pendingReloadSilentDiagnostics = providerDirectory.reader
            .snapshot()
            .problems.filter((problem) => problem.source === "login_file")
            .map((problem) => fromDirectoryProblem(problem, "reload"));
          try {
            const preflight = await prepared.checkProjectInstructions?.();
            if (preflight !== undefined && !preflight.ok) {
              return { ok: false, message: preflight.message };
            }
            // Before the Extensions are torn down, so that a slow install keeps them running
            // (ADR 0030 §4.4).
            const packages = await sessionPackages.resolve(
              "reload",
              AbortSignal.any([signal, control.signal]),
              (event) => control.onPackageProgress(event.message),
            );
            control.onPackageProgress(undefined);
            pendingReloadDiagnostics.push(...packages.diagnostics);
            pendingReloadSilentDiagnostics.push(...packages.silentDiagnostics);
            // Invalidate completions started before or during reload so stale async results are dropped (ADR 0014 §3.3).
            invalidateCompletions();
            // Phase 1 (after teardown & cache eviction): static Skill discovery (`cli` -> `user` ->
            // `repo`) and conditional `read_skill` in `baseTools` before Extension `setup()` runs
            // (ADR 0015 §6.4).
            let staticReloadedSkills: SkillDiscoveryResult | undefined;
            const reloaded = await runtime.reload(currentSessionIdArg, {
              prepareBaseTools: async () => {
                staticReloadedSkills = await discoverSkills({
                  ...skillDiscoveryOptions,
                  packageSkills: sessionPackages.current().skills,
                  mode: "reload",
                });
                const nextTools = resolveTools();
                if (!nextTools.ok) {
                  throw new Error(nextTools.message);
                }
                for (const text of nextTools.notices) {
                  pendingReloadDiagnostics.push({
                    severity: "warning",
                    phase: "reload",
                    subsystem: "settings",
                    message: redact(text),
                  });
                }
                return prepared.prepareReloadBaseTools?.(
                  staticReloadedSkills.skills,
                  nextTools.tools,
                );
              },
              deferSessionStart: true,
            });
            invalidateCompletions();
            extensionProblems = reloaded.notices.map(redact);
            if (staticReloadedSkills === undefined) {
              throw new Error("Static Skill discovery did not run during reload");
            }
            // Phase 2: fire `resources_discover("reload")`, merge Extension Skills, update `read_skill`.
            const finalReloadedSkills = await mergeDiscoveredSkills(
              runtime,
              staticReloadedSkills,
              "reload",
            );
            prepared.finalizeReloadSkills?.(finalReloadedSkills.skills);
            const rebuilt = await prepared.rebuildSystemPrompt("reload");
            await runtime.dispatchSessionStart("reload");
            const reloadSkillWinnerSources = new Map<string, string>(
              finalReloadedSkills.skills.map((skill) => [
                skill.filePath,
                resourceSourceLabel(skill),
              ]),
            );
            const reloadSkillDiagnostics = finalReloadedSkills.diagnostics.map((diag) =>
              fromSkillDiagnostic(
                diag,
                "reload",
                diag.winnerPath === undefined
                  ? undefined
                  : reloadSkillWinnerSources.get(diag.winnerPath),
              ),
            );
            const reloadExtensionDiagnostics = [
              ...collectExtensionLoadDiagnostics(reloaded.loadDiagnostics, "reload"),
              ...pendingReloadDiagnostics,
            ];
            const mcpNowReplaced =
              reloaded.loadDiagnostics?.replacedBuiltins.includes(MCP_EXTENSION_ID) === true;
            if (mcp !== undefined && clientMcpCount > 0 && mcpNowReplaced && !mcpWasReplaced) {
              reloadExtensionDiagnostics.push({
                severity: "warning",
                phase: "reload",
                subsystem: "mcp",
                code: "client_mcp_ignored",
                message: CLIENT_MCP_REPLACED_NOTICE,
              });
            }
            mcpWasReplaced = mcpNowReplaced;
            const reloadSilentDiagnostics = [...pendingReloadSilentDiagnostics];
            if (!rebuilt.ok) {
              return {
                ok: false,
                message: rebuilt.message,
                skills: finalReloadedSkills.skills,
                diagnostics: [...reloadExtensionDiagnostics, ...reloadSkillDiagnostics],
                silentDiagnostics: reloadSilentDiagnostics,
              };
            }
            const { loaded, failed, skipped } = reloaded;
            return {
              ok: true,
              loaded,
              failed,
              skipped,
              systemPrompt: rebuilt.systemPrompt,
              ...(rebuilt.toolNames === undefined ? {} : { toolNames: rebuilt.toolNames }),
              skills: finalReloadedSkills.skills,
              diagnostics: [
                ...reloadExtensionDiagnostics,
                ...rebuilt.skipped.map((entry) => fromSkippedProjectInstructions(entry, "reload")),
                ...(rebuilt.skillCatalogDiagnostic === undefined
                  ? []
                  : [
                      fromSkillCatalogTruncationDiagnostic(
                        rebuilt.skillCatalogDiagnostic,
                        "reload",
                      ),
                    ]),
                ...reloadSkillDiagnostics,
              ],
              silentDiagnostics: reloadSilentDiagnostics,
            };
          } finally {
            collectingPhase = undefined;
            scopedModels.endReload();
          }
        },
      },
    });
    activeController = controller;
    if (pendingRegistryChanges > 0) {
      pendingRegistryChanges = 0;
      controller.toolRegistryChanged();
    }
    stopSettingsListening = settingsManager.subscribe(controller.settingsChanged);
    const completeArguments: ComposedSession["completeArguments"] = async (
      command,
      argumentPrefix,
      completionSignal,
    ) => {
      if (completionSignal.aborted) return null;
      const resolved = controller.resolveExtensionCommand(command);
      if (resolved === undefined) return null;
      const generationAtStart = completionGeneration;
      try {
        const items = await runtime.getCommandArgumentCompletions(
          resolved.extensionId,
          resolved.registeredName,
          argumentPrefix,
          completionSignal,
        );
        if (completionSignal.aborted || generationAtStart !== completionGeneration) return null;
        return items;
      } catch {
        return null;
      }
    };
    // The finalized Repository Root stays fixed across Session switches. Each opening has a fresh
    // watcher, after resolving --session and --worktree.
    const gitBranchWatcher = watchGitBranch(settings.repoRoot, safeEnv, controller.setGitBranch);
    stopWatchingBranch = () => gitBranchWatcher.dispose();
    reportInstallTelemetry(
      options.args,
      settingsManager,
      safeEnv,
      options.installTelemetryReporter,
    );

    const current = (): CurrentSession => {
      const { id, name } = controller.state().session;
      return { id, name: redact(name), folder: rootLocks.folder };
    };
    const closeOnce = async (keepWorktree: boolean): Promise<ClosedSession> => {
      const closedWorktree = await shutDown(!keepWorktree);
      return {
        session: current(),
        ...(closedWorktree === undefined ? {} : { worktree: closedWorktree }),
      };
    };
    let closing: Promise<ClosedSession> | undefined;
    return {
      ok: true,
      controller,
      current,
      close: (closeOptions) => {
        closing ??= closeOnce(closeOptions?.keepWorktree === true);
        return closing;
      },
      redact,
      settings: settingsManager,
      projectTrust,
      diagnosticStore,
      acquirer: prepared.acquirer,
      renderersOf: runtime.renderersOf,
      toolNames: prepared.currentToolNames ?? (() => prepared.toolNames),
      completeArguments,
    };
  };

  let composed: ComposedSession | SessionRefusal;
  try {
    composed = await compose();
  } catch (error) {
    await shutDown(false);
    throw error;
  }
  if (composed.ok) return composed;
  const discarded = await shutDown(discardWorktree);
  if (discarded?.cleanup === undefined) return composed;
  return { ...composed, worktree: { ...discarded, cleanup: discarded.cleanup } };
}

function defaultModelOf(settingsManager: SettingsManager): DefaultModel | undefined {
  const reference = settingsManager.getSettings().defaultModel;
  if (reference === undefined) return undefined;
  const { repoFile, globalFile } = settingsManager.getSnapshot();
  const { source } = settingsManager.inspect("defaultModel");
  return { reference, file: source === "repo" ? repoFile.path : globalFile.path };
}

type PickedStart =
  | { readonly ok: true; readonly settings: WorkspaceSettings; readonly picked?: PickedSession }
  | SessionRefusal;

// Whether a Session flag came with `--worktree <name>`, so the Worktree is opened to resume its
// own Sessions (§6.10). The parser refuses one with a generated name.
const resumesWorktree = (args: InteractiveArgs): boolean =>
  args.continueLatest === true || args.pickSession === true || args.session !== undefined;

// The Repository Root, and the saved Session a Session flag picked in it, if any. With `--session`
// the root may be the Session's own rather than the one the command line gave. With `--worktree`
// the root is the starting checkout's, and the pick waits until the Worktree is open.
async function pickStart(
  options: OpenSessionOptions,
  home: string,
  redact: Redact,
): Promise<PickedStart> {
  const { args } = options;
  if (args.session !== undefined && args.worktree === undefined) {
    const found = await pickSessionById(args.session, args, { ...options, home, redact });
    return found.ok ? found : refusalOf("session_unavailable", found.message);
  }
  const resolved = await resolveWorkspaceSettings(args, options);
  if (!resolved.ok) return refusalOf("invalid_root", resolved.message);
  const settings = resolved.value;
  if (!args.continueLatest || args.worktree !== undefined) return { ok: true, settings };
  const picked = await pickLatestIn(options, settings.repoRoot, home, redact);
  if (!picked.ok) return refusalOf("session_unavailable", picked.message);
  return picked.picked === undefined
    ? { ok: true, settings }
    : { ok: true, settings, picked: picked.picked };
}

type PickedIn =
  | { readonly ok: true; readonly picked?: PickedSession }
  | { readonly ok: false; readonly message: string };

async function pickLatestIn(
  { parentId }: OpenSessionOptions,
  root: string,
  home: string,
  redact: Redact,
): Promise<PickedIn> {
  return await pickLatest(createSessionLocks({ home, repoRoot: root, parentId }), redact);
}

// The saved Session that `--continue` or `--session` picks in the Worktree's root, which only
// that root's Sessions are searched for (§9.2). `--resume` picks in the Session picker.
async function pickInWorktree(
  options: OpenSessionOptions,
  root: string,
  home: string,
  redact: Redact,
): Promise<PickedIn> {
  const { args } = options;
  if (args.continueLatest === true) return await pickLatestIn(options, root, home, redact);
  if (args.session === undefined) return { ok: true };
  const found = await pickSessionById(
    { id: args.session.id, anyRoot: false },
    { repoRoot: root },
    { ...options, home, redact },
  );
  return found.ok ? { ok: true, picked: found.picked } : found;
}

interface TakenLock {
  readonly lock?: HeldLock;
  // The sessions folder of the locked root, where the Session file goes.
  readonly folder: string;
  readonly notices: readonly string[];
  // The notices again, with the other holders of the lock as they are now.
  readonly recheck: () => readonly string[];
}

// Takes a new Session's lock and words the Session notices it brings: another Coding Agent on the
// same Repository Root (ADR 0009 §5.8), or a lock that cannot be written (§5.9).
async function takeSessionLock(
  locks: SessionLocks,
  sessionId: string,
  redact: Redact,
): Promise<TakenLock> {
  const taken = await locks.acquire(sessionId);
  if (!taken.ok) {
    // A new Session's id is fresh, so a held lock is as unexpected as a failed write. Either way the
    // Session goes on in memory: a Session file written without the lock would break the
    // single-writer rule.
    const reason =
      taken.code === "failed" ? taken.message : `${taken.path} is held by another process`;
    const notices = [unsavedSessionsNotice(reason)];
    return { folder: locks.folder, notices, recheck: () => notices };
  }
  return takenLock(locks, taken.lock, redact);
}

// A Session switched to later in the process: §5.8's notice is shown once per process start, so it
// never looks for other holders again.
function noOtherHolders(locks: SessionLocks): Omit<TakenLock, "lock"> {
  return { folder: locks.folder, notices: [], recheck: () => [] };
}

function takenLock(locks: SessionLocks, lock: HeldLock, redact: Redact): TakenLock {
  const { folder, hostname, repoRoot } = locks;
  const othersNotices = () => {
    const others = locks.otherHolders();
    if (others === undefined) return [];
    // Redacted before the notice cuts it: a cut credential would no longer match.
    const name = redact(savedSessionName(folder, others.newest.sessionId) ?? "");
    return [otherHoldersNotice(others, shownPath(repoRoot, homedir()), hostname, name)];
  };
  return { lock, folder, notices: othersNotices(), recheck: othersNotices };
}
