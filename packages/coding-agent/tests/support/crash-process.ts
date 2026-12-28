import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listenForCancellation } from "../../src/cancellation.ts";
import { installCrashBoundary } from "../../src/crash-boundary.ts";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { captureCredentialSnapshot } from "../../src/run-config.ts";
import { createSessionLocks } from "../../src/session-lock.ts";

const home = process.cwd();
const redactor = createAddOnlyRedactor(captureCredentialSnapshot(process.env));
const boundary = installCrashBoundary({
  home,
  repoRoot: home,
  env: process.env,
  redact: redactor.redact,
});
const held = await createSessionLocks({ home, repoRoot: home }).acquire(crypto.randomUUID());
if (!held.ok) throw new Error("lock unavailable");
writeFileSync(join(home, "lock-path"), held.lock.path);
process.on("exit", () => held.lock.release());
redactor.add({ reveal: () => "login-secret" });
const error = Object.assign(
  new Error(`failure\nlogin-secret ${process.env.GOOGLE_API_KEY} Bearer private-value`),
  { session: "private-prompt" },
);
const trace = join(home, "cleanup");
boundary.setLauncher({
  terminateAll() {
    appendFileSync(trace, "children");
  },
});
boundary.tui.register(() => {
  appendFileSync(trace, "terminal ");
  if (process.argv[2] === "recursive") boundary.fatal(error);
});
switch (process.argv[2]) {
  case "signals": {
    const cancellation = listenForCancellation(true, boundary.force);
    cancellation.signal.addEventListener("abort", () => writeFileSync(join(home, "aborting"), ""));
    writeFileSync(join(home, "ready"), "");
    setInterval(() => {}, 1000);
    break;
  }
  case "exit":
    process.exit(0);
    break;
  case "force":
    boundary.force();
    break;
  case "render":
  case "recursive":
    boundary.tui.renderError(error);
    break;
  case "uncaughtException":
    setTimeout(() => {
      throw error;
    }, 0);
    break;
  case "unhandledRejection":
    void Promise.reject(error);
    break;
  default:
    boundary.fatal(error);
}
