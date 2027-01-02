import { writeSync } from "node:fs";
import type { AgentResult } from "@coding-agent/agent-core";
import type { AssistantMessage } from "@coding-agent/ai";
import { BUILD_INFO } from "./build-info.ts";
import { diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { MCP_RESOURCE_TOOLS } from "./mcp/resources.ts";
import { escapeControls } from "./models-listing.ts";
import { ALLOW_FLAG, type OneShotArgs, PRINT_SHORT_FLAG } from "./one-shot-args.ts";
import { readOneShotStdin, type StdinKind } from "./one-shot-stdin.ts";
import {
  type ClosedSession,
  type ComposedSession,
  type OpenSessionOptions,
  openSession,
} from "./open-session.ts";
import { toolCallSummary } from "./projection.ts";
import type { ProviderDirectoryStartup } from "./provider-directory.ts";
import { formatJsonLine } from "./rpc/outbox.ts";
import { RPC_PROTOCOL_VERSION } from "./rpc/protocol.ts";
import { withoutProviderData } from "./rpc/updates.ts";
import { resumeLine } from "./session-by-id.ts";
import {
  type ControllerState,
  type ControllerUpdate,
  type SessionController,
  signInElsewhere,
} from "./session-controller.ts";
import type { SessionLogEntry, SessionNotice } from "./session-log.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { SHUTDOWN_LIMIT_MS } from "./shutdown-limit.ts";
import type { StandardOutput } from "./standard-output.ts";
import { isStreamedEvent } from "./stored-events.ts";
import { type SessionUsage, sessionRequestOf, usageWith } from "./turn-cost.ts";
import { closedWorktreeLine } from "./worktree-removal.ts";

// One-shot mode (ADR 0026): `coding-agent -p [<prompt>]` is a Client of the Session that
// `openSession` builds. It reads optional standard input, submits the prompt once, answers each
// Approval by the rule of `--allow`, and ends when the Session is idle. In text mode standard
// output gets only the answer of a run that succeeded; with `--json`, it gets `session`, the
// Session log entries without streamed pieces, and `result`. Everything else goes to standard
// error. After the answer or `result` is written, closing the Session gets 8 s; if it hangs, the
// process exits with the run's own code and a line on standard error.

export type OneShotOutcome = "succeeded" | "failed" | "cancelled" | "handled" | "refused";

export interface OneShotSessionLine {
  readonly type: "session";
  readonly protocolVersion: typeof RPC_PROTOCOL_VERSION;
  readonly agent: { readonly version: string };
  readonly sessionId: string;
  readonly repoRoot: string;
}

export interface OneShotDeniedCall {
  readonly tool: string;
  readonly count: number;
}

export interface OneShotResultLine {
  readonly type: "result";
  readonly outcome: OneShotOutcome;
  readonly exitCode: ExitCode;
  readonly text: string;
  readonly denied: readonly OneShotDeniedCall[];
  readonly usage: Omit<SessionUsage, "costUsd">;
  readonly costUsd?: number;
  readonly error?: string;
}

type NonCrashExitCode = Exclude<ExitCode, 70>;

export interface OneShotOptions
  extends Pick<OpenSessionOptions, "cwd" | "env" | "launcher" | "signal" | "credentials"> {
  readonly args: OneShotArgs;
  readonly output: StandardOutput;
  readonly input?: ReadableStream<Uint8Array>;
  readonly stdinIsTerminal?: boolean;
  readonly stdinKind?: StdinKind;
  readonly stdinSilenceMs?: number;
  readonly stderr: (text: string) => void;
  // Whether standard error is a terminal, which shows one line for each Tool Call (ADR 0026 §4.2).
  readonly progress: boolean;
  // Forces exit with the run's own code if `session.close()` hangs past SHUTDOWN_LIMIT_MS.
  readonly onForceClose?: (code: NonCrashExitCode) => void;
}

// The prefix of MCP Server tools (ADR 0021 §4.1). Such a name, and the name of a tool for MCP
// Resources, is known only once a server answered, so a wrong one is reported after the run started
// instead of before it (ADR 0026 §3).
const MCP_TOOL_PREFIX = "mcp__";
const LINE_END = new Uint8Array([0x0a]);
const encoder = new TextEncoder();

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

function textOfMessage(message: AssistantMessage | undefined): string {
  return (message?.content ?? [])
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

function resultLineOf({
  outcome,
  exitCode,
  text,
  denied,
  callUsage,
  error,
}: {
  readonly outcome: OneShotOutcome;
  readonly exitCode: ExitCode;
  readonly text: string;
  readonly denied: ReadonlyMap<string, number>;
  readonly callUsage: SessionUsage | undefined;
  readonly error?: string;
}): OneShotResultLine {
  const { costUsd, ...usage } = callUsage ?? { inputTokens: 0, outputTokens: 0 };
  return {
    type: "result",
    outcome,
    exitCode,
    text,
    denied: [...denied].map(([tool, count]) => ({ tool, count })),
    usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(error === undefined ? {} : { error }),
  };
}

function createOneShotWriter(output: StandardOutput, json: boolean, onReaderClosed: () => void) {
  let last: Promise<void> = Promise.resolve();
  let notifiedClosed = false;

  const enqueue = (chunk: Uint8Array): void => {
    if (output.failure() !== undefined) return;
    last = last.then(async () => {
      if (output.failure() !== undefined) return;
      try {
        await output.write(chunk);
      } catch {
        if (output.failure() === "reader_closed" && !notifiedClosed) {
          notifiedClosed = true;
          onReaderClosed();
        }
      }
    });
  };

  return {
    writeText: (text: string): void => enqueue(encoder.encode(text)),
    writeJson: (line: object): void => {
      if (!json) return;
      const bytes = formatJsonLine(line);
      // On Windows, stray text without a line end would otherwise swallow the next JSON line.
      enqueue(output.shared ? Buffer.concat([LINE_END, bytes]) : bytes);
    },
    flush: (): Promise<void> => last,
  };
}

type PromptResult =
  | { readonly ok: true; readonly prompt: string }
  | {
      readonly ok: false;
      readonly code: 2 | 130;
      readonly outcome: "refused" | "cancelled";
      readonly message?: string;
    };

async function readStdinForPrompt(
  options: OneShotOptions,
): Promise<
  | { readonly ok: true; readonly text: string | undefined }
  | Exclude<PromptResult, { readonly ok: true }>
> {
  const { input, stdinKind, stdinSilenceMs, signal, stderr } = options;
  if (input === undefined) return { ok: true, text: undefined };
  const read = await readOneShotStdin({
    input,
    signal,
    stderr,
    ...(stdinKind === undefined ? {} : { kind: stdinKind }),
    ...(stdinSilenceMs === undefined ? {} : { silenceMs: stdinSilenceMs }),
  });
  if (!read.ok) {
    if (read.code === "cancelled") {
      const reason = typeof signal.reason === "string" ? signal.reason : undefined;
      return {
        ok: false,
        code: 130,
        outcome: "cancelled",
        ...(reason === undefined ? {} : { message: reason }),
      };
    }
    return { ok: false, code: 2, outcome: "refused", message: read.message };
  }
  return { ok: true, text: read.text };
}

async function resolvePrompt(options: OneShotOptions): Promise<PromptResult> {
  const { args, input, stdinIsTerminal } = options;
  if (args.prompt === undefined) {
    if (stdinIsTerminal || input === undefined) {
      return {
        ok: false,
        code: 2,
        outcome: "refused",
        message: `${PRINT_SHORT_FLAG} requires a prompt argument or piped standard input`,
      };
    }
    const read = await readStdinForPrompt(options);
    if (!read.ok) return read;
    if (read.text === undefined || read.text.trim() === "") {
      return {
        ok: false,
        code: 2,
        outcome: "refused",
        message: `${PRINT_SHORT_FLAG} requires a prompt argument or non-empty standard input`,
      };
    }
    return { ok: true, prompt: read.text };
  }
  if (stdinIsTerminal || input === undefined) return { ok: true, prompt: args.prompt };
  const read = await readStdinForPrompt(options);
  if (!read.ok) return read;
  if (read.text === undefined || read.text.trim() === "") return { ok: true, prompt: args.prompt };
  const ending = read.text.endsWith("\n") ? "" : "\n";
  return { ok: true, prompt: `${args.prompt}\n\n<stdin>\n${read.text}${ending}</stdin>` };
}

function exitCodeAfter(
  code: NonCrashExitCode,
  output: StandardOutput,
  signal: AbortSignal,
): NonCrashExitCode {
  if (output.failure() === "failed") return 2;
  if (signal.aborted) return 130;
  if (output.failure() === "reader_closed") return 0;
  return code;
}

async function closeWithLimit(
  session: Pick<ComposedSession, "close">,
  code: NonCrashExitCode,
  options: OneShotOptions,
): Promise<ClosedSession> {
  const { signal, onForceClose } = options;
  const timer = signal.aborted
    ? undefined
    : setTimeout(() => {
        const finalCode: NonCrashExitCode = signal.aborted ? 130 : code;
        try {
          writeSync(
            2,
            diagnostic(`the Session did not close within ${SHUTDOWN_LIMIT_MS / 1000} s; exiting`),
          );
        } catch {}
        onForceClose?.(finalCode);
      }, SHUTDOWN_LIMIT_MS);
  try {
    return await session.close();
  } finally {
    clearTimeout(timer);
  }
}

export async function runOneShot(
  options: OneShotOptions,
  startup?: ProviderDirectoryStartup,
): Promise<ExitCode> {
  const { args, output, stderr, signal } = options;
  const json = args.json === true;
  const { prompt: _prompt, allow, json: _json, ...sessionArgs } = args;
  let onReaderClosed = (): void => {};
  const writer = createOneShotWriter(output, json, () => onReaderClosed());
  const denied = new Map<string, number>();

  const finishWithoutSession = async (
    code: NonCrashExitCode,
    outcome: OneShotOutcome,
    error?: string,
    extraStderr?: string,
  ): Promise<NonCrashExitCode> => {
    if (error !== undefined && outcome !== "cancelled") stderr(diagnostic(error));
    if (extraStderr !== undefined) stderr(diagnostic(extraStderr));
    if (json) {
      writer.writeJson(
        resultLineOf({ outcome, exitCode: code, text: "", denied, callUsage: undefined, error }),
      );
      await writer.flush();
    }
    return exitCodeAfter(code, output, signal);
  };

  const resolvedPrompt = await resolvePrompt(options);
  if (!resolvedPrompt.ok) {
    return await finishWithoutSession(
      resolvedPrompt.code,
      resolvedPrompt.outcome,
      resolvedPrompt.message,
    );
  }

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
    if (session.code === "cancelled") {
      return await finishWithoutSession(130, "cancelled", session.message);
    }
    return await finishWithoutSession(
      session.code === "package_failed" ? 1 : 2,
      "refused",
      session.message,
      closedWorktreeLine(session.worktree),
    );
  }

  let code: NonCrashExitCode;
  try {
    code = await driveSession({
      controller: session.controller,
      toolNames: session.toolNames,
      options,
      writer,
      setOnReaderClosed: (handler) => {
        onReaderClosed = handler;
      },
      prompt: resolvedPrompt.prompt,
      allow,
      json,
      denied,
    });
  } catch (error) {
    await session.close({ keepWorktree: true });
    throw error;
  }
  // Wait for the answer or `result` to reach the reader before starting the 8 s close limit, so a
  // slow reader such as `less` is never cut off (ADR 0026 §6).
  await writer.flush();
  // The resume line does not wait for `close()`, where the Extensions can take seconds to stop
  // (ADR 0009 §9.7).
  if (sessionArgs.worktree === undefined) {
    const current = session.current();
    const line = resumeLine(codingAgentHome(options.env, options.cwd), current.folder, current);
    if (line !== undefined) stderr(`${line}\n`);
  }
  if (denied.size > 0) stderr(deniedLine(denied, allow));
  const closeExitCode = exitCodeAfter(code, output, signal);
  const closed = await closeWithLimit(session, closeExitCode, options);
  const line = closedWorktreeLine(closed.worktree);
  if (line !== undefined) stderr(`${line}\n`);
  return exitCodeAfter(code, output, signal);
}

interface DriveOptions {
  readonly controller: SessionController;
  readonly toolNames: () => readonly string[];
  readonly options: OneShotOptions;
  readonly writer: ReturnType<typeof createOneShotWriter>;
  readonly setOnReaderClosed: (handler: () => void) => void;
  readonly prompt: string;
  readonly allow: OneShotArgs["allow"];
  readonly json: boolean;
  // The denied calls by tool name, in the order of their first denial.
  readonly denied: Map<string, number>;
}

async function driveSession({
  controller,
  toolNames,
  options,
  writer,
  setOnReaderClosed,
  prompt,
  allow,
  json,
  denied,
}: DriveOptions): Promise<NonCrashExitCode> {
  const { output, stderr, signal } = options;
  const unknown = unknownNames(allow, toolNames());
  const decided = new Set<string>();
  let mcpChecked = unknown.later.length === 0;
  let lastResult: AgentResult | undefined;
  let lastAssistantMessage: AssistantMessage | undefined;
  let callUsage: SessionUsage | undefined;
  // The failure of the last Manual Compaction, which gives the exit code of a prompt that starts
  // no run (ADR 0026 §5).
  let compactionFailure: string | undefined;
  let submitted = false;
  const finished = Promise.withResolvers<void>();

  const finishResult = (
    outcome: OneShotOutcome,
    exitCode: NonCrashExitCode,
    text: string,
    error?: string,
  ): NonCrashExitCode => {
    if (json && output.failure() === undefined) {
      writer.writeJson(resultLineOf({ outcome, exitCode, text, denied, callUsage, error }));
    }
    return exitCode;
  };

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

  function onEntry(entry: SessionLogEntry, live: boolean): void {
    if (live) callUsage = usageWith(callUsage, sessionRequestOf(entry));
    if (entry.type === "session_notice") {
      stderr(`${noticeText(entry)}\n`);
    } else if (entry.type === "run_started" || entry.type === "model_turn_started") {
      lastAssistantMessage = undefined;
    } else if (entry.type === "assistant_message_completed") {
      lastAssistantMessage = entry.data.message;
    } else if (entry.type === "run_settled") {
      lastResult = entry.data.result;
    } else if (entry.type === "compaction") {
      compactionFailure = entry.outcome === "failed" ? entry.failure.message : undefined;
    } else if (entry.type === "tool_call_queued" && options.progress) {
      // The model wrote the name and the arguments, so their control characters show as escapes.
      const { name, arguments: callArguments } = entry.data.toolCall;
      stderr(`${escapeControls(`> ${name}: ${toolCallSummary(name, callArguments)}`)}\n`);
    }
    if (json && !isStreamedEvent(entry.type)) {
      writer.writeJson(withoutProviderData(entry));
    }
  }

  const stop = (reason?: string) => {
    controller.stop(reason);
    void controller.idle().then(finished.resolve);
  };
  const onAbort = () => stop(typeof signal.reason === "string" ? signal.reason : undefined);
  setOnReaderClosed(() => stop("stdout closed"));

  // Subscribed before the names are checked, so that `session` is written first and the notices
  // of the opening, such as a skipped Extension whose tool `--allow` names, come right after it
  // (ADR 0026 §§4.3, 5).
  const unsubscribe = controller.subscribe((update: ControllerUpdate) => {
    if (update.type === "opened") {
      if (json) {
        const sessionLine: OneShotSessionLine = {
          type: "session",
          protocolVersion: RPC_PROTOCOL_VERSION,
          agent: { version: BUILD_INFO.version },
          sessionId: update.state.session.id,
          repoRoot: update.state.session.root,
        };
        writer.writeJson(sessionLine);
      }
      // The saved log of a resumed Session holds only what its runs did. Its notices are those of
      // this process's start.
      for (const entry of update.log) {
        if (entry.type === "session_notice") onEntry(entry, false);
      }
      onState(update.state);
    } else if (update.type === "appended") {
      onEntry(update.entry, true);
    } else {
      onState(update.state);
    }
  });
  signal.addEventListener("abort", onAbort, { once: true });
  void controller.quitRequested.then(finished.resolve);
  try {
    if (unknown.now.length > 0) {
      const valid = [...toolNames()].sort();
      const message = `${ALLOW_FLAG} names no tool of this Session: ${listed(unknown.now)}. The tools are: ${listed(valid)}.`;
      stderr(diagnostic(message));
      return finishResult("refused", 2, "", message);
    }
    if (signal.aborted) {
      onAbort();
      await finished.promise;
      const reason = typeof signal.reason === "string" ? signal.reason : undefined;
      return finishResult("cancelled", 130, "", reason);
    }
    const reply = await controller.act("session.submit", { text: prompt, kind: "followUp" });
    if (!reply.ok) {
      if (signal.aborted) {
        const reason = typeof signal.reason === "string" ? signal.reason : undefined;
        return finishResult("cancelled", 130, "", reason);
      }
      if (output.failure() === "reader_closed") return 0;
      stderr(diagnostic(reply.message));
      // Nothing ran: no model, or a sign-in that needs the Full-screen TUI (ADR 0026 §6).
      const signIn =
        reply.reason.code === "failed" &&
        (reply.reason.message === signInElsewhere("login") ||
          reply.reason.message === signInElsewhere("logout"));
      const refused = reply.reason.code === "no_model" || signIn;
      return finishResult(refused ? "refused" : "failed", refused ? 2 : 1, "", reply.message);
    }
    if ("handled" in reply && reply.clientAction !== undefined) {
      if (output.failure() === "reader_closed") return 0;
      const command = prompt.trim().split(/\s/u)[0] ?? prompt;
      const message = `${command} needs the Full-screen TUI, which ${PRINT_SHORT_FLAG} has not; run coding-agent to use it`;
      stderr(diagnostic(message));
      return finishResult("refused", 2, "", message);
    }
    submitted = true;
    if (controller.state().idle) finished.resolve();
    await finished.promise;
    if (signal.aborted) {
      const reason =
        lastResult?.outcome === "cancelled"
          ? lastResult.cancellation.reason
          : typeof signal.reason === "string"
            ? signal.reason
            : undefined;
      return finishResult(
        "cancelled",
        130,
        textOfMessage(lastResult?.finalMessage ?? lastAssistantMessage),
        reason,
      );
    }
    if (output.failure() === "reader_closed") return 0;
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
        return finishResult("failed", 1, "", compactionFailure);
      }
      const end =
        "handled" in reply && reply.commandId !== undefined
          ? await controller.extensionCommandEnd(reply.commandId)
          : undefined;
      if (end === "failed") {
        return finishResult("failed", 1, "", "the Extension Command failed");
      }
      if (end === "cancelled") {
        return finishResult("cancelled", 1, "");
      }
      return finishResult("handled", 0, "");
    }
    return ended(lastResult, lastAssistantMessage, json, writer, stderr, finishResult);
  } finally {
    signal.removeEventListener("abort", onAbort);
    setOnReaderClosed(() => {});
    unsubscribe();
  }
}

// The answer of the last run, or its error (ADR 0026 §§4.1, 4.3).
function ended(
  result: AgentResult,
  lastAssistantMessage: AssistantMessage | undefined,
  json: boolean,
  writer: ReturnType<typeof createOneShotWriter>,
  stderr: (text: string) => void,
  finishResult: (
    outcome: OneShotOutcome,
    exitCode: NonCrashExitCode,
    text: string,
    error?: string,
  ) => NonCrashExitCode,
): NonCrashExitCode {
  if (result.outcome === "succeeded") {
    const answer = textOfMessage(result.finalMessage);
    if (!json && answer !== "") writer.writeText(answer.endsWith("\n") ? answer : `${answer}\n`);
    return finishResult("succeeded", 0, answer);
  }
  // On stream error or cancellation, `finalMessage` is absent and the partial text sits on the
  // last `assistant_message_completed` entry (ADR 0026 §4.3).
  const answer = textOfMessage(result.finalMessage ?? lastAssistantMessage);
  if (result.outcome === "failed") {
    stderr(diagnostic(`the run failed: ${result.failure.message}`));
    return finishResult("failed", 1, answer, result.failure.message);
  }
  const reason = result.cancellation.reason;
  stderr(
    diagnostic(reason === undefined ? "the run was cancelled" : `the run was cancelled: ${reason}`),
  );
  return finishResult("cancelled", 1, answer, reason);
}
