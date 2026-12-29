import type { AgentResult, AgentRun, UsageTotals } from "@coding-agent/agent-core";
import { resolveCacheRetention } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { type ChildProcessLauncher, DEFAULT_TOOL_NAMES } from "@coding-agent/tools";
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
import { invalidLoginMessage } from "./credentials-file.ts";
import { diagnostic, messageOf } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { ExtensionSettingsSnapshot } from "./extensions/public.ts";
import {
  createStartupExtensionRuntime,
  type StartupExtensionRuntime,
} from "./extensions/runtime.ts";
import { extensionSettingsSnapshot } from "./extensions/settings.ts";
import { formatAutoApproveKeyCommandRefusal } from "./models-file.ts";
import { type ProviderDirectoryStartup, prepareDirectoryStartup } from "./provider-directory.ts";
import {
  formatHeadlessDiagnosticLine,
  fromSkillDiagnostic,
  fromSkippedProjectInstructions,
} from "./resource-diagnostics.ts";
import { effectiveTransportRetryBound } from "./retry-settings.ts";
import type { RunArgs } from "./run-args.ts";
import {
  type CredentialSnapshot,
  type ModelId,
  type RunConfig,
  removeCreated,
  resolveRunConfig,
  type WorkspaceSettings,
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
import { resolveBuiltInTools } from "./tools-settings.ts";
import {
  accumulateSessionUsage,
  collectRunCost,
  type SessionUsage,
  stripRawUsage,
} from "./turn-cost.ts";
import { createVirtualModelRouter, ROUTING_CANCELLED } from "./virtual-model-routing.ts";

export interface HeadlessOptions {
  readonly telemetry?: TelemetryContext;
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
  // Record the failure for the CLI to report after cleanup and pending writes finish.
  readonly onFatal?: (error: unknown) => void;
  // Called once the Agent Run can take `cancel`.
  readonly onRunOpened?: () => void;
  // Seam for tests: what opens the Agent Run. Defaults to the real factory.
  readonly openRun?: typeof openRun;
  // Seam for cross-platform tests of the post-composition Built-in Tool filter.
  readonly platform?: NodeJS.Platform;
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
function describeUsage(usage: UsageTotals, costUsd: number | undefined, label = "usage"): string {
  const { cachedInputTokens = 0, cacheWriteTokens = 0 } = usage;
  const fields = [`↑${formatTokens(usage.inputTokens)}`, `↓${formatTokens(usage.outputTokens)}`];
  if (cachedInputTokens > 0) fields.push(`R${formatTokens(cachedInputTokens)}`);
  if (cacheWriteTokens > 0) fields.push(`W${formatTokens(cacheWriteTokens)}`);
  if (costUsd !== undefined) fields.push(formatCost(costUsd));
  return diagnostic(`${label}: ${fields.join(" ")}`);
}

// The routing calls of a Virtual Model, which no Agent Result holds.
function describeRoutingUsage(usage: SessionUsage): string {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } = usage;
  return describeUsage(
    {
      inputTokens,
      outputTokens,
      cachedInputTokens: cacheReadTokens,
      cacheWriteTokens,
    },
    costUsd,
    "routing usage",
  );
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
// interactive-only keys, whose configured values a headless run ignores.
export function headlessExtensionSettings({
  compaction,
  retry,
}: EffectiveSettings): ExtensionSettingsSnapshot {
  return extensionSettingsSnapshot({
    ...effectiveSettingsOf({}),
    compaction,
    retry,
    cacheWarming: "off",
  });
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
  virtualModel: ModelId | undefined,
): RunRecord {
  return {
    codingAgent: BUILD_INFO,
    provider: config.model.provider,
    model: config.model.id,
    ...(virtualModel === undefined ? {} : { virtualModel }),
    thinkingLevel: config.thinkingLevel ?? null,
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

type PreparedRuns = Extract<PreparedAgentRuns, { ok: true }>;

const MAX_SYSTEM_PROMPT_BUILDS = 8;

// Builds the system prompt again until no tool changed while it was built, so the prompt and the
// tool names match the Tool Declarations that the Agent Run sends (ADR 0011 §7.2).
async function withCurrentSystemPrompt(
  prepared: PreparedRuns,
  toolRevision: () => number,
): Promise<PreparedRuns | { readonly ok: false; readonly message: string }> {
  for (let build = 0; build < MAX_SYSTEM_PROMPT_BUILDS; build += 1) {
    const revision = toolRevision();
    const rebuilt = await prepared.rebuildSystemPrompt("startup");
    if (!rebuilt.ok) return rebuilt;
    if (toolRevision() !== revision) continue;
    const { skillCatalogDiagnostic: _replaced, ...kept } = prepared;
    const { systemPrompt, toolNames, skipped, skillCatalogDiagnostic } = rebuilt;
    return {
      ...kept,
      systemPrompt,
      toolNames: toolNames ?? prepared.toolNames,
      skippedInstructions: skipped,
      ...(skillCatalogDiagnostic === undefined ? {} : { skillCatalogDiagnostic }),
    };
  }
  return { ok: false, message: "the tools kept changing while the system prompt was built" };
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
  const emitHeadlessDiagnostic = (severity: "info" | "warning" | "error", message: string) => {
    const line = formatHeadlessDiagnosticLine({ severity, message }, { redact });
    if (line !== undefined) stderr(line);
  };
  const reportFatal =
    options.onFatal ?? ((error: unknown) => stderr(internalError(messageOf(error))));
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
    emitHeadlessDiagnostic("warning", notice);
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
  if (options.args.profile === "terminalbench" && options.args.tools !== undefined) {
    return refuse(
      {
        code: "INVALID_CONFIGURATION",
        message: "--tools cannot be used with --profile terminalbench",
      },
      stderr,
    );
  }

  // Headless ignores defaultTools from Settings Files under every profile (ADR 0018 §6).
  const resolvedTools = resolveBuiltInTools({
    settingsDefaultTools: DEFAULT_TOOL_NAMES,
    ...(options.args.tools === undefined ? {} : { cliTools: options.args.tools }),
    platform: options.platform ?? process.platform,
  });
  if (!resolvedTools.ok) {
    return refuse({ code: "INVALID_CONFIGURATION", message: resolvedTools.message }, stderr);
  }
  const selectedTools = resolvedTools.tools;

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
  const settings = {
    ...settingsManager.getSettings(),
    enableInstallTelemetry: false,
    enableLocalTelemetryTrace: false,
  };

  const cliExtensions = options.args.extensions ?? [];
  const configContext = {
    cwd: options.cwd,
    env: safeEnv,
    credentials,
    providerDirectory,
    isReservedProvider: effectiveStartup.extensionProviders.isReserved,
  };
  let createdDirectories: readonly string[] = [];

  let running = false;
  let files: RunFiles | undefined;
  let stopListening = (): void => undefined;
  let extensionRuntime: StartupExtensionRuntime | undefined;
  const stopNoticeListening = effectiveStartup.addNoticeListener((message) => {
    emitHeadlessDiagnostic("warning", message);
  });
  let activeCancel: () => Promise<boolean> = async () => false;
  try {
    const sessionId = crypto.randomUUID();
    const cliSkills = options.args.skills ?? [];
    let finalizedSkills: SkillDiscoveryResult | undefined;
    let skillsBinding: AgentRunSkillsBinding | undefined;
    let prepared: PreparedRuns | undefined;
    let toolRevision = 0;
    let preparedToolRevision = 0;

    const runSettings = {
      ...(options.telemetry && { telemetry: options.telemetry }),
      redact,
      getSettings: () => settings,
      providerSessionId: () => sessionId,
      selectedTools,
      onThrashGuard: () => stderr(diagnostic(AUTOMATIC_COMPACTION_STOPPED_NOTICE)),
      cacheRetention: resolveCacheRetention(undefined, safeEnv),
      sessionId,
    };
    const prepareStartup = async (
      workspace: WorkspaceSettings,
    ): Promise<(Refusal & { readonly field?: string }) | undefined> => {
      // Validate the CLI Skills before running any Extension setup.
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
        return {
          code: "INVALID_CONFIGURATION",
          field: "--skill",
          message: formatSkillDiagnostic(fatalSkill),
        };
      }
      finalizedSkills = staticSkills;

      if (cliExtensions.length > 0) {
        extensionRuntime = await createStartupExtensionRuntime({
          ...(options.telemetry && { telemetry: options.telemetry }),
          mode: "headless",
          sessionId,
          codingAgentHome: home,
          repoRoot: workspace.repoRoot,
          cwd: options.cwd,
          noExtensions: true,
          cliExtensions,
          redact,
          providerDirectory: effectiveStartup.extensionProviders,
          onProviderConflict: (message) => emitHeadlessDiagnostic("warning", message),
          cancelRun: () => activeCancel(),
          onDiagnostic: (diag) => emitHeadlessDiagnostic(diag.level, diag.message),
          onToolDiagnostic: (diag) =>
            emitHeadlessDiagnostic(diag.level, `${diag.extensionId}: ${diag.message}`),
          onRegistryChanged: () => {
            toolRevision += 1;
          },
          onUiNotify: (extId, text) => emitHeadlessDiagnostic("warning", `${extId}: ${text}`),
          getSettings: () => headlessExtensionSettings(settings),
        });
        if (extensionRuntime.fatalError !== undefined) {
          return {
            code: "INVALID_CONFIGURATION",
            field: "--extension",
            message: extensionRuntime.fatalError,
          };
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
      if (runtimeForStartup === undefined) return undefined;
      // A tool can change while the system prompt is built, so only changes before the build are in it.
      const revisionBeforePrompt = toolRevision;
      const result = await prepareAgentRuns(
        {
          ...runSettings,
          givenRepoRoot: workspace.givenRepoRoot,
          verification: workspace.verification,
          approvalPolicy: options.args.approvalPolicy,
        },
        options.launcher,
        safeEnv,
        options.cwd,
        runtimeForStartup.binding,
        skillsBinding,
      );
      if (!result.ok) return result;
      prepared = result;
      preparedToolRevision = revisionBeforePrompt;
      return undefined;
    };

    const resolved = await resolveRunConfig(
      options.args,
      configContext,
      cliExtensions.length === 0 ? undefined : prepareStartup,
    );
    if (!resolved.ok) return refuse(resolved, stderr);
    createdDirectories = resolved.createdDirectories;
    if (cliExtensions.length === 0 && cliSkills.length > 0) {
      const failure = await prepareStartup(resolved.config);
      if (failure !== undefined) {
        await removeCreated(createdDirectories);
        return refuse(failure, stderr);
      }
    }

    const { virtualModel } = resolved;
    let config: RunConfig;
    let routingUsage: SessionUsage | undefined;
    if (resolved.virtualModel === undefined) {
      config = resolved.config;
    } else {
      // Only an Extension registers a Virtual Model.
      if (extensionRuntime === undefined) throw new Error("no Extension is loaded");
      // Its Extensions see the Session start before `route` runs, as in an interactive Session.
      await extensionRuntime.dispatchSessionStart("startup");
      const { objective, thinkingLevel, limits } = resolved.config;
      const routed = await createVirtualModelRouter({
        ...(options.telemetry && { telemetry: options.telemetry }),
        directory: providerDirectory,
        state: extensionRuntime.virtualModelState,
        redact,
        providerSessionId: () => sessionId,
        transportRetryBound: () => effectiveTransportRetryBound(settings.retry),
        graceMs: limits.cancellationGraceMs,
        now: systemClock.now,
      }).route({
        virtualModel: resolved.virtualModel,
        submissionId: `submission-${crypto.randomUUID()}`,
        prompt: objective,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        signal: options.signal,
        calls: {
          started: () => undefined,
          completed: ({ usage, accountingComplete }) => {
            routingUsage = accumulateSessionUsage(
              routingUsage,
              stripRawUsage(usage),
              accountingComplete,
            );
          },
        },
      });
      if (routingUsage !== undefined) stderr(describeRoutingUsage(routingUsage));
      if (!routed.ok) {
        await removeCreated(createdDirectories);
        stderr(diagnostic(routed.message));
        return { exitCode: routed.cancelled ? 130 : 2 };
      }
      if (prepared !== undefined && toolRevision !== preparedToolRevision) {
        const current = await withCurrentSystemPrompt(prepared, () => toolRevision);
        if (!current.ok || options.signal.aborted) {
          await removeCreated(createdDirectories);
          if (options.signal.aborted) {
            stderr(diagnostic(ROUTING_CANCELLED));
            return { exitCode: 130 };
          }
          if (!current.ok) stderr(diagnostic(current.message));
          return { exitCode: 2 };
        }
        prepared = current;
      }
      if (routed.notice !== undefined) stderr(diagnostic(routed.notice));
      routed.acceptState();
      const { thinkingLevel: _requested, ...unrouted } = resolved.config;
      config = { ...unrouted, ...routed.model };
    }

    if (options.args.approvalPolicy === "ask") {
      const targetProvider = providerDirectory.reader
        .snapshot()
        .providers.find(({ id }) => id === config.model.provider);
      if (
        targetProvider?.credentialStatus.state === "failing" &&
        targetProvider.credentialStatus.source === "login"
      ) {
        await removeCreated(createdDirectories);
        return refuse(
          {
            code: "INVALID_CONFIGURATION",
            message: invalidLoginMessage(config.model.provider),
          },
          stderr,
        );
      }
    }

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
    if (virtualModel === undefined) await extensionRuntime?.dispatchSessionStart("startup");

    const { run: agentRun, skippedInstructions, skillCatalogDiagnostic } = opened;
    for (const skipped of skippedInstructions) {
      const line = formatHeadlessDiagnosticLine(
        fromSkippedProjectInstructions(skipped, "startup"),
        { redact },
      );
      if (line !== undefined) stderr(line);
    }
    if (finalizedSkills !== undefined) {
      for (const diag of finalizedSkills.diagnostics) {
        const line = formatHeadlessDiagnosticLine(fromSkillDiagnostic(diag, "startup"), {
          redact,
        });
        if (line !== undefined) stderr(line);
      }
      for (const skill of finalizedSkills.skills) {
        if (skill.disableModelInvocation) {
          const line = formatHeadlessDiagnosticLine(
            {
              severity: "warning",
              message: `Skill "${skill.name}" (${skill.filePath}) has disable-model-invocation: true and cannot be invoked in headless mode`,
            },
            { redact },
          );
          if (line !== undefined) stderr(line);
        }
      }
    }
    if (skillCatalogDiagnostic !== undefined) {
      const { omittedCount, totalVisibleCount } = skillCatalogDiagnostic;
      const line = formatHeadlessDiagnosticLine(
        {
          severity: "warning",
          message: `Skill Catalog truncated: ${omittedCount} of ${totalVisibleCount} model-visible ${totalVisibleCount === 1 ? "Skill" : "Skills"} omitted from the system prompt; all remain readable via read_skill.`,
        },
        { redact },
      );
      if (line !== undefined) stderr(line);
    }

    files = await openRunFiles(
      config.outputDir,
      runRecord(config, settings, opened, virtualModel),
      redact,
    );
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
    const agentRunCost = await runCost;
    const routingCost = routingUsage === undefined ? 0 : routingUsage.costUsd;
    // One unknown part makes the whole cost unknown.
    const costUsd =
      agentRunCost === undefined || routingCost === undefined
        ? undefined
        : agentRunCost + routingCost;
    const logFailure = await logged;
    const providerAfterRun = providerDirectory.reader
      .snapshot()
      .providers.find(({ id }) => id === config.model.provider);
    const preRunLoginFailure =
      result.outcome === "failed" &&
      result.usage.inputTokens === 0 &&
      result.usage.outputTokens === 0 &&
      providerAfterRun?.credentialStatus.state === "failing" &&
      providerAfterRun.credentialStatus.source === "login" &&
      providerAfterRun.credentialStatus.failure.kind === "login_invalid";
    const exitCode: ExitCode =
      logFailure !== undefined ? 70 : preRunLoginFailure ? 2 : EXIT_CODE_BY_OUTCOME[result.outcome];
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
    stderr(describeUsage(result.usage, agentRunCost));
    if (logFailure !== undefined) {
      reportFatal(new Error(`events.jsonl is incomplete: ${logFailure}`));
    }
    if (resultFailure !== undefined) {
      reportFatal(new Error(`result.json was not written: ${resultFailure}`));
      return { exitCode: 70, result };
    }
    return { exitCode, result };
  } catch (error) {
    if (!running) {
      await files?.discard();
      files = undefined;
      await removeCreated(createdDirectories);
    }
    reportFatal(error);
    return { exitCode: 70 };
  } finally {
    stopNoticeListening();
    stopListening();
    await extensionRuntime?.shutdown("quit").catch(() => undefined);
    await effectiveStartup.waitForLoginRefreshes();
    await files?.close().catch(() => undefined);
  }
}
