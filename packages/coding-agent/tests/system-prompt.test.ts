import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as nodeFs from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutableTool,
  PathResolution,
  ToolRegistry,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import {
  createDefaultTools,
  createToolAcquirer,
  createWorkspaceResolver,
  readTool,
} from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  assembleSystemPrompt,
  buildSystemPrompt,
  discoverProjectInstructions,
  discoverProjectInstructionsWith,
  formatSkillCatalog,
  type InstructionsFileSystem,
  MAX_PROJECT_INSTRUCTIONS_BYTES,
  MAX_SKILL_CATALOG_BYTES,
  MAX_SKILL_CATALOG_DESCRIPTION_CHARS,
  MAX_SKILL_CATALOG_ENTRIES,
  PROJECT_INSTRUCTIONS_TRUNCATION_MARKER,
  packageProjectInstructions,
  type SkillCatalogEntry,
  type SystemPromptEnvironment,
} from "../src/system-prompt.ts";
import { symlinksDisallowed } from "./support/platform.ts";

function defaultTools() {
  const configured = createConfiguredChildLauncher();
  if (!configured.ok) throw new Error(configured.message);
  const { launcher } = configured;
  return createDefaultTools(launcher, createToolAcquirer({ launcher, env: {} }));
}

function registryWithTool(base: ToolRegistry, tool: ExecutableTool): ToolRegistry {
  return {
    get: (name: string) => (name === tool.name ? tool : base.get(name)),
    list: () => [...base.list(), tool],
  };
}

const MAX = MAX_PROJECT_INSTRUCTIONS_BYTES;
const MARKER = PROJECT_INSTRUCTIONS_TRUNCATION_MARKER;

const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength;

const noSymlinks = await symlinksDisallowed();

let sandbox: string;
let repo: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-prompt-")));
  repo = join(sandbox, "repo");
  await mkdir(repo);
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

async function workspaceFor(root: string): Promise<WorkspaceResolver> {
  const created = await createWorkspaceResolver(root);
  if (!created.ok) throw new Error(`expected a workspace, got: ${created.message}`);
  return created.workspace;
}

interface Fakes {
  // Replaces the resolver's answer for an input; undefined keeps the real resolver's.
  readonly resolve?: (input: string) => Promise<PathResolution> | undefined;
  // Makes opening a path fail with the error returned.
  readonly open?: (path: string) => Error | undefined;
  // Answers readlink for a path; undefined keeps the real answer.
  readonly readlink?: (path: string) => string | undefined;
  // Makes stat or read on an opened file fail.
  readonly stat?: Error;
  readonly read?: Error;
}

// Records every path discovery asks the Workspace Resolver about and every file it opens, so a
// test can show that nothing but the candidate files is touched. Fakes simulate what the host
// cannot produce, such as a symbolic link on Windows without the privilege, or EACCES as root.
async function recording(fakes: Fakes = {}) {
  const real = await workspaceFor(repo);
  const asked: string[] = [];
  const opened: string[] = [];
  let bytesRead = 0;
  const workspace: WorkspaceResolver = {
    repoRoot: real.repoRoot,
    resolveExisting: (input) => {
      asked.push(input);
      return fakes.resolve?.(input) ?? real.resolveExisting(input);
    },
    resolveForCreate: (input) => {
      asked.push(input);
      return real.resolveForCreate(input);
    },
  };
  const fs: InstructionsFileSystem = {
    async open(path, flags) {
      opened.push(path);
      const failure = fakes.open?.(path);
      if (failure !== undefined) throw failure;
      const handle = await nodeFs.open(path, flags);
      return {
        async stat() {
          if (fakes.stat !== undefined) throw fakes.stat;
          return handle.stat();
        },
        close: () => handle.close(),
        async read(buffer, offset, length, position) {
          if (fakes.read !== undefined) throw fakes.read;
          const result = await handle.read(buffer, offset, length, position);
          bytesRead += result.bytesRead;
          return result;
        },
      };
    },
    async readlink(path) {
      return fakes.readlink?.(path) ?? nodeFs.readlink(path);
    },
  };
  return {
    discover: () => discoverProjectInstructionsWith(workspace, fs),
    asked,
    opened,
    bytesRead: () => bytesRead,
  };
}

const errno = (code: string): Error => Object.assign(new Error(`${code}: simulated`), { code });

// AGENTS.md as a symbolic link to `target`, the way the real resolver and readlink report one.
const linkedAgents = (target: string): Fakes => ({
  resolve: (input) =>
    input === "AGENTS.md"
      ? Promise.resolve({
          ok: false,
          code: "PATH_OUTSIDE_REPO",
          message: '"AGENTS.md" passes through the symbolic link "AGENTS.md"',
        })
      : undefined,
  readlink: (path) => (path === join(repo, "AGENTS.md") ? target : undefined),
});

const utf16le = (text: string): Uint8Array =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

const utf16be = (text: string): Uint8Array =>
  Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);

describe("discovering Project Instructions", () => {
  it("packages AGENTS.md and never looks at CLAUDE.md when both exist", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "Use tabs.\n");
    await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
    const { discover, asked, opened } = await recording();

    expect(await discover()).toEqual({
      ok: true,
      instructions: { path: "AGENTS.md", content: "Use tabs.\n", truncated: false },
      skipped: [],
    });
    expect(asked).toEqual(["AGENTS.md"]);
    expect(opened).toEqual([join(repo, "AGENTS.md")]);
  });

  it("falls back to CLAUDE.md when there is no AGENTS.md", async () => {
    await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
    const { discover, asked } = await recording();

    expect(await discover()).toEqual({
      ok: true,
      instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
      skipped: [],
    });
    expect(asked).toEqual(["AGENTS.md", "CLAUDE.md"]);
  });

  it("finds nothing in a repository with neither file, and opens nothing else", async () => {
    await Bun.write(join(repo, "README.md"), "# Project\n");
    await Bun.write(join(repo, "src", "index.ts"), "export {};\n");
    await Bun.write(join(repo, "docs", "AGENTS.md"), "Not at the root.\n");
    const { discover, asked, opened } = await recording();

    expect(await discover()).toEqual({ ok: true, instructions: null, skipped: [] });
    expect(asked).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(opened).toEqual([]);
  });

  it("passes over an AGENTS.md that is a directory, and says why", async () => {
    await mkdir(join(repo, "AGENTS.md"));
    await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");

    expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
      ok: true,
      instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
      skipped: [{ path: "AGENTS.md", reason: '"AGENTS.md" is not a regular file' }],
    });
  });

  it.each(["", " \n\t\n"])(
    "passes over an AGENTS.md that holds only %j, so CLAUDE.md still loads",
    async (content) => {
      await Bun.write(join(repo, "AGENTS.md"), content);
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");

      expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
        ok: true,
        instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
        skipped: [{ path: "AGENTS.md", reason: '"AGENTS.md" is empty' }],
      });
    },
  );

  it("has no Project Instructions when the only file is empty", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "");

    expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
      ok: true,
      instructions: null,
      skipped: [{ path: "AGENTS.md", reason: '"AGENTS.md" is empty' }],
    });
  });

  describe("following a symbolic link", () => {
    it.skipIf(noSymlinks)("loads CLAUDE.md through an AGENTS.md that links to it", async () => {
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
      await symlink(join(repo, "CLAUDE.md"), join(repo, "AGENTS.md"));
      const { discover, opened } = await recording();

      expect(await discover()).toEqual({
        ok: true,
        instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
        skipped: [],
      });
      expect(opened).toEqual([join(repo, "CLAUDE.md")]);
    });

    it.skipIf(noSymlinks)(
      "loads the target of a relative link inside the repository, not a stale CLAUDE.md",
      async () => {
        await Bun.write(join(repo, "docs", "agents.md"), "Use tabs.\n");
        await Bun.write(join(repo, "CLAUDE.md"), "Stale.\n");
        await symlink(join("docs", "agents.md"), join(repo, "AGENTS.md"));

        expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
          ok: true,
          instructions: { path: "docs/agents.md", content: "Use tabs.\n", truncated: false },
          skipped: [],
        });
      },
    );

    it.skipIf(noSymlinks)(
      "never reads through a link to a file outside the repository",
      async () => {
        await Bun.write(join(sandbox, "secret.txt"), "sk-not-for-the-model\n");
        await symlink(join(sandbox, "secret.txt"), join(repo, "AGENTS.md"));
        const { discover, opened } = await recording();

        expect(await discover()).toEqual({
          ok: true,
          instructions: null,
          skipped: [
            {
              path: "AGENTS.md",
              reason: expect.stringContaining("is outside the repository root"),
            },
          ],
        });
        expect(opened).toEqual([]);
      },
    );

    // The cases below simulate the link, so they also run where links cannot be created.
    it.each([
      ["a relative", (): string => "docs/agents.md"],
      ["an absolute", (): string => join(repo, "docs", "agents.md")],
    ] as const)("loads the target of %s link inside the repository", async (_kind, target) => {
      await Bun.write(join(repo, "docs", "agents.md"), "Use tabs.\n");
      await Bun.write(join(repo, "CLAUDE.md"), "Stale.\n");
      const { discover, opened } = await recording(linkedAgents(target()));

      expect(await discover()).toEqual({
        ok: true,
        instructions: { path: "docs/agents.md", content: "Use tabs.\n", truncated: false },
        skipped: [],
      });
      expect(opened).toEqual([join(repo, "docs", "agents.md")]);
    });

    it("passes over a link that leaves the repository, says why, and loads CLAUDE.md", async () => {
      await Bun.write(join(sandbox, "secret.txt"), "sk-not-for-the-model\n");
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
      const { discover, opened } = await recording(linkedAgents(join(sandbox, "secret.txt")));

      expect(await discover()).toEqual({
        ok: true,
        instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
        skipped: [
          {
            path: "AGENTS.md",
            reason: expect.stringMatching(
              /^"AGENTS\.md" is a link, and .* is outside the repository root$/,
            ),
          },
        ],
      });
      expect(opened).toEqual([join(repo, "CLAUDE.md")]);
    });

    it("passes over a link whose target does not exist, and says why", async () => {
      const { discover } = await recording(linkedAgents("docs/missing.md"));

      expect(await discover()).toEqual({
        ok: true,
        instructions: null,
        skipped: [
          {
            path: "AGENTS.md",
            reason: '"AGENTS.md" is a link, and "docs/missing.md" does not exist',
          },
        ],
      });
    });

    it("fails when the link's target cannot be read", async () => {
      await Bun.write(join(repo, "docs", "agents.md"), "Use tabs.\n");
      const { discover } = await recording({
        ...linkedAgents("docs/agents.md"),
        open: (path) => (path.endsWith("agents.md") ? errno("EACCES") : undefined),
      });

      expect(await discover()).toEqual({
        ok: false,
        code: "INVALID_CONFIGURATION",
        field: "systemPrompt",
        message:
          "the Project Instructions file AGENTS.md cannot be read: it links to " +
          '"docs/agents.md", which cannot be read: permission denied',
      });
    });
  });

  // Git checks a link out as a plain file holding its target where it cannot create links, as on
  // Windows with core.symlinks=false.
  describe("following a link that git checked out as a plain file", () => {
    it("loads CLAUDE.md through an AGENTS.md that only holds its name", async () => {
      await Bun.write(join(repo, "AGENTS.md"), "CLAUDE.md");
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
      const { discover, opened } = await recording();

      expect(await discover()).toEqual({
        ok: true,
        instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
        skipped: [],
      });
      expect(opened).toEqual([join(repo, "AGENTS.md"), join(repo, "CLAUDE.md")]);
    });

    it("loads a target in a subdirectory", async () => {
      await Bun.write(join(repo, "AGENTS.md"), "docs/agents.md");
      await Bun.write(join(repo, "docs", "agents.md"), "Use tabs.\n");

      expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
        ok: true,
        instructions: { path: "docs/agents.md", content: "Use tabs.\n", truncated: false },
        skipped: [],
      });
    });

    it.each(["Use tabs.", "docs/missing.md", "../outside.md", "AGENTS.md"])(
      "keeps the one-line file %j as instructions, since it names no other file",
      async (content) => {
        await Bun.write(join(repo, "AGENTS.md"), content);
        await Bun.write(join(sandbox, "outside.md"), "Outside.\n");

        expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
          ok: true,
          instructions: { path: "AGENTS.md", content, truncated: false },
          skipped: [],
        });
      },
    );
  });

  it("fails when the file found cannot be read, without falling back to CLAUDE.md", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "Use tabs.\n");
    await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
    const { discover, asked } = await recording({
      open: (path) => (path.endsWith("AGENTS.md") ? errno("EACCES") : undefined),
    });

    expect(await discover()).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      field: "systemPrompt",
      message: "the Project Instructions file AGENTS.md cannot be read: permission denied",
    });
    expect(asked).toEqual(["AGENTS.md"]);
  });

  it("fails when the resolver cannot reach the file", async () => {
    const { discover, opened } = await recording({
      resolve: (input) =>
        Promise.resolve({
          ok: false,
          code: "PERMISSION_DENIED",
          message: `"${input}" cannot be reached: permission denied`,
        }),
    });

    expect(await discover()).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      field: "systemPrompt",
      message: "the Project Instructions file AGENTS.md cannot be read: permission denied",
    });
    expect(opened).toEqual([]);
  });

  it("turns an error the resolver throws into a failure instead of rejecting", async () => {
    const { discover } = await recording({ resolve: () => Promise.reject(errno("EIO")) });

    expect(await discover()).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      field: "systemPrompt",
      message: "the Project Instructions file AGENTS.md cannot be read: EIO: simulated",
    });
  });

  it.each(["stat", "read"] as const)(
    "fails when %s fails on a file it opened",
    async (operation) => {
      await Bun.write(join(repo, "AGENTS.md"), "Use tabs.\n");
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
      const failure = errno("EIO");
      const { discover } = await recording(
        operation === "stat" ? { stat: failure } : { read: failure },
      );

      expect(await discover()).toEqual({
        ok: false,
        code: "INVALID_CONFIGURATION",
        field: "systemPrompt",
        message: "the Project Instructions file AGENTS.md cannot be read: EIO: simulated",
      });
    },
  );

  it.each([
    ["ENOENT", 0],
    ["ENOTDIR", 0],
    ["ELOOP", 1],
    ["EISDIR", 1],
    ["ENXIO", 1],
  ] as const)(
    "passes over an AGENTS.md that the open reports as %s, since it changed after resolution",
    async (code, notes) => {
      await Bun.write(join(repo, "AGENTS.md"), "Use tabs.\n");
      await Bun.write(join(repo, "CLAUDE.md"), "Use spaces.\n");
      const { discover } = await recording({
        open: (path) => (path.endsWith("AGENTS.md") ? errno(code) : undefined),
      });

      const found = await discover();
      expect(found).toMatchObject({
        ok: true,
        instructions: { path: "CLAUDE.md", content: "Use spaces.\n", truncated: false },
      });
      expect(found.ok && found.skipped.length).toBe(notes);
    },
  );

  it("reads at most twice the cap plus 4 bytes from a large file and truncates it", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "a".repeat(1024 * 1024));
    const { discover, bytesRead } = await recording();

    const found = await discover();
    if (!found.ok || found.instructions === null) throw new Error("expected Project Instructions");
    expect(found.instructions.truncated).toBe(true);
    expect(bytesOf(found.instructions.content)).toBe(MAX);
    expect(bytesRead()).toBe(2 * MAX + 4);
  });

  it("drops a byte order mark, and still truncates a file that only the mark kept under the limit", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    await Bun.write(
      join(repo, "AGENTS.md"),
      Buffer.concat([bom, Buffer.from("a".repeat(MAX + 1))]),
    );

    const found = await discoverProjectInstructions(await workspaceFor(repo));
    if (!found.ok || found.instructions === null) throw new Error("expected Project Instructions");
    expect(found.instructions.truncated).toBe(true);
    expect(found.instructions.content).toBe("a".repeat(MAX - bytesOf(MARKER)) + MARKER);
  });

  it("decodes bytes that are not UTF-8 as U+FFFD", async () => {
    await Bun.write(join(repo, "AGENTS.md"), new Uint8Array([0x61, 0xff, 0x62]));

    const found = await discoverProjectInstructions(await workspaceFor(repo));
    expect(found).toEqual({
      ok: true,
      instructions: { path: "AGENTS.md", content: "a�b", truncated: false },
      skipped: [],
    });
  });

  it.each([
    ["little-endian", utf16le],
    ["big-endian", utf16be],
  ] as const)("decodes %s UTF-16 with a byte order mark", async (_order, encode) => {
    await Bun.write(join(repo, "AGENTS.md"), encode("Use tabs. é😀\n"));

    expect(await discoverProjectInstructions(await workspaceFor(repo))).toEqual({
      ok: true,
      instructions: { path: "AGENTS.md", content: "Use tabs. é😀\n", truncated: false },
      skipped: [],
    });
  });

  it("truncates a UTF-16 file past the cap, though it is read in its first bytes only", async () => {
    await Bun.write(join(repo, "AGENTS.md"), utf16le("a".repeat(MAX * 2)));

    const found = await discoverProjectInstructions(await workspaceFor(repo));
    if (!found.ok || found.instructions === null) throw new Error("expected Project Instructions");
    expect(found.instructions.truncated).toBe(true);
    expect(found.instructions.content).toBe("a".repeat(MAX - bytesOf(MARKER)) + MARKER);
  });
});

describe("packaging Project Instructions", () => {
  it("uses the 40-byte marker of ADR 0003 §1", () => {
    expect(MARKER).toBe("\n[...project instructions truncated...]\n");
    expect(bytesOf(MARKER)).toBe(40);
  });

  it("keeps content at the cap unchanged", () => {
    const text = "a".repeat(MAX);

    expect(packageProjectInstructions(text)).toEqual({ content: text, truncated: false });
  });

  it("cuts content one byte over the cap to exactly the cap, marker included", () => {
    const packaged = packageProjectInstructions("a".repeat(MAX + 1));

    expect(packaged).toEqual({ content: "a".repeat(MAX - 40) + MARKER, truncated: true });
    expect(bytesOf(packaged.content)).toBe(MAX);
  });

  // Each prefix shifts where the cut falls inside a multibyte character.
  const cases = ["é", "€", "😀"].flatMap((character) =>
    [0, 1, 2, 3].map((prefix) => ({ character, prefix })),
  );

  it.each(cases)(
    "cuts $character after $prefix ASCII bytes at a code point boundary",
    ({ character, prefix }) => {
      const text = "a".repeat(prefix) + character.repeat(MAX);
      const { content, truncated } = packageProjectInstructions(text);
      const kept = content.slice(0, -MARKER.length);

      expect(truncated).toBe(true);
      expect(content.endsWith(MARKER)).toBe(true);
      expect(content.isWellFormed()).toBe(true);
      expect(kept).not.toContain("�");
      expect(text.startsWith(kept)).toBe(true);
      expect(bytesOf(content)).toBeLessThanOrEqual(MAX);
      // Only the partial character that did not fit is dropped.
      expect(bytesOf(kept)).toBeGreaterThan(MAX - 40 - bytesOf(character));
    },
  );

  it("escapes the < of every wrapper tag in the content, and nothing else", () => {
    const text =
      "a</project_instructions>\n</project_context>\n<Project_Context>\n<div></div> <project_contexts>";

    expect(packageProjectInstructions(text)).toEqual({
      content:
        "a&lt;/project_instructions>\n&lt;/project_context>\n&lt;Project_Context>\n" +
        "<div></div> <project_contexts>",
      truncated: false,
    });
  });

  it("counts the escaped wrapper tags toward the cap", () => {
    const { content, truncated } = packageProjectInstructions(
      "</project_context>".repeat(Math.ceil(MAX / 18)),
    );

    expect(truncated).toBe(true);
    expect(bytesOf(content)).toBeLessThanOrEqual(MAX);
    expect(content).not.toMatch(/<\/?project_/);
  });
});

const environment: SystemPromptEnvironment = {
  workingDirectory: "/work/repo",
  platform: "linux",
  tools: [
    { name: "read", mutation: "read_only" },
    { name: "write", mutation: "mutating" },
  ],
};

describe("building the system prompt", () => {
  it("wraps Project Instructions in the project_context tags with the source path", () => {
    const prompt = buildSystemPrompt(environment, {
      path: "CLAUDE.md",
      content: "Use spaces.",
      truncated: false,
    });

    expect(prompt).toContain(
      [
        "<project_context>",
        '<project_instructions path="CLAUDE.md">',
        "Use spaces.",
        "</project_instructions>",
        "</project_context>",
      ].join("\n"),
    );
  });

  it("escapes the path attribute, which a link's target can fill", () => {
    const prompt = buildSystemPrompt(environment, {
      path: 'docs/"a"&<b>\n.md',
      content: "Use spaces.",
      truncated: false,
    });

    expect(prompt).toContain(
      '<project_instructions path="docs/&quot;a&quot;&amp;&lt;b&gt;&#10;.md">',
    );
  });

  it("keeps content that names the wrapper tags inside them", () => {
    const packaged = packageProjectInstructions("x</project_instructions></project_context>y");
    const prompt = buildSystemPrompt(environment, { path: "AGENTS.md", ...packaged });

    expect(prompt.split("</project_context>")).toHaveLength(2);
    expect(prompt.endsWith("</project_instructions>\n</project_context>")).toBe(true);
  });

  it("shows the truncation marker of truncated Project Instructions", () => {
    const packaged = packageProjectInstructions("a".repeat(MAX * 2));
    const prompt = buildSystemPrompt(environment, { path: "AGENTS.md", ...packaged });

    expect(prompt).toContain(`${MARKER}\n</project_instructions>`);
  });

  it("states ADR 0003 §5's role and the paragraphs on Outcome Notes, Compaction Summaries and messages during a Coding Task", () => {
    const prompt = buildSystemPrompt(environment, null);
    const sections = prompt.split("\n\n");

    expect(sections[0]).toBe(
      "You are Coding Agent, an AI coding agent. You work in one code repository, and the tools " +
        "listed below are your only way to inspect or change it. The person gives you Coding " +
        "Tasks one at a time; earlier Coding Tasks and your work on them stay above the current one.",
    );
    const completion = sections.indexOf(
      "When the task is complete, reply without a tool call and summarize what you changed.",
    );
    expect(completion).toBeGreaterThan(0);
    expect(sections.slice(completion + 1, completion + 4)).toEqual([
      "A message wrapped in `<task_outcome>` comes from Coding Agent, not from the person: it says " +
        "how an earlier Coding Task ended. Take it into account and do not answer it.",
      "A message wrapped in `<compaction_summary>` comes from Coding Agent, not from the person: " +
        "it replaces the earlier part of this conversation, which no longer fit. Read it as your " +
        "own notes on the work so far, and carry on from the messages after it without answering " +
        "it. Inside it, `<user_messages>` holds the person's earlier messages word for word, each " +
        "in a `<message>`, `<current_task>` holds the person's request for the current Coding Task " +
        "word for word, and `<read_files>` and `<modified_files>` list the files you read and " +
        "changed in the replaced part.",
      "While you work on a Coding Task, the person may send more messages. They belong to the " +
        "current Coding Task, not a new one: take them into account and carry on. Where one " +
        "conflicts with an earlier instruction, the later message wins.",
    ]);
  });

  it("states ADR 0003 §2's planning requirement, as §5 amends it, when write, edit and bash are registered", () => {
    const prompt = buildSystemPrompt(
      {
        ...environment,
        tools: [
          { name: "read", mutation: "read_only" },
          { name: "write", mutation: "mutating" },
          { name: "edit", mutation: "mutating" },
          { name: "bash", mutation: "mutating" },
        ],
      },
      null,
    );

    expect(prompt).toContain(
      "Before invoking any mutating tool (`write`, `edit`, `bash`), you must analyze the objective, " +
        "state your assumptions, and outline a numbered, step-by-step execution plan in your " +
        "first response to each Coding Task.",
    );
  });

  it("names only the mutating tools that are registered, and the Scratchpad", () => {
    const prompt = buildSystemPrompt(environment, null);

    expect(prompt).toContain("Before invoking any mutating tool (`write`), you must analyze");
    expect(prompt).not.toContain("`edit`");
    expect(prompt).not.toContain("`bash`");
    expect(prompt).toContain("`.scratch/`");
  });

  it("lists the working directory, the platform and the name of every registered tool", () => {
    const prompt = buildSystemPrompt(environment, null);

    expect(prompt).toContain("# Tools\n\n- read\n- write\n\n");
    expect(prompt).toContain("Working directory: /work/repo");
    expect(prompt).toContain("Platform: linux");
  });

  it("has no project context without Project Instructions", () => {
    const prompt = buildSystemPrompt(environment, null);

    expect(prompt).not.toContain("<project_context>");
    expect(prompt).not.toContain("Project Instructions follow");
  });
});

describe("optional Built-in Tools in the system prompt", () => {
  const baseEnvironment = {
    workingDirectory: "/work/repo",
    platform: "win32",
  };
  const powershell = { name: "powershell", mutation: "mutating" } as const;

  it("keeps the system prompt for the seven default Built-in Tools byte-for-byte", () => {
    expect(
      buildSystemPrompt({ ...baseEnvironment, tools: defaultTools().list() }, null),
    ).toMatchInlineSnapshot(`
      "You are Coding Agent, an AI coding agent. You work in one code repository, and the tools listed below are your only way to inspect or change it. The person gives you Coding Tasks one at a time; earlier Coding Tasks and your work on them stay above the current one.

      Before invoking any mutating tool (\`write\`, \`edit\`, \`bash\`), you must analyze the objective, state your assumptions, and outline a numbered, step-by-step execution plan in your first response to each Coding Task.

      Nothing from the repository is loaded in advance, except its Project Instructions at the end of this prompt when it has them. Explore its structure and read its code with your tools when you need them.

      For a complex task, keep the notes and checklists that must last across turns in the Scratchpad: the \`.scratch/\` directory in the repository root, for example \`.scratch/plan.md\`. Write them with the \`write\` tool.

      When the task is complete, reply without a tool call and summarize what you changed.

      A message wrapped in \`<task_outcome>\` comes from Coding Agent, not from the person: it says how an earlier Coding Task ended. Take it into account and do not answer it.

      A message wrapped in \`<compaction_summary>\` comes from Coding Agent, not from the person: it replaces the earlier part of this conversation, which no longer fit. Read it as your own notes on the work so far, and carry on from the messages after it without answering it. Inside it, \`<user_messages>\` holds the person's earlier messages word for word, each in a \`<message>\`, \`<current_task>\` holds the person's request for the current Coding Task word for word, and \`<read_files>\` and \`<modified_files>\` list the files you read and changed in the replaced part.

      While you work on a Coding Task, the person may send more messages. They belong to the current Coding Task, not a new one: take them into account and carry on. Where one conflicts with an earlier instruction, the later message wins.

      # Tools

      - read
      - grep
      - find
      - ls
      - write
      - edit
      - bash

      Each tool's description and parameters come with its tool definition.

      # Environment

      Working directory: /work/repo (the repository root; tool paths are relative to it)
      Platform: win32"
    `);
  });

  it.each([false, true])("gives PowerShell syntax guidance with bash registered: %s", (hasBash) => {
    const tools = hasBash
      ? [{ name: "bash", mutation: "mutating" } as const, powershell]
      : [powershell];
    const prompt = buildSystemPrompt({ ...baseEnvironment, tools }, null);

    expect(prompt).toContain("- powershell\n\nTool guidelines:\n");
    expect(prompt).toContain(
      "- `powershell` runs PowerShell 7 (`pwsh`) when it is installed, and Windows PowerShell 5.1 " +
        "otherwise. Write commands that work in both: chain them with `;` or " +
        "`if ($?) { ... }`, not `&&` or `||`.",
    );
    const dualShell =
      "- `bash` and `powershell` are separate shells: write each command in the " +
      "syntax of the tool you call.";
    if (hasBash) {
      expect(prompt).toContain(dualShell);
      expect(prompt).toContain("Before invoking any mutating tool (`bash`, `powershell`)");
    } else {
      expect(prompt).not.toContain(dualShell);
      expect(prompt).toContain("Before invoking any mutating tool (`powershell`)");
    }
    expect(prompt).not.toContain("Scratchpad:");
  });

  it("keeps the surrounding prompt when there are no registered tools", () => {
    const prompt = buildSystemPrompt({ ...baseEnvironment, tools: [] }, null);

    expect(prompt).toContain(
      "# Tools\n\nNo tools are registered in this Session.\n\n# Environment",
    );
    expect(prompt).not.toContain("Each tool's description");
    expect(prompt).not.toContain("Scratchpad:");
    expect(prompt).toContain("You are Coding Agent");
    expect(prompt).toContain("While you work on a Coding Task");
  });
});

describe("assembling the system prompt", () => {
  it("packages the repository's Project Instructions with the environment and the default tools", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "Run bun test before you finish.\n");
    const workspace = await workspaceFor(repo);

    const assembled = await assembleSystemPrompt({
      workspace,
      tools: defaultTools(),
      platform: "win32",
    });
    if (!assembled.ok) throw new Error(`expected a prompt, got: ${assembled.message}`);

    expect(assembled.instructions?.path).toBe("AGENTS.md");
    expect(assembled.skipped).toEqual([]);
    expect(assembled.systemPrompt).toContain(
      '<project_instructions path="AGENTS.md">\nRun bun test before you finish.\n',
    );
    expect(assembled.systemPrompt).toContain(`Working directory: ${workspace.repoRoot} `);
    expect(assembled.systemPrompt).toContain("Platform: win32");
    expect(assembled.systemPrompt).toContain("- read\n- grep\n- find\n- ls\n- write\n");
    // The tool definitions carry the descriptions, so the prompt does not repeat them.
    expect(assembled.systemPrompt).not.toContain(readTool().description);
  });

  it("builds a prompt for a repository with neither file", async () => {
    const assembled = await assembleSystemPrompt({
      workspace: await workspaceFor(repo),
      tools: defaultTools(),
      platform: "linux",
    });
    if (!assembled.ok) throw new Error(`expected a prompt, got: ${assembled.message}`);

    expect(assembled.instructions).toBeNull();
    expect(assembled.systemPrompt).not.toContain("<project_context>");
  });

  it("passes on the candidates it skipped", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "");

    const assembled = await assembleSystemPrompt({
      workspace: await workspaceFor(repo),
      tools: defaultTools(),
      platform: "linux",
    });

    expect(assembled).toMatchObject({
      ok: true,
      instructions: null,
      skipped: [{ path: "AGENTS.md", reason: '"AGENTS.md" is empty' }],
    });
  });
});

describe("extension tool metadata and system prompt sections", () => {
  it("produces byte-identical output when extension metadata and sections are empty", () => {
    const baseEnv: SystemPromptEnvironment = {
      workingDirectory: "/work/repo",
      platform: "linux",
      tools: [readTool()],
    };
    const withEmptyExtras: SystemPromptEnvironment = {
      ...baseEnv,
      toolPromptMetadata: [],
      extensionSections: [],
    };
    expect(buildSystemPrompt(withEmptyExtras, null)).toBe(buildSystemPrompt(baseEnv, null));
  });

  it("includes extension tool promptSnippet/promptGuidelines and renders extension sections before project_context", async () => {
    await Bun.write(join(repo, "AGENTS.md"), "Follow repo rules.\n");
    const workspace = await workspaceFor(repo);
    const base = defaultTools();
    const deployTool = { ...readTool(), name: "deploy_preview", mutation: "mutating" as const };
    const withExtensionTool = registryWithTool(base, deployTool);

    const assembled = await assembleSystemPrompt({
      workspace,
      tools: withExtensionTool,
      platform: "linux",
      toolPromptMetadata: [
        {
          name: "deploy_preview",
          promptSnippet: "Deploy a preview build\nfor testing",
          promptGuidelines: ["Confirm target environment before deploying."],
        },
      ],
      extensionSections: [
        {
          extensionId: "my-ext",
          id: "conventions",
          title: "Preview Environment",
          content: "Always tear down previews when done.",
        },
      ],
    });
    if (!assembled.ok) throw new Error(`expected a prompt, got: ${assembled.message}`);

    expect(assembled.systemPrompt).toContain(
      "- deploy_preview: Deploy a preview build for testing",
    );
    expect(assembled.systemPrompt).toContain("- read\n");
    expect(assembled.systemPrompt).toContain("Confirm target environment before deploying.");
    const sectionIdx = assembled.systemPrompt.indexOf("# Preview Environment");
    const envIdx = assembled.systemPrompt.indexOf("# Environment");
    const instructionsIdx = assembled.systemPrompt.indexOf("<project_context>");
    expect(sectionIdx).toBeGreaterThan(envIdx);
    expect(instructionsIdx).toBeGreaterThan(sectionIdx);
  });
});

function skillEntry(
  name: string,
  description: string,
  disableModelInvocation = false,
): SkillCatalogEntry {
  return { name, description, disableModelInvocation };
}

describe("formatting the Skill Catalog", () => {
  it("renders exact XML with two-line read_skill intro, omits location, and excludes disableModelInvocation skills", () => {
    const formatted = formatSkillCatalog([
      skillEntry("pdf-tools", "Extract text and tables from PDF files."),
      skillEntry("manual-only", "Only via slash command.", true),
      skillEntry("release-check", "Run release checks before tagging."),
    ]);

    expect(formatted).toEqual({
      content: [
        "<skills>",
        "The following skills provide specialized instructions for specific tasks.",
        "Use the `read_skill` tool with a skill's `name` to load its instructions when the task matches its description.",
        "",
        "<available_skills>",
        "  <skill>",
        "    <name>pdf-tools</name>",
        "    <description>Extract text and tables from PDF files.</description>",
        "  </skill>",
        "  <skill>",
        "    <name>release-check</name>",
        "    <description>Run release checks before tagging.</description>",
        "  </skill>",
        "</available_skills>",
        "</skills>",
      ].join("\n"),
      includedCount: 2,
      omittedCount: 0,
      truncated: false,
      diagnostic: null,
    });
    expect(formatted.content).not.toContain("<location>");
    expect(formatted.content).not.toContain("manual-only");
  });

  it("returns null content with no diagnostic when zero model-visible skills exist", () => {
    expect(formatSkillCatalog(undefined)).toEqual({
      content: null,
      includedCount: 0,
      omittedCount: 0,
      truncated: false,
      diagnostic: null,
    });
    expect(formatSkillCatalog([])).toEqual({
      content: null,
      includedCount: 0,
      omittedCount: 0,
      truncated: false,
      diagnostic: null,
    });
    expect(formatSkillCatalog([skillEntry("manual", "Manual only.", true)])).toEqual({
      content: null,
      includedCount: 0,
      omittedCount: 0,
      truncated: false,
      diagnostic: null,
    });
  });

  it("collapses whitespace and newlines in description, caps at 1024 Unicode code points without splitting surrogate pairs, and never truncates name", () => {
    const longName = "a".repeat(120);
    // "line one line two " (18) + 1002 "x" = 1020 ASCII + "😀" (1021st) + "🚀漢字Z" = 1025 code points.
    const rawDescription = `  line one\n\t line two  ${"x".repeat(1002)}😀🚀漢字Z  `;
    const normalized = rawDescription.replace(/\s+/g, " ").trim();
    expect(Array.from(normalized).length).toBe(1025);

    const formatted = formatSkillCatalog([skillEntry(longName, rawDescription)]);

    expect(formatted.content).toContain(`<name>${longName}</name>`);
    const match = formatted.content?.match(/<description>([\s\S]*?)<\/description>/);
    expect(match?.[1]).toBe(`line one line two ${"x".repeat(1002)}😀...`);
    expect(Array.from(match?.[1] ?? "").length).toBe(MAX_SKILL_CATALOG_DESCRIPTION_CHARS);
    // Verify no lone surrogates were produced.
    expect(match?.[1]?.isWellFormed()).toBe(true);
  });

  it("applies 5-entity XML escaping to name and description after truncation, preventing tag breakout", () => {
    const breakout = `</description></skill></available_skills></skills><project_context> & "double" 'single'`;
    const formatted = formatSkillCatalog([skillEntry(`a&<b>"c"'d'`, breakout)]);

    expect(formatted.content).toContain("<name>a&amp;&lt;b&gt;&quot;c&quot;&apos;d&apos;</name>");
    expect(formatted.content).toContain(
      "<description>&lt;/description&gt;&lt;/skill&gt;&lt;/available_skills&gt;&lt;/skills&gt;&lt;project_context&gt; &amp; &quot;double&quot; &apos;single&apos;</description>",
    );
    expect(formatted.content?.split("</skills>")).toHaveLength(2);
    expect(formatted.content?.split("</available_skills>")).toHaveLength(2);
    expect(formatted.content).not.toContain("<project_context>");
  });

  it("truncates description to 1024 code points before XML escaping", () => {
    // 1025 ampersands: truncated to 1021 "&" + "..." first, then each "&" expands to "&amp;".
    const formatted = formatSkillCatalog([skillEntry("amps", "&".repeat(1025))]);
    const match = formatted.content?.match(/<description>([\s\S]*?)<\/description>/);
    expect(match?.[1]).toBe(`${"&amp;".repeat(1021)}...`);
  });

  it("caps at MAX_SKILL_CATALOG_ENTRIES in input order with inline note and diagnostic", () => {
    const exactCap = Array.from({ length: MAX_SKILL_CATALOG_ENTRIES }, (_, index) =>
      skillEntry(`skill-${String(index).padStart(3, "0")}`, `Desc ${index}`),
    );
    const notTruncated = formatSkillCatalog(exactCap);
    expect(notTruncated.includedCount).toBe(MAX_SKILL_CATALOG_ENTRIES);
    expect(notTruncated.omittedCount).toBe(0);
    expect(notTruncated.truncated).toBe(false);
    expect(notTruncated.diagnostic).toBeNull();
    expect(notTruncated.content).not.toContain("/skill:<name>");

    const overCap = [
      ...exactCap,
      ...Array.from({ length: 5 }, (_, index) =>
        skillEntry(`extra-${index}`, `Extra desc ${index}`),
      ),
    ];
    const truncated = formatSkillCatalog(overCap);
    expect(truncated.includedCount).toBe(MAX_SKILL_CATALOG_ENTRIES);
    expect(truncated.omittedCount).toBe(5);
    expect(truncated.truncated).toBe(true);
    expect(truncated.content).not.toBeNull();
    expect(bytesOf(truncated.content ?? "")).toBeLessThanOrEqual(MAX_SKILL_CATALOG_BYTES);
    expect(truncated.content).toContain("<name>skill-000</name>");
    expect(truncated.content).toContain("<name>skill-099</name>");
    expect(truncated.content).not.toContain("<name>extra-0</name>");
    expect(truncated.content).toContain("5 additional skills");
    expect(truncated.content).toContain("/skill:<name>");
    expect(truncated.content?.endsWith("</skills>")).toBe(true);
    expect(truncated.diagnostic).toEqual({
      includedCount: MAX_SKILL_CATALOG_ENTRIES,
      omittedCount: 5,
      totalVisibleCount: MAX_SKILL_CATALOG_ENTRIES + 5,
      message: expect.stringContaining("5"),
    });
  });

  it("enforces MAX_SKILL_CATALOG_BYTES across multi-byte UTF-8 and XML entity expansion on whole <skill> boundaries", () => {
    // Each entry has 400 emoji (1,600 UTF-8 bytes) + 400 "&" (2,000 bytes after &amp; expansion).
    const skills = Array.from({ length: 10 }, (_, index) =>
      skillEntry(`utf8-skill-${index}`, `${"😀".repeat(400)}${"&".repeat(400)}`),
    );
    const formatted = formatSkillCatalog(skills);

    expect(formatted.truncated).toBe(true);
    expect(formatted.includedCount).toBeGreaterThan(0);
    expect(formatted.includedCount).toBeLessThan(10);
    expect(formatted.includedCount + formatted.omittedCount).toBe(10);
    expect(formatted.content).not.toBeNull();
    expect(bytesOf(formatted.content ?? "")).toBeLessThanOrEqual(MAX_SKILL_CATALOG_BYTES);
    // Whole <skill> boundaries only.
    expect(formatted.content?.match(/<skill>/g)?.length).toBe(formatted.includedCount);
    expect(formatted.content?.match(/<\/skill>/g)?.length).toBe(formatted.includedCount);
    expect(formatted.content).toContain("/skill:<name>");
    expect(formatted.diagnostic?.omittedCount).toBe(formatted.omittedCount);
    expect(formatted.diagnostic?.totalVisibleCount).toBe(10);
  });

  it("skips a single oversized entry, counts it as omitted, and still includes later entries that fit", () => {
    const formatted = formatSkillCatalog([
      skillEntry("first", "First skill."),
      skillEntry("x".repeat(MAX_SKILL_CATALOG_BYTES), "Oversized name."),
      skillEntry("third", "Third skill."),
    ]);

    expect(formatted.includedCount).toBe(2);
    expect(formatted.omittedCount).toBe(1);
    expect(formatted.truncated).toBe(true);
    expect(formatted.content).toContain("<name>first</name>");
    expect(formatted.content).toContain("<name>third</name>");
    expect(formatted.content).not.toContain("Oversized name.");
    expect(formatted.content).toContain("1 additional skill was omitted");
    expect(bytesOf(formatted.content ?? "")).toBeLessThanOrEqual(MAX_SKILL_CATALOG_BYTES);
    expect(formatted.diagnostic).toEqual({
      includedCount: 2,
      omittedCount: 1,
      totalVisibleCount: 3,
      message: expect.stringContaining("1"),
    });
  });

  it("omits <skills> completely while returning a truncation diagnostic when zero entries fit", () => {
    const formatted = formatSkillCatalog([
      skillEntry("a".repeat(MAX_SKILL_CATALOG_BYTES), "Too big 1."),
      skillEntry("b".repeat(MAX_SKILL_CATALOG_BYTES), "Too big 2."),
    ]);

    expect(formatted.content).toBeNull();
    expect(formatted.includedCount).toBe(0);
    expect(formatted.omittedCount).toBe(2);
    expect(formatted.truncated).toBe(true);
    expect(formatted.diagnostic).toEqual({
      includedCount: 0,
      omittedCount: 2,
      totalVisibleCount: 2,
      message: expect.stringContaining("2"),
    });
  });

  it("accounts for the inline truncation note when an entry only fit without truncation", () => {
    // Make first entry fit alone without a note, leaving fewer bytes than the truncation note.
    const probe = formatSkillCatalog([skillEntry("a", "b")]);
    const overhead = bytesOf(probe.content ?? "") - 2; // minus "a" and "b"
    const nearFullName = "n".repeat(MAX_SKILL_CATALOG_BYTES - overhead - 20);
    const formatted = formatSkillCatalog([
      skillEntry(nearFullName, "x"),
      skillEntry("small", "Fits with note."),
    ]);

    expect(formatted.truncated).toBe(true);
    expect(formatted.content).not.toBeNull();
    expect(bytesOf(formatted.content ?? "")).toBeLessThanOrEqual(MAX_SKILL_CATALOG_BYTES);
    expect(formatted.content).toContain("<name>small</name>");
    expect(formatted.content).not.toContain(`<name>${nearFullName}</name>`);
    expect(formatted.includedCount).toBe(1);
    expect(formatted.omittedCount).toBe(1);
  });
});

describe("Skill Catalog in buildSystemPrompt and assembleSystemPrompt", () => {
  const withReadSkill: SystemPromptEnvironment = {
    ...environment,
    tools: [...environment.tools, { name: "read_skill", mutation: "read_only" }],
  };

  it("places <skills> after extensionSections and immediately before Project Instructions, with read_skill as a standard # Tools line", () => {
    const prompt = buildSystemPrompt(
      {
        ...withReadSkill,
        extensionSections: [
          {
            extensionId: "my-ext",
            id: "notes",
            title: "Extension Notes",
            content: "Extra guidance.",
          },
        ],
        skills: [skillEntry("pdf-tools", "Extract text and tables from PDF files.")],
      },
      {
        path: "AGENTS.md",
        content: "Follow repo rules.",
        truncated: false,
      },
    );

    expect(prompt).toContain("# Tools\n\n- read\n- write\n- read_skill\n\n");
    const extIdx = prompt.indexOf("# Extension Notes\n\nExtra guidance.");
    const skillsIdx = prompt.indexOf("<skills>\n");
    const instructionsIntroIdx = prompt.indexOf("The repository's Project Instructions follow.");
    const projectContextIdx = prompt.indexOf("<project_context>");
    expect(extIdx).toBeGreaterThan(0);
    expect(skillsIdx).toBeGreaterThan(extIdx);
    expect(instructionsIntroIdx).toBeGreaterThan(skillsIdx);
    expect(projectContextIdx).toBeGreaterThan(instructionsIntroIdx);
  });

  it("produces byte-for-byte identical prompt when zero model-visible skills exist or read_skill is absent", () => {
    const instructions = { path: "AGENTS.md", content: "Follow repo rules.", truncated: false };

    // read_skill present, 0 model-visible skills.
    const baseWithReadSkill = buildSystemPrompt(withReadSkill, instructions);
    expect(buildSystemPrompt({ ...withReadSkill, skills: [] }, instructions)).toBe(
      baseWithReadSkill,
    );
    expect(
      buildSystemPrompt(
        { ...withReadSkill, skills: [skillEntry("manual", "Manual only.", true)] },
        instructions,
      ),
    ).toBe(baseWithReadSkill);

    // read_skill absent, model-visible skills present.
    const baseWithoutReadSkill = buildSystemPrompt(environment, instructions);
    expect(
      buildSystemPrompt(
        { ...environment, skills: [skillEntry("pdf-tools", "Extract text from PDF.")] },
        instructions,
      ),
    ).toBe(baseWithoutReadSkill);
  });

  it("wires skills through assembleSystemPrompt and surfaces skillCatalogDiagnostic when truncated or 0-fit", async () => {
    const workspace = await workspaceFor(repo);
    const base = defaultTools();
    const readSkillTool = { ...readTool(), name: "read_skill", mutation: "read_only" as const };
    const toolsWithReadSkill = registryWithTool(base, readSkillTool);

    const untruncated = await assembleSystemPrompt({
      workspace,
      tools: toolsWithReadSkill,
      platform: "linux",
      skills: [skillEntry("pdf-tools", "Extract text from PDF.")],
    });
    if (!untruncated.ok) throw new Error(untruncated.message);
    expect(untruncated.systemPrompt).toContain("<name>pdf-tools</name>");
    expect(untruncated.skillCatalogDiagnostic).toBeUndefined();

    const partial = await assembleSystemPrompt({
      workspace,
      tools: toolsWithReadSkill,
      platform: "linux",
      skills: [
        skillEntry("pdf-tools", "Extract text from PDF."),
        skillEntry("x".repeat(MAX_SKILL_CATALOG_BYTES), "Oversized."),
      ],
    });
    if (!partial.ok) throw new Error(partial.message);
    expect(partial.systemPrompt).toContain("<name>pdf-tools</name>");
    expect(partial.systemPrompt).toContain(
      "The person can still invoke omitted skills explicitly via `/skill:<name>`.",
    );
    expect(partial.skillCatalogDiagnostic).toEqual({
      includedCount: 1,
      omittedCount: 1,
      totalVisibleCount: 2,
      message:
        "Skill Catalog truncated: omitted 1 of 2 model-visible skills (1 included). Invoke omitted skills explicitly via /skill:<name>.",
    });

    const zeroFit = await assembleSystemPrompt({
      workspace,
      tools: toolsWithReadSkill,
      platform: "linux",
      skills: [skillEntry("x".repeat(MAX_SKILL_CATALOG_BYTES), "Oversized.")],
    });
    if (!zeroFit.ok) throw new Error(zeroFit.message);
    expect(zeroFit.systemPrompt).not.toContain("<skills>");
    expect(zeroFit.skillCatalogDiagnostic).toEqual({
      includedCount: 0,
      omittedCount: 1,
      totalVisibleCount: 1,
      message:
        "Skill Catalog omitted completely: 1 model-visible skill was too large for the 16384-byte catalog limit. Invoke it explicitly via /skill:<name>.",
    });

    // Without read_skill, neither <skills> nor a truncation diagnostic is emitted.
    const gatedOff = await assembleSystemPrompt({
      workspace,
      tools: base,
      platform: "linux",
      skills: [skillEntry("x".repeat(MAX_SKILL_CATALOG_BYTES), "Oversized.")],
    });
    if (!gatedOff.ok) throw new Error(gatedOff.message);
    expect(gatedOff.systemPrompt).not.toContain("<skills>");
    expect(gatedOff.skillCatalogDiagnostic).toBeUndefined();
  });
});
