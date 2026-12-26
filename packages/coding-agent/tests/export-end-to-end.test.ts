// End-to-end test of Session export (ADR 0019): a long saved Session with every kind of compaction
// row, exported by `/export` in a real Coding Agent process on the interactive path and by the real
// `coding-agent export`, with CODING_AGENT_HOME in a temporary folder. A test runner has no
// terminal, so the interactive process runs fake-tui-process.ts, which is cli.ts with the TUI
// swapped for fakeTui.
//
// Whether the page opens in a browser with no console error and no network request is checked by
// hand (see the pull request of CDA-483): CI has no browser that a Bun test can drive.
import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { mounted, quit, startAgent, TEST_MS } from "./support/fake-tui-driver.ts";
import {
  LONG_SESSION_COMPACTIONS,
  LONG_SESSION_MODEL,
  LONG_SESSION_TASKS,
  longSessionLines,
} from "./support/long-session.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import { SAVED_SESSION_ID, writeSessionLines } from "./support/session-file.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const provider = ["--provider", LONG_SESSION_MODEL.provider, "--model", LONG_SESSION_MODEL.id];

const mainOf = (page: string) => page.match(/<main>.*<\/main>/s)?.[0] ?? "";
const sectionsOf = (page: string, kind: string) =>
  mainOf(page).match(new RegExp(`<section class="entry ${kind}">.*?</section>`, "gs")) ?? [];

describe("exporting a long Session with every kind of compaction", () => {
  it(
    "gives the same Session view from /export and from coding-agent export, every compaction row included",
    async () => {
      await withTemporaryDirectory(async (root) => {
        const home = join(root, "agent-home");
        const env = {
          GOOGLE_API_KEY: "sk-test-credential-value",
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(root, "cache"),
        };
        await writeSessionLines(
          sessionsFolder(home, root),
          SAVED_SESSION_ID,
          longSessionLines(SAVED_SESSION_ID, root),
        );

        const agent = startAgent([...provider, "--session", SAVED_SESSION_ID], { root, env }, []);
        let shown: readonly { kind: string; id: string }[] = [];
        let sessionNotices: readonly string[] = [];
        try {
          const resumed = await mounted(agent);
          expect(resumed.session.id).toBe(SAVED_SESSION_ID);
          // Session notices, such as the one that says resume rebuilt the system prompt, are not
          // stored, so they are not on the page (ADR 0019 §1).
          const isSessionNotice = ({ id }: { id: string }) => id.startsWith("coding-agent/notice-");
          shown = resumed.sessionView.filter((entry) => !isSessionNotice(entry));
          sessionNotices = resumed.sessionView.flatMap((entry) =>
            entry.kind === "notice" && isSessionNotice(entry) ? [entry.text] : [],
          );
          expect(sessionNotices).toEqual([expect.stringMatching(/^System prompt rebuilt/)]);
          expect(
            await agent.act("session.submit", { text: "/export pages/tui.html", kind: "steer" }),
          ).toEqual({ ok: true, handled: true, exportedPath: join(root, "pages", "tui.html") });
          await quit(agent);
        } finally {
          await agent.stop();
        }

        // The command reads the Session file that the interactive process saved.
        const exported = await runProcess(
          [...bunLikeShebang, cli, "export", SAVED_SESSION_ID, "--output", "pages/cli.html"],
          { cwd: root, env },
        );
        expect(exported).toMatchObject({
          exitCode: 0,
          stdout: `${join(root, "pages", "cli.html")}\n`,
          stderr: "",
        });

        const tuiPage = await readFile(join(root, "pages", "tui.html"), "utf8");
        const cliPage = await readFile(join(root, "pages", "cli.html"), "utf8");
        // The Session has no Extension Tool, so the pages differ only in the header.
        expect(mainOf(cliPage)).toBe(mainOf(tuiPage));
        expect(cliPage).toContain("Extension results show as plain text.");

        // One section for each entry of the Session view that resume drew, in its order.
        const kinds = [...mainOf(tuiPage).matchAll(/<section class="entry (\w+)">/g)].map(
          ([, kind]) => kind,
        );
        expect(kinds).toEqual(shown.map(({ kind }) => kind));
        expect(sectionsOf(tuiPage, "user")).toHaveLength(LONG_SESSION_TASKS + 2);
        for (const text of sessionNotices) expect(tuiPage).not.toContain(text);

        const compactions = sectionsOf(tuiPage, "compaction");
        expect(compactions).toHaveLength(LONG_SESSION_COMPACTIONS.length);
        LONG_SESSION_COMPACTIONS.forEach((compaction, index) => {
          const section = compactions[index] ?? "";
          expect(section).toContain(`compaction [${compaction.status}, ${compaction.reason}]`);
          if ("notes" in compaction) {
            // The notes and the files fold into a <details>, as Ctrl+O shows them in the view.
            expect(section).toContain("<details>");
            expect(section).toContain(compaction.notes);
            expect(section).toContain("docs/&lt;design&gt;.md");
            expect(section).not.toContain("Ctrl+O");
          } else {
            expect(section).not.toContain("<details>");
          }
          if ("failure" in compaction) expect(section).toContain(compaction.failure);
        });

        // Text stays text, and the page loads nothing (ADR 0019 §6).
        for (const page of [tuiPage, cliPage]) {
          expect(page).toContain(
            `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
          );
          expect(page).toContain("fix &lt;login&gt; &amp; &quot;redirect&quot;");
          expect(page).not.toContain("<login>");
          expect(page).not.toMatch(/<script|<link|<img|<iframe|\ssrc=|\shref=|url\(|@import/i);
        }
      });
    },
    TEST_MS,
  );
});
