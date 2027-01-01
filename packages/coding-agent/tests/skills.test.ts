import { describe, expect, it } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PackageResource } from "../src/packages/manifest.ts";
import { type DiscoverSkillsOptions, discoverSkills, mergeExtensionSkills } from "../src/skills.ts";
import { onWindows, permissionsIgnored, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const noSymlinks = await symlinksDisallowed();

interface Layout {
  readonly codingAgentHome: string;
  readonly userHome: string;
  readonly repoRoot: string;
  readonly elsewhere: string;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await Bun.write(filePath, content);
}

async function withLayout(body: (layout: Layout) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const codingAgentHome = join(directory, "coding-agent-home");
    const userHome = join(directory, "user-home");
    const repoRoot = join(directory, "repo");
    const elsewhere = join(directory, "elsewhere");
    await mkdir(codingAgentHome, { recursive: true });
    await mkdir(userHome, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await body({ codingAgentHome, userHome, repoRoot, elsewhere });
  });
}

function baseOptions(
  layout: Layout,
  overrides: Partial<DiscoverSkillsOptions> = {},
): DiscoverSkillsOptions {
  return {
    codingAgentHome: layout.codingAgentHome,
    userHome: layout.userHome,
    repoRoot: layout.repoRoot,
    cwd: layout.repoRoot,
    mode: "startup",
    ...overrides,
  };
}

describe("discoverSkills: dual scanning (ADR 0015 §1.1)", () => {
  it("loads directory Skills recursively and stops recursing once SKILL.md is found", async () => {
    await withLayout(async (layout) => {
      const skillsRoot = join(layout.codingAgentHome, "skills");
      const topSkill = join(skillsRoot, "pdf-tools", "SKILL.md");
      const nestedInsideSkill = join(skillsRoot, "pdf-tools", "references", "nested", "SKILL.md");
      const deepSkill = join(skillsRoot, "group", "sub", "deploy-check", "SKILL.md");

      await writeText(topSkill, "---\ndescription: Extract PDF text\n---\nTop body\n");
      await writeText(nestedInsideSkill, "---\ndescription: Should not be scanned\n---\nNested\n");
      await writeText(deepSkill, "---\ndescription: Check deploy readiness\n---\nDeep body\n");

      const result = await discoverSkills(baseOptions(layout));
      expect(result.diagnostics).toEqual([]);
      expect(result.skills).toEqual([
        {
          name: "deploy-check",
          description: "Check deploy readiness",
          disableModelInvocation: false,
          kind: "directory",
          filePath: deepSkill,
          canonicalFilePath: await realpath(deepSkill),
          canonicalBaseDir: dirname(await realpath(deepSkill)),
          source: "user",
          confinedToRepoRoot: false,
        },
        {
          name: "pdf-tools",
          description: "Extract PDF text",
          disableModelInvocation: false,
          kind: "directory",
          filePath: topSkill,
          canonicalFilePath: await realpath(topSkill),
          canonicalBaseDir: dirname(await realpath(topSkill)),
          source: "user",
          confinedToRepoRoot: false,
        },
      ]);
    });
  });

  it("loads root-level flat *.md Skills only in native roots and never in .agents/skills or nested dirs", async () => {
    await withLayout(async (layout) => {
      const userFlat = join(layout.codingAgentHome, "skills", "quick-review.md");
      const userNestedFlat = join(layout.codingAgentHome, "skills", "nested", "ignored.md");
      const agentsFlat = join(layout.userHome, ".agents", "skills", "agents-flat.md");
      const agentsDir = join(layout.userHome, ".agents", "skills", "agents-dir", "SKILL.md");
      const repoFlat = join(layout.repoRoot, ".coding-agent", "skills", "repo-flat.md");
      const repoAgentsFlat = join(layout.repoRoot, ".agents", "skills", "repo-agents-flat.md");

      await writeText(userFlat, "---\ndescription: User flat skill\n---\nBody\n");
      await writeText(userNestedFlat, "---\ndescription: Nested flat skill\n---\nBody\n");
      await writeText(agentsFlat, "---\ndescription: Agents flat skill\n---\nBody\n");
      await writeText(agentsDir, "---\ndescription: Agents dir skill\n---\nBody\n");
      await writeText(repoFlat, "---\ndescription: Repo flat skill\n---\nBody\n");
      await writeText(repoAgentsFlat, "---\ndescription: Repo agents flat\n---\nBody\n");

      const result = await discoverSkills(baseOptions(layout));
      expect(result.diagnostics).toEqual([]);
      expect(
        result.skills.map((s) => ({
          name: s.name,
          kind: s.kind,
          source: s.source,
          base: s.canonicalBaseDir,
          confined: s.confinedToRepoRoot,
        })),
      ).toEqual([
        { name: "quick-review", kind: "flat", source: "user", base: undefined, confined: false },
        {
          name: "agents-dir",
          kind: "directory",
          source: "user",
          base: dirname(await realpath(agentsDir)),
          confined: false,
        },
        { name: "repo-flat", kind: "flat", source: "repo", base: undefined, confined: true },
      ]);
    });
  });

  it("skips dotfiles, dotdirs, and node_modules, while ignoring .gitignore", async () => {
    await withLayout(async (layout) => {
      const repoSkills = join(layout.repoRoot, ".coding-agent", "skills");
      await writeText(join(layout.repoRoot, ".gitignore"), "gitignored-skill/\n");
      await writeText(join(repoSkills, ".gitignore"), "*\n");
      await writeText(join(repoSkills, ".hidden.md"), "---\ndescription: Hidden flat\n---\nBody\n");
      await writeText(
        join(repoSkills, ".hidden-dir", "SKILL.md"),
        "---\ndescription: Hidden dir\n---\nBody\n",
      );
      await writeText(
        join(repoSkills, "node_modules", "pkg", "SKILL.md"),
        "---\ndescription: Node mod\n---\nBody\n",
      );
      await writeText(
        join(repoSkills, "gitignored-skill", "SKILL.md"),
        "---\ndescription: Ignored by git\n---\nBody\n",
      );

      const result = await discoverSkills(baseOptions(layout));
      expect(result.diagnostics).toEqual([]);
      expect(result.skills.map((s) => s.name)).toEqual(["gitignored-skill"]);
    });
  });
});

describe("discoverSkills: frontmatter & validation tiers (ADR 0015 §§1.2–1.3)", () => {
  it("parses BOM, CRLF, disable-model-invocation, and ignores allowed-tools/spec/unknown keys", async () => {
    await withLayout(async (layout) => {
      const skillFile = join(layout.codingAgentHome, "skills", "release-kit", "SKILL.md");
      await writeText(
        skillFile,
        "\uFEFF---\r\nname: release-kit\r\ndescription: Prepare a release\r\ndisable-model-invocation: true\r\nallowed-tools: Bash(git:*)\r\nlicense: MIT\r\ncompatibility: bun >= 1.2\r\nmetadata:\r\n  author: team\r\ncustom-unknown: 42\r\n---\r\n\r\nRun release checklist.\r\n",
      );

      const result = await discoverSkills(baseOptions(layout));
      expect(result.diagnostics).toEqual([]);
      expect(result.skills).toHaveLength(1);
      expect(result.skills[0]).toMatchObject({
        name: "release-kit",
        description: "Prepare a release",
        disableModelInvocation: true,
        kind: "directory",
      });
    });
  });

  it("silently skips root-level flat *.md files with missing frontmatter, invalid YAML, or missing description", async () => {
    await withLayout(async (layout) => {
      const root = join(layout.codingAgentHome, "skills");
      await writeText(join(root, "README.md"), "# My Skills\nNo frontmatter here.\n");
      await writeText(join(root, "broken-yaml.md"), "---\ndescription: a: b: c\n---\nBody\n");
      await writeText(join(root, "non-mapping.md"), "---\n- just a list\n---\nBody\n");
      await writeText(join(root, "no-desc.md"), "---\nname: no-desc\n---\nBody\n");
      await writeText(join(root, "empty-desc.md"), '---\ndescription: "   "\n---\nBody\n');
      await writeText(join(root, "valid.md"), "---\ndescription: Valid flat skill\n---\nBody\n");

      const result = await discoverSkills(baseOptions(layout));
      expect(result.diagnostics).toEqual([]);
      expect(result.skills.map((s) => s.name)).toEqual(["valid"]);
    });
  });

  it("skips SKILL.md with error diagnostics on invalid YAML, non-mapping frontmatter, missing description, or hard-invalid name", async () => {
    await withLayout(async (layout) => {
      const root = join(layout.codingAgentHome, "skills");
      const badYaml = join(root, "bad-yaml", "SKILL.md");
      const nonMapping = join(root, "non-map", "SKILL.md");
      const noDesc = join(root, "no-desc", "SKILL.md");
      const noFrontmatter = join(root, "no-fm", "SKILL.md");
      const badSpace = join(root, "bad-space", "SKILL.md");
      const badColon = join(root, "bad-colon", "SKILL.md");
      const badSlash = join(root, "bad-slash", "SKILL.md");
      const emptyName = join(root, "empty-name", "SKILL.md");

      await writeText(badYaml, "---\ndescription: a: b: c\n---\nBody\n");
      await writeText(nonMapping, "---\n- list\n---\nBody\n");
      await writeText(noDesc, "---\nname: no-desc\n---\nBody\n");
      await writeText(noFrontmatter, "No frontmatter at all\n");
      await writeText(badSpace, "---\nname: has space\ndescription: ok\n---\nBody\n");
      await writeText(badColon, "---\nname: has:colon\ndescription: ok\n---\nBody\n");
      await writeText(badSlash, "---\nname: has/slash\ndescription: ok\n---\nBody\n");
      await writeText(emptyName, '---\nname: "   "\ndescription: ok\n---\nBody\n');

      const result = await discoverSkills(baseOptions(layout));
      expect(result.skills).toEqual([]);
      expect(
        result.diagnostics.map((d) => ({
          code: d.code,
          severity: d.severity,
          path: d.path,
          fatal: d.fatal,
        })),
      ).toEqual([
        { code: "invalid_name", severity: "error", path: badColon, fatal: false },
        { code: "invalid_name", severity: "error", path: badSlash, fatal: false },
        { code: "invalid_name", severity: "error", path: badSpace, fatal: false },
        { code: "invalid_frontmatter", severity: "error", path: badYaml, fatal: false },
        { code: "invalid_name", severity: "error", path: emptyName, fatal: false },
        { code: "missing_description", severity: "error", path: noDesc, fatal: false },
        { code: "missing_description", severity: "error", path: noFrontmatter, fatal: false },
        { code: "invalid_frontmatter", severity: "error", path: nonMapping, fatal: false },
      ]);
    });
  });

  it("warns and still loads on soft name issues, long description, non-boolean disable-model-invocation, and empty body", async () => {
    await withLayout(async (layout) => {
      const root = join(layout.codingAgentHome, "skills");
      const longName = "a".repeat(65);
      const longDesc = "d".repeat(1025);

      const softSkill = join(root, "actual-dir", "SKILL.md");
      await writeText(
        softSkill,
        `---\nname: Bad_Name--1.\ndescription: ${longDesc}\ndisable-model-invocation: "yes"\n---\n`,
      );

      const tooLongNameSkill = join(root, longName, "SKILL.md");
      await writeText(tooLongNameSkill, `---\ndescription: Short description\n---\nBody text\n`);

      const flatMismatch = join(root, "file-name.md");
      await writeText(
        flatMismatch,
        "---\nname: other-name\ndescription: Flat with mismatched name\n---\nBody\n",
      );

      const result = await discoverSkills(baseOptions(layout));
      expect(
        result.skills.map((s) => ({
          name: s.name,
          disableModelInvocation: s.disableModelInvocation,
        })),
      ).toEqual([
        { name: longName, disableModelInvocation: false },
        { name: "Bad_Name--1.", disableModelInvocation: false },
        { name: "other-name", disableModelInvocation: false },
      ]);

      const codesFor = (p: string) =>
        result.diagnostics
          .filter((d) => d.path === p)
          .map((d) => ({ code: d.code, severity: d.severity, fatal: d.fatal }));

      expect(codesFor(softSkill)).toEqual([
        { code: "name_warning", severity: "warning", fatal: false },
        { code: "description_warning", severity: "warning", fatal: false },
        { code: "disable_model_invocation_warning", severity: "warning", fatal: false },
        { code: "empty_body", severity: "warning", fatal: false },
      ]);
      expect(codesFor(tooLongNameSkill)).toEqual([
        { code: "name_warning", severity: "warning", fatal: false },
      ]);
      expect(codesFor(flatMismatch)).toEqual([
        { code: "name_warning", severity: "warning", fatal: false },
      ]);
    });
  });
});

describe("discoverSkills: roots, precedence, ordering, collisions & name reservation (ADR 0015 §§2.1–2.2)", () => {
  it("applies cross-root precedence: CLI (flag order) > user coding-agent > user ~/.agents > repo .coding-agent > ancestor .agents (nearest-first)", async () => {
    await withLayout(async (layout) => {
      const cli1 = join(layout.elsewhere, "cli-1");
      const cli2 = join(layout.elsewhere, "cli-2.md");
      const deepCwd = join(layout.repoRoot, "apps", "web");
      await mkdir(deepCwd, { recursive: true });

      // All roots define `shared` so we can verify who wins and who collides.
      await writeText(
        join(cli1, "shared", "SKILL.md"),
        "---\ndescription: CLI 1 shared\n---\nBody\n",
      );
      await writeText(join(cli1, "only-cli1.md"), "---\ndescription: CLI 1 only\n---\nBody\n");
      await writeText(cli2, "---\nname: only-cli2\ndescription: CLI 2 single file\n---\nBody\n");
      await writeText(
        join(layout.codingAgentHome, "skills", "shared", "SKILL.md"),
        "---\ndescription: User home shared\n---\nBody\n",
      );
      await writeText(
        join(layout.codingAgentHome, "skills", "user-win", "SKILL.md"),
        "---\ndescription: User home wins\n---\nBody\n",
      );
      await writeText(
        join(layout.userHome, ".agents", "skills", "user-win", "SKILL.md"),
        "---\ndescription: User agents loses\n---\nBody\n",
      );
      await writeText(
        join(layout.userHome, ".agents", "skills", "user-agents-only", "SKILL.md"),
        "---\ndescription: User agents only\n---\nBody\n",
      );
      await writeText(
        join(layout.repoRoot, ".coding-agent", "skills", "repo-win", "SKILL.md"),
        "---\ndescription: Repo native wins\n---\nBody\n",
      );
      await writeText(
        join(deepCwd, ".agents", "skills", "repo-win", "SKILL.md"),
        "---\ndescription: Cwd agents loses to repo native\n---\nBody\n",
      );
      await writeText(
        join(deepCwd, ".agents", "skills", "ancestor-win", "SKILL.md"),
        "---\ndescription: Nearest cwd wins\n---\nBody\n",
      );
      await writeText(
        join(layout.repoRoot, "apps", ".agents", "skills", "ancestor-win", "SKILL.md"),
        "---\ndescription: Middle ancestor loses\n---\nBody\n",
      );
      await writeText(
        join(layout.repoRoot, ".agents", "skills", "ancestor-win", "SKILL.md"),
        "---\ndescription: Repo root agents loses\n---\nBody\n",
      );
      await writeText(
        join(layout.repoRoot, ".agents", "skills", "root-agents-only", "SKILL.md"),
        "---\ndescription: Repo root agents only\n---\nBody\n",
      );

      const result = await discoverSkills(
        baseOptions(layout, {
          cwd: deepCwd,
          cliPaths: [cli1, cli2],
        }),
      );

      expect(
        result.skills.map((s) => ({ name: s.name, desc: s.description, source: s.source })),
      ).toEqual([
        { name: "only-cli1", desc: "CLI 1 only", source: "cli" },
        { name: "shared", desc: "CLI 1 shared", source: "cli" },
        { name: "only-cli2", desc: "CLI 2 single file", source: "cli" },
        { name: "user-win", desc: "User home wins", source: "user" },
        { name: "user-agents-only", desc: "User agents only", source: "user" },
        { name: "repo-win", desc: "Repo native wins", source: "repo" },
        { name: "ancestor-win", desc: "Nearest cwd wins", source: "repo" },
        { name: "root-agents-only", desc: "Repo root agents only", source: "repo" },
      ]);

      const collisions = result.diagnostics.filter((d) => d.code === "collision");
      expect(
        collisions.map((d) => ({ path: d.path, winnerPath: d.winnerPath, fatal: d.fatal })),
      ).toEqual([
        {
          path: join(layout.codingAgentHome, "skills", "shared", "SKILL.md"),
          winnerPath: join(cli1, "shared", "SKILL.md"),
          fatal: false,
        },
        {
          path: join(layout.userHome, ".agents", "skills", "user-win", "SKILL.md"),
          winnerPath: join(layout.codingAgentHome, "skills", "user-win", "SKILL.md"),
          fatal: false,
        },
        {
          path: join(deepCwd, ".agents", "skills", "repo-win", "SKILL.md"),
          winnerPath: join(layout.repoRoot, ".coding-agent", "skills", "repo-win", "SKILL.md"),
          fatal: false,
        },
        {
          path: join(layout.repoRoot, "apps", ".agents", "skills", "ancestor-win", "SKILL.md"),
          winnerPath: join(deepCwd, ".agents", "skills", "ancestor-win", "SKILL.md"),
          fatal: false,
        },
        {
          path: join(layout.repoRoot, ".agents", "skills", "ancestor-win", "SKILL.md"),
          winnerPath: join(deepCwd, ".agents", "skills", "ancestor-win", "SKILL.md"),
          fatal: false,
        },
      ]);
    });
  });

  it("loads a CLI --skill directory with a direct SKILL.md without recursing, and supports --no-skills", async () => {
    await withLayout(async (layout) => {
      const cliDir = join(layout.elsewhere, "direct-skill");
      await writeText(
        join(cliDir, "SKILL.md"),
        "---\ndescription: Direct CLI dir skill\n---\nBody\n",
      );
      await writeText(
        join(cliDir, "nested", "SKILL.md"),
        "---\ndescription: Must not scan\n---\nBody\n",
      );
      await writeText(
        join(layout.codingAgentHome, "skills", "user-skill", "SKILL.md"),
        "---\ndescription: User skill\n---\nBody\n",
      );

      const result = await discoverSkills(
        baseOptions(layout, {
          cliPaths: [cliDir],
          disableAutoDiscovery: true,
        }),
      );
      expect(result.diagnostics).toEqual([]);
      expect(result.skills.map((s) => ({ name: s.name, source: s.source, kind: s.kind }))).toEqual([
        { name: "direct-skill", source: "cli", kind: "directory" },
      ]);
    });
  });

  it("excludes ~/.agents/skills from repo ancestor walk when repoRoot === userHome", async () => {
    await withLayout(async (layout) => {
      const homeAgentsSkill = join(layout.userHome, ".agents", "skills", "home-skill", "SKILL.md");
      await writeText(homeAgentsSkill, "---\ndescription: Home agents skill\n---\nBody\n");
      const subCwd = join(layout.userHome, "sub");
      await mkdir(subCwd, { recursive: true });
      const subSkill = join(subCwd, ".agents", "skills", "sub-skill", "SKILL.md");
      await writeText(subSkill, "---\ndescription: Sub repo skill\n---\nBody\n");

      const result = await discoverSkills(
        baseOptions(layout, {
          repoRoot: layout.userHome,
          cwd: subCwd,
        }),
      );
      expect(result.diagnostics).toEqual([]);
      expect(
        result.skills.map((s) => ({
          name: s.name,
          source: s.source,
          confined: s.confinedToRepoRoot,
        })),
      ).toEqual([
        { name: "home-skill", source: "user", confined: false },
        { name: "sub-skill", source: "repo", confined: true },
      ]);
    });
  });

  it("orders directory <name>/SKILL.md before flat <name>.md lexicographically within a directory", async () => {
    await withLayout(async (layout) => {
      const root = join(layout.codingAgentHome, "skills");
      const dirSkill = join(root, "alpha", "SKILL.md");
      const flatSkill = join(root, "alpha.md");
      await writeText(dirSkill, "---\ndescription: Directory alpha\n---\nBody\n");
      await writeText(flatSkill, "---\ndescription: Flat alpha\n---\nBody\n");

      const result = await discoverSkills(baseOptions(layout));
      expect(result.skills.map((s) => ({ name: s.name, kind: s.kind }))).toEqual([
        { name: "alpha", kind: "directory" },
      ]);
      expect(result.diagnostics).toMatchObject([
        { code: "collision", path: flatSkill, winnerPath: dirSkill, fatal: false },
      ]);
    });
  });

  it("reserves names on higher-precedence SKILL.md failure, but never for silently skipped flat *.md", async () => {
    await withLayout(async (layout) => {
      const userRoot = join(layout.codingAgentHome, "skills");
      const repoRootSkills = join(layout.repoRoot, ".coding-agent", "skills");

      // Higher-precedence SKILL.md with invalid YAML reserves parent directory name `broken-yaml`
      const brokenYaml = join(userRoot, "broken-yaml", "SKILL.md");
      await writeText(brokenYaml, "---\ndescription: a: b: c\n---\nBody\n");
      await writeText(
        join(repoRootSkills, "broken-yaml", "SKILL.md"),
        "---\ndescription: Repo hijack\n---\nBody\n",
      );

      // Higher-precedence SKILL.md with missing description reserves frontmatter name `custom-reserved`
      const missingDesc = join(userRoot, "dir-name", "SKILL.md");
      await writeText(missingDesc, "---\nname: custom-reserved\n---\nBody\n");
      await writeText(
        join(repoRootSkills, "custom-reserved", "SKILL.md"),
        "---\ndescription: Repo hijack\n---\nBody\n",
      );

      // Higher-precedence silently skipped flat *.md (e.g. README.md) must NOT reserve its name
      await writeText(join(userRoot, "readme.md"), "# Just a readme\n");
      await writeText(
        join(repoRootSkills, "readme", "SKILL.md"),
        "---\ndescription: Repo readme skill\n---\nBody\n",
      );

      const result = await discoverSkills(baseOptions(layout));
      expect(result.skills.map((s) => ({ name: s.name, source: s.source }))).toEqual([
        { name: "readme", source: "repo" },
      ]);

      const collisions = result.diagnostics.filter((d) => d.code === "collision");
      expect(collisions.map((d) => ({ path: d.path, winnerPath: d.winnerPath }))).toEqual([
        { path: join(repoRootSkills, "broken-yaml", "SKILL.md"), winnerPath: brokenYaml },
        { path: join(repoRootSkills, "custom-reserved", "SKILL.md"), winnerPath: missingDesc },
      ]);
    });
  });
});

describe("discoverSkills: symlinks, dedup, cycles & containment (ADR 0015 §2.3)", () => {
  it.skipIf(noSymlinks)(
    "follows symlinks in user and CLI roots, pins canonical paths, and silently deduplicates identical canonical files",
    async () => {
      await withLayout(async (layout) => {
        const externalDir = join(layout.elsewhere, "external-skill");
        const externalFile = join(externalDir, "SKILL.md");
        await writeText(externalFile, "---\ndescription: External symlinked skill\n---\nBody\n");

        const userSkills = join(layout.codingAgentHome, "skills");
        await mkdir(userSkills, { recursive: true });
        await symlink(
          externalDir,
          join(userSkills, "linked-skill"),
          onWindows ? "junction" : "dir",
        );

        // Pass the same target via CLI and via user symlink: must silently dedup with no collision.
        const result = await discoverSkills(
          baseOptions(layout, {
            cliPaths: [externalDir],
          }),
        );
        expect(result.diagnostics).toEqual([]);
        expect(result.skills).toHaveLength(1);
        expect(result.skills[0]).toMatchObject({
          name: "external-skill",
          source: "cli",
          canonicalFilePath: await realpath(externalFile),
          canonicalBaseDir: await realpath(externalDir),
          confinedToRepoRoot: false,
        });
      });
    },
  );

  it.skipIf(noSymlinks)(
    "protects against symlink directory cycles and diamond DAGs without duplicating Skills",
    async () => {
      await withLayout(async (layout) => {
        const root = join(layout.codingAgentHome, "skills");
        const groupA = join(root, "group-a");
        const realSkillDir = join(layout.elsewhere, "shared-leaf");
        await writeText(
          join(realSkillDir, "SKILL.md"),
          "---\ndescription: Shared leaf\n---\nBody\n",
        );
        await mkdir(groupA, { recursive: true });

        // Cycle: group-a/loop -> root
        await symlink(root, join(groupA, "loop"), onWindows ? "junction" : "dir");
        // Diamond DAG: two paths to shared-leaf
        await symlink(realSkillDir, join(groupA, "leaf-1"), onWindows ? "junction" : "dir");
        await symlink(realSkillDir, join(root, "leaf-2"), onWindows ? "junction" : "dir");

        const result = await discoverSkills(baseOptions(layout));
        expect(result.diagnostics).toEqual([]);
        expect(result.skills).toHaveLength(1);
        expect(result.skills[0]?.description).toBe("Shared leaf");
      });
    },
  );

  it.skipIf(noSymlinks)(
    "emits read_error on broken symlinks and reserves fallback names for SKILL.md and flat *.md",
    async () => {
      await withLayout(async (layout) => {
        const userRoot = join(layout.codingAgentHome, "skills");
        const repoRootSkills = join(layout.repoRoot, ".coding-agent", "skills");
        await mkdir(join(userRoot, "broken-dir-skill"), { recursive: true });

        const brokenSkillMd = join(userRoot, "broken-dir-skill", "SKILL.md");
        const brokenFlat = join(userRoot, "broken-flat.md");
        const brokenSubdir = join(userRoot, "broken-subdir");
        await symlink(join(layout.elsewhere, "missing-1.md"), brokenSkillMd);
        await symlink(join(layout.elsewhere, "missing-2.md"), brokenFlat);
        await symlink(join(layout.elsewhere, "missing-dir"), brokenSubdir);

        // Lower-precedence repo skills with the same fallback names must collide, not hijack.
        await writeText(
          join(repoRootSkills, "broken-dir-skill", "SKILL.md"),
          "---\ndescription: Hijack 1\n---\nBody\n",
        );
        await writeText(
          join(repoRootSkills, "broken-flat", "SKILL.md"),
          "---\ndescription: Hijack 2\n---\nBody\n",
        );

        const result = await discoverSkills(baseOptions(layout));
        expect(result.skills).toEqual([]);
        expect(
          result.diagnostics
            .filter((d) => d.code === "read_error")
            .map((d) => ({ path: d.path, fatal: d.fatal })),
        ).toEqual([
          { path: brokenSkillMd, fatal: false },
          { path: brokenFlat, fatal: false },
          { path: brokenSubdir, fatal: false },
        ]);
        expect(
          result.diagnostics
            .filter((d) => d.code === "collision")
            .map((d) => ({ path: d.path, winnerPath: d.winnerPath })),
        ).toEqual([
          { path: join(repoRootSkills, "broken-dir-skill", "SKILL.md"), winnerPath: brokenSkillMd },
          { path: join(repoRootSkills, "broken-flat", "SKILL.md"), winnerPath: brokenFlat },
        ]);
      });
    },
  );

  it.skipIf(noSymlinks)(
    "enforces path_escape containment for repo-local roots while allowing symlinks inside repoRoot",
    async () => {
      await withLayout(async (layout) => {
        const outsideDir = join(layout.elsewhere, "outside-skill");
        const outsideFile = join(outsideDir, "SKILL.md");
        const outsideFlat = join(layout.elsewhere, "outside-flat.md");
        await writeText(outsideFile, "---\ndescription: Outside dir skill\n---\nBody\n");
        await writeText(outsideFlat, "---\ndescription: Outside flat skill\n---\nBody\n");

        const insideTarget = join(layout.repoRoot, "shared-internal-skill");
        await writeText(
          join(insideTarget, "SKILL.md"),
          "---\ndescription: Inside target\n---\nBody\n",
        );

        const repoSkills = join(layout.repoRoot, ".coding-agent", "skills");
        await mkdir(repoSkills, { recursive: true });
        await symlink(outsideDir, join(repoSkills, "escaped-dir"), onWindows ? "junction" : "dir");
        await symlink(outsideFlat, join(repoSkills, "escaped-flat.md"));
        await symlink(
          insideTarget,
          join(repoSkills, "inside-link"),
          onWindows ? "junction" : "dir",
        );

        // Even when outsideFile is also loaded via CLI, the repo-local escape must still be reported.
        const result = await discoverSkills(
          baseOptions(layout, {
            cliPaths: [outsideDir],
          }),
        );

        expect(
          result.skills.map((s) => ({
            name: s.name,
            source: s.source,
            confined: s.confinedToRepoRoot,
          })),
        ).toEqual([
          { name: "outside-skill", source: "cli", confined: false },
          { name: "inside-link", source: "repo", confined: true },
        ]);
        expect(
          result.diagnostics
            .filter((d) => d.code === "path_escape")
            .map((d) => ({ path: d.path, source: d.source, fatal: d.fatal })),
        ).toEqual([
          { path: join(repoSkills, "escaped-dir"), source: "repo", fatal: false },
          { path: join(repoSkills, "escaped-flat.md"), source: "repo", fatal: false },
        ]);
      });
    },
  );

  it.skipIf(permissionsIgnored)(
    "emits read_error and reserves fallback name for unreadable SKILL.md and flat *.md",
    async () => {
      await withLayout(async (layout) => {
        const userRoot = join(layout.codingAgentHome, "skills");
        const repoRootSkills = join(layout.repoRoot, ".coding-agent", "skills");
        const unreadableDirSkill = join(userRoot, "secret-dir", "SKILL.md");
        const unreadableFlat = join(userRoot, "secret-flat.md");
        await writeText(unreadableDirSkill, "---\ndescription: Secret\n---\nBody\n");
        await writeText(unreadableFlat, "---\ndescription: Secret flat\n---\nBody\n");
        await writeText(
          join(repoRootSkills, "secret-dir", "SKILL.md"),
          "---\ndescription: Repo\n---\nBody\n",
        );
        await writeText(
          join(repoRootSkills, "secret-flat", "SKILL.md"),
          "---\ndescription: Repo\n---\nBody\n",
        );

        await chmod(unreadableDirSkill, 0o000);
        await chmod(unreadableFlat, 0o000);
        try {
          const result = await discoverSkills(baseOptions(layout));
          expect(result.skills).toEqual([]);
          expect(
            result.diagnostics.filter((d) => d.code === "read_error").map((d) => d.path),
          ).toEqual([unreadableDirSkill, unreadableFlat]);
          expect(result.diagnostics.filter((d) => d.code === "collision")).toHaveLength(2);
        } finally {
          await chmod(unreadableDirSkill, 0o600);
          await chmod(unreadableFlat, 0o600);
        }
      });
    },
  );
});

describe("discoverSkills: startup fatal errors vs non-fatal reload/auto-discovery & Windows paths (ADR 0015 §1.4, §2.3)", () => {
  it("marks explicit CLI --skill hard errors fatal at startup, soft warnings/collisions non-fatal, and all errors non-fatal on reload", async () => {
    await withLayout(async (layout) => {
      const missingPath = join(layout.elsewhere, "does-not-exist.md");
      const notMdPath = join(layout.elsewhere, "notes.txt");
      const badYamlFile = join(layout.elsewhere, "bad-yaml.md");
      const missingDescFile = join(layout.elsewhere, "no-desc.md");
      const badNameFile = join(layout.elsewhere, "bad-name.md");
      const warnFile = join(layout.elsewhere, "warn-file.md");
      const dupFile = join(layout.elsewhere, "dup-file.md");

      await writeText(notMdPath, "not markdown");
      await writeText(badYamlFile, "---\ndescription: a: b: c\n---\nBody\n");
      await writeText(missingDescFile, "# No frontmatter\n");
      await writeText(badNameFile, "---\nname: bad:name\ndescription: ok\n---\nBody\n");
      await writeText(warnFile, "---\nname: Warn_Name\ndescription: Valid with warning\n---\n");
      await writeText(
        dupFile,
        "---\nname: Warn_Name\ndescription: Collides with warnFile\n---\nBody\n",
      );

      const cliPaths = [
        missingPath,
        notMdPath,
        badYamlFile,
        missingDescFile,
        badNameFile,
        warnFile,
        dupFile,
      ];

      const startup = await discoverSkills(
        baseOptions(layout, {
          mode: "startup",
          cliPaths,
          disableAutoDiscovery: true,
        }),
      );
      expect(startup.skills.map((s) => s.name)).toEqual(["Warn_Name"]);
      expect(
        startup.diagnostics.map((d) => ({ code: d.code, severity: d.severity, fatal: d.fatal })),
      ).toEqual([
        { code: "not_found", severity: "error", fatal: true },
        { code: "not_markdown", severity: "error", fatal: true },
        { code: "invalid_frontmatter", severity: "error", fatal: true },
        { code: "missing_description", severity: "error", fatal: true },
        { code: "invalid_name", severity: "error", fatal: true },
        { code: "name_warning", severity: "warning", fatal: false },
        { code: "empty_body", severity: "warning", fatal: false },
        { code: "collision", severity: "warning", fatal: false },
      ]);

      const reload = await discoverSkills(
        baseOptions(layout, {
          mode: "reload",
          cliPaths,
          disableAutoDiscovery: true,
        }),
      );
      expect(reload.diagnostics.every((d) => d.fatal === false)).toBe(true);
    });
  });

  it("normalizes Git Bash drive paths on Windows and leaves them literal on POSIX", async () => {
    await withLayout(async (layout) => {
      const winResult = await discoverSkills(
        baseOptions(layout, {
          cwd: "C:\\work\\project",
          cliPaths: ["/c/skills/missing.md", "rel/skill.md"],
          disableAutoDiscovery: true,
          platform: "win32",
        }),
      );
      expect(winResult.diagnostics.map((d) => d.path)).toEqual([
        "C:\\skills\\missing.md",
        "C:\\work\\project\\rel\\skill.md",
      ]);

      const posixResult = await discoverSkills(
        baseOptions(layout, {
          cwd: "/work/project",
          cliPaths: ["/c/skills/missing.md"],
          disableAutoDiscovery: true,
          platform: "linux",
        }),
      );
      expect(posixResult.diagnostics.map((d) => d.path)).toEqual(["/c/skills/missing.md"]);
    });
  });
});

describe("mergeExtensionSkills (ADR 0015 §§5.2–5.3)", () => {
  it("merges extension skills at lowest precedence with extensionId, silent dedup, and non-fatal diagnostics without mutating base", async () => {
    await withLayout(async (layout) => {
      const repoSkill = join(layout.repoRoot, ".coding-agent", "skills", "shared", "SKILL.md");
      await writeText(repoSkill, "---\ndescription: Repo shared wins\n---\nBody\n");

      const extADir = join(layout.elsewhere, "ext-a-skills");
      const extACollide = join(extADir, "shared", "SKILL.md");
      const extAUnique = join(extADir, "ext-only", "SKILL.md");
      const extAFlat = join(extADir, "ext-flat.md");
      await writeText(extACollide, "---\ndescription: Ext A loses to repo\n---\nBody\n");
      await writeText(extAUnique, "---\ndescription: Ext A unique\n---\nBody\n");
      await writeText(extAFlat, "---\ndescription: Ext A flat\n---\nBody\n");

      const extBSingle = join(layout.elsewhere, "ext-b-skill.md");
      const extBMissing = join(layout.elsewhere, "ext-b-missing.md");
      const extBNotMd = join(layout.elsewhere, "ext-b.txt");
      await writeText(extBSingle, "---\nname: ext-b-skill\ndescription: Ext B single\n---\nBody\n");
      await writeText(extBNotMd, "not markdown");

      const base = await discoverSkills(baseOptions(layout, { mode: "startup" }));
      const merged = await mergeExtensionSkills(base, [
        {
          extensionId: "user:ext-a",
          paths: [extADir, repoSkill],
          confinedToRepoRoot: false,
        },
        {
          extensionId: "user:ext-b",
          paths: [extBSingle, extBMissing, extBNotMd],
          confinedToRepoRoot: false,
        },
      ]);

      // Base must remain untouched.
      expect(base.skills).toHaveLength(1);
      expect(base.diagnostics).toEqual([]);

      expect(
        merged.skills.map((s) => ({
          name: s.name,
          source: s.source,
          extensionId: s.extensionId,
          kind: s.kind,
          confined: s.confinedToRepoRoot,
        })),
      ).toEqual([
        {
          name: "shared",
          source: "repo",
          extensionId: undefined,
          kind: "directory",
          confined: true,
        },
        {
          name: "ext-flat",
          source: "extension",
          extensionId: "user:ext-a",
          kind: "flat",
          confined: false,
        },
        {
          name: "ext-only",
          source: "extension",
          extensionId: "user:ext-a",
          kind: "directory",
          confined: false,
        },
        {
          name: "ext-b-skill",
          source: "extension",
          extensionId: "user:ext-b",
          kind: "flat",
          confined: false,
        },
      ]);

      // repoSkill passed in ext-a is silently deduplicated; extACollide collides; ext-b errors are non-fatal.
      expect(
        merged.diagnostics.map((d) => ({
          code: d.code,
          source: d.source,
          extensionId: d.extensionId,
          path: d.path,
          winnerPath: d.winnerPath,
          fatal: d.fatal,
        })),
      ).toEqual([
        {
          code: "collision",
          source: "extension",
          extensionId: "user:ext-a",
          path: extACollide,
          winnerPath: repoSkill,
          fatal: false,
        },
        {
          code: "not_found",
          source: "extension",
          extensionId: "user:ext-b",
          path: extBMissing,
          winnerPath: undefined,
          fatal: false,
        },
        {
          code: "not_markdown",
          source: "extension",
          extensionId: "user:ext-b",
          path: extBNotMd,
          winnerPath: undefined,
          fatal: false,
        },
      ]);
    });
  });

  it("enforces path_escape containment for repo-local extension contributions while allowing unrestricted extensions outside repoRoot", async () => {
    await withLayout(async (layout) => {
      const outsideSkill = join(layout.elsewhere, "outside-ext-skill", "SKILL.md");
      const outsideFlat = join(layout.elsewhere, "outside-ext.md");
      const insideSkill = join(layout.repoRoot, "ext-skills", "inside-ext-skill", "SKILL.md");
      await writeText(outsideSkill, "---\ndescription: Outside\n---\nBody\n");
      await writeText(outsideFlat, "---\ndescription: Outside flat\n---\nBody\n");
      await writeText(insideSkill, "---\ndescription: Inside\n---\nBody\n");

      const base = await discoverSkills(baseOptions(layout, { disableAutoDiscovery: true }));
      const merged = await mergeExtensionSkills(base, [
        {
          extensionId: "repo:local-ext",
          paths: [dirname(outsideSkill), outsideFlat, dirname(insideSkill)],
          confinedToRepoRoot: true,
        },
        {
          extensionId: "user:global-ext",
          paths: [dirname(outsideSkill)],
          confinedToRepoRoot: false,
        },
      ]);

      expect(
        merged.skills.map((s) => ({
          name: s.name,
          extensionId: s.extensionId,
          confined: s.confinedToRepoRoot,
        })),
      ).toEqual([
        { name: "inside-ext-skill", extensionId: "repo:local-ext", confined: true },
        { name: "outside-ext-skill", extensionId: "user:global-ext", confined: false },
      ]);

      expect(
        merged.diagnostics.map((d) => ({
          code: d.code,
          extensionId: d.extensionId,
          path: d.path,
          fatal: d.fatal,
        })),
      ).toEqual([
        {
          code: "path_escape",
          extensionId: "repo:local-ext",
          path: dirname(outsideSkill),
          fatal: false,
        },
        { code: "path_escape", extensionId: "repo:local-ext", path: outsideFlat, fatal: false },
      ]);
    });
  });

  it("treats an explicit SKILL.md path as a directory Skill and rejects outside non-.md paths as path_escape for repo-local extensions", async () => {
    await withLayout(async (layout) => {
      const explicitSkillMd = join(layout.elsewhere, "bundle-skill", "SKILL.md");
      const outsideNonMd = join(layout.elsewhere, "secret.txt");
      await writeText(explicitSkillMd, "---\ndescription: Explicit SKILL.md\n---\nBody\n");
      await writeText(outsideNonMd, "secret");

      const base = await discoverSkills(
        baseOptions(layout, {
          cliPaths: [explicitSkillMd],
          disableAutoDiscovery: true,
        }),
      );
      expect(base.diagnostics).toEqual([]);
      expect(base.skills).toHaveLength(1);
      expect(base.skills[0]).toMatchObject({
        name: "bundle-skill",
        kind: "directory",
        canonicalBaseDir: dirname(await realpath(explicitSkillMd)),
      });

      const merged = await mergeExtensionSkills(base, [
        {
          extensionId: "repo:local-ext",
          paths: [outsideNonMd],
          confinedToRepoRoot: true,
        },
      ]);
      expect(merged.diagnostics).toMatchObject([
        { code: "path_escape", extensionId: "repo:local-ext", path: outsideNonMd, fatal: false },
      ]);
    });
  });

  it("rejects empty or whitespace-only explicit paths instead of scanning cwd", async () => {
    await withLayout(async (layout) => {
      // Place a valid skill directly in cwd so scanning cwd would load it.
      await writeText(
        join(layout.repoRoot, "cwd-skill", "SKILL.md"),
        "---\ndescription: In cwd\n---\nBody\n",
      );

      const cliStartup = await discoverSkills(
        baseOptions(layout, {
          mode: "startup",
          cliPaths: ["", "   "],
          disableAutoDiscovery: true,
        }),
      );
      expect(cliStartup.skills).toEqual([]);
      expect(cliStartup.diagnostics).toMatchObject([
        { code: "not_found", source: "cli", path: "", fatal: true },
        { code: "not_found", source: "cli", path: "   ", fatal: true },
      ]);

      const base = await discoverSkills(baseOptions(layout, { disableAutoDiscovery: true }));
      const extMerged = await mergeExtensionSkills(base, [
        {
          extensionId: "user:blank-ext",
          paths: ["", " \t "],
          confinedToRepoRoot: false,
        },
      ]);
      expect(extMerged.skills).toEqual([]);
      expect(extMerged.diagnostics).toMatchObject([
        {
          code: "not_found",
          source: "extension",
          extensionId: "user:blank-ext",
          path: "",
          fatal: false,
        },
        {
          code: "not_found",
          source: "extension",
          extensionId: "user:blank-ext",
          path: " \t ",
          fatal: false,
        },
      ]);
    });
  });

  it.skipIf(noSymlinks)(
    "canonicalizes symlinked cwd, repoRoot, and userHome when walking ancestor .agents/skills",
    async () => {
      await withLayout(async (layout) => {
        const deepCwd = join(layout.repoRoot, "apps", "web");
        await mkdir(deepCwd, { recursive: true });
        await writeText(
          join(deepCwd, ".agents", "skills", "web-skill", "SKILL.md"),
          "---\ndescription: Web ancestor skill\n---\nBody\n",
        );

        const repoAlias = join(layout.elsewhere, "repo-alias");
        await symlink(layout.repoRoot, repoAlias, onWindows ? "junction" : "dir");
        const aliasedCwd = join(repoAlias, "apps", "web");

        const result = await discoverSkills(
          baseOptions(layout, {
            repoRoot: layout.repoRoot,
            cwd: aliasedCwd,
          }),
        );
        expect(result.diagnostics).toEqual([]);
        expect(result.skills.map((s) => ({ name: s.name, source: s.source }))).toEqual([
          { name: "web-skill", source: "repo" },
        ]);

        // Also verify repoRoot symlinked to userHome excludes ~/.agents/skills from repo walk.
        const homeAlias = join(layout.elsewhere, "home-alias");
        await symlink(layout.userHome, homeAlias, onWindows ? "junction" : "dir");
        await writeText(
          join(layout.userHome, ".agents", "skills", "home-only", "SKILL.md"),
          "---\ndescription: Home agents skill\n---\nBody\n",
        );
        const homeResult = await discoverSkills(
          baseOptions(layout, {
            repoRoot: homeAlias,
            cwd: homeAlias,
          }),
        );
        expect(homeResult.diagnostics).toEqual([]);
        expect(homeResult.skills.map((s) => ({ name: s.name, source: s.source }))).toEqual([
          { name: "home-only", source: "user" },
        ]);
      });
    },
  );

  it.skipIf(noSymlinks)(
    "emits read_error for an explicit broken symlink and deduplicates hard-error diagnostics across duplicate canonical paths",
    async () => {
      await withLayout(async (layout) => {
        const brokenLink = join(layout.elsewhere, "dangling.md");
        await symlink(join(layout.elsewhere, "missing-target.md"), brokenLink);

        const cliBroken = await discoverSkills(
          baseOptions(layout, {
            mode: "startup",
            cliPaths: [brokenLink],
            disableAutoDiscovery: true,
          }),
        );
        expect(cliBroken.diagnostics).toMatchObject([
          { code: "read_error", source: "cli", path: brokenLink, fatal: true },
        ]);

        // Two paths to the same broken canonical SKILL.md should emit only one invalid_frontmatter diagnostic.
        const badSkillDir = join(layout.codingAgentHome, "skills", "bad-dup");
        const badSkillFile = join(badSkillDir, "SKILL.md");
        await writeText(badSkillFile, "---\ndescription: a: b: c\n---\nBody\n");
        const badSkillAlias = join(layout.elsewhere, "bad-dup-alias");
        await symlink(badSkillDir, badSkillAlias, onWindows ? "junction" : "dir");

        const dedupBroken = await discoverSkills(
          baseOptions(layout, {
            mode: "reload",
            cliPaths: [badSkillAlias],
          }),
        );
        expect(
          dedupBroken.diagnostics.filter((d) => d.code === "invalid_frontmatter"),
        ).toHaveLength(1);

        // Silently skipped flat *.md must NOT enter seenFiles, so an explicit extension path to it still errors.
        const readmeFile = join(layout.codingAgentHome, "skills", "README.md");
        await writeText(readmeFile, "# Not a skill\n");
        const baseWithReadme = await discoverSkills(baseOptions(layout));
        expect(baseWithReadme.diagnostics.filter((d) => d.path === readmeFile)).toEqual([]);

        const mergedWithReadme = await mergeExtensionSkills(baseWithReadme, [
          {
            extensionId: "user:readme-ext",
            paths: [readmeFile],
            confinedToRepoRoot: false,
          },
        ]);
        expect(mergedWithReadme.diagnostics.filter((d) => d.path === readmeFile)).toMatchObject([
          {
            code: "missing_description",
            source: "extension",
            extensionId: "user:readme-ext",
            fatal: false,
          },
        ]);
      });
    },
  );
});

describe("discoverSkills: Package Skills (ADR 0030 §§4.1–4.2)", () => {
  async function packageSkill(
    layout: Layout,
    scope: "global" | "repository" | "temporary",
    packageDir: string,
    name: string,
    body = name,
  ): Promise<PackageResource> {
    const root = join(scope === "repository" ? layout.repoRoot : layout.elsewhere, packageDir);
    const path = join(root, "skills", name, "SKILL.md");
    await writeText(path, `---\ndescription: ${body}\n---\n${body}\n`);
    return {
      path,
      canonicalPackageRoot: await realpath(root),
      origin: { scope, id: `local:${packageDir}` },
    };
  }

  it("loads Package Skills with the package source and origin", async () => {
    await withLayout(async (layout) => {
      const skill = await packageSkill(layout, "global", "pkg", "deploy");

      const result = await discoverSkills(baseOptions(layout, { packageSkills: [skill] }));

      expect(result.diagnostics).toEqual([]);
      expect(result.skills).toMatchObject([
        {
          name: "deploy",
          source: "package",
          packageOrigin: { scope: "global", id: "local:pkg" },
          confinedToRepoRoot: false,
        },
      ]);
    });
  });

  it("orders cli, temporary, user, repo, repository packages, then global packages", async () => {
    await withLayout(async (layout) => {
      const cli = join(layout.elsewhere, "cli", "a", "SKILL.md");
      await writeText(cli, "---\ndescription: cli\n---\nx\n");
      const user = join(layout.codingAgentHome, "skills", "b", "SKILL.md");
      await writeText(user, "---\ndescription: user\n---\nx\n");
      const repo = join(layout.repoRoot, ".coding-agent", "skills", "c", "SKILL.md");
      await writeText(repo, "---\ndescription: repo\n---\nx\n");
      const packageSkills = [
        await packageSkill(layout, "global", "g", "a", "global"),
        await packageSkill(layout, "global", "g", "b", "global"),
        await packageSkill(layout, "global", "g", "e", "global"),
        await packageSkill(layout, "temporary", "t", "a", "temporary"),
        await packageSkill(layout, "temporary", "t", "c", "temporary"),
        await packageSkill(layout, "repository", "r", "b", "repository"),
        await packageSkill(layout, "repository", "r", "d", "repository"),
        await packageSkill(layout, "global", "g", "d", "global"),
      ];

      const result = await discoverSkills(
        baseOptions(layout, { cliPaths: [join(layout.elsewhere, "cli")], packageSkills }),
      );

      expect(
        Object.fromEntries(result.skills.map((skill) => [skill.name, skill.description])),
      ).toEqual({ a: "cli", b: "user", c: "temporary", d: "repository", e: "global" });
    });
  });

  it("drops global and repository Package Skills with --no-skills, keeping temporary ones", async () => {
    await withLayout(async (layout) => {
      const packageSkills = [
        await packageSkill(layout, "global", "g", "a"),
        await packageSkill(layout, "repository", "r", "b"),
        await packageSkill(layout, "temporary", "t", "c"),
      ];

      const result = await discoverSkills(
        baseOptions(layout, { disableAutoDiscovery: true, packageSkills }),
      );

      expect(result.skills.map((skill) => skill.name)).toEqual(["c"]);
    });
  });

  it.skipIf(noSymlinks)("rejects a Package Skill that resolves outside its package", async () => {
    await withLayout(async (layout) => {
      const outside = join(layout.elsewhere, "outside.md");
      await writeText(outside, "---\ndescription: outside\n---\nx\n");
      const skill = await packageSkill(layout, "global", "pkg", "deploy");
      await rm(skill.path);
      await symlink(outside, skill.path);

      const result = await discoverSkills(baseOptions(layout, { packageSkills: [skill] }));

      expect(result.skills).toEqual([]);
      expect(result.diagnostics).toMatchObject([{ code: "path_escape", source: "package" }]);
    });
  });
});
