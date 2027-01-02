import { writeSync } from "node:fs";
import { type ChildProcessLauncher, errnoOf } from "@coding-agent/tools";
import { type CrashContext, type Trigger, writeCrashLog } from "./crash-log.ts";
import type { ExitCode } from "./exit-codes.ts";

type Teardown = (options?: { readonly terminalDead?: boolean }) => void;
const disconnected = (error: unknown) =>
  ["EIO", "EPIPE", "ENOTCONN"].includes(errnoOf(error) ?? "");

export function installCrashBoundary(context: CrashContext) {
  let teardown: Teardown | undefined;
  let children: Pick<ChildProcessLauncher, "terminateAll"> | undefined;
  let exiting = false;
  const reap = () => {
    try {
      const launcher = children;
      children = undefined;
      launcher?.terminateAll();
    } catch {}
  };
  process.on("exit", reap);

  function stop(
    reason:
      | { code: 130; terminalDead: boolean }
      | { code: Exclude<ExitCode, 70 | 130> }
      | { code: 70; error: unknown; trigger: Trigger; origin?: string },
  ): never {
    if (exiting) process.exit(70);
    exiting = true;
    try {
      teardown?.({ terminalDead: reason.code === 130 && reason.terminalDead });
    } catch {}
    reap();
    if (reason.code !== 70) process.exit(reason.code);
    let banner =
      "coding-agent: internal error: unknown error\ncoding-agent: crash log could not be written: unknown error\n";
    try {
      banner = writeCrashLog(context, reason.trigger, reason.error, reason.origin);
    } catch {}
    try {
      writeSync(2, banner);
    } catch {}
    process.exit(70);
  }

  function fatal(error: unknown, trigger: Trigger = "mainCatch", origin?: string): never {
    return stop({ code: 70, error, trigger, origin });
  }
  process.on("uncaughtException", (error, origin) => fatal(error, "uncaughtException", origin));
  process.on("unhandledRejection", (error) => fatal(error, "unhandledRejection"));
  function outputError(error: unknown) {
    if (teardown) stop(disconnected(error) ? { code: 130, terminalDead: true } : { code: 2 });
  }
  return {
    fatal,
    outputError,
    setLauncher(launcher: Pick<ChildProcessLauncher, "terminateAll">) {
      children = launcher;
    },
    terminalLost() {
      if (teardown) stop({ code: 130, terminalDead: true });
    },
    force(code: Exclude<ExitCode, 70> = 130) {
      return code === 130 ? stop({ code: 130, terminalDead: false }) : stop({ code });
    },
    tui: {
      writeError: outputError,
      register(handler: Teardown | undefined) {
        teardown = handler;
      },
      renderError(error: unknown): never {
        if (disconnected(error)) stop({ code: 130, terminalDead: true });
        return fatal(error);
      },
    },
  };
}

export type TuiBoundary = ReturnType<typeof installCrashBoundary>["tui"];
