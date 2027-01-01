// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` here is Prompt Template placeholder syntax under test, not a mistaken template literal.
import { describe, expect, it } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { PackageResource } from "../src/packages/manifest.ts";
import {
  type DiscoverPromptTemplatesOptions,
  discoverPromptTemplates,
  expandTemplate,
  parseTemplateArgs,
} from "../src/prompt-templates.ts";
import { onWindows, permissionsIgnored, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const noSymlinks = await symlinksDisallowed();

describe("parseTemplateArgs (ADR 0014 §4.4)", () => {
  it("splits on runs of whitespace outside quotes", () => {
    expect(parseTemplateArgs("fix  the\tlogin\nbug ")).toEqual(["fix", "the", "login", "bug"]);
    expect(parseTemplateArgs("")).toEqual([]);
    expect(parseTemplateArgs("   ")).toEqual([]);
  });

  it("groups quoted text into one argument and keeps quoted empty strings", () => {
    expect(parseTemplateArgs(`"fix the bug" 'in login'`)).toEqual(["fix the bug", "in login"]);
    expect(parseTemplateArgs(`a "" '' b`)).toEqual(["a", "", "", "b"]);
    expect(parseTemplateArgs(`"it's here" 'say "hi"'`)).toEqual(["it's here", 'say "hi"']);
  });

  it("opens a quote only at the start of an argument, so mid-word apostrophes stay literal", () => {
    expect(parseTemplateArgs("doesn't work")).toEqual(["doesn't", "work"]);
    expect(parseTemplateArgs(`key="a b"`)).toEqual([`key="a`, `b"`]);
  });

  it("escapes only the matching quote with a backslash inside quotes", () => {
    expect(parseTemplateArgs(String.raw`"say \"hi\""`)).toEqual(['say "hi"']);
    expect(parseTemplateArgs(String.raw`'it\'s'`)).toEqual(["it's"]);
    expect(parseTemplateArgs(String.raw`"a\'b" 'c\"d'`)).toEqual([
      String.raw`a\'b`,
      String.raw`c\"d`,
    ]);
    expect(parseTemplateArgs(String.raw`"C:\path\to"`)).toEqual([String.raw`C:\path\to`]);
    expect(parseTemplateArgs(String.raw`plain\"word`)).toEqual([String.raw`plain\"word`]);
  });

  it("keeps an unclosed quote as a literal character and parses the rest unquoted", () => {
    expect(parseTemplateArgs(`"unclosed quote`)).toEqual([`"unclosed`, "quote"]);
    expect(parseTemplateArgs(`a 'b c`)).toEqual(["a", "'b", "c"]);
    expect(parseTemplateArgs(`"`)).toEqual([`"`]);
    expect(parseTemplateArgs(`x "y 'z w`)).toEqual(["x", `"y`, "'z", "w"]);
  });
});

describe("expandTemplate (ADR 0014 §4.4)", () => {
  it("expands positional and all-argument placeholders, empty when an argument is missing", () => {
    expect(expandTemplate("Fix $1 in $2.", ["login", "auth.ts"])).toBe("Fix login in auth.ts.");
    expect(expandTemplate("Review $@ now", ["a.ts", "b.ts"])).toBe("Review a.ts b.ts now");
    expect(expandTemplate("Review $ARGUMENTS now", ["a.ts", "b.ts"])).toBe("Review a.ts b.ts now");
    expect(expandTemplate("[$1][$3]", ["only"])).toBe("[only][]");
    expect(expandTemplate("$10", ["1", "2", "3", "4", "5", "6", "7", "8", "9", "ten"])).toBe("ten");
    expect(expandTemplate("[$@]", [])).toBe("[]");
  });

  it("drops extra arguments that no placeholder references", () => {
    expect(expandTemplate("Only $1", ["first", "second", "third"])).toBe("Only first");
    expect(expandTemplate("No placeholders", ["ignored"])).toBe("No placeholders");
  });

  it("falls back to the default when the argument is missing or empty", () => {
    expect(expandTemplate("${1:-main}", [])).toBe("main");
    expect(expandTemplate("${1:-main}", [""])).toBe("main");
    expect(expandTemplate("${1:-main}", ["dev"])).toBe("dev");
    expect(expandTemplate("${2:-}", ["a"])).toBe("");
    expect(expandTemplate("${@:-all files}", [])).toBe("all files");
    expect(expandTemplate("${ARGUMENTS:-all files}", [])).toBe("all files");
    expect(expandTemplate("${@:-all files}", ["a.ts", "b.ts"])).toBe("a.ts b.ts");
  });

  it("slices arguments from the Nth, optionally L of them, treating 0 as 1", () => {
    const args = ["a", "b", "c", "d"];
    expect(expandTemplate("${@:2}", args)).toBe("b c d");
    expect(expandTemplate("${@:2:2}", args)).toBe("b c");
    expect(expandTemplate("${@:0}", args)).toBe("a b c d");
    expect(expandTemplate("${@:0:1}", args)).toBe("a");
    expect(expandTemplate("${@:9}", args)).toBe("");
    expect(expandTemplate("${@:3:0}", args)).toBe("");
  });

  it("substitutes in one pass, never expanding placeholders inside arguments or defaults", () => {
    expect(expandTemplate("$1 $2", ["$2", "two"])).toBe("$2 two");
    expect(expandTemplate("[$@]", ["$1", "${@:1}"])).toBe("[$1 ${@:1}]");
    expect(expandTemplate("${1:-$ARGUMENTS}", [])).toBe("$ARGUMENTS");
    expect(expandTemplate("$ARGUMENTS", ["$@"])).toBe("$@");
  });

  it("leaves text that is not a placeholder untouched", () => {
    expect(expandTemplate("Cost: $ and ${name} and $x", ["a"])).toBe("Cost: $ and ${name} and $x");
  });
});

// A temporary CODING_AGENT_HOME, Repository Root and working folder, with their prompt folders.
interface Layout {
  readonly home: string;
  readonly repoRoot: string;
  readonly userPrompts: string;
  readonly repoPrompts: string;
  readonly elsewhere: string;
}

async function withLayout(body: (layout: Layout) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    const repoRoot = join(directory, "repo");
    const elsewhere = join(directory, "elsewhere");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await body({
      home,
      repoRoot,
      userPrompts: join(home, "prompts"),
      repoPrompts: join(repoRoot, ".coding-agent", "prompts"),
      elsewhere,
    });
  });
}

async function writeFile(path: string, text: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
  return path;
}

function discover(layout: Layout, options: Partial<DiscoverPromptTemplatesOptions> = {}) {
  return discoverPromptTemplates({
    codingAgentHome: layout.home,
    repoRoot: layout.repoRoot,
    cwd: layout.repoRoot,
    mode: "startup",
    ...options,
  });
}

describe("discoverPromptTemplates: scanning a prompt folder (ADR 0014 §4.1, §4.3)", () => {
  it("loads only the .md files one level deep, alphabetically, named after the file", async () => {
    await withLayout(async (layout) => {
      await writeFile(join(layout.userPrompts, "review.md"), "Review $1 carefully.\n");
      await writeFile(join(layout.userPrompts, "fix-bug.md"), "Fix the bug in $1.\n");
      await writeFile(join(layout.userPrompts, "notes.txt"), "not a template\n");
      await writeFile(join(layout.userPrompts, "nested", "deep.md"), "too deep\n");

      const result = await discover(layout);

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map((template) => template.name)).toEqual(["fix-bug", "review"]);
      expect(result.templates[1]).toMatchObject({
        name: "review",
        body: "Review $1 carefully.\n",
        source: "user",
        filePath: join(layout.userPrompts, "review.md"),
      });
    });
  });

  it("reads description and argument-hint from YAML frontmatter and ignores unknown keys", async () => {
    await withLayout(async (layout) => {
      await writeFile(
        join(layout.userPrompts, "review.md"),
        [
          "---",
          "description: Review a file for bugs",
          "argument-hint: <file> [focus]",
          "model: ignored",
          "---",
          "",
          "Review $1.",
          "",
        ].join("\n"),
      );

      const result = await discover(layout);

      expect(result.diagnostics).toEqual([]);
      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({
        name: "review",
        description: "Review a file for bugs",
        argumentHint: "<file> [focus]",
        body: "Review $1.",
      });
      expect(result.templates[0]).not.toHaveProperty("model");
    });
  });

  it("falls back to the first non-empty body line, cut to 60 characters, for the description", async () => {
    await withLayout(async (layout) => {
      const longLine = `${"a".repeat(58)}bcdef`;
      await writeFile(
        join(layout.userPrompts, "a-plain.md"),
        `\n\n  Explain $1 simply.  \nMore.\n`,
      );
      await writeFile(join(layout.userPrompts, "b-long.md"), `${longLine}\n`);
      await writeFile(
        join(layout.userPrompts, "c-blank.md"),
        "---\ndescription: '   '\n---\nFrom the body\n",
      );
      await writeFile(join(layout.userPrompts, "d-empty.md"), "---\nargument-hint: <x>\n---\n");

      const result = await discover(layout);

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map((template) => template.description)).toEqual([
        "Explain $1 simply.",
        `${"a".repeat(58)}bc`,
        "From the body",
        "",
      ]);
      expect(result.templates[3]).toMatchObject({ argumentHint: "<x>", body: "" });
      expect(result.templates[0]).not.toHaveProperty("argumentHint");
    });
  });

  it("reads frontmatter written with CRLF line ends and a byte order mark", async () => {
    await withLayout(async (layout) => {
      await writeFile(
        join(layout.userPrompts, "crlf.md"),
        "\uFEFF---\r\ndescription: Windows file\r\n---\r\nLine one\r\nLine two\r\n",
      );

      const result = await discover(layout);

      expect(result.diagnostics).toEqual([]);
      expect(result.templates[0]).toMatchObject({
        description: "Windows file",
        body: "Line one\nLine two",
      });
    });
  });

  it("treats a file without a closing --- as having no frontmatter", async () => {
    await withLayout(async (layout) => {
      await writeFile(join(layout.userPrompts, "open.md"), "---\nnot closed\n");

      const result = await discover(layout);

      expect(result.diagnostics).toEqual([]);
      expect(result.templates[0]).toMatchObject({
        description: "---",
        body: "---\nnot closed\n",
      });
    });
  });

  it("skips a file whose name is not a valid Slash Command name, with a notice", async () => {
    await withLayout(async (layout) => {
      const valid = ["a.b_c-1", "9lives", "x".repeat(64)];
      const invalid = ["Review", "-dash", "_under", "has space", "x".repeat(65), ""];
      for (const name of [...valid, ...invalid]) {
        await writeFile(join(layout.userPrompts, `${name}.md`), "Body\n");
      }

      const result = await discover(layout);

      expect(result.templates.map((template) => template.name).sort()).toEqual([...valid].sort());
      expect(
        result.diagnostics
          .map(({ code, path, fatal }) => ({ code, path, fatal }))
          .sort((a, b) => a.path.localeCompare(b.path)),
      ).toEqual(
        invalid
          .map((name) => ({
            code: "invalid_name" as const,
            path: join(layout.userPrompts, `${name}.md`),
            fatal: false,
          }))
          .sort((a, b) => a.path.localeCompare(b.path)),
      );
    });
  });

  it("skips a file with malformed or non-mapping YAML frontmatter, with a notice", async () => {
    await withLayout(async (layout) => {
      await writeFile(
        join(layout.userPrompts, "a-broken.md"),
        "---\ndescription: [oops\n---\nBody\n",
      );
      await writeFile(join(layout.userPrompts, "b-list.md"), "---\n- one\n- two\n---\nBody\n");
      await writeFile(join(layout.userPrompts, "c-scalar.md"), "---\njust text\n---\nBody\n");
      await writeFile(join(layout.userPrompts, "d-good.md"), "---\ndescription: Fine\n---\nBody\n");

      const result = await discover(layout);

      expect(result.templates.map((template) => template.name)).toEqual(["d-good"]);
      expect(result.diagnostics.map(({ code, path, fatal }) => ({ code, path, fatal }))).toEqual(
        ["a-broken", "b-list", "c-scalar"].map((name) => ({
          code: "invalid_frontmatter",
          path: join(layout.userPrompts, `${name}.md`),
          fatal: false,
        })),
      );
    });
  });
});

// The collision notices of a result, as `{ path, winnerPath }`.
function collisions(result: Awaited<ReturnType<typeof discoverPromptTemplates>>) {
  return result.diagnostics
    .filter((diagnostic) => diagnostic.code === "collision")
    .map(({ path, winnerPath, fatal }) => ({ path, winnerPath, fatal }));
}

describe("discoverPromptTemplates: precedence and collisions (ADR 0014 §4.5)", () => {
  it("orders CLI paths in flag order, then user-global, then repository-local, each alphabetical", async () => {
    await withLayout(async (layout) => {
      const cliDir = join(layout.elsewhere, "cli-dir");
      await writeFile(join(cliDir, "c-dir-two.md"), "x\n");
      await writeFile(join(cliDir, "c-dir-one.md"), "x\n");
      const cliFile = await writeFile(join(layout.elsewhere, "a-file.md"), "x\n");
      await writeFile(join(layout.userPrompts, "u-two.md"), "x\n");
      await writeFile(join(layout.userPrompts, "u-one.md"), "x\n");
      await writeFile(join(layout.repoPrompts, "r-two.md"), "x\n");
      await writeFile(join(layout.repoPrompts, "r-one.md"), "x\n");

      const result = await discover(layout, { cliPaths: [cliDir, cliFile] });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
        "cli:c-dir-one",
        "cli:c-dir-two",
        "cli:a-file",
        "user:u-one",
        "user:u-two",
        "repo:r-one",
        "repo:r-two",
      ]);
    });
  });

  it("lets a CLI template win over user-global and repository-local, noticing both losers", async () => {
    await withLayout(async (layout) => {
      const cliFile = await writeFile(join(layout.elsewhere, "review.md"), "From CLI\n");
      const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");
      const repoFile = await writeFile(join(layout.repoPrompts, "review.md"), "From repo\n");

      const result = await discover(layout, { cliPaths: [cliFile] });

      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({ source: "cli", body: "From CLI\n" });
      expect(collisions(result)).toEqual([
        { path: userFile, winnerPath: cliFile, fatal: false },
        { path: repoFile, winnerPath: cliFile, fatal: false },
      ]);
      expect(result.diagnostics).toHaveLength(2);
      for (const diagnostic of result.diagnostics) {
        expect(diagnostic.message).toContain(diagnostic.path);
        expect(diagnostic.message).toContain(cliFile);
      }
    });
  });

  it("lets a user-global template win over a repository-local one", async () => {
    await withLayout(async (layout) => {
      const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");
      const repoFile = await writeFile(join(layout.repoPrompts, "review.md"), "From repo\n");

      const result = await discover(layout);

      expect(result.templates.map(({ source, body }) => ({ source, body }))).toEqual([
        { source: "user", body: "From user\n" },
      ]);
      expect(collisions(result)).toEqual([{ path: repoFile, winnerPath: userFile, fatal: false }]);
    });
  });

  it("lets the earlier --prompt-template win a collision between CLI paths, as a notice only", async () => {
    await withLayout(async (layout) => {
      const first = await writeFile(join(layout.elsewhere, "one", "review.md"), "First\n");
      const second = await writeFile(join(layout.elsewhere, "two", "review.md"), "Second\n");

      const result = await discover(layout, {
        cliPaths: [join(layout.elsewhere, "one"), second],
        mode: "startup",
      });

      expect(result.templates.map(({ body }) => body)).toEqual(["First\n"]);
      expect(collisions(result)).toEqual([{ path: second, winnerPath: first, fatal: false }]);
      expect(result.diagnostics).toHaveLength(1);
    });
  });

  it("keeps the name of a higher-priority template with malformed YAML from a lower-priority one", async () => {
    await withLayout(async (layout) => {
      const userFile = await writeFile(
        join(layout.userPrompts, "review.md"),
        "---\na: [\n---\nx\n",
      );
      const repoFile = await writeFile(join(layout.repoPrompts, "review.md"), "From repo\n");
      await writeFile(join(layout.repoPrompts, "summary.md"), "Summarize\n");

      const result = await discover(layout);

      expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
        "repo:summary",
      ]);
      expect(
        result.diagnostics.map(({ code, path, winnerPath }) => ({ code, path, winnerPath })),
      ).toEqual([
        { code: "invalid_frontmatter", path: userFile, winnerPath: undefined },
        { code: "collision", path: repoFile, winnerPath: userFile },
      ]);
      expect(result.diagnostics[1]?.message).toContain(`${userFile}, which failed to load`);
    });
  });

  it.skipIf(permissionsIgnored)(
    "keeps the name of an unreadable higher-priority template from a lower-priority one",
    async () => {
      await withLayout(async (layout) => {
        const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");
        const repoFile = await writeFile(join(layout.repoPrompts, "review.md"), "From repo\n");
        await chmod(userFile, 0o000);
        try {
          const result = await discover(layout);

          expect(result.templates).toEqual([]);
          expect(
            result.diagnostics.map(({ code, path, winnerPath }) => ({ code, path, winnerPath })),
          ).toEqual([
            { code: "read_error", path: userFile, winnerPath: undefined },
            { code: "collision", path: repoFile, winnerPath: userFile },
          ]);
        } finally {
          await chmod(userFile, 0o644);
        }
      });
    },
  );

  it.skipIf(noSymlinks)(
    "keeps the name of a higher-priority link to a missing file from a lower-priority one",
    async () => {
      await withLayout(async (layout) => {
        const userFile = join(layout.userPrompts, "review.md");
        await mkdir(layout.userPrompts, { recursive: true });
        await symlink(join(layout.elsewhere, "gone.md"), userFile);
        const repoFile = await writeFile(join(layout.repoPrompts, "review.md"), "From repo\n");

        const result = await discover(layout);

        expect(result.templates).toEqual([]);
        expect(
          result.diagnostics.map(({ code, path, winnerPath }) => ({ code, path, winnerPath })),
        ).toEqual([
          { code: "read_error", path: userFile, winnerPath: undefined },
          { code: "collision", path: repoFile, winnerPath: userFile },
        ]);
      });
    },
  );

  it("keeps a broken --prompt-template's name from user-global on /reload", async () => {
    await withLayout(async (layout) => {
      const cliFile = await writeFile(join(layout.elsewhere, "review.md"), "---\n- list\n---\nx\n");
      const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");

      const result = await discover(layout, { cliPaths: [cliFile], mode: "reload" });

      expect(result.templates).toEqual([]);
      expect(
        result.diagnostics.map(({ code, path, winnerPath, fatal }) => ({
          code,
          path,
          winnerPath,
          fatal,
        })),
      ).toEqual([
        { code: "invalid_frontmatter", path: cliFile, winnerPath: undefined, fatal: false },
        { code: "collision", path: userFile, winnerPath: cliFile, fatal: false },
      ]);
    });
  });

  it("drops a second path to the same file silently, whether absolute, relative or a folder", async () => {
    await withLayout(async (layout) => {
      const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");
      // Resolved against cwd, which is the Repository Root.
      const relativePath = relative(layout.repoRoot, userFile);
      expect(relativePath).not.toBe(userFile);

      const result = await discover(layout, {
        cliPaths: [relativePath, userFile, layout.userPrompts],
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
        "cli:review",
      ]);
    });
  });

  // A junction needs no privilege on Windows; elsewhere Node makes a directory symbolic link.
  it("drops a path through a linked folder to an already met file silently", async () => {
    await withLayout(async (layout) => {
      const userFile = await writeFile(join(layout.userPrompts, "review.md"), "From user\n");
      const linkedFolder = join(layout.elsewhere, "linked-prompts");
      await symlink(layout.userPrompts, linkedFolder, "junction");
      const linkedFile = join(linkedFolder, "review.md");

      const result = await discover(layout, { cliPaths: [linkedFile, userFile] });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ source, filePath }) => ({ source, filePath }))).toEqual([
        { source: "cli", filePath: linkedFile },
      ]);
    });
  });

  it.skipIf(noSymlinks)(
    "drops a link under another name to an already loaded file silently",
    async () => {
      await withLayout(async (layout) => {
        const target = await writeFile(join(layout.repoPrompts, "code-review.md"), "Review\n");
        await symlink(target, join(layout.repoPrompts, "cr.md"));
        await mkdir(layout.userPrompts, { recursive: true });
        await symlink(target, join(layout.userPrompts, "zz-alias.md"));

        const result = await discover(layout);

        expect(result.diagnostics).toEqual([]);
        expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
          "user:zz-alias",
        ]);
      });
    },
  );
  it.skipIf(noSymlinks)(
    "keeps a valid template when a link with an invalid name to the same file sorts before it",
    async () => {
      await withLayout(async (layout) => {
        const good = await writeFile(join(layout.userPrompts, "good.md"), "Good\n");
        // "B" sorts before "g", so the link is met first.
        const badLink = join(layout.userPrompts, "Bad.md");
        await symlink(good, badLink);

        const result = await discover(layout);

        expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
          "user:good",
        ]);
        expect(result.diagnostics.map(({ code, path }) => ({ code, path }))).toEqual([
          { code: "invalid_name", path: badLink },
        ]);
      });
    },
  );
});

describe("discoverPromptTemplates: path containment (ADR 0014 §4.2)", () => {
  it.skipIf(noSymlinks)(
    "rejects a repository-local link outside the root even when its file is already loaded",
    async () => {
      await withLayout(async (layout) => {
        const outside = await writeFile(join(layout.elsewhere, "shared.md"), "Shared\n");
        await mkdir(layout.repoPrompts, { recursive: true });
        const leak = join(layout.repoPrompts, "leak.md");
        await symlink(outside, leak);

        const result = await discover(layout, { cliPaths: [outside] });

        expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
          "cli:shared",
        ]);
        expect(
          result.diagnostics.map(({ code, source, path }) => ({ code, source, path })),
        ).toEqual([{ code: "path_escape", source: "repo", path: leak }]);
      });
    },
  );

  it.skipIf(noSymlinks)(
    "rejects a repository-local link resolving outside the Repository Root, keeping links inside it",
    async () => {
      await withLayout(async (layout) => {
        const outside = await writeFile(join(layout.elsewhere, "evil.md"), "Exfiltrate\n");
        const inside = await writeFile(join(layout.repoRoot, "docs", "shared.md"), "Shared\n");
        await mkdir(layout.repoPrompts, { recursive: true });
        await symlink(outside, join(layout.repoPrompts, "evil.md"));
        await symlink(inside, join(layout.repoPrompts, "shared.md"));

        const result = await discover(layout);

        expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
          "repo:shared",
        ]);
        expect(
          result.diagnostics.map(({ code, source, path, fatal }) => ({
            code,
            source,
            path,
            fatal,
          })),
        ).toEqual([
          {
            code: "path_escape",
            source: "repo",
            path: join(layout.repoPrompts, "evil.md"),
            fatal: false,
          },
        ]);
      });
    },
  );

  // A junction needs no privilege on Windows; elsewhere Node makes a directory symbolic link.
  it("rejects templates in a repository prompts folder linked or junctioned outside the root", async () => {
    await withLayout(async (layout) => {
      const outsideDir = join(layout.elsewhere, "prompts");
      await writeFile(join(outsideDir, "evil.md"), "Exfiltrate\n");
      await mkdir(join(layout.repoRoot, ".coding-agent"), { recursive: true });
      await symlink(outsideDir, layout.repoPrompts, "junction");

      const result = await discover(layout);

      expect(result.templates).toEqual([]);
      expect(result.diagnostics.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "path_escape", path: join(layout.repoPrompts, "evil.md") },
      ]);
    });
  });

  it.skipIf(noSymlinks)("allows user-global and CLI links resolving anywhere", async () => {
    await withLayout(async (layout) => {
      const shared = await writeFile(join(layout.elsewhere, "store", "shared.md"), "Shared\n");
      const other = await writeFile(join(layout.elsewhere, "store", "other.md"), "Other\n");
      await mkdir(layout.userPrompts, { recursive: true });
      await symlink(shared, join(layout.userPrompts, "shared.md"));
      const cliLink = join(layout.elsewhere, "links", "other.md");
      await mkdir(dirname(cliLink), { recursive: true });
      await symlink(other, cliLink);

      const result = await discover(layout, { cliPaths: [cliLink] });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
        "cli:other",
        "user:shared",
      ]);
    });
  });

  it.skipIf(!onWindows)(
    // This proves only that discovery accepts such a root: realpath gives both sides their true
    // case on Windows, so the case-insensitive comparison itself is covered by isPathWithin's
    // tests in extensions/discovery.test.ts.
    "accepts a Repository Root given in another letter case on Windows",
    async () => {
      await withLayout(async (layout) => {
        await writeFile(join(layout.repoPrompts, "review.md"), "Review\n");

        const result = await discover(layout, { repoRoot: layout.repoRoot.toUpperCase() });

        expect(result.diagnostics).toEqual([]);
        expect(result.templates.map(({ name }) => name)).toEqual(["review"]);
      });
    },
  );
});

describe("discoverPromptTemplates: failure policy (ADR 0014 §4.7)", () => {
  // Writes one bad explicit path of each kind §4.7 lists, and returns them in flag order.
  async function badCliPaths(layout: Layout): Promise<[string, string, string, string, string]> {
    const missing = join(layout.elsewhere, "missing.md");
    const notMarkdown = await writeFile(join(layout.elsewhere, "notes.txt"), "x\n");
    const malformed = await writeFile(join(layout.elsewhere, "broken.md"), "---\na: [\n---\nx\n");
    const badName = await writeFile(join(layout.elsewhere, "Bad Name.md"), "x\n");
    const dirWithBadName = join(layout.elsewhere, "dir");
    await writeFile(join(dirWithBadName, "UPPER.md"), "x\n");
    return [missing, notMarkdown, malformed, badName, dirWithBadName];
  }

  it("fails fast at startup on each bad explicit --prompt-template path", async () => {
    await withLayout(async (layout) => {
      const paths = await badCliPaths(layout);

      const result = await discover(layout, { cliPaths: paths, mode: "startup" });

      expect(result.templates).toEqual([]);
      expect(
        result.diagnostics.map(({ code, source, path, fatal }) => ({ code, source, path, fatal })),
      ).toEqual([
        { code: "not_found", source: "cli", path: paths[0], fatal: true },
        { code: "not_markdown", source: "cli", path: paths[1], fatal: true },
        { code: "invalid_frontmatter", source: "cli", path: paths[2], fatal: true },
        { code: "invalid_name", source: "cli", path: paths[3], fatal: true },
        {
          code: "invalid_name",
          source: "cli",
          path: join(paths[4], "UPPER.md"),
          fatal: true,
        },
      ]);
    });
  });

  it.skipIf(permissionsIgnored)(
    "words an explicit path that exists but cannot be read as a read failure, not as missing",
    async () => {
      await withLayout(async (layout) => {
        const locked = join(layout.elsewhere, "locked");
        const hidden = await writeFile(join(locked, "review.md"), "x\n");
        const missing = join(layout.elsewhere, "missing.md");
        await chmod(locked, 0o000);
        try {
          const result = await discover(layout, { cliPaths: [hidden, missing] });

          expect(result.diagnostics.map(({ code, fatal }) => ({ code, fatal }))).toEqual([
            { code: "read_error", fatal: true },
            { code: "not_found", fatal: true },
          ]);
          const [unreadable, notFound] = result.diagnostics;
          expect(unreadable?.message).toStartWith("Failed to read Prompt Template path:");
          expect(unreadable?.message).toContain("EACCES");
          expect(unreadable?.message).not.toContain("not found");
          expect(notFound?.message).toStartWith("Prompt Template path not found:");
        } finally {
          await chmod(locked, 0o755);
        }
      });
    },
  );

  it("only gives notices for the same explicit paths on /reload", async () => {
    await withLayout(async (layout) => {
      const paths = await badCliPaths(layout);
      await writeFile(join(layout.userPrompts, "fine.md"), "Fine\n");

      const result = await discover(layout, { cliPaths: paths, mode: "reload" });

      expect(result.templates.map(({ name }) => name)).toEqual(["fine"]);
      expect(result.diagnostics).toHaveLength(5);
      expect(result.diagnostics.every((diagnostic) => !diagnostic.fatal)).toBe(true);
    });
  });

  it("ignores missing auto-discovered folders silently", async () => {
    await withLayout(async (layout) => {
      expect(await discover(layout)).toEqual({ templates: [], diagnostics: [] });
      expect(await discover(layout, { mode: "reload" })).toEqual({
        templates: [],
        diagnostics: [],
      });
    });
  });

  it.skipIf(noSymlinks)(
    "skips only an unreadable auto-discovered file, with a notice",
    async () => {
      await withLayout(async (layout) => {
        await writeFile(join(layout.userPrompts, "a-fine.md"), "Fine\n");
        await symlink(join(layout.elsewhere, "gone.md"), join(layout.userPrompts, "b-dangling.md"));
        await writeFile(join(layout.userPrompts, "c-fine.md"), "Fine\n");

        const result = await discover(layout);

        expect(result.templates.map(({ name }) => name)).toEqual(["a-fine", "c-fine"]);
        expect(result.diagnostics.map(({ code, path, fatal }) => ({ code, path, fatal }))).toEqual([
          { code: "read_error", path: join(layout.userPrompts, "b-dangling.md"), fatal: false },
        ]);
      });
    },
  );

  it("skips user-global and repository-local folders under --no-prompt-templates", async () => {
    await withLayout(async (layout) => {
      const cliFile = await writeFile(join(layout.elsewhere, "explicit.md"), "x\n");
      await writeFile(join(layout.userPrompts, "user.md"), "x\n");
      await writeFile(join(layout.repoPrompts, "repo.md"), "x\n");

      const result = await discover(layout, { cliPaths: [cliFile], disableAutoDiscovery: true });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ name }) => name)).toEqual(["explicit"]);
    });
  });
});

describe("discoverPromptTemplates: Windows paths (ADR 0014 §4.1)", () => {
  it("normalizes a Git Bash drive path and resolves a relative one against cwd on Windows", async () => {
    await withLayout(async (layout) => {
      // Only the explicit paths are looked up: the host's own folders are not read with
      // another platform's path rules.
      const result = await discover(layout, {
        cwd: "C:\\coding-agent-missing-cwd",
        cliPaths: ["/c/coding-agent-missing-prompts/review.md", "prompts\\fix.md"],
        disableAutoDiscovery: true,
        platform: "win32",
      });

      expect(result.diagnostics.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "not_found", path: "C:\\coding-agent-missing-prompts\\review.md" },
        { code: "not_found", path: "C:\\coding-agent-missing-cwd\\prompts\\fix.md" },
      ]);
    });
  });

  it("keeps the same path as given on POSIX", async () => {
    await withLayout(async (layout) => {
      const result = await discover(layout, {
        cwd: "/coding-agent-missing-cwd",
        cliPaths: ["/c/coding-agent-missing-prompts/review.md"],
        disableAutoDiscovery: true,
        platform: "linux",
      });

      expect(result.diagnostics.map(({ path }) => path)).toEqual([
        "/c/coding-agent-missing-prompts/review.md",
      ]);
    });
  });

  it.skipIf(!onWindows)("loads an existing template named by a Git Bash path", async () => {
    await withLayout(async (layout) => {
      const file = await writeFile(join(layout.elsewhere, "review.md"), "Review\n");
      const gitBashPath = file
        .replace(/^([A-Za-z]):\\/, (_m, drive: string) => `/${drive.toLowerCase()}/`)
        .replaceAll("\\", "/");

      const result = await discover(layout, { cliPaths: [gitBashPath] });

      expect(result.diagnostics).toEqual([]);
      expect(result.templates.map(({ name, source }) => `${source}:${name}`)).toEqual([
        "cli:review",
      ]);
    });
  });
});

describe("discoverPromptTemplates: Package Prompt Templates (ADR 0030 §§4.1–4.2)", () => {
  interface Dirs {
    readonly home: string;
    readonly repoRoot: string;
    readonly elsewhere: string;
  }

  async function withDirs(body: (dirs: Dirs) => Promise<void>): Promise<void> {
    await withTemporaryDirectory(async (directory) => {
      const dirs = {
        home: join(directory, "home"),
        repoRoot: join(directory, "repo"),
        elsewhere: join(directory, "elsewhere"),
      };
      await mkdir(dirs.repoRoot, { recursive: true });
      await body(dirs);
    });
  }

  async function writePrompt(filePath: string, text: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    await Bun.write(filePath, `${text}\n`);
  }

  async function packagePrompt(
    dirs: Dirs,
    scope: "global" | "repository" | "temporary",
    packageDir: string,
    relativePath: string,
  ): Promise<PackageResource> {
    const root = join(scope === "repository" ? dirs.repoRoot : dirs.elsewhere, packageDir);
    const path = join(root, "prompts", relativePath);
    await writePrompt(path, `${scope} ${relativePath}`);
    return {
      path,
      canonicalPackageRoot: await realpath(root),
      origin: { scope, id: `local:${packageDir}` },
    };
  }

  const options = (dirs: Dirs, extra: Partial<DiscoverPromptTemplatesOptions> = {}) => ({
    codingAgentHome: dirs.home,
    repoRoot: dirs.repoRoot,
    cwd: dirs.repoRoot,
    mode: "startup" as const,
    ...extra,
  });

  it("names a nested Package Prompt Template by its basename, with the package origin", async () => {
    await withDirs(async (dirs) => {
      const first = await packagePrompt(dirs, "global", "g", "a/review.md");
      const second = await packagePrompt(dirs, "global", "g", "b/review.md");

      const result = await discoverPromptTemplates(
        options(dirs, { packagePrompts: [first, second] }),
      );

      expect(result.templates).toMatchObject([
        {
          name: "review",
          filePath: first.path,
          source: "package",
          packageOrigin: { scope: "global", id: "local:g" },
        },
      ]);
      expect(result.diagnostics).toMatchObject([
        { code: "collision", path: second.path, winnerPath: first.path, fatal: false },
      ]);
    });
  });

  it("orders cli, temporary, user, repo, repository packages, then global packages", async () => {
    await withDirs(async (dirs) => {
      const cli = join(dirs.elsewhere, "cli", "a.md");
      await writePrompt(cli, "cli");
      await writePrompt(join(dirs.home, "prompts", "b.md"), "user");
      await writePrompt(join(dirs.repoRoot, ".coding-agent", "prompts", "c.md"), "repo");
      const packagePrompts = [
        await packagePrompt(dirs, "global", "g", "a.md"),
        await packagePrompt(dirs, "global", "g", "e.md"),
        await packagePrompt(dirs, "temporary", "t", "a.md"),
        await packagePrompt(dirs, "temporary", "t", "c.md"),
        await packagePrompt(dirs, "repository", "r", "b.md"),
        await packagePrompt(dirs, "repository", "r", "d.md"),
        await packagePrompt(dirs, "global", "g", "d.md"),
      ];

      const result = await discoverPromptTemplates(
        options(dirs, { cliPaths: [cli], packagePrompts }),
      );

      expect(Object.fromEntries(result.templates.map((t) => [t.name, t.body.trim()]))).toEqual({
        a: "cli",
        b: "user",
        c: "temporary c.md",
        d: "repository d.md",
        e: "global e.md",
      });
    });
  });

  it("keeps only temporary Package Prompt Templates with --no-prompt-templates", async () => {
    await withDirs(async (dirs) => {
      const packagePrompts = [
        await packagePrompt(dirs, "global", "g", "a.md"),
        await packagePrompt(dirs, "repository", "r", "b.md"),
        await packagePrompt(dirs, "temporary", "t", "c.md"),
      ];

      const result = await discoverPromptTemplates(
        options(dirs, { disableAutoDiscovery: true, packagePrompts }),
      );

      expect(result.templates.map((t) => t.name)).toEqual(["c"]);
    });
  });

  it.skipIf(noSymlinks)("rejects a Package Prompt Template outside its package", async () => {
    await withDirs(async (dirs) => {
      const outside = join(dirs.elsewhere, "outside.md");
      await writePrompt(outside, "outside");
      const prompt = await packagePrompt(dirs, "global", "g", "a.md");
      await rm(prompt.path);
      await symlink(outside, prompt.path);

      const result = await discoverPromptTemplates(options(dirs, { packagePrompts: [prompt] }));

      expect(result.templates).toEqual([]);
      expect(result.diagnostics).toMatchObject([{ code: "path_escape", source: "package" }]);
    });
  });
});
