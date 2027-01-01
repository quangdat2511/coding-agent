import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodingAgentError } from "./coding-agent-error.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

const SOURCE_FILE = "agent-command.ts";

export function agentCommand(
  executable: string | undefined,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  if (executable !== undefined) {
    if (isAbsolute(executable)) return [executable];
    throw new CodingAgentError(
      "invalid",
      `The option \`executable\` needs the full path of a compiled coding-agent, not "${executable}".`,
    );
  }
  const here = fileURLToPath(import.meta.url);
  const cli = join(dirname(here), "..", "cli.ts");
  // A bundle has another name, and a cli.ts beside it would be the program's own.
  if (process.versions.bun === undefined || basename(here) !== SOURCE_FILE || !existsSync(cli)) {
    throw new CodingAgentError(
      "invalid",
      "Coding Agent cannot start from source here, as in a compiled or bundled program. " +
        "Give the full path of a compiled coding-agent in the option `executable`.",
    );
  }
  // Bun on Windows accepts no empty device as --config.
  const config = platform === "win32" ? join(dirname(here), "empty-bunfig.toml") : "/dev/null";
  return [process.execPath, "--no-env-file", `--config=${config}`, "--no-install", cli];
}

/** The program's own environment with `added` on top, where `undefined` removes a variable. */
export function childEnvironment(
  own: Environment,
  added: Environment = {},
  platform: NodeJS.Platform = process.platform,
): Environment {
  // Windows takes `Path` and `PATH` for the same variable.
  const keyOf = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const replaced = new Set(Object.keys(added).map(keyOf));
  const kept = Object.entries(own).filter(([name]) => !replaced.has(keyOf(name)));
  return Object.fromEntries(
    [...kept, ...Object.entries(added)].filter(([, value]) => value !== undefined),
  );
}
