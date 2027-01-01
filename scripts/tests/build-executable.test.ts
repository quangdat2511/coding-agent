import { expect, it } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { withTemporaryDirectory } from "../../packages/coding-agent/tests/support/process.ts";

const root = join(import.meta.dir, "..", "..");
const script = join("scripts", "build-executable.ts");

it("compiles the entry of the coding-agent package into dist/coding-agent", async () => {
  // In a folder of its own, so that the developer's dist/coding-agent stays as it is. Its path must
  // be canonical: started from a short Windows path, Bun reports `import.meta.main` as false.
  await withTemporaryDirectory(async (copy) => {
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
  });
}, 60_000);
