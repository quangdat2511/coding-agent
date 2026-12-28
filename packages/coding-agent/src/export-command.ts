import { BUILD_INFO } from "./build-info.ts";
import { systemClock } from "./clock-and-ids.ts";
import { diagnostic, redactorOfAll } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { ExportArgs } from "./export-args.ts";
import { resumeRefusalReason } from "./resume-session.ts";
import type { CredentialSnapshot } from "./run-config.ts";
import { findSavedSession } from "./session-by-id.ts";
import { exportSession } from "./session-export.ts";
import { codingAgentHome } from "./sessions-folder.ts";
import { resolveSessionsRoot } from "./sessions-root.ts";
import type { Git } from "./worktree.ts";

export interface ExportCommandOptions {
  readonly args: ExportArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials: CredentialSnapshot;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly git?: Git;
}

export async function runExport(options: ExportCommandOptions): Promise<ExitCode> {
  const { args, cwd, env, git } = options;
  const redact = redactorOfAll(options.credentials);
  const fail = (exitCode: ExitCode, message: string): ExitCode => {
    options.stderr(diagnostic(redact(message)));
    return exitCode;
  };
  const home = codingAgentHome(env, cwd);
  const root = await resolveSessionsRoot(args, { cwd, home, git });
  if (!root.ok) return fail(2, root.message);
  const found = findSavedSession(args.sessionId, { home, repoRoot: root.repoRoot, redact });
  if (!found.ok) return fail(2, found.message);
  const exported = await exportSession({
    sessionFile: found.path,
    ...(args.output === undefined ? {} : { outputPath: args.output }),
    cwd,
    redact,
    buildInfo: BUILD_INFO,
    now: systemClock.now,
  });
  if (exported.ok) {
    options.stdout(`${redact(exported.path)}\n`);
    return 0;
  }
  const { reason } = exported;
  switch (reason.code) {
    case "invalid_path":
      return fail(2, "The export path must name a file that ends in .html or .htm");
    case "write_failed":
      return fail(1, `The page could not be written${reason.errno ? ` (${reason.errno})` : ""}`);
    case "damaged":
    case "newer":
      return fail(2, `${found.subject} ${resumeRefusalReason(reason)}`);
    case "task_starting":
      return fail(2, `${found.subject} is starting a Coding Task`);
    case "nothing_to_export":
      return fail(2, `${found.subject} ${resumeRefusalReason({ code: "not_found" })}`);
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}
