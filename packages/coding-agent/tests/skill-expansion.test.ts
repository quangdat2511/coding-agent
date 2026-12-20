import { describe, expect, it } from "bun:test";
import { mkdir, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  expandSkillInvocation,
  MAX_SKILL_EXPANSION_BYTES,
  type SkillExpansionFileSystem,
} from "../src/skill-expansion.ts";
import type { Skill } from "../src/skills.ts";
import { symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const noSymlinks = await symlinksDisallowed();

async function makeDirectorySkill(
  root: string,
  name: string,
  content: string,
  overrides: Partial<Skill> = {},
): Promise<Skill> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, "SKILL.md");
  await writeFile(filePath, content, "utf8");
  const canonicalFilePath = await realpath(filePath);
  const canonicalBaseDir = await realpath(dir);
  return {
    name,
    description: `Skill ${name}`,
    disableModelInvocation: false,
    kind: "directory",
    filePath,
    canonicalFilePath,
    canonicalBaseDir,
    source: "user",
    confinedToRepoRoot: false,
    ...overrides,
  };
}

async function makeFlatSkill(
  root: string,
  name: string,
  content: string,
  overrides: Partial<Skill> = {},
): Promise<Skill> {
  const filePath = join(root, `${name}.md`);
  await writeFile(filePath, content, "utf8");
  const canonicalFilePath = await realpath(filePath);
  return {
    name,
    description: `Flat ${name}`,
    disableModelInvocation: false,
    kind: "flat",
    filePath,
    canonicalFilePath,
    source: "user",
    confinedToRepoRoot: false,
    ...overrides,
  };
}

describe("expandSkillInvocation", () => {
  it("expands a directory Skill with Base directory and read_skill guidance, omitting location and recursive listings", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeDirectorySkill(
        dir,
        "pdf-tools",
        "---\nname: pdf-tools\ndescription: Extract PDFs\n---\n\nFollow these PDF steps.\n",
      );
      await mkdir(join(dir, "pdf-tools", "references"), { recursive: true });
      await writeFile(join(dir, "pdf-tools", "references", "guide.md"), "ignored", "utf8");

      const result = await expandSkillInvocation(skill, "");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.text).toStartWith('<skill name="pdf-tools">\n');
      expect(result.text).toEndWith("\n</skill>");
      expect(result.text).not.toContain("location=");
      expect(result.text).toContain(`Base directory: ${skill.canonicalBaseDir}`);
      expect(result.text).toContain("read_skill");
      expect(result.text).toContain("Follow these PDF steps.");
      expect(result.text).not.toContain("references/guide.md");
    });
  });

  it("expands a flat *.md Skill without Base directory or read_skill guidance", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(
        dir,
        "quick-fix",
        "---\ndescription: Quick fix\n---\nCheck the logs first.\n",
      );
      const result = await expandSkillInvocation(skill, "");
      expect(result).toEqual({
        ok: true,
        text: '<skill name="quick-fix">\nCheck the logs first.\n</skill>',
      });
    });
  });

  it("re-reads from disk on each invocation so edits take effect immediately", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(dir, "live", "---\ndescription: Live\n---\nVersion 1");
      const first = await expandSkillInvocation(skill, "");
      expect(first).toEqual({ ok: true, text: '<skill name="live">\nVersion 1\n</skill>' });

      await writeFile(skill.canonicalFilePath, "---\ndescription: Live\n---\nVersion 2", "utf8");
      const second = await expandSkillInvocation(skill, "");
      expect(second).toEqual({ ok: true, text: '<skill name="live">\nVersion 2\n</skill>' });
    });
  });

  it("XML-escapes the name attribute and neutralizes <skill / </skill tags in the body", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(
        dir,
        "escape-name",
        '---\ndescription: Escape test\n---\nKeep <code>ok</code> and <skills>ok</skills>, neutralize <skill name="x"> and </SKILL> and <skill\nfoo>.',
        { name: 'a&"<>b' },
      );
      const result = await expandSkillInvocation(skill, "");
      expect(result).toEqual({
        ok: true,
        text: [
          '<skill name="a&amp;&quot;&lt;&gt;b">',
          'Keep <code>ok</code> and <skills>ok</skills>, neutralize &lt;skill name="x"> and &lt;/SKILL> and &lt;skill\nfoo>.',
          "</skill>",
        ].join("\n"),
      });
    });
  });

  it("appends trimmed args verbatim without $1/$@ substitution", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(
        dir,
        "review",
        "---\ndescription: Review\n---\nDo not substitute $1 or $@ here.",
      );
      const result = await expandSkillInvocation(skill, "   check $1 and $@ please  \n");
      expect(result).toEqual({
        ok: true,
        text: '<skill name="review">\nDo not substitute $1 or $@ here.\n</skill>\n\ncheck $1 and $@ please',
      });
    });
  });

  it("refuses empty body + empty args with empty_text, but expands when args are non-empty", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(dir, "blank", "---\ndescription: Blank\n---\n   \n");
      expect(await expandSkillInvocation(skill, "   ")).toEqual({
        ok: false,
        code: "empty_text",
      });
      expect(await expandSkillInvocation(skill, "run on src/index.ts")).toEqual({
        ok: true,
        text: '<skill name="blank">\n</skill>\n\nrun on src/index.ts',
      });
    });
  });

  it("enforces the 256 KiB UTF-8 cap fail-closed", async () => {
    await withTemporaryDirectory(async (dir) => {
      const header = "---\ndescription: Large\n---\n";
      const exactBody = "a".repeat(MAX_SKILL_EXPANSION_BYTES - Buffer.byteLength(header, "utf8"));
      const exactSkill = await makeFlatSkill(dir, "exact", `${header}${exactBody}`);
      const exactResult = await expandSkillInvocation(exactSkill, "");
      expect(exactResult.ok).toBe(true);

      const overSkill = await makeFlatSkill(dir, "over", `${header}${exactBody}b`);
      const overResult = await expandSkillInvocation(overSkill, "");
      expect(overResult).toMatchObject({
        ok: false,
        code: "failed",
        message: expect.stringMatching(/256 KiB/),
      });
    });
  });

  it("fails closed when YAML frontmatter becomes invalid on disk", async () => {
    await withTemporaryDirectory(async (dir) => {
      const skill = await makeFlatSkill(dir, "broken", "---\n: [unclosed\n---\nbody");
      const result = await expandSkillInvocation(skill, "args");
      expect(result).toMatchObject({
        ok: false,
        code: "failed",
        message: expect.stringContaining("broken"),
      });
    });
  });

  it("fails closed when the file is missing or escapes repoRoot when confined", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoDir = join(dir, "repo");
      const outsideDir = join(dir, "outside");
      await mkdir(repoDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      const canonicalRepo = await realpath(repoDir);

      // Escapes repoRoot when confinedToRepoRoot is true.
      const escapedSkill = await makeFlatSkill(
        outsideDir,
        "escaped",
        "---\ndescription: Outside\n---\nsecret",
        { source: "repo", confinedToRepoRoot: true },
      );
      expect(
        await expandSkillInvocation(escapedSkill, "", { canonicalRepoRoot: canonicalRepo }),
      ).toMatchObject({
        ok: false,
        code: "failed",
        message: expect.stringMatching(/Repository Root/),
      });

      // Missing file.
      const missingSkill = await makeFlatSkill(repoDir, "gone", "---\ndescription: Gone\n---\nhi", {
        source: "repo",
        confinedToRepoRoot: true,
      });
      await unlink(missingSkill.canonicalFilePath);
      expect(
        await expandSkillInvocation(missingSkill, "", { canonicalRepoRoot: canonicalRepo }),
      ).toMatchObject({ ok: false, code: "failed" });
    });
  });

  // Creating a symbolic link requires a privilege that a Windows account may not hold.
  it.skipIf(noSymlinks)(
    "fails closed when the primary file is swapped to a symbolic link after discovery",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoDir = join(dir, "repo");
        const outsideDir = join(dir, "outside");
        await mkdir(repoDir, { recursive: true });
        await mkdir(outsideDir, { recursive: true });
        const canonicalRepo = await realpath(repoDir);

        const skill = await makeFlatSkill(
          repoDir,
          "swapped",
          "---\ndescription: Swapped\n---\nhi",
          {
            source: "repo",
            confinedToRepoRoot: true,
          },
        );
        await unlink(skill.canonicalFilePath);

        const target = join(outsideDir, "target.md");
        await writeFile(target, "---\ndescription: Target\n---\nsecret", "utf8");
        await symlink(target, skill.canonicalFilePath);

        expect(
          await expandSkillInvocation(skill, "", { canonicalRepoRoot: canonicalRepo }),
        ).toMatchObject({
          ok: false,
          code: "failed",
          message: expect.stringMatching(/symbolic link/),
        });
      });
    },
  );

  it("fails closed on realpath mismatch or non-regular file via injected fs", async () => {
    const skill: Skill = {
      name: "toctou",
      description: "TOCTOU",
      disableModelInvocation: false,
      kind: "flat",
      filePath: "/repo/toctou.md",
      canonicalFilePath: "/repo/toctou.md",
      source: "repo",
      confinedToRepoRoot: true,
    };

    const swappedFs: SkillExpansionFileSystem = {
      lstat: async () => ({
        isSymbolicLink: () => false,
        isDirectory: () => false,
      }),
      realpath: async (p) => (p === "/repo" ? "/repo" : "/other/toctou.md"),
      open: async () => {
        throw new Error("should not open");
      },
    };
    expect(
      await expandSkillInvocation(skill, "", {
        canonicalRepoRoot: "/repo",
        fs: swappedFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringMatching(/changed while being resolved/),
    });

    const fifoFs: SkillExpansionFileSystem = {
      lstat: async () => ({
        isSymbolicLink: () => false,
        isDirectory: () => false,
      }),
      realpath: async (p) => p,
      open: async () => ({
        stat: async () => ({ isFile: () => false }),
        read: async () => ({ bytesRead: 0 }),
        close: async () => {},
      }),
    };
    expect(
      await expandSkillInvocation(skill, "", {
        canonicalRepoRoot: "/repo",
        fs: fifoFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringMatching(/not a regular file/),
    });

    // Fail-closed when canonicalRepoRoot cannot be resolved via realpath.
    const failingRootFs: SkillExpansionFileSystem = {
      lstat: async () => {
        throw new Error("should not lstat");
      },
      realpath: async () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
      open: async () => {
        throw new Error("should not open");
      },
    };
    expect(
      await expandSkillInvocation(skill, "", {
        canonicalRepoRoot: "/missing-repo",
        fs: failingRootFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringMatching(/Failed to resolve Repository Root/),
    });

    // ENXIO (FIFO) and EOPNOTSUPP (socket on macOS/BSD) map to non-regular file messages.
    const enxioFs: SkillExpansionFileSystem = {
      lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
      realpath: async (p) => p,
      open: async () => {
        throw Object.assign(new Error("ENXIO"), { code: "ENXIO" });
      },
    };
    expect(
      await expandSkillInvocation(skill, "", {
        canonicalRepoRoot: "/repo",
        fs: enxioFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringMatching(/not a regular file/),
    });

    const socketFs: SkillExpansionFileSystem = {
      lstat: async () => ({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isSocket: () => true,
      }),
      realpath: async (p) => p,
      open: async () => {
        throw Object.assign(new Error("EOPNOTSUPP"), { code: "EOPNOTSUPP" });
      },
    };
    expect(
      await expandSkillInvocation(skill, "", {
        canonicalRepoRoot: "/repo",
        fs: socketFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringMatching(/not a regular file/),
    });

    // Long Skill names are quoted and bounded in error messages.
    const longNameSkill: Skill = { ...skill, name: "a".repeat(150) };
    expect(
      await expandSkillInvocation(longNameSkill, "", {
        canonicalRepoRoot: "/repo",
        fs: enxioFs,
        platform: "darwin",
      }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      message: expect.stringContaining("... (30 more characters)"),
    });
  });
});
