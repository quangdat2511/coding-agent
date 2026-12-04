// A hand check of the edit diff, not a test: opens the Full-screen TUI on a fixed Session view that
// holds edit diffs, so a person can look at the layout, the colors and the wrapping without a model
// or a provider key. Run it from the repository root in a terminal:
//
//   bun packages/tui/tests/support/diff-demo.ts
//
// PageUp, PageDown and the mouse wheel scroll. Esc twice quits. Make the terminal narrower or
// wider while it runs to see the layout change. NO_COLOR=1, TERM=dumb and CI=true turn the colors
// off, and the text stays the same.
import { renderTui, type TuiHandlers, type TuiModel } from "../../src/index.ts";

type Entry = TuiModel["sessionView"][number];
type ToolCall = Extract<Entry, { kind: "tool_call" }>;
type DiffRow = Extract<
  NonNullable<NonNullable<ToolCall["result"]>["details"]>,
  { kind: "edit_diff" }
>["rows"][number];

function edit(id: string, path: string, content: string, rows?: readonly DiffRow[]): Entry {
  return {
    kind: "tool_call",
    id,
    toolName: "edit",
    summary: path,
    status: "succeeded",
    result: {
      content,
      isError: false,
      ...(rows === undefined ? {} : { details: { kind: "edit_diff", rows } }),
    },
  };
}

const longLine =
  "  port: 8080, // Cổng mặc định, 日本語の説明, 👨‍👩‍👧 and a tail long enough to wrap";
// What the edit tool sends for a block of lines it replaced: the removed lines, then the added ones,
// as a diff shows them (packages/tools/src/edit-diff.ts).
const tall: DiffRow[] = [
  ...Array.from(
    { length: 20 },
    (_, index): DiffRow => ({
      kind: "removal",
      lineNumber: 100 + index,
      text: `const old${index} = ${index};`,
    }),
  ),
  ...Array.from(
    { length: 20 },
    (_, index): DiffRow => ({
      kind: "addition",
      lineNumber: 100 + index,
      text: `const next${index} = ${index};`,
    }),
  ),
];

const sessionView: Entry[] = [
  { kind: "user", id: "task", text: "Đổi cổng mặc định sang 8080 và sửa README" },
  { kind: "assistant", id: "assistant", text: "Tôi sẽ sửa config.ts.", status: "completed" },
  edit("edit-config", "/repo/config.ts", "(2 replacements applied)", [
    { kind: "context", lineNumber: 1, text: "export default {" },
    { kind: "removal", lineNumber: 2, text: "  port: 3000," },
    { kind: "addition", lineNumber: 2, text: longLine },
    { kind: "addition", lineNumber: 3, text: "\tindented with a tab, escape \u001b[31m, CR \r" },
    { kind: "addition", lineNumber: 4, text: "" },
    { kind: "context", lineNumber: 5, text: "};" },
    { kind: "gap" },
    { kind: "context", lineNumber: 98, text: "export const last = true;" },
    { kind: "truncated" },
  ]),
  edit("edit-readme", "/repo/README.md", '"/repo/README.md" (1 replacement applied)'),
  { kind: "notice", id: "notice", text: "A notice, in amber." },
  edit("edit-tall", "/repo/big.ts", "(20 replacements applied)", tall),
];

const handlers: TuiHandlers = {
  onAction(id) {
    if (id === "app.quit") {
      void tui.unmount().then(() => process.exit(0));
      return { ok: true } as never;
    }
    return Promise.resolve({
      ok: false,
      reason: { code: "failed", message: "This is a demo: it runs no model." },
    }) as never;
  },
};

const tui = renderTui({
  model: {
    sessionView,
    session: {
      id: "demo",
      name: "diff demo",
      root: process.cwd(),
      model: { provider: "demo", id: "none" },
    },
    queue: { items: [] },
  },
  handlers,
});
