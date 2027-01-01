import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findRuntimeImportViolations,
  RUNTIME_IMPORT_ENTRIES,
  type RuntimeImportEntry,
} from "../check-runtime-imports.ts";

const repositoryRoot = join(import.meta.dir, "..", "..");
const roots: string[] = [];

async function repository(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "runtime-imports-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

function entryNamed(name: string): RuntimeImportEntry {
  const entry = RUNTIME_IMPORT_ENTRIES.find((candidate) => candidate.name === name);
  if (entry === undefined) throw new Error(`no runtime import entry named ${name}`);
  return entry;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("RUNTIME_IMPORT_ENTRIES", () => {
  it("checks the leaf packages, the Ink-free TUI entries, the headless path, the auth path, the export path, openSession, the rpc path, the SDK, the bug-report path and the one-shot path", () => {
    expect(RUNTIME_IMPORT_ENTRIES.map(({ name, path }) => [name, path])).toEqual([
      ["@coding-agent/ai", "packages/ai/src/index.ts"],
      ["@coding-agent/agent-core", "packages/agent-core/src/index.ts"],
      ["@coding-agent/tools", "packages/tools/src/index.ts"],
      ["@coding-agent/tui", "packages/tui/src/index.ts"],
      ["@coding-agent/ai/telemetry", "packages/ai/src/telemetry/index.ts"],
      ["@coding-agent/ai/telemetry/testing", "packages/ai/src/telemetry/testing/index.ts"],
      ["@coding-agent/tui/format", "packages/tui/src/format.ts"],
      ["@coding-agent/tui/session-html", "packages/tui/src/session-html.ts"],
      ["@coding-agent/tui/login-choice", "packages/tui/src/login-choice.ts"],
      ["coding-agent headless path", "packages/coding-agent/src/headless.ts"],
      ["coding-agent auth path", "packages/coding-agent/src/terminal-login.ts"],
      ["coding-agent export path", "packages/coding-agent/src/export-command.ts"],
      ["coding-agent openSession", "packages/coding-agent/src/open-session.ts"],
      ["coding-agent rpc path", "packages/coding-agent/src/rpc/command.ts"],
      ["@coding-agent/coding-agent/sdk", "packages/coding-agent/src/sdk/index.ts"],
      ["coding-agent bug-report path", "packages/coding-agent/src/bug-report.ts"],
      ["coding-agent one-shot path", "packages/coding-agent/src/one-shot.ts"],
    ]);
  });

  it("finds no forbidden runtime import in this repository", async () => {
    for (const entry of RUNTIME_IMPORT_ENTRIES) {
      expect(await findRuntimeImportViolations(repositoryRoot, entry)).toEqual([]);
    }
  }, 60_000);
});

describe("the headless path", () => {
  const headless = entryNamed("coding-agent headless path");

  it("may import the TUI format entry", async () => {
    const root = await repository({
      "packages/coding-agent/src/headless.ts":
        'import { formatTokens } from "@coding-agent/tui/format";\nexport const line = formatTokens;\n',
    });

    expect(await findRuntimeImportViolations(root, headless)).toEqual([]);
  });

  it("rejects the main TUI entry, even when another module of the path imports it", async () => {
    const root = await repository({
      "packages/coding-agent/src/headless.ts": 'export { formatTokens } from "./usage.ts";\n',
      "packages/coding-agent/src/usage.ts":
        'import { formatTokens } from "@coding-agent/tui";\nexport { formatTokens };\n',
    });

    const violations = await findRuntimeImportViolations(root, headless);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith("coding-agent headless path: forbidden runtime import: ");
    expect(violations[0]).toContain('"@coding-agent/tui"');
  });

  it("rejects the MCP client, also when it is loaded lazily", async () => {
    const root = await repository({
      "packages/coding-agent/src/headless.ts":
        'export const load = () => import("@modelcontextprotocol/client");\n',
    });

    const violations = await findRuntimeImportViolations(root, headless);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("@modelcontextprotocol/client");
  });
});

describe("the export path", () => {
  const exportPath = entryNamed("coding-agent export path");

  it("may import the Ink-free TUI entries", async () => {
    const root = await repository({
      "packages/coding-agent/src/export-command.ts":
        'export { formatTokens } from "@coding-agent/tui/format";\nexport { renderSessionViewHtml } from "@coding-agent/tui/session-html";\n',
    });

    expect(await findRuntimeImportViolations(root, exportPath)).toEqual([]);
  });

  it.each(["@coding-agent/tui", "ink", "react", "react/jsx-runtime"])(
    "rejects %s, even when another module of the path imports it",
    async (specifier) => {
      const root = await repository({
        "packages/coding-agent/src/export-command.ts": 'export * from "./session-export.ts";\n',
        "packages/coding-agent/src/session-export.ts": `import { page } from "${specifier}";\nexport const html = page;\n`,
      });

      const violations = await findRuntimeImportViolations(root, exportPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]).toStartWith("coding-agent export path: forbidden runtime import: ");
      expect(violations[0]).toContain(`"${specifier}"`);
    },
  );
});

describe("the SDK", () => {
  const sdk = entryNamed("@coding-agent/coding-agent/sdk");

  it("may import only node: modules, and types from anywhere", async () => {
    const root = await repository({
      "packages/coding-agent/src/sdk/index.ts": [
        'import { spawn } from "node:child_process";',
        'import type { Model } from "@coding-agent/ai";',
        "export const start = spawn;",
        "export type Chosen = Model;",
      ].join("\n"),
    });

    expect(await findRuntimeImportViolations(root, sdk)).toEqual([]);
  });

  it.each(["@coding-agent/tools", "@coding-agent/tui", "typebox", "bun", "bun:ffi"])(
    "rejects %s, even when another module imports it",
    async (specifier) => {
      const root = await repository({
        "packages/coding-agent/src/sdk/index.ts": 'export * from "./start.ts";\n',
        "packages/coding-agent/src/sdk/start.ts": `import { used } from "${specifier}";\nexport const start = used;\n`,
      });

      const violations = await findRuntimeImportViolations(root, sdk);

      expect(violations).toHaveLength(1);
      expect(violations[0]).toStartWith(
        "@coding-agent/coding-agent/sdk: forbidden runtime import: ",
      );
      expect(violations[0]).toContain(`"${specifier}"`);
    },
  );
});

describe("the Session Export entry", () => {
  const sessionHtml = entryNamed("@coding-agent/tui/session-html");

  it.each([
    ["Ink", 'import { Text } from "ink";\nexport const label = Text;\n', '"ink"'],
    [
      "a React subpath",
      'import { jsx } from "react/jsx-runtime";\nexport const render = jsx;\n',
      '"react/jsx-runtime"',
    ],
    [
      "a sibling package",
      'import { getModel } from "@coding-agent/ai";\nexport const model = getModel;\n',
      '"@coding-agent/ai"',
    ],
  ])("rejects %s reached through the row layouts", async (_, rows, specifier) => {
    const root = await repository({
      "packages/tui/src/session-html.ts": 'export * from "./rows.ts";\n',
      "packages/tui/src/rows.ts": rows,
    });

    const violations = await findRuntimeImportViolations(root, sessionHtml);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith("@coding-agent/tui/session-html: forbidden runtime import: ");
    expect(violations[0]).toContain(specifier);
  });
});

describe("findRuntimeImportViolations", () => {
  const format = entryNamed("@coding-agent/tui/format");

  it("rejects Ink imported by the format entry", async () => {
    const root = await repository({
      "packages/tui/src/format.ts": 'import { Text } from "ink";\nexport const label = Text;\n',
    });

    const violations = await findRuntimeImportViolations(root, format);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith("@coding-agent/tui/format: forbidden runtime import: ");
    expect(violations[0]).toContain('"ink"');
  });

  it("rejects React reached through a relative import of the format entry", async () => {
    const root = await repository({
      "packages/tui/src/format.ts": 'export { element } from "./element.ts";\n',
      "packages/tui/src/element.ts":
        'import { createElement } from "react";\nexport const element = createElement;\n',
    });

    const violations = await findRuntimeImportViolations(root, format);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('"react"');
  });

  it("rejects a React subpath such as the JSX runtime", async () => {
    const root = await repository({
      "packages/tui/src/format.ts":
        'import { jsx } from "react/jsx-runtime";\nexport const render = jsx;\n',
    });

    expect(await findRuntimeImportViolations(root, format)).toHaveLength(1);
  });

  it("accepts a format entry with no imports", async () => {
    const root = await repository({
      "packages/tui/src/format.ts":
        "export const formatTokens = (count: number) => String(count);\n",
    });

    expect(await findRuntimeImportViolations(root, format)).toEqual([]);
  });

  it("accepts Ink in the main TUI entry, which may import it", async () => {
    const root = await repository({
      "packages/tui/src/index.ts":
        'import { render } from "ink";\nexport const renderTui = render;\n',
    });

    expect(await findRuntimeImportViolations(root, entryNamed("@coding-agent/tui"))).toEqual([]);
  });

  it("rejects a runtime import of a sibling package from a leaf package", async () => {
    const root = await repository({
      "packages/agent-core/src/index.ts":
        'import { getModel } from "@coding-agent/ai";\nexport const model = getModel;\n',
    });

    const violations = await findRuntimeImportViolations(
      root,
      entryNamed("@coding-agent/agent-core"),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('"@coding-agent/ai"');
  });

  it("keeps a type-only sibling import, which Bun removes from the bundle", async () => {
    const root = await repository({
      "packages/agent-core/src/index.ts":
        'import type { Model } from "@coding-agent/ai";\nexport const models: Model[] = [];\n',
    });

    expect(await findRuntimeImportViolations(root, entryNamed("@coding-agent/agent-core"))).toEqual(
      [],
    );
  });

  it("reports an entry that does not bundle", async () => {
    const root = await repository({ "packages/tui/src/format.ts": "export const = ;\n" });

    const violations = await findRuntimeImportViolations(root, format);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith("@coding-agent/tui/format: failed to bundle");
  });
});

for (const name of ["@coding-agent/ai/telemetry", "@coding-agent/ai/telemetry/testing"]) {
  it(`${name} rejects external dependencies`, async () => {
    const entry = entryNamed(name);
    const imports = [
      "@coding-agent/tools",
      "openai",
      "@anthropic-ai/sdk",
      "typebox/value",
      "node:fs",
      "bun",
      "bun:test",
    ];
    const root = await repository({
      [entry.path]: imports.map((specifier) => `import "${specifier}";`).join("\n"),
    });
    const violations = await findRuntimeImportViolations(root, entry);
    for (const specifier of imports) expect(violations.join("\n")).toContain(specifier);
  });
}
