import { afterEach, expect, it } from "bun:test";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { hint, mountOn, prompt, recordingHandlers, unmountTui, viewport } from "./support/tui.ts";

afterEach(unmountTui);

it.each([
  [
    "/debug",
    { debugLog: { path: "/logs/debug.json", counts: { errors: 1, collisions: 2, warnings: 0 } } },
    "Debug log written (1 error, 2 collisions, 0 warnings): /logs/debug.json",
  ],
  [
    "/bug-report",
    { bugReportPath: "/out.md" },
    "Bug Report written to /out.md. Review it before sharing.",
  ],
] as const)("shows the %s notice", async (command, result, text) => {
  const terminal = createTestTerminal(100, 24);
  const { handlers } = recordingHandlers({
    "session.submit": async () => ({ ok: true, handled: true, ...result }),
  });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(command, KEYS.enter);
  await tui.flush();
  expect(viewport(terminal)).toContain(text);
});
it.each([
  [
    "/debug",
    { code: "write_failed", errno: "EPERM" },
    "The Debug Log could not be written (EPERM).",
  ],
  [
    "/bug-report bad.txt",
    { code: "invalid_path" },
    "The Bug Report path must name a file that ends in .md.",
  ],
  ["/bug-report out.md", { code: "file_exists" }, "That file already exists; choose another path."],
] as const)("restores %s with its own refusal", async (command, reason, text) => {
  const terminal = createTestTerminal(100, 24);
  const { handlers } = recordingHandlers({ "session.submit": async () => ({ ok: false, reason }) });
  const tui = mountOn(terminal, { sessionView: [] }, handlers);
  await terminal.press(command, KEYS.enter);
  await tui.flush();
  expect(hint(terminal)).toBe(text);
  expect(prompt(terminal)).toBe(`› ${command}`);
});
