import { homedir } from "node:os";
import { renderTui } from "@coding-agent/tui";
import { diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { type ReadKeybindingsText, readKeybindingsFile } from "./keybindings-file.ts";
import {
  type ClosedWorktree,
  type ComposedSession,
  type OpenSessionOptions,
  openSession,
} from "./open-session.ts";
import { prefetchManagedBinaries } from "./prefetch.ts";
import type { ProviderDirectoryStartup } from "./provider-directory.ts";
import {
  fromKeyBindingProblem,
  fromProjectionDiagnostic,
  fromShortcutConflict,
  type ResourceDiagnosticInput,
} from "./resource-diagnostics.ts";
import { resumeLine } from "./session-by-id.ts";
import { shownPath } from "./session-lock.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { type AttachOptions, attachTui, type RenderTui } from "./tui-adapter.ts";
import { cleanupLine } from "./worktree-removal.ts";

// The interactive path (ADR 0009 §7): the Full-screen TUI as the Client of the Session that
// `openSession` builds. What belongs to the terminal is here: the check that there is one, the
// Keybindings File, the TUI itself, the printed text and the exit codes. With `--resume`, a new
// Session starts and the TUI opens with the Session picker showing. Ctrl+N and Ctrl+R switch to a
// new Session or another saved one of the same root, through the Session Controller.

export interface InteractiveOptions
  extends Omit<
    OpenSessionOptions,
    "hasUI" | "onProgress" | "beforeOpening" | "keybindings" | "onReload"
  > {
  readonly boundary?: AttachOptions["boundary"];
  // The line printed after the TUI closes: the command that resumes a saved Session, or what
  // cleanup at Quit did to a Worktree.
  readonly stdout: (text: string) => void;
  // Diagnostics before the TUI starts. Once it owns the screen, everything goes to the Session
  // view.
  readonly stderr: (text: string) => void;
  // Aborting it cancels the active Agent Run, waits for it to settle, releases the Session lock,
  // and ends the run with exit code 130. The command line aborts it on SIGINT, SIGTERM and SIGHUP.
  readonly signal: AbortSignal;
  // Whether standard input and output are both a terminal. The TUI cannot run on a pipe.
  readonly isTerminal: boolean;
  // Called once the TUI is up and a signal can cancel; before that, a signal ends the run at once.
  readonly onReady?: () => void;
  // Replaces the TUI, for tests.
  readonly render?: RenderTui;
  // Replaces how the Keybindings File is read, for tests.
  readonly readKeybindingsText?: ReadKeybindingsText;
}

const NEEDS_TERMINAL =
  "the interactive path needs a terminal on standard input and output; " +
  "use `coding-agent run` for a task without one";

export function runInteractive(options: InteractiveOptions): Promise<ExitCode> {
  return runInteractiveWithDirectory(options);
}

export async function runInteractiveWithDirectory(
  options: InteractiveOptions,
  startup?: ProviderDirectoryStartup,
): Promise<ExitCode> {
  const { stderr } = options;
  const home = codingAgentHome(options.env, options.cwd);
  // The Keybindings File is read here and again on each `/reload`. A problem is a notice and the
  // TUI keeps the default keys for what the file did not give.
  const readKeybindings = () => readKeybindingsFile(home, options.readKeybindingsText);
  const keyTable = createKeyTableDiagnostics();
  const session = await openSession(
    {
      ...options,
      // A person answers every Extension Dialog in the TUI (ADR 0025 §4.2).
      hasUI: true,
      onProgress: (message) => stderr(`${message}\n`),
      beforeOpening: () => (options.isTerminal ? undefined : NEEDS_TERMINAL),
      keybindings: { file: await readKeybindings(), reload: readKeybindings },
      loginDialogs: true,
      onReload: keyTable.reloading,
    },
    startup,
  );
  // The TUI has not taken the screen yet, so a refusal reads as a plain error on the terminal.
  if (!session.ok) {
    if (session.code === "cancelled") return 130;
    stderr(diagnostic(session.message));
    if (session.worktree !== undefined) stderr(diagnostic(worktreeLine(session.worktree)));
    return 2;
  }

  let code: ExitCode;
  try {
    code = await runTui(session, options, keyTable.record);
  } catch (error) {
    await session.close({ keepWorktree: true });
    throw error;
  }
  // The command that resumes the Session the TUI ended on or, in its place, what cleanup did to the
  // Worktree (ADR 0009 §6.8, §9.7). The resume line does not wait for `close()`, where the
  // Extensions can take seconds to stop.
  if (options.args.worktree === undefined) {
    const current = session.current();
    const line = resumeLine(home, current.folder, current);
    if (line !== undefined) options.stdout(`${line}\n`);
  }
  const { worktree } = await session.close();
  if (worktree?.cleanup !== undefined) {
    options.stdout(`${worktreeLine({ ...worktree, cleanup: worktree.cleanup })}\n`);
  }
  return code;
}

// What the TUI finds wrong with the keys, each recorded once until the next `/reload`: the TUI
// reports all of them again whenever it builds its key table.
function createKeyTableDiagnostics() {
  let phase: "startup" | "reload" = "startup";
  const recorded = new Set<string>();
  return {
    reloading: () => {
      phase = "reload";
      recorded.clear();
    },
    record: (
      session: ComposedSession,
      describe: (phase: "startup" | "reload") => ResourceDiagnosticInput,
    ) => {
      const found = describe(phase);
      const key = `${found.subsystem}:${found.code ?? ""}:${found.message}`;
      if (recorded.has(key)) return;
      recorded.add(key);
      session.diagnosticStore.recordResourceDiagnostic(found);
    },
  };
}

const worktreeLine = ({ name, path, cleanup }: Required<ClosedWorktree>): string =>
  cleanupLine(cleanup, { name, shownPath: shownPath(path, homedir()) });

async function runTui(
  session: ComposedSession,
  options: InteractiveOptions,
  recordKeyTable: ReturnType<typeof createKeyTableDiagnostics>["record"],
): Promise<ExitCode> {
  const { controller, diagnosticStore } = session;
  const { signal } = options;
  // `--resume` starts a new Session, as a plain start does, with the Session picker showing (§9.4).
  const { handle, detach } = attachTui(controller, options.render ?? renderTui, {
    boundary: options.boundary,
    startInPicker: options.args.pickSession === true,
    cacheWarmingNotices: () => session.settings.getSettings().notices.cacheWarming,
    renderersOf: session.renderersOf,
    redact: session.redact,
    requestArgumentCompletions: session.completeArguments,
    onProjectionDiagnostic: (found) => {
      diagnosticStore.recordRuntimeDiagnostic(
        fromProjectionDiagnostic(found, controller.sessionId),
      );
    },
    onShortcutConflict: (conflict) =>
      recordKeyTable(session, (phase) => fromShortcutConflict(conflict, phase)),
    onKeyBindingProblem: (problem) =>
      recordKeyTable(session, (phase) => fromKeyBindingProblem(problem, phase)),
  });
  // After the TUI is up, and not awaited: the Prompt takes input while rg and fd download.
  const prefetch = prefetchManagedBinaries(session.acquirer, controller.notice);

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
  // An unfinished download removes its staging files before the TUI goes (ADR 0010 §6).
  await prefetch.stop();
  // The Agent Run settles, and its outcome reaches the Session view, before the TUI goes.
  await controller.idle();
  detach();
  await handle.unmount();
  return signal.aborted ? 130 : code;
}
