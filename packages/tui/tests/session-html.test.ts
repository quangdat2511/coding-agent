import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import * as main from "../src/index.ts";
import * as sessionHtml from "../src/session-html.ts";
import { renderSessionViewHtml, type SessionHtmlPage } from "../src/session-html.ts";
import type { SessionViewEntry } from "../src/types.ts";

const packageRoot = join(import.meta.dir, "..");

function render(
  sessionView: readonly SessionViewEntry[],
  page: Partial<SessionHtmlPage> = {},
): string {
  return renderSessionViewHtml({
    title: "Fix the date test",
    facts: [{ label: "Repository", value: "coding-agent" }],
    footer: "Exported by Coding Agent 0.5.0 (f2d17ff)",
    ...page,
    sessionView,
  });
}

const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function shownText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

function sections(html: string): { kind: string; body: string }[] {
  return [...html.matchAll(/<section class="entry ([a-z_]+)">(.*?)<\/section>/gs)].map(
    ([, kind = "", body = ""]) => ({ kind, body }),
  );
}

function rows(html: string): string[] {
  return [...html.matchAll(/<div class="row"[^>]*>(.*?)<\/div>/gs)].map(([, row = ""]) =>
    shownText(row),
  );
}

function shownRows(html: string, { checked }: { checked: boolean }): string[] {
  const state = checked ? ":checked" : ":not(:checked)";
  let shown = html;
  for (const [, when, name] of html.matchAll(
    /#[\w-]+(:checked|:not\(:checked\)) ~ main \.([\w-]+) \{ display: none; \}/g,
  )) {
    if (when !== state) continue;
    const block = new RegExp(`<div class="${name}">(?:<div class="row".*?</div>)*</div>`, "gs");
    shown = shown.replace(block, "");
  }
  return rows(shown);
}

describe("the @coding-agent/tui/session-html entry", () => {
  it("resolves from a dependent package and exports only the renderer", () => {
    const dependent = join(packageRoot, "..", "coding-agent");

    expect(Bun.resolveSync("@coding-agent/tui/session-html", dependent)).toBe(
      join(packageRoot, "src", "session-html.ts"),
    );
    expect(Object.keys(sessionHtml)).toEqual(["renderSessionViewHtml"]);
  });

  it("adds nothing to the main entry", () => {
    expect(Object.keys(main).sort()).toEqual(["formatCost", "formatTokens", "renderTui"]);
  });
});

describe("the page", () => {
  it("is one HTML document with a policy that allows only its own style", () => {
    const html = render([]);

    expect(html).toStartWith('<!DOCTYPE html>\n<html lang="en">');
    expect(html.trimEnd()).toEndWith("</html>");
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    );
    expect(html).not.toMatch(/<script|<link|<img|\bsrc=|\bhref=|url\(|@import/i);
  });

  it("heads the page with the title and the facts in their order, and ends with the footer", () => {
    const html = render([], {
      facts: [
        { label: "Session", value: "Fix the date test (0193f2c4)" },
        { label: "Repository", value: "coding-agent" },
      ],
    });

    expect(html).toContain("<title>Fix the date test</title>");
    expect(html).toContain("<h1>Fix the date test</h1>");
    expect(html).toContain(
      "<dl><dt>Session</dt><dd>Fix the date test (0193f2c4)</dd>" +
        "<dt>Repository</dt><dd>coding-agent</dd></dl>",
    );
    expect(html).toContain("<footer>Exported by Coding Agent 0.5.0 (f2d17ff)</footer>");
  });

  it("shows the note after the facts, and nothing in its place without one", () => {
    const note = "Extension results show as plain text.";

    expect(render([], { note })).toContain(`</dl><p class="note">${note}</p></header>`);
    expect(render([])).toContain("</dl></header>");
  });

  it("reads a tab or a line break in the header as a space", () => {
    const html = render([], { title: "Fix\tthe\ntest" });

    expect(html).toMatch(/<h1>Fix\sthe\stest<\/h1>/);
  });

  it("has no entry for an empty Session view", () => {
    expect(render([])).toContain("<main></main>");
  });
});

describe("an entry", () => {
  it.each<[SessionViewEntry, string[]]>([
    [
      { kind: "user", id: "u", text: "Fix the test.\nThen run it." },
      ["› Fix the test.", "  Then run it."],
    ],
    [
      {
        kind: "assistant",
        id: "a",
        status: "streaming",
        text: "I will read it.",
      },
      ["assistant [streaming]", "I will read it."],
    ],
    [
      {
        kind: "tool_call",
        id: "t",
        toolName: "bash",
        summary: "bun test",
        status: "failed",
        result: {
          content: "1 fail\n\n\tat dates.ts:3",
          isError: true,
          errorCode: "TOOL_EXIT_NONZERO",
          truncated: true,
        },
      },
      [
        "bash bun test [failed, TOOL_EXIT_NONZERO, truncated]",
        "  1 fail",
        "  ",
        "      at dates.ts:3",
      ],
    ],
    [
      { kind: "verification", id: "v", status: "succeeded", evidence: ["bun test: 12 passed"] },
      ["verification [succeeded]", "  bun test: 12 passed"],
    ],
    [{ kind: "notice", id: "n", text: "Run cancelled." }, ["Run cancelled."]],
    [
      { kind: "extension_message", id: "e", extensionId: "todo", text: "3 items left" },
      ["[todo] 3 items left"],
    ],
    [
      {
        kind: "outcome",
        id: "o",
        status: "failed",
        failure: { code: "MODEL_FAILURE", message: "HTTP 400." },
        workspaceChanged: true,
        partialChangesPossible: true,
      },
      [
        "run [failed, MODEL_FAILURE]",
        "  HTTP 400.",
        "  workspace changed, partial changes possible",
      ],
    ],
  ])("is a section of its kind with the rows of the Session view: %j", (entry, expected) => {
    const found = sections(render([entry]));

    expect(found.map(({ kind }) => kind)).toEqual([entry.kind]);
    expect(rows(found[0]?.body ?? "")).toEqual(expected);
  });

  it("follows the order of the Session view", () => {
    const html = render([
      { kind: "user", id: "u-1", text: "one" },
      { kind: "notice", id: "n-1", text: "two" },
      { kind: "user", id: "u-2", text: "three" },
    ]);

    expect(sections(html).map(({ kind, body }) => [kind, ...rows(body)])).toEqual([
      ["user", "› one"],
      ["notice", "two"],
      ["user", "› three"],
    ]);
  });
});

describe("text on the page", () => {
  const HOSTILE = `<script>alert(1)</script> & "double" 'single'`;
  const ESCAPED = "&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;double&quot; &#39;single&#39;";

  it("is escaped wherever it comes from", () => {
    const html = render(
      [
        { kind: "user", id: "u", text: HOSTILE },
        { kind: "assistant", id: "a", status: "completed", reasoning: HOSTILE, text: HOSTILE },
        {
          kind: "tool_call",
          id: "t-1",
          toolName: "bash",
          summary: HOSTILE,
          status: "succeeded",
          result: { content: HOSTILE, isError: false },
        },
        {
          kind: "tool_call",
          id: "t-2",
          toolName: "edit",
          summary: "a.ts",
          status: "succeeded",
          result: {
            content: "",
            isError: false,
            details: {
              kind: "edit_diff",
              rows: [{ kind: "addition", lineNumber: 1, text: HOSTILE }],
            },
          },
        },
        {
          kind: "tool_call",
          id: "t-3",
          toolName: "lint",
          summary: "",
          status: "succeeded",
          result: {
            content: "",
            isError: false,
            details: { kind: "extension_lines", lines: [[{ text: HOSTILE, tone: "accent" }]] },
          },
        },
        { kind: "verification", id: "v", status: "failed", evidence: [HOSTILE] },
        {
          kind: "compaction",
          id: "c",
          reason: "manual",
          status: "completed",
          notes: HOSTILE,
          readFiles: [HOSTILE],
          modifiedFiles: [HOSTILE],
        },
        { kind: "notice", id: "n", text: HOSTILE },
        { kind: "extension_message", id: "e", extensionId: HOSTILE, text: HOSTILE },
        {
          kind: "outcome",
          id: "o",
          status: "failed",
          failure: { code: HOSTILE, message: HOSTILE },
          workspaceChanged: false,
          partialChangesPossible: false,
        },
      ],
      {
        title: HOSTILE,
        facts: [{ label: HOSTILE, value: HOSTILE }],
        note: HOSTILE,
        footer: HOSTILE,
      },
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert(1)</");
    expect(html.split(ESCAPED)).toHaveLength(1 + 22);
  });

  it("has no terminal escape sequence or other control character", () => {
    const html = render([
      {
        kind: "tool_call",
        id: "t",
        toolName: "bash",
        summary: "bun test",
        status: "succeeded",
        result: {
          content:
            "\u001b[32m  2 pass\u001b[0m\n\u001b]8;;https://a.dev\u001b\\link\u001b]8;;\u001b\\ \u0000\u0085end",
          isError: false,
        },
      },
    ]);

    expect(rows(html)).toEqual(["bash bun test [succeeded]", "    2 pass", "  link end"]);
    expect(html).not.toMatch(/(?!\n)\p{Cc}/u);
  });

  it("keeps the text behind a link or window title that ends with BEL", () => {
    const html = render([
      toolCall({
        content:
          "before \u001b]8;;https://a.dev\u0007label\u001b]8;;\u0007 after\n\u001b]0;title\u0007ready",
        isError: false,
      }),
    ]);

    expect(rows(html).slice(1)).toEqual(["  before label after", "  ready"]);
    expect(html).not.toMatch(/(?!\n)\p{Cc}/u);
  });

  it("has no bidirectional control, which a browser would reorder the text by", () => {
    const html = render(
      [
        toolCall({
          content: "rm -rf /tmp/x\u202e\u2066evil\u2069\u202c\u001b[31m!\u001b[0m",
          isError: false,
        }),
      ],
      { title: "fix \u202etoh\u202c login" },
    );

    expect(rows(html)).toContain("  rm -rf /tmp/xevil!");
    expect(html).toContain("<h1>fix toh login</h1>");
    expect(html).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
  });
});

const toolCall = (
  result: NonNullable<Extract<SessionViewEntry, { kind: "tool_call" }>["result"]>,
): SessionViewEntry => ({
  kind: "tool_call",
  id: "t",
  toolName: "edit",
  summary: "src/dates.ts",
  status: "succeeded",
  result,
});

describe("tones", () => {
  it("color an edit diff as the Session view does", () => {
    const html = render([
      toolCall({
        content: "Edited src/dates.ts",
        isError: false,
        details: {
          kind: "edit_diff",
          rows: [
            { kind: "context", lineNumber: 1, text: "a {" },
            { kind: "removal", lineNumber: 2, text: "  old" },
            { kind: "addition", lineNumber: 2, text: "  new" },
            { kind: "gap" },
          ],
        },
      }),
    ]);

    expect(rows(html)).toEqual([
      "edit src/dates.ts [succeeded]",
      "  1   a {",
      "  2 -   old",
      "  2 +   new",
      "    …",
    ]);
    expect(html).toContain('<span class="tone-meta">1 </span>  a {</div>');
    expect(html).toContain('<span class="tone-removed">-   old</span>');
    expect(html).toContain('<span class="tone-added">+   new</span>');
    expect(html).toContain('<span class="tone-meta">…</span>');
  });

  it("color the styled lines of an Extension Tool", () => {
    const html = render([
      toolCall({
        content: "1 warning",
        isError: false,
        details: {
          kind: "extension_lines",
          lines: [
            [{ text: "error ", tone: "error" }, { text: "in " }, { text: "a.ts", tone: "accent" }],
            [],
            [{ text: "unused", tone: "warning" }],
          ],
        },
      }),
    ]);

    expect(rows(html).slice(1)).toEqual(["  error in a.ts", "", "  unused"]);
    expect(html).toContain(
      '<span class="tone-error">error </span>in <span class="tone-accent">a.ts</span>',
    );
    expect(html).toContain('<span class="tone-warning">unused</span>');
  });

  it("each have a light and a dark color", () => {
    const html = render([]);
    const [light = "", dark = ""] = html.split("@media (prefers-color-scheme: dark)");

    for (const tone of ["added", "removed", "meta", "accent", "warning", "error"]) {
      expect(light).toMatch(new RegExp(`--${tone}: #[0-9a-f]{6};`));
      expect(dark).toMatch(new RegExp(`--${tone}: #[0-9a-f]{6};`));
      expect(html).toContain(`.tone-${tone} { color: var(--${tone}); }`);
    }
  });
});

describe("a row", () => {
  it("is never wrapped by the page, however long it is", () => {
    const line = "word ".repeat(20_000).trimEnd();
    const html = render([toolCall({ content: line, isError: false })]);

    expect(rows(html)).toEqual(["edit src/dates.ts [succeeded]", `  ${line}`]);
    expect(html).toContain("white-space: pre-wrap;");
    expect(html).toContain("overflow-wrap: anywhere;");
  });

  it("hangs under its first character when the browser wraps it", () => {
    const html = render([toolCall({ content: "top\n    nested", isError: false })]);

    expect(html).toContain('<div class="row">edit src/dates.ts [succeeded]</div>');
    expect(html).toContain(
      '<div class="row" style="--lead: 2ch"><span class="lead">  </span>top</div>',
    );
    expect(html).toContain(
      '<div class="row" style="--lead: 6ch"><span class="lead">      </span>nested</div>',
    );
  });

  it("hangs under a Coding Task's text rather than under its marker", () => {
    const html = render([{ kind: "user", id: "u", text: "Fix it.\nRun it." }]);

    expect(html).toContain(
      '<div class="row" style="--lead: 2ch"><span class="lead">› </span>Fix it.</div>',
    );
    expect(html).toContain(
      '<div class="row" style="--lead: 2ch"><span class="lead">  </span>Run it.</div>',
    );
  });

  it("counts the indentation behind an escape sequence and a tone", () => {
    const html = render([
      toolCall({ content: "\u001b[32m  2 pass\u001b[0m", isError: false }),
      toolCall({
        content: "",
        isError: false,
        details: { kind: "edit_diff", rows: [{ kind: "context", lineNumber: 7, text: "x" }] },
      }),
    ]);

    expect(html).toContain(
      '<div class="row" style="--lead: 4ch"><span class="lead">    </span>2 pass</div>',
    );
    expect(html).toContain(
      '<div class="row" style="--lead: 2ch"><span class="lead">  </span><span class="tone-meta">7 ',
    );
  });

  it("hangs under the indentation that several styled spans make up", () => {
    const html = render([
      toolCall({
        content: "",
        isError: false,
        details: {
          kind: "extension_lines",
          lines: [
            [
              { text: " ", tone: "meta" },
              { text: " ok", tone: "added" },
            ],
          ],
        },
      }),
    ]);

    expect(html).toContain(
      '<div class="row" style="--lead: 4ch"><span class="lead">    </span>' +
        '<span class="tone-added">ok</span></div>',
    );
  });

  it("keeps its height when it is blank", () => {
    const html = render([{ kind: "assistant", id: "a", status: "completed", text: "one\n\ntwo" }]);

    expect(html).toContain('<div class="row">one</div><div class="row"><br></div>');
    expect(render([toolCall({ content: "a\n\nb", isError: false })])).toContain(
      '<span class="lead">  </span><br></div>',
    );
  });
});

describe("a compaction", () => {
  const completed: Extract<SessionViewEntry, { kind: "compaction" }> = {
    kind: "compaction",
    id: "c",
    reason: "threshold",
    status: "completed",
    contextTokensBefore: 171_000,
    contextTokensAfter: 22_000,
    costUsd: 0.041,
    notes: "## Goal\n\n- Fix the clock.",
    readFiles: ["src/client.ts", "src/retry.ts"],
    modifiedFiles: ["src/client.ts"],
  };

  it("folds its notes and file lists under the line that counts them", () => {
    const [section] = sections(render([completed]));
    const [, before = "", summary = "", notes = ""] =
      section?.body.match(/^(.*)<details><summary[^>]*>(.*)<\/summary>(.*)<\/details>$/s) ?? [];

    expect(rows(before)).toEqual(["compaction [completed, automatic] 171k → 22k tokens · $0.041"]);
    expect(shownText(summary)).toBe("2 lines of notes, 2 files read, 1 modified");
    expect(rows(notes)).toEqual([
      "  ## Goal",
      "",
      "  - Fix the clock.",
      "  read: src/client.ts, src/retry.ts",
      "  modified: src/client.ts",
    ]);
    expect(notes).toContain('<span class="tone-meta">## Goal</span>');
  });

  it.each<[Partial<typeof completed>, string[]]>([
    [
      { reason: "overflow", notes: undefined },
      ["compaction [completed, overflow recovery] 171k → 22k tokens · $0.041"],
    ],
    [
      { reason: "manual", notes: " \n" },
      ["compaction [completed, manual] 171k → 22k tokens · $0.041"],
    ],
    [
      { status: "failed", failure: { message: "529 overloaded_error" }, costUsd: undefined },
      [
        "compaction [failed, automatic]",
        "  529 overloaded_error",
        "  Automatic compaction is off for the rest of this Coding Task; Overflow Recovery still runs.",
      ],
    ],
    [
      { status: "failed", reason: "manual", failure: { message: "529 overloaded_error" } },
      ["compaction [failed, manual] $0.041", "  529 overloaded_error"],
    ],
    [{ status: "cancelled", costUsd: undefined }, ["compaction [cancelled, automatic]"]],
  ])("without notes to show is plain rows: %j", (fields, expected) => {
    const html = render([{ ...completed, ...fields }]);

    expect(rows(html)).toEqual(expected);
    expect(html).not.toContain("<details>");
  });
});

describe("reasoning", () => {
  const assistant = (
    fields: Partial<Extract<SessionViewEntry, { kind: "assistant" }>> = {},
  ): SessionViewEntry => ({
    kind: "assistant",
    id: "a",
    status: "completed",
    reasoning: "The clock is fake.\n\nSo the date is too.",
    text: "I will read it.",
    ...fields,
  });

  it("is expanded at first, before the answer of its message", () => {
    const html = render([assistant()]);

    expect(html).toMatch(/<input type="checkbox"(?![^>]*\bchecked\b)[^>]*>/);
    expect(shownRows(html, { checked: false })).toEqual([
      "assistant [completed]",
      "  The clock is fake.",
      "  ",
      "  So the date is too.",
      "I will read it.",
    ]);
  });

  it("collapses to one line in each message that has some", () => {
    const html = render([
      assistant(),
      assistant({ id: "b", reasoning: undefined, text: "No thought." }),
      assistant({ id: "c", status: "cancelled", text: "" }),
    ]);

    expect(shownRows(html, { checked: true })).toEqual([
      "assistant [completed]",
      "  ▸ thinking",
      "I will read it.",
      "assistant [completed]",
      "No thought.",
      "assistant [cancelled]",
      "  ▸ thinking",
    ]);
  });

  it("has one button for all of it, which needs no script", () => {
    const html = render([assistant(), assistant({ id: "b" })]);
    const [, id] = html.match(/<input type="checkbox" id="([\w-]+)"/) ?? [];

    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html.match(/<label/g)).toHaveLength(1);
    expect(html).toContain(`for="${id}"`);
    expect(html).not.toMatch(/<script|\bon[a-z]+=/i);
  });

  it.each<[string, SessionViewEntry[]]>([
    ["no message", []],
    ["a message without any", [assistant({ reasoning: undefined })]],
    ["a message whose reasoning is blank", [assistant({ reasoning: " \n" })]],
  ])("has no button and no collapsed line on a page with %s", (_, sessionView) => {
    const html = render(sessionView);

    expect(html).not.toMatch(/<input|<label/);
    expect(html).not.toContain("▸ thinking");
  });
});
