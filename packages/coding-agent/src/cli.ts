#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
// Usage errors are decided before any configuration I/O. Headless `run`, the interactive entry point,
// One-shot mode (`-p`) and `rpc` open Agent Runs. `sessions`, `export` and `models` dispatch to separate CLI commands.
import { resolve } from "node:path";
import { isatty } from "node:tty";
import { errnoOf } from "@coding-agent/tools";
import { checkAncestorCredentials } from "./ancestor-credentials.ts";
import { runAuthCheck } from "./auth-command.ts";
import { BUILD_INFO, formatVersion } from "./build-info.ts";
import { listenForCancellation } from "./cancellation.ts";
import { createConfiguredChildLauncher } from "./child-launcher.ts";
import { type ParseCommandLineResult, parseCommandLine } from "./command-line.ts";
import { installCrashBoundary } from "./crash-boundary.ts";
import type { CrashContext } from "./crash-log.ts";
import { readProviderLoginStatuses, readStartupCredentials } from "./credentials-file.ts";
import { createAddOnlyRedactor, diagnostic, redactorOfFlagDiagnostics } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { runExport } from "./export-command.ts";
import { runHeadlessWithDirectory } from "./headless.ts";
import { printModels } from "./models-command.ts";
import { type ModelsFileResult, readModelsFile } from "./models-file.ts";
import { markProcessNonDumpable } from "./non-dumpable.ts";
import { createProviderDirectoryStartup } from "./provider-directory.ts";
import { dropPtraceCapability } from "./ptrace-capability.ts";
import {
  captureCredentialSnapshot,
  credentialVariablesWith,
  scrubProcessCredentials,
} from "./run-config.ts";
import { printSessions } from "./sessions-command.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { isSighupIgnored } from "./sighup.ts";
import { READER_CLOSED_CODES, takeStandardOutput } from "./standard-output.ts";
import { runTerminalLogin } from "./terminal-login.ts";
import { gitThrough } from "./worktree.ts";

const cwd = process.cwd();
const initialCredentials = captureCredentialSnapshot(process.env);
const redactor = createAddOnlyRedactor(initialCredentials);
const context: CrashContext = {
  home: codingAgentHome(process.env, cwd),
  repoRoot: cwd,
  env: process.env,
  redact: redactor.redact,
};
const boundary = installCrashBoundary(context);
const commandLine = parseCommandLine(process.argv.slice(2), cwd);
if (commandLine.ok) context.command = commandLine.command;
// RPC mode and One-shot mode keep standard output for their own output, and send what anything
// else prints there to standard error (ADR 0025 §7.3).
const takenOutput =
  commandLine.ok && (commandLine.command === "rpc" || commandLine.command === "one-shot")
    ? takeStandardOutput()
    : undefined;
const closedCodes = takenOutput === undefined ? new Set(["EPIPE"]) : READER_CLOSED_CODES;

// Process streams can fail by throwing, reporting a callback error, or emitting an error.
function trackedWriter(stream: NodeJS.WriteStream) {
  let last = Promise.resolve();
  const failures = new Set<string | undefined>();
  const recordFailure = (error: unknown) => {
    boundary.outputError(error);
    failures.add(errnoOf(error));
  };
  stream.on("error", recordFailure);
  return {
    write: (text: string): void => {
      const previous = last;
      last = new Promise((resolve) => {
        try {
          stream.write(text, (error) => {
            if (error != null) recordFailure(error);
            resolve(previous);
          });
        } catch (error) {
          recordFailure(error);
          resolve(previous);
        }
      });
    },
    written: async (): Promise<ExitCode | undefined> => {
      await last;
      // A pending write can report a disconnected terminal after Ink has unmounted.
      if (sessionCancellation?.signal.aborted) {
        failures.delete("EIO");
        failures.delete("ENOTCONN");
      }
      if (failures.size === 0) return undefined;
      return [...failures].every((code) => closedCodes.has(code)) ? 0 : 2;
    },
  };
}

let headlessFailure: { error: unknown } | undefined;
let sessionCancellation: ReturnType<typeof listenForCancellation> | undefined;
const stdout = trackedWriter(process.stdout);
const stderr = trackedWriter(process.stderr);

async function main(
  argv: readonly string[],
  parsed: ParseCommandLineResult,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<ExitCode> {
  // The Harbor adapter compares this line with artifact-manifest.json (ADR 0005 §6). It opens no
  // Agent Run and starts no child, so it needs no hardening.
  if (argv.length === 1 && argv[0] === "--version") {
    context.command = "version";
    stdout.write(`${formatVersion(BUILD_INFO)}\n`);
    return 0;
  }
  if (!parsed.ok) {
    const redact = redactorOfFlagDiagnostics(initialCredentials);
    stderr.write(`${diagnostic(redact(parsed.message))}\n${parsed.usage}\n`);
    return 2;
  }
  if (parsed.command === "help") {
    stdout.write(`${parsed.usage}\n`);
    return 0;
  }
  // Cover interactive startup too, including a stall before the TUI can accept input.
  const savesSession =
    parsed.command === "interactive" || parsed.command === "rpc" || parsed.command === "one-shot";
  if (savesSession) {
    const ignoreSighup = parsed.command === "one-shot" && isSighupIgnored();
    sessionCancellation = listenForCancellation(
      true,
      boundary.force,
      process,
      process.platform,
      undefined,
      ignoreSighup,
    );
  }
  if (parsed.command === "interactive") {
    // Bun can deliver SIGHUP before a failed write, then throw a code-less errno 5 from
    // Ink's setRawMode(false). Probe the live descriptor before graceful unmount starts.
    sessionCancellation?.signal.addEventListener(
      "abort",
      () => {
        if (process.platform !== "win32" && !isatty(1)) boundary.terminalLost();
      },
      { once: true },
    );
  }
  const home = context.home;
  context.repoRoot = resolve(cwd, "repoRoot" in parsed.args ? parsed.args.repoRoot : ".");
  if (parsed.command === "run")
    context.flags = { profile: parsed.args.profile, approvalPolicy: parsed.args.approvalPolicy };
  let modelsFile: ModelsFileResult | undefined;
  if (
    savesSession ||
    parsed.command === "run" ||
    parsed.command === "models" ||
    parsed.command === "bug-report" ||
    parsed.command === "auth"
  ) {
    modelsFile = await readModelsFile(home);
  }
  const scrubEnvVars = modelsFile?.scrubEnvVars ?? [];
  // Snapshot credentials into a closure and scrub process.env immediately after argument parsing,
  // before any extension module, session reader, or TUI code executes (ADR 0001 §8, CDA-257).
  const credentials =
    scrubEnvVars.length === 0
      ? initialCredentials
      : captureCredentialSnapshot(env, process.platform, scrubEnvVars);
  for (const credential of credentials) redactor.add(credential);
  scrubProcessCredentials(process.env, process.platform, scrubEnvVars);
  const commandContext = { cwd, env, credentials, stdout: stdout.write, stderr: stderr.write };
  const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
  // They only read Session files, and `sessions` their locks. Like `--version`, they open no Agent
  // Run and start no child, so they need none of the hardening below. With `--worktree <name>` they
  // start git, so they go through that hardening first, as the interactive path's git does.
  if (parsed.command === "sessions" && parsed.args.worktree === undefined) {
    return await printSessions({ args: parsed.args, ...commandContext, columns });
  }
  if (parsed.command === "export" && parsed.args.worktree === undefined) {
    return await runExport({ args: parsed.args, ...commandContext });
  }
  if (parsed.command === "bug-report") {
    // Loaded lazily so headless `coding-agent run` never imports src/trust/ via bug-report.ts.
    const { runStandaloneBugReport } = await import("./bug-report.ts");
    return await runStandaloneBugReport({
      args: parsed.args,
      cwd,
      env,
      initialCredentials: credentials,
      modelsFile,
      stdout: stdout.write,
      stderr: stderr.write,
    });
  }
  // ADR 0001 §8 rule 2. Keep this right after argument parsing and the plain `sessions` and `export`
  // commands, so a usage error still exits 2 before any I/O, and ahead of configuration and the
  // dispatch of the two entry points, so that it precedes every Tool Call and Verification child on
  // both and under both Approval Policies, and git for `--worktree` of those two commands. The
  // modules imported above run before main, so they must not start a child when they load. The
  // CAP_SYS_PTRACE drop below applies to "auto-approve" only.
  const hardened = markProcessNonDumpable();
  if (!hardened.ok) {
    throw new Error(
      `cannot mark the process non-dumpable, so no child can be started safely: ${hardened.message}`,
    );
  }
  const credentialsFile =
    parsed.command === "run" || savesSession
      ? await readStartupCredentials(
          home,
          parsed.command === "run" ? parsed.args.approvalPolicy : "ask",
        )
      : undefined;
  if (credentialsFile?.status === "auto_approve_refusal") {
    stderr.write(diagnostic(redactorOfFlagDiagnostics(credentials)(credentialsFile.refusal)));
    return 2;
  }
  // The "auto-approve" steps, in this order. The interactive path runs under "ask", which ADR 0001
  // §8 exempts from both, so it keeps its capabilities and skips the ancestor check
  // (ADR 0006, Join 3).
  if (parsed.command === "run" && parsed.args.approvalPolicy === "auto-approve") {
    // ADR 0001 §8, startup verification. Before the capability drop, on purpose: it reads each
    // ancestor's environment as this process can, and with CAP_SYS_PTRACE still held that includes a
    // root launcher that holds the capability itself. After the drop it would read as a child can,
    // and on Modal it would pass such a launcher over, so the launch contract would go unchecked.
    // Before configuration, so that a refused launch writes nothing, and before any Agent Run
    // opens. It does nothing unless the platform is Linux.
    const ancestors = await checkAncestorCredentials({
      variables: credentialVariablesWith(scrubEnvVars),
    });
    if (!ancestors.ok) {
      if (ancestors.code !== "CREDENTIAL_IN_ANCESTOR") throw new Error(ancestors.message);
      stderr.write(diagnostic(ancestors.message));
      return 2;
    }
    // ADR 0001 §8, CDA-121 amendment. A child that holds CAP_SYS_PTRACE can read a Coding Agent
    // process that is non-dumpable, so the capability goes before the first child.
    const dropped = dropPtraceCapability();
    if (!dropped.ok) {
      if (dropped.code !== "CAPABILITY_REMAINS") throw new Error(dropped.message);
      stderr.write(diagnostic(dropped.message));
      return 2;
    }
  }
  const children = createConfiguredChildLauncher(scrubEnvVars);
  if (!children.ok) {
    stderr.write(diagnostic(children.message));
    return 2;
  }
  boundary.setLauncher(children.launcher);
  if (parsed.command === "sessions") {
    const git = gitThrough(children.launcher);
    return await printSessions({ args: parsed.args, ...commandContext, columns, git });
  }
  if (parsed.command === "export") {
    const git = gitThrough(children.launcher);
    return await runExport({ args: parsed.args, ...commandContext, git });
  }
  if (parsed.command === "models") {
    return await printModels({
      args: parsed.args,
      cwd,
      env,
      home,
      credentials,
      redactor,
      ...(modelsFile === undefined ? {} : { modelsFile }),
      readLoginStatuses: () => readProviderLoginStatuses(home),
      launcher: children.launcher,
      stdout: stdout.write,
      stderr: stderr.write,
    });
  }
  if (parsed.command === "auth") {
    const { args } = parsed;
    if (args.subcommand === "check") {
      return await runAuthCheck({
        args,
        cwd,
        env,
        home,
        credentials,
        redactor,
        ...(modelsFile === undefined ? {} : { modelsFile }),
        launcher: children.launcher,
        stdout: stdout.write,
        stderr: stderr.write,
      });
    }
    // Ctrl+C reaches the prompts as a key. A signal between two questions cancels the command.
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort();
    process.once("SIGINT", cancel).once("SIGTERM", cancel);
    try {
      return await runTerminalLogin({
        args,
        home,
        credentials,
        redactor,
        ...(modelsFile === undefined ? {} : { modelsFile }),
        launcher: children.launcher,
        isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        input: process.stdin,
        stdout: stdout.write,
        stderr: stderr.write,
        signal: cancelled.signal,
      });
    } finally {
      process.off("SIGINT", cancel).off("SIGTERM", cancel);
    }
  }
  if (parsed.command === "packages") {
    const { runPackagesCommand } = await import("./packages-command.ts");
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort();
    process.once("SIGINT", cancel).once("SIGTERM", cancel);
    try {
      const code = await runPackagesCommand({
        args: parsed.args,
        cwd,
        home,
        env,
        launcher: children.launcher,
        stdout: stdout.write,
        stderr: stderr.write,
        redact: redactor.redact,
        signal: cancelled.signal,
      });
      return cancelled.signal.aborted ? 130 : code;
    } finally {
      process.off("SIGINT", cancel).off("SIGTERM", cancel);
    }
  }
  const cancellation = sessionCancellation ?? listenForCancellation(false, boundary.force);
  try {
    const providerDirectory = createProviderDirectoryStartup(credentials, {
      redactor,
      ...(modelsFile === undefined ? {} : { modelsFile }),
      ...(credentialsFile === undefined ? {} : { credentialsFile }),
      launcher: children.launcher,
      home,
      approvalPolicy: parsed.command === "run" ? parsed.args.approvalPolicy : "ask",
    });
    // The interactive path goes straight on. The hardening above still applies to it.
    if (parsed.command === "interactive") {
      // Loaded here, not at the top, so a headless run never loads the TUI and its Yoga layout
      // engine: they are startup cost and a failure surface that `coding-agent run` does not need.
      const { runInteractiveWithDirectory } = await import("./interactive.ts");
      return await runInteractiveWithDirectory(
        {
          args: parsed.args,
          cwd,
          env,
          stdout: stdout.write,
          stderr: stderr.write,
          launcher: children.launcher,
          signal: cancellation.signal,
          isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
          boundary: boundary.tui,
        },
        providerDirectory,
      );
    }
    if (parsed.command === "one-shot") {
      if (takenOutput === undefined) throw new Error("standard output was not taken");
      const output = takenOutput;
      const stdinIsTerminal = Boolean(process.stdin.isTTY);
      const { runOneShot } = await import("./one-shot.ts");
      const { isStdinWriteOnly, openOneShotStdin } = await import("./one-shot-stdin.ts");
      // GNU `nohup` replaces a terminal stdin with `/dev/null` opened write-only (ADR 0026 §6).
      const hasReadableStdin = !stdinIsTerminal && !isStdinWriteOnly();
      return await runOneShot(
        {
          args: parsed.args,
          cwd,
          env,
          output,
          ...(hasReadableStdin ? { input: openOneShotStdin() } : {}),
          stdinIsTerminal,
          stderr: stderr.write,
          launcher: children.launcher,
          signal: cancellation.signal,
          progress: process.stderr.isTTY === true,
          onForceClose: boundary.force,
        },
        providerDirectory,
      );
    }
    if (parsed.command === "rpc") {
      if (takenOutput === undefined) throw new Error("standard output was not taken");
      const { runRpc } = await import("./rpc/command.ts");
      return await runRpc(
        {
          args: parsed.args,
          cwd,
          env,
          input: Bun.stdin.stream(),
          output: takenOutput,
          stderr: stderr.write,
          launcher: children.launcher,
          signal: cancellation.signal,
          isTerminal: Boolean(process.stdin.isTTY),
          onEnding: cancellation.limitShutdown,
        },
        providerDirectory,
      );
    }
    const { exitCode } = await runHeadlessWithDirectory(
      {
        args: parsed.args,
        cwd,
        env,
        stdout: stdout.write,
        stderr: stderr.write,
        launcher: children.launcher,
        signal: cancellation.signal,
        onRunOpened: cancellation.onRunOpened,
        onFatal: (error) => {
          headlessFailure ??= { error };
        },
      },
      providerDirectory,
    );
    return exitCode;
  } finally {
    if (!sessionCancellation) cancellation.stopListening();
  }
}

const exitCode = await main(process.argv.slice(2), commandLine, cwd, process.env).catch((error) =>
  boundary.fatal(error),
);
// Work that outlived the Agent Result would hold the process open, so it exits once its output is
// written: `process.exit()` drops piped output whose write has not called back yet.
const [stdoutFailure, stderrFailure] = await Promise.all([stdout.written(), stderr.written()]);
if (exitCode === 70)
  boundary.fatal(headlessFailure ? headlessFailure.error : new Error("Internal failure"));
sessionCancellation?.stopListening();
process.exit(finalExitCode());

function finalExitCode(): ExitCode {
  if (stdoutFailure === 2 || stderrFailure === 2) return 2;
  if (sessionCancellation?.signal.aborted) return 130;
  if (takenOutput !== undefined) return exitCode;
  return stdoutFailure ?? stderrFailure ?? exitCode;
}
