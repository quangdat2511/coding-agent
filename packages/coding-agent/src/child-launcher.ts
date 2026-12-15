import {
  type CreateChildProcessLauncherResult,
  createChildProcessLauncher,
} from "@coding-agent/tools";
import { credentialVariablesWith } from "./run-config.ts";

/** The composition root supplies AI's complete name set plus Models File apiKeyEnv names without a tools → ai dependency. */
export function createConfiguredChildLauncher(
  extraCredentialEnvVars: readonly string[] = [],
): CreateChildProcessLauncherResult {
  return createChildProcessLauncher(credentialVariablesWith(extraCredentialEnvVars));
}
