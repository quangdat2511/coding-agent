// Compiles an executable for the machine it runs on: `coding-agent` into dist/, or the entry,
// output path and further `bun build` flags that the arguments give, as the tests do.
import { join } from "node:path";

// Autoloading of `.env` and `bunfig.toml` stays off so a task's working directory cannot configure
// the agent; `--compile-autoload-package-json` stays on so extension-local `node_modules` resolve
// `package.json` `exports`/`main`/`type` (ADR 0005 §2, ADR 0011 §2.3).
const AUTOLOAD_FLAGS = [
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  "--compile-autoload-package-json",
] as const;

export const compileCommand = (
  entry: string,
  outfile: string,
  flags: readonly string[] = [],
): string[] => [
  process.execPath,
  "build",
  entry,
  "--compile",
  ...AUTOLOAD_FLAGS,
  ...flags,
  "--outfile",
  outfile,
];

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const [
    entry = join(root, "packages", "coding-agent", "src", "cli.ts"),
    output = join(root, "dist", "coding-agent"),
    ...flags
  ] = process.argv.slice(2);
  const outfile = process.platform === "win32" ? `${output}.exe` : output;
  const build = Bun.spawnSync(compileCommand(entry, outfile, flags), {
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = build.exitCode;
}
