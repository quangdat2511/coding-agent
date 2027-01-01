import { expect, it } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const script = join("scripts", "build-executable.ts");

it("compiles the entry of the coding-agent package into dist/coding-agent", async () => {
  // In a folder of its own, so that the developer's dist/coding-agent stays as it is.
  const copy = await mkdtemp(join(tmpdir(), "coding-agent-build-executable-"));
  try {
    await cp(join(root, "package.json"), join(copy, "package.json"));
    await cp(join(root, script), join(copy, script));
    await Bun.write(
      join(copy, "packages", "coding-agent", "src", "cli.ts"),
      'console.log("compiled", process.argv.slice(2).join(" "));\n',
    );

    const build = Bun.spawnSync([process.execPath, "run", "build:executable"], { cwd: copy });
    if (build.exitCode !== 0) throw new Error(`${build.stderr}`);
    const suffix = process.platform === "win32" ? ".exe" : "";
    const run = Bun.spawnSync([join(copy, "dist", `coding-agent${suffix}`), "--version"]);
    expect(`${run.stdout}`).toBe("compiled --version\n");
  } finally {
    await rm(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
