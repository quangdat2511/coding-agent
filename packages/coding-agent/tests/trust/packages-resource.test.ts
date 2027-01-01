import { describe, expect, it } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectTrustFlags } from "../../src/trust/project-trust.ts";
import { createCodingAgentProjectTrust } from "../../src/trust/resources.ts";
import { symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const SECRET = "not-for-display";
const noSymlinks = await symlinksDisallowed();

async function repository(root: string, settings: unknown, folder = "repo") {
  const repoRoot = join(root, folder);
  await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
  if (settings !== undefined) {
    const text = typeof settings === "string" ? settings : JSON.stringify(settings);
    await writeFile(join(repoRoot, ".coding-agent", "settings.json"), text);
  }
  return repoRoot;
}

async function resolved(root: string, repoRoot: string, flags?: ProjectTrustFlags) {
  const projectTrust = createCodingAgentProjectTrust({
    home: join(root, "home"),
    repoRoot,
    ...(flags === undefined ? {} : { flags }),
    defaultProjectTrust: () => "ask",
  });
  await projectTrust.refresh();
  const found = projectTrust.state().resources.find(({ id }) => id === "packages");
  return { projectTrust, found };
}

describe("Repository Packages Gated Resource", () => {
  it("lists the redacted identity of each source once", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, {
        packages: [
          "npm:@org/Pkg@1.0.0",
          { source: "npm:@org/pkg", autoload: false },
          `https://host.test/o/r.git?token=${SECRET}`,
          "../tools/local",
          "bare-name",
          7,
        ],
      });
      const { found } = await resolved(root, repoRoot);
      expect(found?.label).toBe("Repository Packages");
      expect(found?.paths).toEqual([
        "npm:@org/pkg",
        "git:host.test/o/r",
        `local:${join("<REPO>", "tools", "local")}`,
      ]);
      expect(JSON.stringify(found)).not.toContain(SECRET);
    });
  });

  it("finds installed packages that the settings do not list", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, { packages: ["npm:listed"] });
      const store = join(repoRoot, ".coding-agent", "packages");
      await mkdir(join(store, "npm", "node_modules", "listed"), { recursive: true });
      await writeFile(
        join(store, "npm", "package.json"),
        JSON.stringify({ dependencies: { listed: "1", "@org/extra": "2" } }),
      );
      await mkdir(join(store, "git", "host.test", "o", "r", ".git"), { recursive: true });
      await writeFile(join(store, ".gitignore"), "*\n");
      const { found } = await resolved(root, repoRoot);
      expect(found?.paths).toEqual(["npm:listed", "npm:@org/extra", "git:host.test/o/r"]);
    });
  });

  it.each([
    ["no packages key", { defaultModel: "a/b" }],
    ["an empty list", { packages: [] }],
    ["a value that is not a list", { packages: "npm:a" }],
    ["a file that is not JSON", "{"],
    ["no file", undefined],
  ])("is absent, without a notice, for %s", async (_name, settings) => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, settings);
      const { projectTrust, found } = await resolved(root, repoRoot);
      expect(found).toBeUndefined();
      expect(projectTrust.drainNotices()).toEqual([]);
    });
  });

  it.skipIf(noSymlinks)("ignores a settings file that leaves the repository", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const outside = join(root, "outside.json");
      await writeFile(outside, JSON.stringify({ packages: ["npm:outside"] }));
      await symlink(outside, join(repoRoot, ".coding-agent", "settings.json"));
      expect((await resolved(root, repoRoot)).found).toBeUndefined();
    });
  });

  it.skipIf(noSymlinks).each([
    ["npm", ["npm"]],
    ["package.json", ["npm", "package.json"]],
    ["node_modules", ["npm", "node_modules"]],
    ["git", ["git"]],
  ])("does not follow a %s link out of the repository", async (_name, segments) => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const outside = join(root, "outside");
      await mkdir(join(outside, "npm", "node_modules", "private"), { recursive: true });
      await writeFile(
        join(outside, "npm", "package.json"),
        JSON.stringify({ dependencies: { private: "1" } }),
      );
      await mkdir(join(outside, "git", "host.test", "o", "secret", ".git"), { recursive: true });
      const link = join(repoRoot, ".coding-agent", "packages", ...segments);
      await mkdir(join(link, ".."), { recursive: true });
      await symlink(join(outside, ...segments), link);
      expect((await resolved(root, repoRoot)).found).toBeUndefined();
    });
  });

  it("does not read a package.json that is too large to be one", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const npm = join(repoRoot, ".coding-agent", "packages", "npm");
      await mkdir(npm, { recursive: true });
      const manifest = { dependencies: { big: "1" }, padding: "x".repeat(2_000_000) };
      await writeFile(join(npm, "package.json"), JSON.stringify(manifest));
      expect((await resolved(root, repoRoot)).found).toBeUndefined();
    });
  });

  it("is not misled by a stray file beside git packages", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const owner = join(repoRoot, ".coding-agent", "packages", "git", "host.test", "org");
      await mkdir(join(owner, "repo", ".git"), { recursive: true });
      await writeFile(join(owner, ".DS_Store"), "");
      expect((await resolved(root, repoRoot)).found?.paths).toEqual(["git:host.test/org/repo"]);
    });
  });

  it("needs a host, an owner and a repository before a folder is a git package", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const git = join(repoRoot, ".coding-agent", "packages", "git");
      await mkdir(join(git, "host.test", "lonely"), { recursive: true });
      await writeFile(join(git, "host.test", "lonely", ".DS_Store"), "");
      await mkdir(join(git, "host.test", "bare", ".git", "objects", "aa"), { recursive: true });
      await writeFile(join(git, "host.test", "bare", ".git", "objects", "aa", "bb"), "");
      expect((await resolved(root, repoRoot)).found).toBeUndefined();
    });
  });

  it("lists an installed git package once when its host folder has capitals", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, { packages: ["git:host.test/o/r"] });
      const git = join(repoRoot, ".coding-agent", "packages", "git");
      await mkdir(join(git, "Host.Test", "o", "r", ".git"), { recursive: true });
      expect((await resolved(root, repoRoot)).found?.paths).toEqual(["git:host.test/o/r"]);
    });
  });

  it("reads a package.json that starts with a byte order mark", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const npm = join(repoRoot, ".coding-agent", "packages", "npm");
      await mkdir(join(npm, "node_modules", "transitive"), { recursive: true });
      const manifest = JSON.stringify({ dependencies: { direct: "1" } });
      await writeFile(join(npm, "package.json"), `\uFEFF${manifest}`);
      expect((await resolved(root, repoRoot)).found?.paths).toEqual(["npm:direct"]);
    });
  });

  it("skips hidden folders inside a scope", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, undefined);
      const scope = join(repoRoot, ".coding-agent", "packages", "npm", "node_modules", "@org");
      await mkdir(join(scope, ".cache"), { recursive: true });
      await mkdir(join(scope, "kept"));
      expect((await resolved(root, repoRoot)).found?.paths).toEqual(["npm:@org/kept"]);
    });
  });

  it("does not report the Global Settings File and store as the repository's", async () => {
    await withTemporaryDirectory(async (root) => {
      const home = join(root, "home", ".coding-agent");
      await mkdir(join(home, "packages", "npm", "node_modules", "mine"), { recursive: true });
      await writeFile(join(home, "settings.json"), JSON.stringify({ packages: ["npm:mine"] }));
      const projectTrust = createCodingAgentProjectTrust({
        home,
        repoRoot: join(root, "home"),
        defaultProjectTrust: () => "ask",
      });
      await projectTrust.refresh();
      expect(projectTrust.state().resources.map(({ id }) => id)).not.toContain("packages");
    });
  });

  it.each<[string, ProjectTrustFlags, boolean]>([
    ["no flag", {}, false],
    ["--trust-repo-settings", { trustRepoSettings: true }, false],
    ["--trust-repo-extensions", { trustRepoExtensions: true }, false],
    ["both --trust-repo flags", { trustRepoSettings: true, trustRepoExtensions: true }, false],
    ["--trust-project", { trustProject: true }, true],
    ["--no-trust-project", { noTrustProject: true }, false],
  ])("needs full Project Trust: %s", async (_name, flags, trusted) => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, { packages: ["npm:a"] });
      const { projectTrust } = await resolved(root, repoRoot, flags);
      expect(projectTrust.isTrusted("packages")).toBe(trusted);
    });
  });

  it("still asks when only the settings flag is given", async () => {
    await withTemporaryDirectory(async (root) => {
      const repoRoot = await repository(root, { packages: ["npm:a"] });
      const { projectTrust } = await resolved(root, repoRoot, { trustRepoSettings: true });
      expect(projectTrust.state().ask).toBe(true);
    });
  });
});
