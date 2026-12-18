import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs/promises";
import { mkdir, realpath, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExecuteContext, PrepareContext } from "@coding-agent/agent-core";
import { createWorkspaceResolver } from "@coding-agent/tools";
import {
  createReadSkillTool,
  createReadSkillToolWith,
  type ReadSkillFileSystem,
  ReadSkillParams,
} from "../src/read-skill-tool.ts";
import type { Skill } from "../src/skills.ts";
import { noFifos, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const noSymlinks = await symlinksDisallowed();

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await Bun.write(filePath, content);
}

async function makeContext(repoRoot: string): Promise<{
  readonly prepareCtx: PrepareContext;
  readonly executeCtx: ExecuteContext;
}> {
  const result = await createWorkspaceResolver(repoRoot);
  if (!result.ok) throw new Error(result.message);
  const controller = new AbortController();
  const prepareCtx: PrepareContext = {
    workspace: result.workspace,
    signal: controller.signal,
  };
  const executeCtx: ExecuteContext = {
    ...prepareCtx,
    onProgress: () => undefined,
  };
  return { prepareCtx, executeCtx };
}

type DirectorySkill = Skill & { readonly canonicalBaseDir: string };

async function makeDirectorySkill(
  baseDir: string,
  name: string,
  content: string,
  overrides: Partial<Skill> = {},
): Promise<DirectorySkill> {
  const filePath = join(baseDir, name, "SKILL.md");
  await writeText(filePath, content);
  const canonicalFilePath = await realpath(filePath);
  const canonicalBaseDir = dirname(canonicalFilePath);
  return {
    name,
    description: "Test skill",
    disableModelInvocation: false,
    kind: "directory",
    filePath,
    canonicalFilePath,
    source: "user",
    confinedToRepoRoot: false,
    ...overrides,
    canonicalBaseDir,
  };
}

async function makeFlatSkill(
  baseDir: string,
  name: string,
  content: string,
  overrides: Partial<Skill> = {},
): Promise<Skill> {
  const filePath = join(baseDir, `${name}.md`);
  await writeText(filePath, content);
  const canonicalFilePath = await realpath(filePath);
  return {
    name,
    description: "Test flat skill",
    disableModelInvocation: false,
    kind: "flat",
    filePath,
    canonicalFilePath,
    source: "user",
    confinedToRepoRoot: false,
    ...overrides,
  };
}

describe("read_skill: tool contract and snapshot accessor (ADR 0015 §3.2)", () => {
  it("exposes name, read_only mutation, and strict TypeBox 1.x parameter schema", () => {
    const tool = createReadSkillTool({ getSkills: () => [] });
    expect(tool.name).toBe("read_skill");
    expect(tool.mutation).toBe("read_only");
    expect(tool.parameters).toBe(ReadSkillParams);
    const schema = tool.parameters as unknown as Record<string, unknown>;
    expect(schema.additionalProperties).toBe(false);
    expect(tool.parameters.required).toEqual(["name"]);
    expect(Object.keys(tool.parameters.properties).sort()).toEqual([
      "limit",
      "name",
      "offset",
      "path",
    ]);
  });

  it("returns NOT_FOUND for an unknown Skill and picks up swappable getSkills snapshots", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      let activeSkills: readonly Skill[] = [];
      const tool = createReadSkillTool({ getSkills: () => activeSkills });

      const missing = await tool.prepare({ name: "pdf-tools" }, prepareCtx);
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.code).toBe("NOT_FOUND");
      }

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: Extract PDFs\n---\nBody line\n",
      );
      activeSkills = [skill];

      const prepared = await tool.prepare({ name: "pdf-tools" }, prepareCtx);
      expect(prepared.ok).toBe(true);
      if (prepared.ok) {
        expect(prepared.prepared.paths).toEqual([]);
        expect(prepared.prepared.summary).toContain("pdf-tools");
      }
    });
  });

  it("rejects invalid offset/limit and unexpected parameters with SCHEMA_VIOLATION", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);
      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: Extract PDFs\n---\nBody\n",
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      for (const bad of [
        { name: "pdf-tools", offset: 0 },
        { name: "pdf-tools", offset: 1.5 },
        { name: "pdf-tools", limit: 0 },
        { name: "pdf-tools", limit: -3 },
        { name: "pdf-tools", extra: true } as unknown as { name: string },
      ]) {
        const res = await tool.prepare(bad, prepareCtx);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("SCHEMA_VIOLATION");
        }
      }
    });
  });
});

describe("read_skill: primary file loading (ADR 0015 §3.2)", () => {
  it("re-reads from disk, strips YAML frontmatter, includes Base directory for directory Skills, and omits details", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\nname: pdf-tools\ndescription: Extract PDFs\n---\nLine one\nLine two\n",
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const prep1 = await tool.prepare({ name: "pdf-tools" }, prepareCtx);
      expect(prep1.ok).toBe(true);
      if (!prep1.ok) return;
      const out1 = await tool.execute(prep1.prepared, executeCtx);
      expect(out1.isError).toBe(false);
      if (out1.isError) return;
      expect(out1.details).toBeUndefined();
      expect(out1.content).toContain("pdf-tools");
      expect(out1.content).toContain(`Base directory: ${skill.canonicalBaseDir}`);
      expect(out1.content).toContain("1 | Line one");
      expect(out1.content).toContain("2 | Line two");
      expect(out1.content).not.toContain("description: Extract PDFs");

      // Modify on disk and verify fresh re-read without caching.
      await writeText(
        skill.canonicalFilePath,
        "---\ndescription: Extract PDFs\n---\nUpdated line\n",
      );
      const prep2 = await tool.prepare({ name: "pdf-tools" }, prepareCtx);
      expect(prep2.ok).toBe(true);
      if (!prep2.ok) return;
      const out2 = await tool.execute(prep2.prepared, executeCtx);
      expect(out2.isError).toBe(false);
      if (out2.isError) return;
      expect(out2.content).toContain("1 | Updated line");
      expect(out2.content).not.toContain("Line one");
    });
  });

  it("omits Base directory and bundled listing for flat *.md Skills", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeFlatSkill(
        skillsRoot,
        "quick-check",
        "---\ndescription: Quick check\n---\nStep 1\nStep 2\n",
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const prep = await tool.prepare({ name: "quick-check" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(false);
      if (out.isError) return;
      expect(out.content).toContain("quick-check");
      expect(out.content).not.toContain("Base directory:");
      expect(out.content).toContain("1 | Step 1");
      expect(out.content).toContain("2 | Step 2");
    });
  });

  it("paginates primary file with offset/limit (default 300) and includes page-1 recursive bundled listing capped at 100", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const bodyLines = Array.from({ length: 305 }, (_, i) => `Body line ${i + 1}`).join("\n");
      const skill = await makeDirectorySkill(
        skillsRoot,
        "big-skill",
        `---\ndescription: Big skill\n---\n${bodyLines}\n`,
      );
      const base = skill.canonicalBaseDir;
      // Create 105 bundled files plus excluded dotfiles, dotdirs, and node_modules.
      for (let i = 1; i <= 105; i++) {
        const padded = String(i).padStart(3, "0");
        await writeText(join(base, "references", `doc-${padded}.md`), `Doc ${padded}\n`);
      }
      await writeText(join(base, ".hidden"), "secret\n");
      await writeText(join(base, ".dotdir", "ignored.md"), "ignored\n");
      await writeText(join(base, "node_modules", "pkg", "index.js"), "ignored\n");

      const tool = createReadSkillTool({ getSkills: () => [skill] });

      // Page 1 (default limit 300)
      const prep1 = await tool.prepare({ name: "big-skill" }, prepareCtx);
      expect(prep1.ok).toBe(true);
      if (!prep1.ok) return;
      const out1 = await tool.execute(prep1.prepared, executeCtx);
      expect(out1.isError).toBe(false);
      if (out1.isError) return;
      expect(out1.content).toContain("  1 | Body line 1");
      expect(out1.content).toContain("300 | Body line 300");
      expect(out1.content).not.toContain("301 | Body line 301");
      expect(out1.content).toContain("5 more lines; continue with offset 301");
      // Bundled listing on page 1: lexicographical, capped at 100, skips dotfiles & node_modules.
      expect(out1.content).toContain("references/doc-001.md");
      expect(out1.content).toContain("references/doc-100.md");
      expect(out1.content).not.toContain("references/doc-101.md");
      expect(out1.content).not.toContain(".hidden");
      expect(out1.content).not.toContain(".dotdir");
      expect(out1.content).not.toContain("node_modules");
      expect(out1.content).toContain("100");
      expect(out1.content).toContain("path");

      // Page 2 (offset 301): omits page-1 bundled listing.
      const prep2 = await tool.prepare({ name: "big-skill", offset: 301, limit: 10 }, prepareCtx);
      expect(prep2.ok).toBe(true);
      if (!prep2.ok) return;
      const out2 = await tool.execute(prep2.prepared, executeCtx);
      expect(out2.isError).toBe(false);
      if (out2.isError) return;
      expect(out2.content).toContain("301 | Body line 301");
      expect(out2.content).toContain("305 | Body line 305");
      expect(out2.content).not.toContain("references/doc-001.md");

      // Offset past end -> SCHEMA_VIOLATION
      const prep3 = await tool.prepare({ name: "big-skill", offset: 400 }, prepareCtx);
      expect(prep3.ok).toBe(true);
      if (!prep3.ok) return;
      const out3 = await tool.execute(prep3.prepared, executeCtx);
      expect(out3.isError).toBe(true);
      if (out3.isError) {
        expect(out3.error.code).toBe("SCHEMA_VIOLATION");
      }
    });
  });

  it.skipIf(noSymlinks)(
    "skips symlinked files and directories in the page-1 bundled listing",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoRoot = join(dir, "repo");
        const skillsRoot = join(dir, "skills");
        const outsideDir = join(dir, "outside");
        await mkdir(repoRoot, { recursive: true });
        await writeText(join(outsideDir, "secret.md"), "secret\n");
        const { prepareCtx, executeCtx } = await makeContext(repoRoot);

        const skill = await makeDirectorySkill(
          skillsRoot,
          "symlink-listing",
          "---\ndescription: Symlink listing\n---\nBody\n",
        );
        const base = skill.canonicalBaseDir;
        await writeText(join(base, "references", "real.md"), "real\n");
        await symlink(
          join(base, "references", "real.md"),
          join(base, "references", "link-file.md"),
        );
        await symlink(outsideDir, join(base, "link-dir"));

        const tool = createReadSkillTool({ getSkills: () => [skill] });
        const prep = await tool.prepare({ name: "symlink-listing" }, prepareCtx);
        expect(prep.ok).toBe(true);
        if (!prep.ok) return;
        const out = await tool.execute(prep.prepared, executeCtx);
        expect(out.isError).toBe(false);
        if (out.isError) return;
        expect(out.content).toContain("- references/real.md");
        expect(out.content).not.toContain("link-file.md");
        expect(out.content).not.toContain("link-dir");
        expect(out.content).not.toContain("secret.md");
      });
    },
  );

  it("applies the shared 40 KiB UTF-8 boundToolOutput cap", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const hugeLine = "x".repeat(50_000);
      const skill = await makeFlatSkill(
        skillsRoot,
        "huge-skill",
        `---\ndescription: Huge\n---\n${hugeLine}\n`,
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const prep = await tool.prepare({ name: "huge-skill" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(false);
      if (out.isError) return;
      expect(out.truncated).toBe(true);
      expect(Buffer.byteLength(out.content, "utf8")).toBeLessThanOrEqual(40_960);
      expect(out.content).toContain("[...output truncated...]");
      expect(out.details).toBeUndefined();
    });
  });
});

describe("read_skill: bundled resource reading and directory listing (ADR 0015 §3.2)", () => {
  it("rejects any path on flat *.md Skills with NOT_A_DIRECTORY", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const skill = await makeFlatSkill(
        skillsRoot,
        "flat-one",
        "---\ndescription: Flat skill\n---\nBody\n",
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      for (const p of [".", "references/doc.md", "other.md"]) {
        const res = await tool.prepare({ name: "flat-one", path: p }, prepareCtx);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("NOT_A_DIRECTORY");
        }
      }
    });
  });

  it("reads bundled regular files with invalidUtf8: replace and offset/limit pagination", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      const docPath = join(skill.canonicalBaseDir, "references", "guide.txt");
      await mkdir(dirname(docPath), { recursive: true });
      // Write 3 lines where line 2 contains invalid UTF-8 bytes (0x80, 0xff).
      const payload = Buffer.concat([
        Buffer.from("first line\n", "utf8"),
        Buffer.from([0x62, 0x61, 0x64, 0x20, 0x80, 0xff, 0x0a]),
        Buffer.from("third line\n", "utf8"),
      ]);
      await Bun.write(docPath, payload);

      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const prep = await tool.prepare(
        { name: "pdf-tools", path: "references/guide.txt", offset: 2, limit: 1 },
        prepareCtx,
      );
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      expect(prep.prepared.paths).toEqual([]);

      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(false);
      if (out.isError) return;
      expect(out.details).toBeUndefined();
      expect(out.content).toContain("2 | bad \uFFFD\uFFFD");
      expect(out.content).toContain("1 more lines; continue with offset 3");
    });
  });

  it("lists bundled directories case-insensitively with / and @ suffixes, rejects offset, and caps at 500", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      const base = skill.canonicalBaseDir;
      await writeText(join(base, "references", "Beta.md"), "b\n");
      await writeText(join(base, "references", "alpha.md"), "a\n");
      await mkdir(join(base, "references", "Subdir"), { recursive: true });
      if (!noSymlinks) {
        await symlink(join(base, "references", "alpha.md"), join(base, "references", "link.md"));
      }

      const tool = createReadSkillTool({ getSkills: () => [skill] });

      // offset on directory -> SCHEMA_VIOLATION
      const badOffset = await tool.prepare(
        { name: "pdf-tools", path: "references", offset: 1 },
        prepareCtx,
      );
      expect(badOffset.ok).toBe(false);
      if (!badOffset.ok) {
        expect(badOffset.code).toBe("SCHEMA_VIOLATION");
      }

      const prep = await tool.prepare({ name: "pdf-tools", path: "references" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(false);
      if (out.isError) return;
      expect(out.details).toBeUndefined();
      const lines = out.content.split("\n");
      const idxAlpha = lines.indexOf("alpha.md");
      const idxBeta = lines.indexOf("Beta.md");
      const idxSubdir = lines.indexOf("Subdir/");
      expect(idxAlpha).toBeGreaterThanOrEqual(0);
      expect(idxBeta).toBeGreaterThan(idxAlpha);
      expect(idxSubdir).toBeGreaterThan(idxBeta);
      if (!noSymlinks) {
        expect(lines).toContain("link.md@");
        expect(out.content.toLowerCase()).toContain("symbolic link");
        expect(out.content.toLowerCase()).toContain("cannot be read");
      }

      // 505 entries -> capped at default 500
      for (let i = 1; i <= 505; i++) {
        await writeText(join(base, "many", `item-${String(i).padStart(3, "0")}.txt`), `${i}\n`);
      }
      const prepMany = await tool.prepare({ name: "pdf-tools", path: "many" }, prepareCtx);
      expect(prepMany.ok).toBe(true);
      if (!prepMany.ok) return;
      const outMany = await tool.execute(prepMany.prepared, executeCtx);
      expect(outMany.isError).toBe(false);
      if (outMany.isError) return;
      expect(outMany.content).toContain("item-001.txt");
      expect(outMany.content).toContain("item-500.txt");
      expect(outMany.content).not.toContain("item-501.txt");
      expect(outMany.content).toContain("500");
    });
  });
});

describe("read_skill: stateless disable-model-invocation: true policy (ADR 0015 §3.3)", () => {
  it("rejects omitted path, SKILL.md, and ./SKILL.md with PERMISSION_DENIED while allowing bundled supporting files", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "manual-only",
        "---\ndescription: Manual skill\ndisable-model-invocation: true\n---\nSecret prompt\n",
        { disableModelInvocation: true },
      );
      await writeText(join(skill.canonicalBaseDir, "references", "doc.md"), "Helper guide\n");

      const tool = createReadSkillTool({ getSkills: () => [skill] });

      for (const input of [
        { name: "manual-only" },
        { name: "manual-only", path: "SKILL.md" },
        { name: "manual-only", path: "./SKILL.md" },
        { name: "manual-only", path: "references/../SKILL.md" },
      ]) {
        const res = await tool.prepare(input, prepareCtx);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("PERMISSION_DENIED");
        }
      }

      // Bundled supporting file succeeds statelessly.
      const prepDoc = await tool.prepare(
        { name: "manual-only", path: "references/doc.md" },
        prepareCtx,
      );
      expect(prepDoc.ok).toBe(true);
      if (!prepDoc.ok) return;
      const outDoc = await tool.execute(prepDoc.prepared, executeCtx);
      expect(outDoc.isError).toBe(false);
      if (outDoc.isError) return;
      expect(outDoc.content).toContain("1 | Helper guide");

      // Listing "." also succeeds statelessly.
      const prepDir = await tool.prepare({ name: "manual-only", path: "." }, prepareCtx);
      expect(prepDir.ok).toBe(true);
      if (!prepDir.ok) return;
      const outDir = await tool.execute(prepDir.prepared, executeCtx);
      expect(outDir.isError).toBe(false);
      if (outDir.isError) return;
      expect(outDir.content).toContain("references/");
    });
  });

  it("rejects primary read on flat *.md Skill with disable-model-invocation: true", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const skill = await makeFlatSkill(
        skillsRoot,
        "flat-manual",
        "---\ndescription: Flat manual\ndisable-model-invocation: true\n---\nManual body\n",
        { disableModelInvocation: true },
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const res = await tool.prepare({ name: "flat-manual" }, prepareCtx);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("PERMISSION_DENIED");
      }
    });
  });
});

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("read_skill: security invariants and TOCTOU protection (ADR 0015 §3.4)", () => {
  it("rejects NUL bytes, absolute paths, and lexical .. escapes with PATH_OUTSIDE_REPO", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      await writeText(join(skillsRoot, "outside.txt"), "secret\n");
      const { prepareCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      for (const badPath of [
        "references/doc.md\0.txt",
        "/etc/passwd",
        "../outside.txt",
        "references/../../outside.txt",
      ]) {
        const res = await tool.prepare({ name: "pdf-tools", path: badPath }, prepareCtx);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("PATH_OUTSIDE_REPO");
        }
      }
    });
  });

  it("rejects Windows drive, UNC, and shell paths when platform is win32", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const skill: Skill = {
        name: "win-skill",
        description: "Win skill",
        disableModelInvocation: false,
        kind: "directory",
        filePath: "C:\\skills\\win-skill\\SKILL.md",
        canonicalFilePath: "C:\\skills\\win-skill\\SKILL.md",
        canonicalBaseDir: "C:\\skills\\win-skill",
        source: "user",
        confinedToRepoRoot: false,
      };
      const tool = createReadSkillTool({ getSkills: () => [skill], platform: "win32" });

      for (const badPath of [
        "C:\\Windows\\win.ini",
        "C:relative.txt",
        "\\\\server\\share\\file.txt",
        "//server/share/file.txt",
        "/c/Windows/win.ini",
        "/mnt/c/secret.txt",
        "/cygdrive/d/secret.txt",
        "..\\outside.txt",
      ]) {
        const res = await tool.prepare({ name: "win-skill", path: badPath }, prepareCtx);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("PATH_OUTSIDE_REPO");
        }
      }
    });
  });

  it("rejects non-directory intermediate components with NOT_A_DIRECTORY", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      await writeText(join(skill.canonicalBaseDir, "references", "doc.md"), "doc\n");
      const tool = createReadSkillTool({ getSkills: () => [skill] });

      const res = await tool.prepare(
        { name: "pdf-tools", path: "references/doc.md/nested" },
        prepareCtx,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("NOT_A_DIRECTORY");
      }
    });
  });

  it.skipIf(noSymlinks)(
    "rejects symlinks below Skill Root (file and intermediate directory) with PATH_OUTSIDE_REPO",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoRoot = join(dir, "repo");
        const skillsRoot = join(dir, "skills");
        const outsideDir = join(dir, "outside");
        await mkdir(repoRoot, { recursive: true });
        await writeText(join(outsideDir, "secret.txt"), "secret\n");
        const { prepareCtx } = await makeContext(repoRoot);

        const skill = await makeDirectorySkill(
          skillsRoot,
          "pdf-tools",
          "---\ndescription: PDF tools\n---\nMain\n",
        );
        const base = skill.canonicalBaseDir;
        await writeText(join(base, "references", "real.md"), "real\n");
        await symlink(
          join(base, "references", "real.md"),
          join(base, "references", "link-file.md"),
        );
        await symlink(outsideDir, join(base, "link-dir"));

        const tool = createReadSkillTool({ getSkills: () => [skill] });

        for (const p of ["references/link-file.md", "link-dir", "link-dir/secret.txt"]) {
          const res = await tool.prepare({ name: "pdf-tools", path: p }, prepareCtx);
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.code).toBe("PATH_OUTSIDE_REPO");
          }
        }
      });
    },
  );

  it("rejects confinedToRepoRoot Skills whose canonical path escapes Repository Root", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const outsideRoot = join(dir, "outside");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const escapedSkill = await makeDirectorySkill(
        outsideRoot,
        "escaped-repo-skill",
        "---\ndescription: Escaped\n---\nBody\n",
        { source: "repo", confinedToRepoRoot: true },
      );
      await writeText(join(escapedSkill.canonicalBaseDir, "references", "doc.md"), "doc\n");

      const tool = createReadSkillTool({ getSkills: () => [escapedSkill] });

      const resPrimary = await tool.prepare({ name: "escaped-repo-skill" }, prepareCtx);
      expect(resPrimary.ok).toBe(false);
      if (!resPrimary.ok) {
        expect(resPrimary.code).toBe("PATH_OUTSIDE_REPO");
      }

      const resBundled = await tool.prepare(
        { name: "escaped-repo-skill", path: "references/doc.md" },
        prepareCtx,
      );
      expect(resBundled.ok).toBe(false);
      if (!resBundled.ok) {
        expect(resBundled.code).toBe("PATH_OUTSIDE_REPO");
      }

      // Missing bundled path on an escaped repo-confined Skill must return PATH_OUTSIDE_REPO
      // without probing the filesystem outside Repository Root.
      let probedFs = false;
      const spyFs: ReadSkillFileSystem = {
        lstat: async (p) => {
          probedFs = true;
          return nodeFs.lstat(p);
        },
        realpath: async (p) => {
          probedFs = true;
          return nodeFs.realpath(p);
        },
        readdir: async (p) => {
          probedFs = true;
          return nodeFs.readdir(p);
        },
        open: async (p, flags) => {
          probedFs = true;
          return nodeFs.open(p, flags);
        },
      };
      const spyTool = createReadSkillToolWith({ getSkills: () => [escapedSkill] }, spyFs);
      const resMissing = await spyTool.prepare(
        { name: "escaped-repo-skill", path: "references/does-not-exist.md" },
        prepareCtx,
      );
      expect(resMissing.ok).toBe(false);
      if (!resMissing.ok) {
        expect(resMissing.code).toBe("PATH_OUTSIDE_REPO");
      }
      expect(probedFs).toBe(false);
    });
  });

  it.skipIf(noFifos)("rejects non-regular files (FIFO) with PERMISSION_DENIED", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      const fifoPath = join(skill.canonicalBaseDir, "pipe");
      execFileSync("mkfifo", [fifoPath]);

      const tool = createReadSkillTool({ getSkills: () => [skill] });
      const prep = await tool.prepare({ name: "pdf-tools", path: "pipe" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;

      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(true);
      if (out.isError) {
        expect(out.error.code).toBe("PERMISSION_DENIED");
      }
    });
  });

  it("supports UNOPENABLE realpath fallback and maps EACCES/EPERM on open to PERMISSION_DENIED", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );
      const docPath = join(skill.canonicalBaseDir, "references", "locked.md");
      await writeText(docPath, "locked\n");
      const canonicalDocPath = await realpath(docPath);

      const fakeFs: ReadSkillFileSystem = {
        lstat: (p) => nodeFs.lstat(p),
        readdir: (p) => nodeFs.readdir(p),
        realpath: async (p) => {
          if (p === canonicalDocPath) throw errnoError("EACCES");
          return nodeFs.realpath(p);
        },
        open: async (p, flags) => {
          if (p === canonicalDocPath) throw errnoError("EACCES");
          return nodeFs.open(p, flags);
        },
      };

      const tool = createReadSkillToolWith({ getSkills: () => [skill] }, fakeFs);
      const prep = await tool.prepare(
        { name: "pdf-tools", path: "references/locked.md" },
        prepareCtx,
      );
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;

      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(true);
      if (out.isError) {
        expect(out.error.code).toBe("PERMISSION_DENIED");
      }
    });
  });

  it.skipIf(noSymlinks)(
    "detects TOCTOU swap of a bundled file for a symlink between prepare and execute",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const repoRoot = join(dir, "repo");
        const skillsRoot = join(dir, "skills");
        const outsideFile = join(dir, "secret.txt");
        await mkdir(repoRoot, { recursive: true });
        await writeText(outsideFile, "top secret\n");
        const { prepareCtx, executeCtx } = await makeContext(repoRoot);

        const skill = await makeDirectorySkill(
          skillsRoot,
          "pdf-tools",
          "---\ndescription: PDF tools\n---\nMain\n",
        );
        const docPath = join(skill.canonicalBaseDir, "references", "doc.md");
        await writeText(docPath, "safe\n");

        const tool = createReadSkillTool({ getSkills: () => [skill] });
        const prep = await tool.prepare(
          { name: "pdf-tools", path: "references/doc.md" },
          prepareCtx,
        );
        expect(prep.ok).toBe(true);
        if (!prep.ok) return;

        // Swap the regular file for a symlink after prepare and before execute.
        await unlink(docPath);
        await symlink(outsideFile, docPath);

        const out = await tool.execute(prep.prepared, executeCtx);
        expect(out.isError).toBe(true);
        if (out.isError) {
          expect(out.error.code).toBe("PATH_OUTSIDE_REPO");
        }
      });
    },
  );

  it("detects TOCTOU realpath drift on primary file between prepare and execute", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "pdf-tools",
        "---\ndescription: PDF tools\n---\nMain\n",
      );

      let drifted = false;
      const fakeFs: ReadSkillFileSystem = {
        lstat: (p) => nodeFs.lstat(p),
        readdir: (p) => nodeFs.readdir(p),
        realpath: async (p) => {
          if (drifted && p === skill.canonicalFilePath) {
            return join(dir, "elsewhere", "SKILL.md");
          }
          return nodeFs.realpath(p);
        },
        open: (p, flags) => nodeFs.open(p, flags),
      };

      const tool = createReadSkillToolWith({ getSkills: () => [skill] }, fakeFs);
      const prep = await tool.prepare({ name: "pdf-tools" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;

      drifted = true;
      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(true);
      if (out.isError) {
        expect(out.error.code).toBe("PATH_OUTSIDE_REPO");
      }
    });
  });

  it("orders page-1 bundled files strictly lexicographically across sibling files and subdirectories", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx, executeCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "lex-order",
        "---\ndescription: Lex order\n---\nBody\n",
      );
      await writeText(join(skill.canonicalBaseDir, "a", "z.md"), "z\n");
      await writeText(join(skill.canonicalBaseDir, "a-file.md"), "a-file\n");

      const tool = createReadSkillTool({ getSkills: () => [skill] });
      const prep = await tool.prepare({ name: "lex-order" }, prepareCtx);
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const out = await tool.execute(prep.prepared, executeCtx);
      expect(out.isError).toBe(false);
      if (out.isError) return;
      const idxFile = out.content.indexOf("- a-file.md");
      const idxNested = out.content.indexOf("- a/z.md");
      expect(idxFile).toBeGreaterThan(-1);
      expect(idxNested).toBeGreaterThan(idxFile);
    });
  });

  it("validates canonicalBaseDir with lstat when path is '.' and rejects non-directory with NOT_A_DIRECTORY", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const skillsRoot = join(dir, "skills");
      await mkdir(repoRoot, { recursive: true });
      const { prepareCtx } = await makeContext(repoRoot);

      const skill = await makeDirectorySkill(
        skillsRoot,
        "dot-check",
        "---\ndescription: Dot check\n---\nBody\n",
      );
      const fakeFs: ReadSkillFileSystem = {
        lstat: async (p) => {
          if (p === skill.canonicalBaseDir) {
            return {
              isDirectory: () => false,
              isFile: () => true,
              isSymbolicLink: () => false,
              isSocket: () => false,
            };
          }
          return nodeFs.lstat(p);
        },
        realpath: (p) => nodeFs.realpath(p),
        readdir: (p) => nodeFs.readdir(p),
        open: (p, flags) => nodeFs.open(p, flags),
      };

      const tool = createReadSkillToolWith({ getSkills: () => [skill] }, fakeFs);
      const res = await tool.prepare({ name: "dot-check", path: "." }, prepareCtx);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("NOT_A_DIRECTORY");
      }
    });
  });
});
