import type { AgentResult, AgentRun, UsageTotals } from "@coding-agent/agent-core";
import { resolveCacheRetention } from "@coding-agent/ai";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { formatCost, formatTokens } from "@coding-agent/tui/format";
import {
  type AgentRunFactoryResult,
  type AgentRunSkillsBinding,
  openRun,
  type PreparedAgentRuns,
  prepareAgentRuns,
} from "./agent-run-factory.ts";
import { BUILD_INFO } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import { AUTOMATIC_COMPACTION_STOPPED_NOTICE } from "./compaction/compactor.ts";
import { diagnostic, messageOf } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { ExtensionSettingsSnapshot } from "./extensions/public.ts";
import {
  createStartupExtensionRuntime,
  type StartupExtensionRuntime,
} from "./extensions/runtime.ts";
import { formatAutoApproveKeyCommandRefusal } from "./models-file.ts";
import { type ProviderDirectoryStartup, prepareDirectoryStartup } from "./provider-directory.ts";
import { effectiveTransportRetryBound } from "./retry-settings.ts";
import type { RunArgs } from "./run-args.ts";
import {
  type CredentialSnapshot,
  type RunConfig,
  removeCreated,
  resolveRunConfig,
  resolveWorkspaceSettings,
} from "./run-config.ts";
import { openRunFiles, type RunFiles, type RunRecord } from "./run-files.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { type EffectiveSettings, effectiveSettingsOf } from "./settings/catalog.ts";
import { SettingsManager } from "./settings/manager.ts";
import {
  discoverSkills,
  formatSkillDiagnostic,
  mergeDiscoveredSkills,
  type Skill,
  type SkillDiscoveryResult,
} from "./skills.ts";
import { collectRunCost } from "./turn-cost.ts";

export interface HeadlessOptions {
  readonly args: RunArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials?: CredentialSnapshot;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  // Starts every bash and Verification child, so it must come from the hardened entry point.
  readonly launcher: ChildProcessLauncher;
  // Aborting it dispatches `cancel`; a string abort reason becomes the cancellation reason.
  readonly signal: AbortSignal;
  // Called once the Agent Run can take `cancel`.
  readonly onRunOpened?: () => void;
  // Seam for tests: what opens the Agent Run. Defaults to the real factory.
  readonly openRun?: typeof openRun;
}

export interface HeadlessResult {
  readonly exitCode: ExitCode;
  // Absent when no Agent Run settled.
  readonly result?: AgentResult;
}

const EXIT_CODE_BY_OUTCOME = {
  succeeded: 0,
  failed: 1,
  cancelled: 130,
} as const satisfies Record<AgentResult["outcome"], ExitCode>;

interface Refusal {
  readonly code: "INVALID_CONFIGURATION";
  readonly message: string;
}

const internalError = (message: string): string => diagnostic(`internal error: ${message}`);

async function failureOf(task: Promise<void>): Promise<string | undefined> {
  return task.then(
    () => undefined,
    (error: unknown) => messageOf(error),
  );
}

function refuse({ message }: Refusal, stderr: (text: string) => void): HeadlessResult {
  stderr(diagnostic(message));
  return { exitCode: 2 };
}

const HEADLESS_APPROVAL_CANCELLATION = "Headless mode cannot receive an Approval";

// Headless mode cannot receive an Approval. Cancel instead of waiting indefinitely or
// fabricating a person's decision. This observer is needed only under "ask".
async function cancelOnApproval(run: AgentRun): Promise<void> {
  for await (const event of run.events()) {
    if (event.type !== "approval_requested") continue;
    await run.dispatch({ type: "cancel", reason: HEADLESS_APPROVAL_CANCELLATION });
    return;
  }
}

function finalText({ finalMessage }: AgentResult): string {
  return (finalMessage?.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

function describeOutcome(result: AgentResult): string {
  const changed = result.workspaceChanged ? "yes" : "no";
  const outcome = diagnostic(`${result.outcome}; workspace changed: ${changed}`);
  if (result.outcome === "failed") {
    return outcome + diagnostic(`${result.failure.code}: ${result.failure.message}`);
  }
  if (
    result.outcome === "cancelled" &&
    result.cancellation.reason === HEADLESS_APPROVAL_CANCELLATION
  ) {
    return outcome + diagnostic(result.cancellation.reason);
  }
  return outcome;
}

// The tokens of the Agent Result, compactions included, and their cost. R and W appear only
// above zero, and the cost only when it is known, so an unpriced run never reads as free.
function describeUsage(usage: UsageTotals, costUsd: number | undefined): string {
  const { cachedInputTokens = 0, cacheWriteTokens = 0 } = usage;
  const fields = [`↑${formatTokens(usage.inputTokens)}`, `↓${formatTokens(usage.outputTokens)}`];
  if (cachedInputTokens > 0) fields.push(`R${formatTokens(cachedInputTokens)}`);
  if (cacheWriteTokens > 0) fields.push(`W${formatTokens(cacheWriteTokens)}`);
  if (costUsd !== undefined) fields.push(formatCost(costUsd));
  return diagnostic(`usage: ${fields.join(" ")}`);
}

// The two streams are diagnostic only (ADR 0005 §3): a failed write must not change the exit code.
function printer(write: (text: string) => void, redact: (text: string) => string) {
  return (text: string): void => {
    try {
      write(redact(text));
    } catch {}
  };
}

// What `api.getSettings()` gives an Extension in a headless run (ADR 0016 §5.2): the validated
// `compaction` and `retry` keys, Cache Warming off (ADR 0012 §5), and the catalog defaults of the
// interactive-only keys, which a headless run never validates, whatever the Settings File says.
function headlessExtensionSettings({
  compaction,
  retry,
}: EffectiveSettings): ExtensionSettingsSnapshot {
  return { ...effectiveSettingsOf({}), compaction, retry, cacheWarming: "off" };
}

function runRecord(
  config: RunConfig,
  { compaction, retry }: EffectiveSettings,
  {
    systemPrompt,
    toolNames,
    contextWindow,
    turnOutputCap,
  }: Extract<AgentRunFactoryResult, { ok: true }>,
): RunRecord {
  return {
    codingAgent: BUILD_INFO,
    provider: config.model.provider,
    model: config.model.id,
    sampling: { ...config.sampling, maxOutputTokens: turnOutputCap },
    transportRetryBound: effectiveTransportRetryBound(retry),
    repoRoot: config.repoRoot,
    profile: config.profile,
    limits: config.limits,
    approvalPolicy: config.approvalPolicy,
    verification: config.verification,
    tools: toolNames,
    systemPrompt,
    ...(config.model.cost !== undefined ? { pricing: config.model.cost } : {}),
    compaction: { ...compaction, contextWindow },
  };
}

const isHeadlessReadableSkill = (skill: Skill): boolean => !skill.disableModelInvocation;

export function runHeadless(options: HeadlessOptions): Promise<HeadlessResult> {
  return runHeadlessWithDirectory(options);
}

export async function runHeadlessWithDirectory(
  options: HeadlessOptions,
  startup?: ProviderDirectoryStartup,
): Promise<HeadlessResult> {
  // Read the single user-level Models File before credential capture when not already supplied by
  // the CLI composition root, so `apiKeyEnv` names join the scrub set (CDA-254, CDA-257).
  const {
    credentials,
    env: safeEnv,
    redact,
    startup: effectiveStartup,
    modelsFile,
  } = await prepareDirectoryStartup(options.env, options.cwd, options.credentials, startup, {
    launcher: options.launcher,
    approvalPolicy: options.args.approvalPolicy,
  });
  const providerDirectory = effectiveStartup.owner;
  const stdout = printer(options.stdout, redact);
  const stderr = printer(options.stderr, redact);
  if (modelsFile?.status === "file_error") {
    return refuse({ code: "INVALID_CONFIGURATION", message: modelsFile.refusal }, stderr);
  }
  if (effectiveStartup.credentialsFileRefusal !== undefined) {
    return refuse(
      { code: "INVALID_CONFIGURATION", message: effectiveStartup.credentialsFileRefusal },
      stderr,
    );
  }
  if (modelsFile?.status === "declaration_error") {
    for (const line of modelsFile.refusals) {
      stderr(diagnostic(line));
    }
    return { exitCode: 2 };
  }
  if (
    modelsFile?.status === "loaded" &&
    options.args.approvalPolicy === "auto-approve" &&
    modelsFile.keyCommandProviders[0] !== undefined
  ) {
    return refuse(
      {
        code: "INVALID_CONFIGURATION",
        message: formatAutoApproveKeyCommandRefusal(
          modelsFile.path,
          modelsFile.keyCommandProviders[0],
        ),
      },
      stderr,
    );
  }
  for (const notice of effectiveStartup.notices) {
    stderr(diagnostic(notice));
  }

  if (
    options.args.profile === "terminalbench" &&
    options.args.extensions !== undefined &&
    options.args.extensions.length > 0
  ) {
    return refuse(
      {
        code: "INVALID_CONFIGURATION",
        message: "--extension cannot be used with --profile terminalbench",
      },
      stderr,
    );
  }
  if (
    options.args.profile === "terminalbench" &&
    options.args.skills !== undefined &&
    options.args.skills.length > 0
  ) {
    return refuse(
      {
        code: "INVALID_CONFIGURATION",
        message: "--skill cannot be used with --profile terminalbench",
      },
      stderr,
    );
  }

  const home = codingAgentHome(safeEnv, options.cwd);
  // The Global Settings File is read before any Agent Run, and a problem in it ends the run with
  // exit code 2 (ADR 0013 §5): nobody reads a notice in an unattended run. A missing file is not a
  // problem. A read-only manager never looks at the Repository Settings File, and headless checks
  // only the `compaction` and `retry` keys. The profile plays no part, so both Evaluation Profiles
  // bind the same values.
  const settingsManager = await SettingsManager.createReadOnly({ home, env: safeEnv });
  const settingsRefusal = settingsManager.getHeadlessRefusal();
  if (settingsRefusal !== undefined) {
    return refuse({ code: "INVALID_CONFIGURATION", message: settingsRefusal }, stderr);
  }
  const settings = settingsManager.getSettings();

  const cliExtensions = options.args.extensions ?? [];
  const configContext = { cwd: options.cwd, env: safeEnv, credentials, providerDirectory };
  // Preserve the ordinary startup checks when no Extension can contribute the chosen model.
  const earlyConfig =
    cliExtensions.length === 0 ? await resolveRunConfig(options.args, configContext) : undefined;
  if (earlyConfig?.ok === false) return refuse(earlyConfig, stderr);
  let createdDirectories = earlyConfig?.createdDirectories ?? [];

  let running = false;
  let files: RunFiles | undefined;
  let stopListening = (): void => undefined;
  let extensionRuntime: StartupExtensionRuntime | undefined;
  const stopNoticeListening = effectiveStartup.addNoticeListener((message) => {
    stderr(diagnostic(message));
  });
  let activeCancel: () => Promise<boolean> = async () => false;
  try {
    const sessionId = crypto.randomUUID();
    const cliSkills = options.args.skills ?? [];
    let finalizedSkills: SkillDiscoveryResult | undefined;
    let skillsBinding: AgentRunSkillsBinding | undefined;
    let prepared: Extract<PreparedAgentRuns, { ok: true }> | undefined;

    const checkedWorkspace =
      earlyConfig === undefined
        ? await resolveWorkspaceSettings(options.args, configContext)
        : { ok: true as const, value: earlyConfig.config };
    if (!checkedWorkspace.ok) return refuse(checkedWorkspace, stderr);
    const workspace = checkedWorkspace.value;
    // Zero-skill / zero-extension fast path (ADR 0005 §5, ADR 0011 §2.3, ADR 0015 §7.3):
    // Headless auto-discovery stays off by default, and skips both Skill discovery and Extension
    // startup completely when neither `--skill` nor `--extension` is passed.
    if (cliSkills.length > 0 || cliExtensions.length > 0) {
      // Phase-1 static CLI `--skill` discovery runs before Extension startup so fatal errors clean
      // up `createdDirectories` and exit 2 before Extension `setup()`, `run.json`, or `Agent Run`.
      const staticSkills = await discoverSkills({
        codingAgentHome: home,
        repoRoot: workspace.repoRoot,
        cwd: options.cwd,
        mode: "startup",
        cliPaths: cliSkills,
        disableAutoDiscovery: true,
      });
      const fatalSkill = staticSkills.diagnostics.find((diag) => diag.fatal);
      if (fatalSkill !== undefined) {
        await removeCreated(createdDirectories);
        return refuse(
          { code: "INVALID_CONFIGURATION", message: formatSkillDiagnostic(fatalSkill) },
          stderr,
        );
      }
      finalizedSkills = staticSkills;

      if (cliExtensions.length > 0) {
        extensionRuntime = await createStartupExtensionRuntime({
          mode: "headless",
          sessionId,
          codingAgentHome: home,
          repoRoot: workspace.repoRoot,
          cwd: options.cwd,
          noExtensions: true,
          cliExtensions,
          redact,
          providerDirectory: effectiveStartup.extensionProviders,
          onProviderConflict: (message) => stderr(diagnostic(message)),
          cancelRun: () => activeCancel(),
          onDiagnostic: (diag) => stderr(diagnostic(diag.message)),
          onToolDiagnostic: (diag) => stderr(diagnostic(`${diag.extensionId}: ${diag.message}`)),
          onUiNotify: (extId, text) => stderr(diagnostic(`${extId}: ${text}`)),
          getSettings: () => headlessExtensionSettings(settings),
        });
        if (extensionRuntime.fatalError !== undefined) {
          await removeCreated(createdDirectories);
          return refuse(
            { code: "INVALID_CONFIGURATION", message: extensionRuntime.fatalError },
            stderr,
          );
        }
      }

      const runtimeForStartup = extensionRuntime;
      skillsBinding = {
        initialSkills: staticSkills.skills,
        hasReadableSkill: (list) => list.some(isHeadlessReadableSkill),
        ...(runtimeForStartup === undefined
          ? {}
          : {
              finalizeStartupSkills: async () => {
                finalizedSkills = await mergeDiscoveredSkills(
                  runtimeForStartup,
                  staticSkills,
                  "startup",
                );
                return finalizedSkills.skills;
              },
            }),
      };
    }

    const runSettings = {
      redact,
      getSettings: () => settings,
      onThrashGuard: () => stderr(diagnostic(AUTOMATIC_COMPACTION_STOPPED_NOTICE)),
      cacheRetention: resolveCacheRetention(undefined, safeEnv),
      sessionId,
    };
    if (extensionRuntime !== undefined) {
      const result = await prepareAgentRuns(
        { ...workspace, ...runSettings, approvalPolicy: options.args.approvalPolicy },
        options.launcher,
        safeEnv,
        options.cwd,
        extensionRuntime.binding,
        skillsBinding,
      );
      if (!result.ok) return refuse(result, stderr);
      prepared = result;
    }

    const resolved = earlyConfig ?? (await resolveRunConfig(options.args, configContext));
    if (!resolved.ok) return refuse(resolved, stderr);
    const { config } = resolved;
    createdDirectories = resolved.createdDirectories;

    const opened = await (options.openRun ?? openRun)(
      { ...config, ...runSettings },
      options.launcher,
      safeEnv,
      options.cwd,
      extensionRuntime?.binding,
      options.signal,
      skillsBinding,
      prepared,
    );
    if (!opened.ok) {
      await removeCreated(createdDirectories);
      return refuse(opened, stderr);
    }
    await extensionRuntime?.dispatchSessionStart("startup");

    const { run: agentRun, skippedInstructions, skillCatalogDiagnostic } = opened;
    for (const { path, reason } of skippedInstructions) {
      stderr(diagnostic(`Project Instructions candidate ${path} skipped: ${reason}`));
    }
    if (finalizedSkills !== undefined) {
      for (const diag of finalizedSkills.diagnostics) {
        stderr(diagnostic(formatSkillDiagnostic(diag)));
      }
      for (const skill of finalizedSkills.skills) {
        if (skill.disableModelInvocation) {
          stderr(
            diagnostic(
              `Skill "${skill.name}" (${skill.filePath}) has disable-model-invocation: true and cannot be invoked in headless mode`,
            ),
          );
        }
      }
    }
    if (skillCatalogDiagnostic !== undefined) {
      const { omittedCount, totalVisibleCount } = skillCatalogDiagnostic;
      stderr(
        diagnostic(
          `Skill Catalog truncated: ${omittedCount} of ${totalVisibleCount} model-visible ${totalVisibleCount === 1 ? "Skill" : "Skills"} omitted from the system prompt; all remain readable via read_skill.`,
        ),
      );
    }

    files = await openRunFiles(config.outputDir, runRecord(config, settings, opened), redact);
    // Never awaited by the Agent Run, so a failed write surfaces only once it has settled.
    const logged = failureOf(files.logEvents(agentRun.events()));
    const runCost = collectRunCost(agentRun.events(), config.model.cost !== undefined);

    const cancel = () => {
      const { reason } = options.signal;
      return agentRun.dispatch({
        type: "cancel",
        ...(typeof reason === "string" ? { reason } : {}),
      });
    };
    activeCancel = () =>
      cancel().then(
        (res) => res.accepted,
        () => false,
      );
    const onAbort = () => {
      cancel().catch((error: unknown) =>
        stderr(internalError(`cancel was not dispatched: ${messageOf(error)}`)),
      );
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    stopListening = () => options.signal.removeEventListener("abort", onAbort);
    options.onRunOpened?.();

    // A listener never runs for an abort that came first, so that abort cancels in place of `start`.
    const task = { objective: config.objective };
    const dispatched = await (options.signal.aborted
      ? cancel()
      : agentRun.dispatch({ type: "start", task }));
    if (!dispatched.accepted)
      throw new Error(`the Agent Run refused its first command: ${dispatched.message}`);
    running = true;

    const approval = config.approvalPolicy === "ask" ? cancelOnApproval(agentRun) : undefined;
    const result = await agentRun.result();
    await approval;
    const finishedAt = systemClock.now();
    await extensionRuntime?.waitForObservers();
    const costUsd = await runCost;
    const logFailure = await logged;
    const exitCode: ExitCode = logFailure === undefined ? EXIT_CODE_BY_OUTCOME[result.outcome] : 70;
    const resultFailure = await failureOf(
      files.writeResult({
        exitCode,
        result,
        finishedAt,
        ...(costUsd !== undefined ? { costUsd } : {}),
      }),
    );

    const text = finalText(result);
    if (text !== "") stdout(text.endsWith("\n") ? text : `${text}\n`);
    stderr(describeOutcome(result));
    stderr(describeUsage(result.usage, costUsd));
    if (logFailure !== undefined)
      stderr(internalError(`events.jsonl is incomplete: ${logFailure}`));
    if (resultFailure !== undefined) {
      stderr(internalError(`result.json was not written: ${resultFailure}`));
      return { exitCode: 70, result };
    }
    return { exitCode, result };
  } catch (error) {
    if (!running) {
      await files?.discard();
      files = undefined;
      await removeCreated(createdDirectories);
    }
    stderr(internalError(messageOf(error)));
    return { exitCode: 70 };
  } finally {
    stopNoticeListening();
    stopListening();
    await extensionRuntime?.shutdown("quit").catch(() => undefined);
    await files?.close().catch(() => undefined);
  }
}
