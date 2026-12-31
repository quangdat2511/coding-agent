import { Buffer } from "node:buffer";
import { stat } from "node:fs/promises";
import type {
  ExecutableTool,
  PathResolution,
  PrepareOutcome,
  RepoPath,
  ToolErrorCode,
  ToolOutcome,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import { type Static, type TSchema, Type } from "typebox";
import type { ChildProcessLauncher } from "./child-process.ts";
import { displayPath, quote } from "./messages.ts";
import { createOutputCollector, type OutputCollector } from "./output-budget.ts";
import { revalidatePreparedPath } from "./prepared-path.ts";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  runSupervised,
  type SupervisedExit,
  timeoutProblem,
} from "./process-run.ts";
import { processShellHost, type ShellHost, type ShellLookup } from "./shell.ts";
import { prepareFailure, toolError } from "./tool-outcome.ts";

export const PROGRESS_WINDOW_CHARS = 8_192;

export function createShellParams(commandDescription: string) {
  return Type.Object({
    command: Type.String({ minLength: 1, description: commandDescription }),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_TIMEOUT_MS,
        description: `Timeout in milliseconds; default ${DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS}`,
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Directory to start in, relative to the repository root or absolute inside it; default is the repository root",
      }),
    ),
  });
}

type ShellInput = { command: string; timeoutMs?: number; cwd?: string };

export interface ShellToolSpec {
  readonly name: string;
  readonly description: string;
  readonly params: TSchema;
  readonly defaultTimeoutMs: number;
  readonly defaultEnv?: Readonly<Record<string, string>>;
  readonly separateOutputPipes?: boolean;
  readonly checkHost?: (host: ShellHost) => string | undefined;
  readonly find: (host: ShellHost) => ShellLookup;
  readonly argv: (shell: string, command: string) => readonly string[];
}

export function createShellTool<TParams extends TSchema>(
  spec: ShellToolSpec & { readonly params: TParams },
  launcher: ChildProcessLauncher,
  host: ShellHost = processShellHost(),
): ExecutableTool<TParams> {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.params,
    mutation: "mutating",
    async prepare(input, { workspace }): Promise<PrepareOutcome<TParams>> {
      const shellInput = input as Static<TParams> & ShellInput;
      const invalid = checkInput(shellInput);
      if (invalid !== undefined)
        return prepareFailure({ code: "SCHEMA_VIOLATION", message: invalid });
      const hostProblem = spec.checkHost?.(host);
      if (hostProblem !== undefined)
        return prepareFailure({ code: "TOOL_INTERNAL_ERROR", message: hostProblem });
      const cwd = await resolveDirectory(workspace, shellInput.cwd ?? workspace.repoRoot);
      if (!cwd.ok) return prepareFailure({ code: cwd.code, message: cwd.message });
      return {
        ok: true,
        prepared: {
          input,
          paths: [cwd.path],
          summary: summarize(workspace, shellInput, cwd.path, spec.defaultTimeoutMs),
        },
      };
    },
    async execute(prepared, { workspace, signal, onProgress }): Promise<ToolOutcome> {
      const shellInput = prepared.input as Static<TParams> & ShellInput;
      const cwd = await revalidatePreparedPath(prepared.paths, (path) =>
        resolveDirectory(workspace, path),
      );
      if (!cwd.ok) return toolError({ code: cwd.code, message: cwd.message });
      const found = spec.find(host);
      if (!found.ok) return toolError({ code: "TOOL_INTERNAL_ERROR", message: found.message });
      if (signal.aborted) return outcomeOf(createOutputCollector(), CANCELLED);
      const timeoutMs = shellInput.timeoutMs ?? spec.defaultTimeoutMs;
      const collector = createOutputCollector();
      let recent = "";
      // Counted from the bytes that the pipes deliver, so the size is what the command wrote,
      // whatever the tail and the Output Budget keep.
      let outputBytes = 0;
      const exit = await runSupervised(launcher, {
        argv: spec.argv(found.shell, shellInput.command),
        cwd: cwd.path,
        timeoutMs,
        signal,
        defaultEnv: spec.defaultEnv,
        onOutput: (chunk, text) => {
          // Decode before merging separate pipes so stderr cannot split a stdout UTF-8 character.
          collector.push(spec.separateOutputPipes ? Buffer.from(text, "utf8") : chunk);
          recent = (recent + text).slice(-PROGRESS_WINDOW_CHARS);
          outputBytes += chunk.byteLength;
          try {
            onProgress({ output: recent, outputBytes });
          } catch {
            /* Progress cannot interrupt output collection. */
          }
        },
      });
      return outcomeOf(collector, statusOf(exit, timeoutMs));
    },
  };
}

function checkInput({ command, timeoutMs, cwd }: ShellInput): string | undefined {
  if (typeof command !== "string" || command.length === 0) return "command must be non-empty text";
  const timeout = timeoutMs === undefined ? undefined : timeoutProblem(timeoutMs);
  if (timeout !== undefined) return timeout;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0))
    return "cwd must be a non-empty path";
  return undefined;
}

async function resolveDirectory(
  workspace: WorkspaceResolver,
  input: string,
): Promise<PathResolution> {
  const invalid = (reason: string): PathResolution => ({
    ok: false,
    code: "PATH_OUTSIDE_REPO",
    message: `cwd ${quote(input)} ${reason}`,
  });
  const resolved = await workspace.resolveExisting(input);
  if (!resolved.ok) {
    if (resolved.code === "PATH_OUTSIDE_REPO") return resolved;
    return invalid(resolved.code === "NOT_FOUND" ? "does not exist" : "cannot be opened");
  }
  try {
    if (!(await stat(resolved.path)).isDirectory()) return invalid("is not a directory");
  } catch {
    return invalid("cannot be opened");
  }
  return { ok: true, path: resolved.path };
}

function summarize(
  workspace: WorkspaceResolver,
  input: ShellInput,
  cwd: RepoPath,
  defaultTimeoutMs: number,
): string {
  const where =
    cwd === workspace.repoRoot ? "" : ` in ${quote(displayPath(workspace.repoRoot, cwd))}`;
  const timeout =
    input.timeoutMs === undefined || input.timeoutMs === defaultTimeoutMs
      ? ""
      : `; timeout ${input.timeoutMs} ms`;
  return `run ${quote(input.command)}${where}${timeout}`;
}

interface Status {
  readonly code?: ToolErrorCode;
  readonly text: string;
  // Only a command that exited by itself has one: not after a timeout, a cancel or a signal.
  readonly exitCode?: number;
}
const CANCELLED: Status = { code: "SIGNAL", text: "cancelled" };

function statusOf({ stopReason, exitCode, signalCode }: SupervisedExit, timeoutMs: number): Status {
  if (stopReason === "timeout") return { code: "TIMEOUT", text: `timed out after ${timeoutMs} ms` };
  if (stopReason === "cancelled") return CANCELLED;
  if (signalCode) return { code: "SIGNAL", text: `terminated by ${signalCode}` };
  const code = exitCode ?? 0;
  const reported = exitCode === null ? {} : { exitCode };
  return code === 0
    ? { text: "exit code: 0", ...reported }
    : { code: "NON_ZERO_EXIT", text: `exit code: ${code}`, ...reported };
}

function outcomeOf(collector: OutputCollector, { code, text, exitCode }: Status): ToolOutcome {
  const statusLine = code === undefined ? `[${text}]` : `[${text}; partial changes may remain]`;
  const separator = collector.endsWithNewline() ? "" : "\n";
  const bounded = collector.finish(Buffer.byteLength(separator + statusLine, "utf8"));
  const output = bounded.content === "" ? "(no output)" : bounded.content;
  const content = `${output}${separator}${statusLine}`;
  const truncated = bounded.truncated ? { truncated: true } : {};
  const exited = exitCode === undefined ? {} : { exitCode };
  return code === undefined
    ? { isError: false, content, ...truncated, ...exited }
    : { isError: true, content, error: { code, message: content }, ...truncated, ...exited };
}
