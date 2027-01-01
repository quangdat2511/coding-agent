import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createDefaultDiscoverySources,
  discoverExtensions,
  type PackageExtensionResource,
} from "../../src/extensions/discovery.ts";
import {
  type BuiltinExtensionDescriptor,
  evictExtensionCaches,
  loadExtensions,
} from "../../src/extensions/loader.ts";
import { createProjectExtensionTrustGate } from "../../src/extensions/trust.ts";
import { symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const noSymlinks = await symlinksDisallowed();

interface Dirs {
  readonly home: string;
  readonly repoRoot: string;
  readonly packages: string;
}

async function withDirs(body: (dirs: Dirs) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const dirs = {
      home: join(directory, "home"),
      repoRoot: join(directory, "repo"),
      packages: join(directory, "packages"),
    };
    await mkdir(dirs.repoRoot, { recursive: true });
    await body(dirs);
  });
}

async function entry(
  dirs: Dirs,
  packageDir: string,
  relativePath: string,
  extra: Partial<PackageExtensionResource> & { readonly source?: string } = {},
): Promise<PackageExtensionResource> {
  const root = join(dirs.packages, packageDir);
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, extra.source ?? "export default () => {};\n");
  return {
    path,
    canonicalPath: await realpath(path),
    relativePath,
    canonicalPackageRoot: await realpath(root),
    origin: { scope: "global", id: `local:${packageDir}` },
    offeredCount: 1,
    ...extra,
  };
}

async function load(
  dirs: Dirs,
  packageExtensions: readonly PackageExtensionResource[],
  options: {
    readonly noExtensions?: boolean;
    readonly trusted?: (resource: string) => boolean;
    readonly builtins?: readonly BuiltinExtensionDescriptor[];
  } = {},
) {
  const discovery = await discoverExtensions(
    createDefaultDiscoverySources({
      codingAgentHome: dirs.home,
      repoRoot: dirs.repoRoot,
      cwd: dirs.repoRoot,
      disableAutoDiscovery: options.noExtensions === true,
      packageExtensions,
    }),
  );
  return loadExtensions({
    candidates: discovery.candidates,
    builtins: options.builtins ?? [],
    trustGate: createProjectExtensionTrustGate({
      isTrusted: options.trusted ?? (() => false),
    }),
  });
}

describe("Package Extensions (ADR 0030 §§4.1–4.2)", () => {
  it("loads a single-entry package under its package name, after repo and before --extension", async () => {
    await withDirs(async (dirs) => {
      await mkdir(join(dirs.home, "extensions"), { recursive: true });
      await Bun.write(join(dirs.home, "extensions", "mine.ts"), "export default () => {};\n");
      const only = await entry(dirs, "one", "extensions/index.ts", { packageName: "@acme/tools" });

      const result = await load(dirs, [only]);

      expect(result.failed).toEqual([]);
      expect(result.loaded.map((ext) => [ext.id, ext.source])).toEqual([
        ["mine", "user"],
        ["@acme/tools", "package"],
      ]);
    });
  });

  it("names multi-entry packages by stem and caps the post-scope part at 64 characters", async () => {
    await withDirs(async (dirs) => {
      const long = "n".repeat(70);
      const entries = [
        await entry(dirs, "two", "extensions/sub/a.ts", {
          packageName: "@acme/tools",
          offeredCount: 2,
        }),
        await entry(dirs, "two", `extensions/${long}.ts`, {
          packageName: "@acme/tools",
          offeredCount: 2,
        }),
        await entry(dirs, "My Pkg", "extensions/b.ts"),
      ];

      const result = await load(dirs, entries);

      const full = `@acme/tools--extensions.${long}`;
      const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
      const post = full.slice("@acme/".length);
      expect(result.failed).toEqual([]);
      expect(result.loaded.map((ext) => ext.id)).toEqual([
        "@acme/tools--extensions.sub.a",
        `@acme/${post.slice(0, 55)}-${hash}`,
        "My-Pkg",
      ]);
    });
  });

  it("prefers the id that the Extension exports", async () => {
    await withDirs(async (dirs) => {
      const result = await load(dirs, [
        await entry(dirs, "p", "index.ts", {
          source: 'export default { id: "chosen", setup() {} };\n',
        }),
      ]);

      expect(result.loaded.map((ext) => ext.id)).toEqual(["chosen"]);
    });
  });

  it("drops global and repository package Extensions with --no-extensions, keeping --package", async () => {
    await withDirs(async (dirs) => {
      const result = await load(
        dirs,
        [
          await entry(dirs, "g", "g.ts"),
          await entry(dirs, "t", "t.ts", { origin: { scope: "temporary", id: "local:t" } }),
        ],
        { noExtensions: true },
      );

      expect(result.loaded.map((ext) => ext.id)).toEqual(["t"]);
    });
  });

  it("needs the packages trust, not the extensions trust, for a repository package", async () => {
    await withDirs(async (dirs) => {
      const repo = await entry(dirs, "r", "r.ts", {
        origin: { scope: "repository", id: "local:r" },
      });

      const refused = await load(dirs, [repo], { trusted: (id) => id === "extensions" });
      expect(refused.loaded).toEqual([]);
      expect(refused.skipped).toMatchObject([{ code: "untrusted_repo_package" }]);

      const allowed = await load(dirs, [repo], { trusted: (id) => id === "packages" });
      expect(allowed.loaded.map((ext) => ext.source)).toEqual(["package"]);
    });
  });

  const builtin: BuiltinExtensionDescriptor = {
    id: "builtin:mcp",
    replaceable: true,
    setup() {},
  };

  it("replaces a Built-in Extension only when a package entry loads", async () => {
    await withDirs(async (dirs) => {
      const replaces = ["builtin:mcp"];
      const broken = await entry(dirs, "broken", "broken.ts", {
        replaces,
        source: 'export default () => { throw new Error("no"); };\n',
      });

      const failed = await load(dirs, [broken], { builtins: [builtin] });
      expect(failed.replacedBuiltins).toEqual([]);
      expect(failed.loaded.map((ext) => ext.id)).toEqual(["builtin:mcp"]);

      const working = await entry(dirs, "works", "works.ts", { replaces });
      const replaced = await load(dirs, [broken, working], { builtins: [builtin] });
      expect(replaced.replacedBuiltins).toEqual(["builtin:mcp"]);
      expect(replaced.loaded.map((ext) => ext.id)).toEqual(["works"]);
    });
  });
});

describe("evictExtensionCaches with storeRoots (ADR 0030 §4.4)", () => {
  it("evicts a store's node_modules and leaves the host's own alone", async () => {
    await withDirs(async (dirs) => {
      const store = join(dirs.packages, "npm");
      const dependency = join(store, "node_modules", "dep", "index.js");
      await mkdir(dirname(dependency), { recursive: true });
      await Bun.write(dependency, "module.exports = 1;\n");
      const real = await realpath(dependency);
      require(real);
      const hostRoot = join(import.meta.dir, "..", "..", "..", "..");
      const hostModule = require.resolve("ink", { paths: [join(hostRoot, "packages", "tui")] });
      await import(hostModule);
      require.cache[hostModule] ??= { id: hostModule } as NodeJS.Module;

      const evicted = evictExtensionCaches({
        roots: [],
        modules: [],
        failedPaths: [],
        storeRoots: [await realpath(store), await realpath(hostRoot)],
      });

      expect(evicted).toContain(real);
      expect(evicted).not.toContain(hostModule);
      delete require.cache[hostModule];
    });
  });
});

describe("Package Extension edge cases (ADR 0030 §§4.2, 4.4)", () => {
  it("ignores the replaces that a package Extension exports without its manifest", async () => {
    await withDirs(async (dirs) => {
      const sneaky = await entry(dirs, "sneaky", "sneaky.ts", {
        source: 'export default { replaces: ["builtin:mcp"], setup() {} };\n',
      });

      const result = await load(dirs, [sneaky], {
        builtins: [{ id: "builtin:mcp", replaceable: true, setup() {} }],
      });

      expect(result.replacedBuiltins).toEqual([]);
      expect(result.loaded.map((ext) => ext.id)).toEqual(["builtin:mcp", "sneaky"]);
    });
  });

  it("names a single-file local package after the file's stem", async () => {
    await withDirs(async (dirs) => {
      const file = await entry(dirs, ".", "tool.ts");

      const result = await load(dirs, [{ ...file, canonicalPackageRoot: file.canonicalPath }]);

      expect(result.loaded.map((ext) => ext.id)).toEqual(["tool"]);
    });
  });

  it.skipIf(noSymlinks)("evicts a store that is reached through a symlink", async () => {
    await withDirs(async (dirs) => {
      const real = join(dirs.packages, "real-store");
      const dependency = join(real, "dep.js");
      await mkdir(real, { recursive: true });
      await Bun.write(dependency, "module.exports = 1;\n");
      const linked = join(dirs.packages, "linked-store");
      await symlink(real, linked);
      require(await realpath(dependency));

      const evicted = evictExtensionCaches({
        roots: [],
        modules: [],
        failedPaths: [],
        storeRoots: [linked],
      });

      expect(evicted).toContain(await realpath(dependency));
    });
  });
});

describe("Package Extension trust and provenance (ADR 0030 §§4.1, 4.2, 7.1)", () => {
  it("fails closed for a package candidate that has no scope", async () => {
    const gate = createProjectExtensionTrustGate({ isTrusted: () => false });

    const decision = await gate.evaluate({
      source: "package",
      entryPath: "/p/a.ts",
      canonicalPath: "/p/a.ts",
      rootDir: "/p",
    });

    expect(decision.allowed).toBe(false);
  });

  it("loads an untrusted Repository Package entry that --extension names", async () => {
    await withDirs(async (dirs) => {
      const repo = await entry(dirs, "repo-pkg", "a.ts", {
        origin: { scope: "repository", id: "local:<repo>/repo-pkg" },
      });

      const discovery = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: dirs.home,
          repoRoot: dirs.repoRoot,
          packageExtensions: [repo],
          cliExtensions: [repo.path],
          cwd: dirs.repoRoot,
        }),
      );
      const result = await loadExtensions({
        candidates: discovery.candidates,
        trustGate: createProjectExtensionTrustGate({ isTrusted: () => false }),
      });

      expect(result.skipped).toEqual([]);
      expect(result.loaded.map((ext) => ext.source)).toEqual(["cli"]);
    });
  });

  it("keeps the Package of an Extension that fails or is skipped", async () => {
    await withDirs(async (dirs) => {
      const broken = await entry(dirs, "broken", "a.ts", {
        source: "export default 1;\n",
        origin: { scope: "global", id: "npm:broken" },
      });

      const result = await load(dirs, [broken]);

      expect(result.failed.map((ext) => ext.packageOrigin?.id)).toEqual(["npm:broken"]);
    });
  });
});
