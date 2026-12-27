// Runs headless with the usual directory composition and a fake OAuth service for a gated flow.
import { join } from "node:path";
import { createOAuthLoginRefresh } from "@coding-agent/ai";
import { openRun } from "../../src/agent-run-factory.ts";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { readCredentialsFile } from "../../src/credentials-file.ts";
import { runHeadlessWithDirectory } from "../../src/headless.ts";
import { readModelsFile } from "../../src/models-file.ts";
import { createProviderDirectoryStartup } from "../../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../../src/run-config.ts";

const { CODING_AGENT_HOME: home, TEST_OAUTH_ORIGIN: origin, TEST_RUN_NAME: name } = process.env;
if (!home || !origin || !name) throw new Error("missing test configuration");
const env = {
  CODING_AGENT_HOME: home,
  XAI_API_KEY: "environment-key",
  // Use glob character classes so the logged command contains no fixture token verbatim.
  CODING_AGENT_VERIFICATION_COMMAND:
    'exported=$(export -p) || exit 1; case "$exported" in ' +
    "*XAI_API_KEY=*|*[o]riginal-access*|*[o]riginal-refresh*|*[r]otated-access*|*[r]otated-refresh*) " +
    "exit 1;; esac; " +
    "echo 'Provider credentials absent from child environment'",
};
const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env), {
  home,
  modelsFile: await readModelsFile(home),
  credentialsFile: await readCredentialsFile(home),
  loginRefreshers: {
    "xai-device": createOAuthLoginRefresh({
      tokenEndpoint: `${origin}/token`,
      clientId: "test-client",
    }),
  },
});
const children = createConfiguredChildLauncher();
if (!children.ok) throw new Error(children.message);
const cancellation = new AbortController();
process.on("SIGTERM", () => cancellation.abort("SIGTERM"));
const { exitCode } = await runHeadlessWithDirectory(
  {
    args: {
      taskFile: join(home, "task.md"),
      outputDir: join(home, name),
      approvalPolicy: "ask",
      profile: "default",
      repoRoot: home,
      provider: "xai",
      model: "grok-4.3",
      noExtensions: true,
      noSkills: true,
    },
    cwd: home,
    env,
    signal: cancellation.signal,
    // Let Agent Core settle well before the token endpoint comes back. The application's
    // refresh drain, rather than the Agent Run's grace period, must hold the process open.
    openRun: (config, ...args) =>
      openRun({ ...config, limits: { ...config.limits, cancellationGraceMs: 40 } }, ...args),
    launcher: children.launcher,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  startup,
);
process.exit(exitCode);
