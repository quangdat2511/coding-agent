import { describe, expect, it } from "bun:test";
import { dirname, join, relative, resolve, sep } from "node:path";

// ADR 0020 §4: headless `coding-agent run` never reads the Trust Store, so none of its modules loads
// `src/trust/` at runtime. A type-only import is erased and does not count.

const SRC = resolve(import.meta.dir, "..", "..", "src");
const TRUST = join(SRC, "trust") + sep;
const SOURCE = /\.[cm]?[jt]sx?$/;
const transpiler = new Bun.Transpiler({ loader: "ts" });

type Kind = ReturnType<Bun.Transpiler["scanImports"]>[number]["kind"];

// The source modules that `entry` loads at runtime, through imports of the given kinds.
async function runtimeModules(entry: string, kinds: readonly Kind[]): Promise<Set<string>> {
  const seen = new Set<string>();
  const pending = [entry];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    // The Transpiler refuses the bin entry's shebang line.
    const code = (await Bun.file(path).text()).replace(/^#!.*/, "");
    for (const { path: specifier, kind } of transpiler.scanImports(code)) {
      // Only source modules: a JSON import such as `package.json` imports nothing.
      if (!kinds.includes(kind) || !specifier.startsWith(".") || !SOURCE.test(specifier)) continue;
      pending.push(resolve(dirname(path), specifier));
    }
  }
  return seen;
}

const inTrust = (modules: Set<string>) =>
  [...modules].filter((path) => path.startsWith(TRUST)).map((path) => relative(SRC, path));

describe("the headless path and Project Trust", () => {
  it("loads no module of src/trust/ from src/headless.ts", async () => {
    const modules = await runtimeModules(join(SRC, "headless.ts"), [
      "import-statement",
      "dynamic-import",
      "require-call",
    ]);
    expect(modules.size).toBeGreaterThan(10);
    expect(inTrust(modules)).toEqual([]);
  });

  it("loads no module of src/trust/ before the command line picks the interactive path", async () => {
    const modules = await runtimeModules(join(SRC, "cli.ts"), ["import-statement", "require-call"]);
    expect(modules.has(join(SRC, "headless.ts"))).toBe(true);
    expect(modules.has(join(SRC, "interactive.ts"))).toBe(false);
    expect(inTrust(modules)).toEqual([]);
  });

  it("finds src/trust/ from the interactive path, so the check can fail", async () => {
    const modules = await runtimeModules(join(SRC, "interactive.ts"), ["import-statement"]);
    expect(inTrust(modules)).toContain(join("trust", "interactive.ts"));
  });
});
