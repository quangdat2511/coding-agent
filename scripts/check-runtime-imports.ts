import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "acorn";
import { simple } from "acorn-walk";

export interface RuntimeImportEntry {
  // How a violation names the entry.
  readonly name: string;
  // The entry module, relative to the repository root.
  readonly path: string;
  readonly target?: "browser" | "bun";
  // The module specifiers that the bundled entry must not import at runtime.
  readonly forbidden: readonly RegExp[];
}

const SIBLING_PACKAGE = /^@coding-agent\//;
const RENDERER = /^(?:ink|react)(?:\/|$)/;
const TUI_MAIN_ENTRY = /^@coding-agent\/tui$/;
const MCP_CLIENT = /^@modelcontextprotocol\//;
const NOT_A_NODE_MODULE = /^(?!node:)/;

const leafPackage = (name: string): RuntimeImportEntry => ({
  name: `@coding-agent/${name}`,
  path: `packages/${name}/src/index.ts`,
  forbidden: [SIBLING_PACKAGE],
});

// ADR 0004 §9: a leaf package imports its siblings for types only. ADR 0004 §10 (CDA-206): the
// TUI's format, session-html and login-choice entries, the headless path, `coding-agent auth`
// (CDA-626) and the export path never load Ink or React, and neither do `openSession`, which
// Clients without a TUI use too (ADR 0025 §2), RPC mode and One-shot mode. ADR 0021 §1.3: the
// headless path never loads the MCP client, not even lazily. `openSession` loads it, so that also
// keeps `coding-agent run` on a composition of its own.
export const RUNTIME_IMPORT_ENTRIES: readonly RuntimeImportEntry[] = [
  ...["ai", "agent-core", "tools", "tui"].map(leafPackage),
  // ADR 0023 §7. Relative modules are bundled, so neither entry needs any external import.
  ...["telemetry", "telemetry/testing"].map((path) => ({
    name: `@coding-agent/ai/${path}`,
    path: `packages/ai/src/${path}/index.ts`,
    // The Bun target elides side-effect imports of builtins such as bun:test.
    target: "browser" as const,
    forbidden: [/.+/],
  })),
  {
    name: "@coding-agent/tui/format",
    path: "packages/tui/src/format.ts",
    forbidden: [SIBLING_PACKAGE, RENDERER],
  },
  {
    name: "@coding-agent/tui/session-html",
    path: "packages/tui/src/session-html.ts",
    forbidden: [SIBLING_PACKAGE, RENDERER],
  },
  {
    name: "@coding-agent/tui/login-choice",
    path: "packages/tui/src/login-choice.ts",
    forbidden: [SIBLING_PACKAGE, RENDERER],
  },
  {
    name: "coding-agent headless path",
    path: "packages/coding-agent/src/headless.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER, MCP_CLIENT],
  },
  {
    name: "coding-agent auth path",
    path: "packages/coding-agent/src/terminal-login.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER],
  },
  {
    name: "coding-agent export path",
    path: "packages/coding-agent/src/export-command.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER],
  },
  {
    name: "coding-agent openSession",
    path: "packages/coding-agent/src/open-session.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER],
  },
  {
    name: "coding-agent rpc path",
    path: "packages/coding-agent/src/rpc/command.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER],
  },
  {
    name: "@coding-agent/coding-agent/sdk",
    path: "packages/coding-agent/src/sdk/index.ts",
    // The Bun target turns an import of "bun" into a read of `globalThis.Bun`.
    target: "browser",
    forbidden: [NOT_A_NODE_MODULE],
  },
  // ADR 0022 §9: standalone bug-report path loads no TUI, child process, or network modules.
  {
    name: "coding-agent bug-report path",
    path: "packages/coding-agent/src/bug-report.ts",
    forbidden: [
      TUI_MAIN_ENTRY,
      RENDERER,
      /^(?:node:)?child_process$/,
      /^(?:node:)?(?:http|http2|https|net|tls|dgram|dns)$/,
    ],
  },
  {
    name: "coding-agent one-shot path",
    path: "packages/coding-agent/src/one-shot.ts",
    forbidden: [TUI_MAIN_ENTRY, RENDERER],
  },
];

interface RuntimeImport {
  readonly specifier: string;
  readonly text: string;
}

function runtimeImports(code: string): RuntimeImport[] {
  const found: RuntimeImport[] = [];
  const add = (value: unknown, start: number, end: number): void => {
    if (typeof value === "string") found.push({ specifier: value, text: code.slice(start, end) });
  };
  simple(parse(code, { ecmaVersion: "latest", sourceType: "module" }), {
    ImportDeclaration(node) {
      add(node.source.value, node.start, node.end);
    },
    ExportNamedDeclaration(node) {
      if (node.source) add(node.source.value, node.start, node.end);
    },
    ExportAllDeclaration(node) {
      add(node.source.value, node.start, node.end);
    },
    ImportExpression(node) {
      if (node.source.type === "Literal") add(node.source.value, node.start, node.end);
    },
    CallExpression(node) {
      // Bun rewrites require() to an import.meta.require alias in Bun-target bundles.
      const callee = code.slice(node.callee.start, node.callee.end);
      const argument = node.arguments[0];
      if (
        /^(?:require|__require\d*|import\.meta\.require)$/.test(callee) &&
        argument?.type === "Literal"
      ) {
        add(argument.value, node.start, node.end);
      }
    },
  });
  return found;
}

// Bundles the entry and lists each runtime import of a forbidden module, or the bundling failure.
// Bun removes type-only imports, so any import left in the bundle is a runtime edge.
export async function findRuntimeImportViolations(
  root: string,
  entry: RuntimeImportEntry,
): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), "coding-agent-imports-"));
  try {
    const output = join(directory, "entry.js");
    // Third-party packages stay unbundled: only the entry's own code can import a forbidden module,
    // and bundling dependencies fails on optional peers that are not installed, such as Ink's
    // react-devtools-core. Relative imports are still bundled, so every module the entry reaches
    // is checked.
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        entry.path,
        "--target",
        entry.target ?? "bun",
        "--packages",
        "external",
        "--outfile",
        output,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (build.exitCode !== 0) {
      const reason = `${build.stdout.toString()}${build.stderr.toString()}`.trim();
      return [`${entry.name}: failed to bundle ${entry.path}: ${reason}`];
    }

    return runtimeImports(await Bun.file(output).text())
      .filter(({ specifier }) => entry.forbidden.some((pattern) => pattern.test(specifier)))
      .map(({ text }) => `${entry.name}: forbidden runtime import: ${text}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  let failed = false;
  for (const entry of RUNTIME_IMPORT_ENTRIES) {
    const violations = await findRuntimeImportViolations(root, entry);
    for (const violation of violations) console.error(violation);
    if (violations.length > 0) failed = true;
    else console.log(`${entry.name}: no forbidden runtime imports`);
  }
  if (failed) process.exitCode = 1;
}
