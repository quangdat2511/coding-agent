// Prototype for "Prototype the Project Trust dialog in the Full-screen TUI". Throwaway: never merged.
// Run: bun packages/tui/prototype-cda-472/trust-dialog.ts
// Variant A mounts the real TUI and dresses the existing select Extension Dialog as the Trust
// dialog. Variant B is a text mockup of a dedicated dialog with a body (root and resources).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { createTestTerminal } from "../tests/support/terminal.ts";
import { FRAME_COLUMNS, mountOn, recordingHandlers, unmountTui } from "../tests/support/tui.ts";

const OUT = join(import.meta.dir, "out");
mkdirSync(OUT, { recursive: true });
const WIDTHS = [120, 80, 50] as const;
const ROWS = 18;
const ROOT = "D:/work/acme-shop";
const RESOURCES = [
  {
    label: "Extensions",
    paths: [".coding-agent/extensions/deploy.ts", ".coding-agent/extensions/lint.ts"],
  },
  { label: "Repository Settings File", paths: [".coding-agent/settings.json"] },
  { label: "MCP servers (Group 2)", paths: [".coding-agent/mcp.json"] },
];
const OPTIONS = [
  { label: "Trust", value: "trust", description: "load them now and remember for this folder" },
  {
    label: "Trust this session only",
    value: "trust_session",
    description: "load them now, ask again next time",
  },
  { label: "Do not trust", value: "distrust", description: "keep them off and remember" },
];

async function variantA(columns: number): Promise<string> {
  const terminal = createTestTerminal(columns, ROWS);
  const { handlers } = recordingHandlers();
  const tui = mountOn(
    terminal,
    {
      sessionView: [
        {
          kind: "notice",
          id: "n-1",
          level: "warning",
          text: "Repository Extension skipped: this repository is not trusted (run /trust or pass --trust-project)",
        },
      ],
      pendingDialogs: [
        {
          dialogId: "trust",
          extensionId: "trust",
          kind: "select",
          title: `Trust ${ROOT}? It has ${RESOURCES.map((r) => r.label).join(", ")}`,
          options: OPTIONS,
        },
      ],
    } as never,
    handlers,
  );
  await tui.flush();
  const screen = terminal.screen().join("\n");
  await unmountTui();
  return screen;
}

function fit(text: string, width: number): string {
  if (stringWidth(text) <= width) return text + " ".repeat(width - stringWidth(text));
  let cut = text;
  while (stringWidth(`${cut}…`) > width) cut = cut.slice(0, -1);
  return `${cut}…`;
}

function variantB(columns: number): string {
  const inner = columns - FRAME_COLUMNS;
  const lines: string[] = [
    "Trust this folder?",
    `  ${ROOT}`,
    "It holds files that run code or change settings:",
    ...RESOURCES.flatMap((r) => [`  ${r.label}`, ...r.paths.map((p) => `    ${p}`)]),
    "Skills, Prompt Templates and AGENTS.md load either way.",
    "",
    ...OPTIONS.map(
      (o, i) => `${i === 0 ? "›" : " "} ${o.label}${columns >= 80 ? `  ${o.description}` : ""}`,
    ),
  ];
  const top = `╭${"─".repeat(columns - 2)}╮`;
  const keys = " ↑↓ choose · Enter pick · Esc decide later ";
  const bottom = `╰${keys.length + 2 <= columns - 2 ? `─${keys}${"─".repeat(columns - 4 - keys.length)}` : "─".repeat(columns - 2)}─╯`;
  return [top, ...lines.map((l) => `│ ${fit(l, inner)} │`), bottom].join("\n");
}

for (const columns of WIDTHS) {
  writeFileSync(join(OUT, `variant-a-${columns}.txt`), `${await variantA(columns)}\n`);
  writeFileSync(join(OUT, `variant-b-${columns}.txt`), `${variantB(columns)}\n`);
}
console.log(`wrote ${WIDTHS.length * 2} files to ${OUT}`);
