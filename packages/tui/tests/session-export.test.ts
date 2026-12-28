import { afterEach, describe, expect, it } from "bun:test";
import { describeExportRefusal, describeSubmitRefusal } from "../src/replies.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { hint, mountOn, prompt, recordingHandlers, unmountTui, viewport } from "./support/tui.ts";

afterEach(unmountTui);

const FIRST: SessionViewEntry = { kind: "notice", id: "n-1", text: "first entry", tone: "meta" };

describe("the reply to /export", () => {
  it("shows where the page is in the Session view, under the newest entry", async () => {
    const terminal = createTestTerminal(80, 24);
    const { handlers } = recordingHandlers({
      "session.submit": async () => ({ ok: true, handled: true, exportedPath: "/work/page.html" }),
    });
    const tui = mountOn(terminal, { sessionView: [FIRST] }, handlers);
    await terminal.press("/export page.html", KEYS.enter);
    await tui.flush();
    expect(viewport(terminal).filter((row) => row !== "")).toEqual([
      "first entry",
      "Session exported to /work/page.html",
    ]);
    expect(prompt(terminal)).toBe("›");
  });

  it("words a refusal in the bottom border and puts the command back", async () => {
    const terminal = createTestTerminal(80, 24);
    const { handlers } = recordingHandlers({
      "session.submit": async () => ({ ok: false, reason: { code: "invalid_path" } }),
    });
    const tui = mountOn(terminal, { sessionView: [FIRST] }, handlers);
    await terminal.press("/export notes.txt", KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("The export path must name a file that ends in .html or .htm.");
    expect(prompt(terminal)).toBe("› /export notes.txt");
  });
});

describe("the words of the session.export refusals", () => {
  it.each([
    [{ code: "nothing_to_export" }, "There is nothing to export yet."],
    [{ code: "not_saved" }, "This Session is not being saved, so it cannot be exported."],
    [{ code: "invalid_path" }, "The export path must name a file that ends in .html or .htm."],
    [
      { code: "task_starting" },
      "A Coding Task is starting; export the Session once its Agent Run has started.",
    ],
    [{ code: "write_failed" }, "The page could not be written."],
    [{ code: "write_failed", errno: "EACCES" }, "The page could not be written (EACCES)."],
  ] as const)("words %p, also through session.submit", (reason, text) => {
    expect(describeExportRefusal(reason)).toBe(text);
    expect(describeSubmitRefusal(reason)).toBe(text);
  });

  it("words stopping", () => {
    expect(describeExportRefusal({ code: "stopping" })).toBe("Coding Agent is stopping.");
  });
});
