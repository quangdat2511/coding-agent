import type { ApiKeySource } from "@coding-agent/ai";
import type { ChildProcess, ChildProcessLauncher } from "@coding-agent/tools";
import {
  type AddOnlyRedactor,
  SHORT_CREDENTIAL_THRESHOLD,
  shortCredentialNotice,
} from "./diagnostics.ts";

export const KEY_COMMAND_TIMEOUT_MS = 30_000;
export const KEY_COMMAND_MAX_STDOUT_BYTES = 64 * 1024;

export type KeyCommandApprovalPolicy = "ask" | "auto-approve";

export interface KeyCommandExecutionOptions {
  readonly providerId: string;
  readonly argv: readonly [string, ...string[]];
  readonly launcher: ChildProcessLauncher;
  readonly cwd: string;
  readonly approvalPolicy?: KeyCommandApprovalPolicy;
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
}

export interface KeyCommandSourceOptions extends KeyCommandExecutionOptions {
  readonly redactor: AddOnlyRedactor;
  readonly onNotice?: (message: string) => void;
}

export interface KeyCommandResolution {
  readonly value: string;
  readonly generation: symbol;
}

export interface KeyCommandSource {
  readonly apiKeySource: ApiKeySource;
  resolveWithGeneration(): Promise<KeyCommandResolution>;
  invalidate(generation: symbol): void;
}

function isNotFoundSpawnError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  return error.message.toLowerCase().includes("not found");
}

function keyCommandError(providerId: string, argv0: string, detail: string): Error {
  return new Error(`The key command for ${JSON.stringify(providerId)} (${argv0}) ${detail}`);
}

function formatExitFailure(
  providerId: string,
  argv0: string,
  exitCode: number,
  signalCode: string | null,
): Error {
  if (signalCode !== null) {
    return keyCommandError(providerId, argv0, `failed: it was terminated by signal ${signalCode}.`);
  }
  return keyCommandError(providerId, argv0, `failed: it exited with code ${exitCode}.`);
}

function killChild(proc: ChildProcess): void {
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process may have already exited.
  }
}

function startBoundedStdout(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimitExceeded: () => void,
): {
  readonly done: Promise<
    { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }
  >;
  readonly cancel: () => Promise<void>;
} {
  const reader = stream.getReader();
  const done = (async (): Promise<
    { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }
  > => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        if (value === undefined || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          onLimitExceeded();
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, bytes: merged };
    } catch {
      return { ok: false };
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    done,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

function startDrainAndDiscard(stream: ReadableStream<Uint8Array>): {
  readonly done: Promise<void>;
  readonly cancel: () => Promise<void>;
} {
  const reader = stream.getReader();
  const done = (async (): Promise<void> => {
    try {
      while (true) {
        const { done: finished } = await reader.read();
        if (finished) break;
      }
    } catch {
      // Stream may be cancelled on timeout or kill.
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    done,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/**
 * Executes a declared Key Command once through the scrubbed child launcher, enforcing:
 * - `"ask"` approval policy only (never spawns under `"auto-approve"`),
 * - direct argv/PATH resolution (no shell), `CODING_AGENT_HOME` cwd, closed stdin,
 * - 30-second timeout then kill, stdout <= 64 KiB, strict UTF-8, trimmed first line,
 * - nonzero exit rejection, discarded stderr, and controlled error messages.
 */
export async function executeKeyCommand(options: KeyCommandExecutionOptions): Promise<string> {
  const {
    providerId,
    argv,
    launcher,
    cwd,
    approvalPolicy = "ask",
    timeoutMs = KEY_COMMAND_TIMEOUT_MS,
    maxStdoutBytes = KEY_COMMAND_MAX_STDOUT_BYTES,
  } = options;
  const argv0 = argv[0];

  if (approvalPolicy === "auto-approve") {
    throw keyCommandError(providerId, argv0, "cannot run under auto-approve.");
  }

  let proc: ChildProcess;
  try {
    proc = launcher.launch(argv, { cwd });
  } catch (error) {
    if (isNotFoundSpawnError(error)) {
      throw keyCommandError(providerId, argv0, "was not found on PATH.");
    }
    throw keyCommandError(providerId, argv0, "failed to start.");
  }

  let timedOut = false;
  let exceededLimit = false;
  const stderrDrain = startDrainAndDiscard(proc.stderr);
  const stdoutRead = startBoundedStdout(proc.stdout, maxStdoutBytes, () => {
    exceededLimit = true;
    killChild(proc);
  });

  const timer = setTimeout(() => {
    timedOut = true;
    killChild(proc);
    void stdoutRead.cancel();
    void stderrDrain.cancel();
  }, timeoutMs);

  try {
    const [stdoutResult, exitCode] = await Promise.all([
      stdoutRead.done,
      proc.exited,
      stderrDrain.done,
    ]);

    if (timedOut) {
      throw keyCommandError(
        providerId,
        argv0,
        `did not finish within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    }
    if (exceededLimit) {
      throw keyCommandError(
        providerId,
        argv0,
        `exceeded the ${Math.round(maxStdoutBytes / 1024)} KiB output limit.`,
      );
    }
    if (!stdoutResult.ok) {
      throw keyCommandError(providerId, argv0, "failed to read stdout.");
    }
    if (exitCode !== 0 || proc.signalCode !== null) {
      throw formatExitFailure(providerId, argv0, exitCode, proc.signalCode);
    }

    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(stdoutResult.bytes);
    } catch {
      throw keyCommandError(providerId, argv0, "printed invalid UTF-8.");
    }

    const firstLine = (decoded.split(/\r?\n/, 1)[0] ?? "").trim();
    if (firstLine.length === 0) {
      throw keyCommandError(providerId, argv0, "printed no key.");
    }
    return firstLine;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Per-provider Key Command source with process-memory success cache, single-flight concurrency
 * deduplication, add-only redactor registration, short-value notice, and generation-scoped
 * invalidation on HTTP 401/403.
 */
export function createKeyCommandSource(options: KeyCommandSourceOptions): KeyCommandSource {
  const { providerId, redactor, onNotice, ...executionOptions } = options;

  let cached: KeyCommandResolution | undefined;
  let inFlight: Promise<KeyCommandResolution> | undefined;
  let shortNoticeIssued = false;

  const resolveWithGeneration = async (): Promise<KeyCommandResolution> => {
    if (cached !== undefined) return cached;
    if (inFlight !== undefined) return inFlight;

    const run = (async (): Promise<KeyCommandResolution> => {
      const value = await executeKeyCommand({ providerId, ...executionOptions });
      redactor.add({ reveal: () => value });
      if (value.length < SHORT_CREDENTIAL_THRESHOLD && !shortNoticeIssued) {
        shortNoticeIssued = true;
        onNotice?.(shortCredentialNotice(providerId));
      }
      const resolution: KeyCommandResolution = {
        value,
        generation: Symbol(providerId),
      };
      cached = resolution;
      return resolution;
    })();

    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) {
        inFlight = undefined;
      }
    }
  };

  return {
    apiKeySource: {
      name: `${providerId} key command`,
      resolve: async () => (await resolveWithGeneration()).value,
    },
    resolveWithGeneration,
    invalidate: (generation) => {
      if (cached !== undefined && cached.generation === generation) {
        cached = undefined;
      }
    },
  };
}
