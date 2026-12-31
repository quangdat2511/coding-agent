import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverPackageResources } from "../src/packages/manifest.ts";
import { symlinksDisallowed } from "./support/platform.ts";

const noSymlinks = await symlinksDisallowed();

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("discoverPackageResources — convention fallback & ignore rules", () => {
  test("discovers extensions, native skills, and recursive prompts while skipping dotfiles, node_modules, and gitignored files", async () => {
    const root = await makeTempDir("pkg-fallback-");
    await mkdir(join(root, "extensions", "sub-ext"), { recursive: true });
    await mkdir(join(root, "extensions", "node_modules", "dep"), { recursive: true });
    await mkdir(join(root, "extensions", ".hidden"), { recursive: true });
    await mkdir(join(root, "skills", "my-skill", "nested"), { recursive: true });
    await mkdir(join(root, "prompts", "nested", "deep"), { recursive: true });

    await writeFile(join(root, ".gitignore"), "ignored.md\nprompts/ignored-dir/\n");
    await writeFile(join(root, ".ignore"), "extensions/ignored-ext.ts\n");

    // Extensions: top-level file, 1-level subdir index.ts, plus ignored/dotfile/node_modules
    await writeFile(join(root, "extensions", "alpha.ts"), "export default {};\n");
    await writeFile(join(root, "extensions", "ignored-ext.ts"), "export default {};\n");
    await writeFile(join(root, "extensions", ".secret.ts"), "export default {};\n");
    await writeFile(join(root, "extensions", "sub-ext", "index.ts"), "export default {};\n");
    await writeFile(
      join(root, "extensions", "node_modules", "dep", "index.ts"),
      "export default {};\n",
    );
    await writeFile(join(root, "extensions", ".hidden", "index.ts"), "export default {};\n");

    // Skills: native mode (root flat *.md + recursive SKILL.md, stop recursing once SKILL.md found)
    await writeFile(join(root, "skills", "flat.md"), "# flat\n");
    await writeFile(join(root, "skills", "ignored.md"), "# ignored\n");
    await writeFile(join(root, "skills", "my-skill", "SKILL.md"), "# skill\n");
    await writeFile(join(root, "skills", "my-skill", "nested", "SKILL.md"), "# nested\n");

    // Prompts: recursive **/*.md
    await writeFile(join(root, "prompts", "top.md"), "top\n");
    await writeFile(join(root, "prompts", "nested", "deep", "review.md"), "review\n");
    await writeFile(join(root, "prompts", "ignored.md"), "ignored\n");
    await mkdir(join(root, "prompts", "ignored-dir"), { recursive: true });
    await writeFile(join(root, "prompts", "ignored-dir", "skip.md"), "skip\n");

    const result = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });

    expect(result.offered.extensions.map((e) => e.relativePath)).toEqual([
      "extensions/alpha.ts",
      "extensions/sub-ext/index.ts",
    ]);
    expect(result.offered.skills.map((s) => s.relativePath)).toEqual([
      "skills/flat.md",
      "skills/my-skill/SKILL.md",
    ]);
    expect(result.offered.prompts.map((p) => p.relativePath)).toEqual([
      "prompts/nested/deep/review.md",
      "prompts/top.md",
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  // Creating a symbolic link requires a privilege that Windows accounts may not hold.
  test.skipIf(noSymlinks)(
    "rejects symlink escapes outside canonicalPackageRoot with path_escape",
    async () => {
      const root = await makeTempDir("pkg-escape-");
      const outside = await makeTempDir("pkg-outside-");
      await mkdir(join(root, "prompts"), { recursive: true });
      const secretFile = join(outside, "secret.md");
      await writeFile(secretFile, "secret\n");
      await symlink(secretFile, join(root, "prompts", "escape.md"));

      const result = await discoverPackageResources({
        packageRoot: root,
        sourceKind: "local",
        scope: "global",
      });

      expect(result.offered.prompts).toEqual([]);
      expect(result.diagnostics.some((d) => d.code === "path_escape")).toBe(true);
    },
  );
});

describe("discoverPackageResources — explicit codingAgent manifest and warnings", () => {
  test("treats explicit manifest as all-or-nothing and supports globs, dirs, replaces, and !/+/- overrides", async () => {
    const root = await makeTempDir("pkg-manifest-");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "skills"), { recursive: true });
    await mkdir(join(root, "prompts"), { recursive: true });

    await writeFile(join(root, "src", "a.ts"), "export default {};\n");
    await writeFile(join(root, "src", "b.ts"), "export default {};\n");
    await writeFile(join(root, "src", "c.ts"), "export default {};\n");
    await writeFile(join(root, "src", ".hidden.ts"), "export default {};\n");
    await writeFile(join(root, "skills", "ignored-by-manifest.md"), "# ignored\n");
    await writeFile(join(root, "prompts", "ignored-by-manifest.md"), "# ignored\n");

    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@org/my-pkg",
        dependencies: { "@coding-agent/coding-agent": "^0.0.1" },
        codingAgent: {
          extensions: ["src/*.ts", "!src/b.ts", "!src/c.ts", "+src/b.ts", "-src/a.ts"],
          replaces: ["builtin:mcp"],
        },
      }),
    );

    const result = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });

    expect(result.packageName).toBe("@org/my-pkg");
    expect(result.replaces).toEqual(["builtin:mcp"]);
    // All-or-nothing: skills/ and prompts/ are NOT discovered via fallback.
    expect(result.offered.skills).toEqual([]);
    expect(result.offered.prompts).toEqual([]);
    // a.ts force-excluded (-), c.ts excluded (!), b.ts force-included (+) over !, .hidden.ts skipped.
    expect(result.offered.extensions.map((e) => e.relativePath)).toEqual(["src/b.ts"]);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["bundled_coding_agent_dependency"]);
  });

  test("emits non-fatal warnings for invalid key types, missing plain paths, and empty local dirs, but not zero-match globs", async () => {
    const root = await makeTempDir("pkg-warns-");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        codingAgent: {
          extensions: ["does-not-exist.ts", "nomatch/*.ts"],
          skills: "not-an-array",
        },
      }),
    );

    const result = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });

    expect(result.offered.extensions).toEqual([]);
    expect(result.diagnostics.map((d) => d.code).sort()).toEqual([
      "invalid_manifest_key",
      "missing_entry",
    ]);

    const emptyLocal = await makeTempDir("pkg-empty-local-");
    const emptyRes = await discoverPackageResources({
      packageRoot: emptyLocal,
      sourceKind: "local",
      scope: "global",
    });
    expect(emptyRes.diagnostics.map((d) => d.code)).toEqual(["empty_local_package"]);
  });

  test("supports single-file local extension and enforces repository canonicalRepoRoot containment", async () => {
    const repoRoot = await realpath(await makeTempDir("pkg-repo-"));
    const outside = await makeTempDir("pkg-outside-repo-");
    const insideFile = join(repoRoot, "my-ext.ts");
    const outsideFile = join(outside, "ext.ts");
    await writeFile(insideFile, "export default {};\n");
    await writeFile(outsideFile, "export default {};\n");

    const okRes = await discoverPackageResources({
      packageRoot: insideFile,
      sourceKind: "local",
      scope: "repository",
      canonicalRepoRoot: repoRoot,
    });
    expect(okRes.offered.extensions.map((e) => e.relativePath)).toEqual(["my-ext.ts"]);
    expect(okRes.diagnostics).toEqual([]);

    const escapedRes = await discoverPackageResources({
      packageRoot: outsideFile,
      sourceKind: "local",
      scope: "repository",
      canonicalRepoRoot: repoRoot,
    });
    expect(escapedRes.offered.extensions).toEqual([]);
    expect(escapedRes.diagnostics.map((d) => d.code)).toEqual(["path_escape"]);
  });
});

describe("discoverPackageResources — review regressions", () => {
  test("walks directories matched by manifest globs and stops at SKILL.md without loading sibling or nested markdown", async () => {
    const root = await makeTempDir("pkg-glob-dir-");
    await mkdir(join(root, "skills", "alpha", "refs"), { recursive: true });
    await writeFile(join(root, "skills", "alpha", "SKILL.md"), "# alpha\n");
    await writeFile(join(root, "skills", "alpha", "README.md"), "# readme\n");
    await writeFile(join(root, "skills", "alpha", "refs", "SKILL.md"), "# nested\n");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ codingAgent: { skills: ["skills/*"] } }),
    );

    const globRes = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });
    expect(globRes.offered.skills.map((s) => s.relativePath)).toEqual(["skills/alpha/SKILL.md"]);

    // Also verify explicit directory path `skills: ["skills/alpha"]`.
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ codingAgent: { skills: ["skills/alpha"] } }),
    );
    const dirRes = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });
    expect(dirRes.offered.skills.map((s) => s.relativePath)).toEqual(["skills/alpha/SKILL.md"]);
  });

  test("enforces ADR 0011 §2.1 rules for 1-level extension subdirectories", async () => {
    const root = await makeTempDir("pkg-subext-");
    await mkdir(join(root, "extensions", "bad-type"), { recursive: true });
    await mkdir(join(root, "extensions", "missing-and-txt"), { recursive: true });

    // Invalid codingAgent.extensions must NOT fall back to index.ts.
    await writeFile(
      join(root, "extensions", "bad-type", "package.json"),
      JSON.stringify({ codingAgent: { extensions: "not-an-array" } }),
    );
    await writeFile(join(root, "extensions", "bad-type", "index.ts"), "export default {};\n");

    // Missing declared file and non-extension .txt file emit warnings and are not accepted.
    await writeFile(
      join(root, "extensions", "missing-and-txt", "package.json"),
      JSON.stringify({ codingAgent: { extensions: ["./missing.ts", "./notes.txt"] } }),
    );
    await writeFile(join(root, "extensions", "missing-and-txt", "notes.txt"), "text\n");

    const res = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });

    expect(res.offered.extensions).toEqual([]);
    const codes = res.diagnostics.map((d) => d.code).sort();
    expect(codes).toEqual(["invalid_manifest_key", "invalid_manifest_key", "missing_entry"]);
  });

  test("respects root .gitignore entries for top-level convention directories", async () => {
    const root = await makeTempDir("pkg-ignore-top-");
    await mkdir(join(root, "prompts"), { recursive: true });
    await mkdir(join(root, "skills"), { recursive: true });
    await mkdir(join(root, "extensions"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "prompts/\nskills/\nextensions/\n");
    await writeFile(join(root, "prompts", "a.md"), "prompt\n");
    await writeFile(join(root, "skills", "a.md"), "skill\n");
    await writeFile(join(root, "extensions", "a.ts"), "export default {};\n");

    const res = await discoverPackageResources({
      packageRoot: root,
      sourceKind: "npm",
      scope: "global",
    });
    expect(res.offered.prompts).toEqual([]);
    expect(res.offered.skills).toEqual([]);
    expect(res.offered.extensions).toEqual([]);
  });

  // Creating a symbolic link requires a privilege that Windows accounts may not hold.
  test.skipIf(noSymlinks)(
    "rejects symlinked package.json outside package root with path_escape",
    async () => {
      const symRoot = await makeTempDir("pkg-sym-pkgjson-");
      const outside = await makeTempDir("pkg-sym-outside-");
      const outsidePkg = join(outside, "package.json");
      await writeFile(outsidePkg, JSON.stringify({ codingAgent: { extensions: [] } }));
      await symlink(outsidePkg, join(symRoot, "package.json"));

      const symRes = await discoverPackageResources({
        packageRoot: symRoot,
        sourceKind: "npm",
        scope: "global",
      });
      expect(symRes.diagnostics.some((d) => d.code === "path_escape")).toBe(true);
    },
  );

  // Creating a symbolic link requires a privilege that Windows accounts may not hold.
  test.skipIf(noSymlinks)(
    "preserves declared relativePath for in-package symlinks so filters match",
    async () => {
      const root = await makeTempDir("pkg-inpkg-sym-");
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, "extensions"), { recursive: true });
      const target = join(root, "src", "a.ts");
      await writeFile(target, "export default {};\n");
      await symlink(target, join(root, "extensions", "a.ts"));

      const res = await discoverPackageResources({
        packageRoot: root,
        sourceKind: "npm",
        scope: "global",
      });
      expect(res.offered.extensions.map((e) => e.relativePath)).toEqual(["extensions/a.ts"]);
    },
  );
});
