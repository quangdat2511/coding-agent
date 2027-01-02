import type { AgentResult } from "@coding-agent/agent-core";
import { diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { MCP_RESOURCE_TOOLS } from "./mcp/resources.ts";
import { escapeControls } from "./models-listing.ts";
import { ALLOW_FLAG, type OneShotArgs, PRINT_SHORT_FLAG } from "./one-shot-args.ts";
import { type OpenSessionOptions, openSession } from "./open-session.ts";
import { toolCallSummary } from "./projection.ts";
import type { ProviderDirectoryStartup } from "./provider-directory.ts";
import { resumeLine } from "./session-by-id.ts";
import {
  type ControllerState,
  type ControllerUpdate,
  type SessionController,
  signInElsewhere,
} from "./session-controller.ts";
import type { SessionLogEntry, SessionNotice } from "./session-log.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { closedWorktreeLine } from "./worktree-removal.ts";

// One-shot mode (ADR 0026): `coding-agent -p "<prompt>"` is a Client of the Session that
// `openSession` builds. It submits the prompt once, answers each Approval by the rule of `--allow`,
// and ends when the Session is idle. Standard output gets only the answer of a run that succeeded.
// Everything else goes to standard error: the notices, the errors, one line for each Tool Call when
// standard error is a terminal, the denied calls and the resume line. Reading standard input,
// `--json` and the endings of ADR 0026 §6 beyond the exit codes are CDA-588's.

export interface OneShotOptions
  extends Pick<OpenSessionOptions, "cwd" | "env" | "launcher" | "signal" | "credentials"> {
  readonly args: OneShotArgs;
  // Writes the answer. It resolves once the text is written.
  readonly stdout: (text: string) => Promise<void>;
  readonly stderr: (text: string) => void;
  // Whether standard error is a terminal, which shows one line for each Tool Call (ADR 0026 §4.2).
  readonly progress: boolean;
}

// The prefix of MCP Server tools (ADR 0021 §4.1). Such a name, and the name of a tool for MCP
// Resources, is known only once a server answered, so a wrong one is reported after the run started
// instead of before it (ADR 0026 §3).
const MCP_TOOL_PREFIX = "mcp__";

const waitsForMcp = (name: string): boolean =>
  name.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.includes(name);

const deniedReason = (toolName: string): string =>
  `Nobody can answer Approvals in one-shot mode (coding-agent ${PRINT_SHORT_FLAG}), so a rule denied ` +
  `this call. Running the command again with ${ALLOW_FLAG} ${toolName} would allow ${toolName}.`;

// The notices that name the Trust dialog also name the flag, which is all that works here.
const TRUST_COMMAND = /run \/trust or pass --trust-project/u;

function noticeText({ text, code }: SessionNotice): string {
  if (
    code === "repository_extensions_untrusted" ||
    code === "repository_settings_untrusted" ||
    code === "repository_mcp_untrusted"
  ) {
    return text.replace(TRUST_COMMAND, "pass --trust-project");
  }
  return text;
}

function answerOf({ finalMessage }: AgentResult): string {
  return (finalMessage?.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

const listed = (names: readonly string[]): string => names.join(", ");

// Matches `debugLogWritten` and `bugReportWritten` in `@coding-agent/tui` (ADR 0022 §8.2), which
// one-shot mode cannot import because of Ink/React.
function debugLogWritten(
  path: string,
  counts: { readonly errors: number; readonly collisions: number; readonly warnings: number },
): string {
  const errLabel = counts.errors === 1 ? "error" : "errors";
  const colLabel = counts.collisions === 1 ? "collision" : "collisions";
  const warnLabel = counts.warnings === 1 ? "warning" : "warnings";
  return `Debug log written (${counts.errors} ${errLabel}, ${counts.collisions} ${colLabel}, ${counts.warnings} ${warnLabel}): ${path}`;
}

// `Denied: bash (2), edit (1). To allow them: --allow bash,edit`, with the names that `--allow`
// already gave kept in the flag (ADR 0026 §3).
function deniedLine(denied: ReadonlyMap<string, number>, allow: OneShotArgs["allow"]): string {
  const counts = [...denied].map(([name, count]) => `${name} (${count})`);
  const given = Array.isArray(allow) ? allow : [];
  const names = [...new Set([...given, ...denied.keys()])];
  return `Denied: ${counts.join(", ")}. To allow them: ${ALLOW_FLAG} ${names.join(",")}\n`;
}

// What the opening refuses before any run: the names of `--allow` that no tool of the Session has.
// MCP tool names wait for their servers.
function unknownNames(allow: OneShotArgs["allow"], known: readonly string[]) {
  if (!Array.isArray(allow)) return { now: [], later: [] };
  const missing = allow.filter((name) => !known.includes(name));
  return {
    now: missing.filter((name) => !waitsForMcp(name)),
    later: missing.filter(waitsForMcp),
  };
}

export async function runOneShot(
  options: OneShotOptions,
  startup?: ProviderDirectoryStartup,
): Promise<ExitCode> {
  const { args, stderr, signal } = options;
  const { prompt, allow, ...sessionArgs } = args;
  const session = await openSession(
    {
      args: sessionArgs,
      cwd: options.cwd,
      env: options.env,
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      launcher: options.launcher,
      signal,
      // Nobody answers an Extension Dialog, so each gets its no-answer value at once.
      hasUI: false,
      onProgress: (message) => stderr(`${message}\n`),
      // One process keeps one Session, and nobody can sign in to an MCP Server (ADR 0026 §5).
      switchesSessions: false,
      waitForMcp: { signIn: false },
    },
    startup,
  );
  if (!session.ok) {
    if (session.code === "cancelled") return 130;
    stderr(diagnostic(session.message));
    const line = closedWorktreeLine(session.worktree);
    if (line !== undefined) stderr(diagnostic(line));
    return session.code === "package_failed" ? 1 : 2;
  }

  const denied = new Map<string, number>();
  let code: ExitCode;
  try {
    code = await driveSession({
      controller: session.controller,
      toolNames: session.toolNames,
      options,
      prompt,
      allow,
      denied,
    });
  } catch (error) {
    await session.close({ keepWorktree: true });
    throw error;
  }
  // The resume line does not wait for `close()`, where the Extensions can take seconds to stop
  // (ADR 0009 §9.7).
  if (sessionArgs.worktree === undefined) {
    const current = session.current();
    const line = resumeLine(codingAgentHome(options.env, options.cwd), current.folder, current);
    if (line !== undefined) stderr(`${line}\n`);
  }
  if (denied.size > 0) stderr(deniedLine(denied, allow));
  const line = closedWorktreeLine((await session.close()).worktree);
  if (line !== undefined) stderr(`${line}\n`);
  return signal.aborted ? 130 : code;
}

interface DriveOptions {
  readonly controller: SessionController;
  readonly toolNames: () => readonly string[];
  readonly options: OneShotOptions;
  readonly prompt: string;
  readonly allow: OneShotArgs["allow"];
  // The denied calls by tool name, in the order of their first denial.
  readonly denied: Map<string, number>;
}

async function driveSession({
  controller,
  toolNames,
  options,
  prompt,
  allow,
  denied,
}: DriveOptions): Promise<ExitCode> {
  const { stderr, signal } = options;
  const unknown = unknownNames(allow, toolNames());
  const decided = new Set<string>();
  let mcpChecked = unknown.later.length === 0;
  let lastResult: AgentResult | undefined;
  // The failure of the last Manual Compaction, which gives the exit code of a prompt that starts
  // no run (ADR 0026 §5).
  let compactionFailure: string | undefined;
  let submitted = false;
  const finished = Promise.withResolvers<void>();

  function decide(runId: string, approvalId: string, toolName: string): void {
    const allowed = allow === "all" || (allow?.includes(toolName) ?? false);
    if (!allowed) denied.set(toolName, (denied.get(toolName) ?? 0) + 1);
    void controller
      .act("run.resolveApproval", {
        runId,
        approvalId,
        decision: allowed ? "allow" : "deny",
        decidedBy: "policy",
        ...(allowed ? {} : { reason: deniedReason(toolName) }),
      })
      .then((reply) => {
        if (!reply.ok && reply.reason.code === "failed") stderr(diagnostic(reply.message));
      });
  }

  function onState(state: ControllerState): void {
    const run = state.run;
    const approval = run?.approval;
    if (run !== undefined && approval !== undefined && !decided.has(approval.approvalId)) {
      decided.add(approval.approvalId);
      decide(run.id, approval.approvalId, approval.toolName);
    }
    // A Model Turn starts only after the wait for the MCP Servers (ADR 0025 §8).
    if (!mcpChecked && run !== undefined && run.modelTurn >= 1) {
      mcpChecked = true;
      const names = toolNames();
      const missing = unknown.later.filter((name) => !names.includes(name));
      if (missing.length > 0) {
        stderr(
          diagnostic(`${ALLOW_FLAG} names no tool of a connected MCP Server: ${listed(missing)}.`),
        );
      }
    }
    if (submitted && state.idle) finished.resolve();
  }

  function onEntry(entry: SessionLogEntry): void {
    if (entry.type === "session_notice") {
      stderr(`${noticeText(entry)}\n`);
    } else if (entry.type === "run_settled") {
      lastResult = entry.data.result;
    } else if (entry.type === "compaction") {
      compactionFailure = entry.outcome === "failed" ? entry.failure.message : undefined;
    } else if (entry.type === "tool_call_queued" && options.progress) {
      // The model wrote the name and the arguments, so their control characters show as escapes.
      const { name, arguments: callArguments } = entry.data.toolCall;
      stderr(`${escapeControls(`> ${name}: ${toolCallSummary(name, callArguments)}`)}\n`);
    }
  }

  // Subscribed before the names are checked, so that the notices of the opening, such as a skipped
  // Extension whose tool `--allow` names, come first (ADR 0026 §5).
  const unsubscribe = controller.subscribe((update: ControllerUpdate) => {
    if (update.type === "opened") {
      // The saved log of a resumed Session holds only what its runs did. Its notices are those of
      // this process's start.
      for (const entry of update.log) if (entry.type === "session_notice") onEntry(entry);
      onState(update.state);
    } else if (update.type === "appended") {
      onEntry(update.entry);
    } else {
      onState(update.state);
    }
  });
  const stop = () => {
    controller.stop(typeof signal.reason === "string" ? signal.reason : undefined);
    void controller.idle().then(finished.resolve);
  };
  signal.addEventListener("abort", stop, { once: true });
  void controller.quitRequested.then(finished.resolve);
  try {
    if (unknown.now.length > 0) {
      const valid = [...toolNames()].sort();
      stderr(
        diagnostic(
          `${ALLOW_FLAG} names no tool of this Session: ${listed(unknown.now)}. The tools are: ${listed(valid)}.`,
        ),
      );
      return 2;
    }
    if (signal.aborted) {
      stop();
      await finished.promise;
      return 130;
    }
    const reply = await controller.act("session.submit", { text: prompt, kind: "followUp" });
    if (!reply.ok) {
      stderr(diagnostic(reply.message));
      // Nothing ran: no model, or a sign-in that needs the Full-screen TUI (ADR 0026 §6).
      const signIn =
        reply.reason.code === "failed" &&
        (reply.reason.message === signInElsewhere("login") ||
          reply.reason.message === signInElsewhere("logout"));
      return reply.reason.code === "no_model" || signIn ? 2 : 1;
    }
    if ("handled" in reply && reply.clientAction !== undefined) {
      const command = prompt.trim().split(/\s/u)[0] ?? prompt;
      stderr(
        diagnostic(
          `${command} needs the Full-screen TUI, which ${PRINT_SHORT_FLAG} has not; run coding-agent to use it`,
        ),
      );
      return 2;
    }
    submitted = true;
    if (controller.state().idle) finished.resolve();
    await finished.promise;
    if (signal.aborted) return 130;
    if ("handled" in reply) {
      if (reply.exportedPath !== undefined) {
        stderr(`Exported the Session to ${reply.exportedPath}\n`);
      }
      if (reply.debugLog !== undefined) {
        stderr(`${debugLogWritten(reply.debugLog.path, reply.debugLog.counts)}\n`);
      }
      if (reply.bugReportPath !== undefined) {
        stderr(`Bug Report written to ${reply.bugReportPath}. Review it before sharing.\n`);
      }
    }
    if (lastResult === undefined) {
      if (compactionFailure !== undefined) {
        stderr(diagnostic(`the compaction failed: ${compactionFailure}`));
        return 1;
      }
      const end =
        "handled" in reply && reply.commandId !== undefined
          ? await controller.extensionCommandEnd(reply.commandId)
          : undefined;
      return end === "failed" ? 1 : 0;
    }
    return await ended(lastResult, options);
  } finally {
    signal.removeEventListener("abort", stop);
    unsubscribe();
  }
}

// The answer of the last run, or its error (ADR 0026 §4.1).
async function ended(result: AgentResult, { stdout, stderr }: OneShotOptions): Promise<ExitCode> {
  if (result.outcome === "succeeded") {
    const answer = answerOf(result);
    await stdout(answer.endsWith("\n") || answer === "" ? answer : `${answer}\n`);
    return 0;
  }
  if (result.outcome === "failed") {
    stderr(diagnostic(`the run failed: ${result.failure.message}`));
    return 1;
  }
  const reason = result.cancellation.reason;
  stderr(
    diagnostic(reason === undefined ? "the run was cancelled" : `the run was cancelled: ${reason}`),
  );
  return 1;
}
