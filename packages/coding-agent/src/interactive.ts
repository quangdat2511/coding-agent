import type { ChildProcessLauncher } from "@coding-agent/tools";
import { renderTui } from "@coding-agent/tui";
import {
  type AgentRunsConfig,
  type PreparedAgentRuns,
  prepareAgentRuns as prepareRealAgentRuns,
} from "./agent-run-factory.ts";
import { diagnostic, redactorOf } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { InteractiveArgs } from "./interactive-args.ts";
import { RUN_LIMITS_BY_PROFILE, resolveAgentRunSettings } from "./run-config.ts";
import { createSessionController } from "./session-controller.ts";
import { attachTui, type RenderTui } from "./tui-adapter.ts";

// The interactive path (ADR 0009 §7): one Session, whose Coding Tasks each run as a new Agent Run
// over the Session's Transcript, driven by the Full-screen TUI through the Session Controller. It
// runs under the `ask` Approval Policy, writes no files yet, and applies the default Run Limits to
// each Agent Run.

export interface InteractiveOptions {
  readonly args: InteractiveArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  // Diagnostics before the TUI starts. Once it owns the screen, everything goes to the Session
  // view.
  readonly stderr: (text: string) => void;
  // Aborting it cancels the active Agent Run, waits for it to settle, and ends the run with exit
  // code 130.
  readonly signal: AbortSignal;
  // Whether standard input and output are both a terminal. The TUI cannot run on a pipe.
  readonly isTerminal: boolean;
  // Starts every bash and Verification child, so it must come from the hardened entry point.
  readonly launcher: ChildProcessLauncher;
  // Called once the TUI is up and a signal can cancel; before that, a signal ends the run at once.
  readonly onReady?: () => void;
  // Seams for tests: the TUI, and what prepares the Session's Agent Runs.
  readonly render?: RenderTui;
  readonly prepareAgentRuns?: (
    config: AgentRunsConfig,
    launcher: ChildProcessLauncher,
  ) => Promise<PreparedAgentRuns>;
  // Issues the Session id. Defaults to a UUIDv4.
  readonly newSessionId?: () => string;
}

export async function runInteractive(options: InteractiveOptions): Promise<ExitCode> {
  const { stderr, signal } = options;
  const render = options.render ?? renderTui;
  const prepareAgentRuns = options.prepareAgentRuns ?? prepareRealAgentRuns;

  // Configuration is resolved once, before the TUI takes the screen, so a refusal reads as a
  // plain error on the terminal and exits 2 without opening anything.
  const resolved = await resolveAgentRunSettings(options.args, options);
  if (!resolved.ok) {
    stderr(diagnostic(resolved.message));
    return 2;
  }
  if (!options.isTerminal) {
    stderr(
      diagnostic(
        "the interactive path needs a terminal on standard input and output; " +
          "use `coding-agent run` for a task without one",
      ),
    );
    return 2;
  }
  if (signal.aborted) return 130;

  const settings = resolved.value;
  const redact = redactorOf(settings.credential);
  // The Session is created here: its tools, workspace and system prompt are built once and reused
  // by every Agent Run in it. A failure exits 2 before the TUI draws (ADR 0009 §7.7).
  const prepared = await prepareAgentRuns(
    { ...settings, approvalPolicy: options.args.approvalPolicy },
    options.launcher,
  );
  if (!prepared.ok) {
    stderr(diagnostic(redact(prepared.message)));
    return 2;
  }
  if (signal.aborted) return 130;

  const controller = createSessionController({
    root: settings.repoRoot,
    model: { provider: settings.model.provider, id: settings.model.id },
    systemPrompt: prepared.systemPrompt,
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: prepared.open,
    redact,
    notices: prepared.skippedInstructions.map(
      ({ path, reason }) => `Project Instructions candidate ${path} skipped: ${reason}`,
    ),
    ...(options.newSessionId === undefined ? {} : { newSessionId: options.newSessionId }),
  });
  const { handle, detach } = attachTui(controller, render);

  const { promise: exit, resolve: requestExit } = Promise.withResolvers<ExitCode>();
  void controller.quitRequested.then(() => requestExit(0));
  // A signal is not a Quit: it cancels the active Agent Run, if any, and ends the run with 130.
  const onAbort = () => {
    controller.stop(typeof signal.reason === "string" ? signal.reason : undefined);
    requestExit(130);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  options.onReady?.();
  // A listener never runs for an abort that came first.
  if (signal.aborted) onAbort();

  const code = await exit;
  signal.removeEventListener("abort", onAbort);
  // The Agent Run settles, and its outcome reaches the Session view, before the TUI goes.
  await controller.idle();
  detach();
  await handle.unmount();
  return code;
}
