import { describe, expect, it } from "bun:test";
import { cp, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NAMED_TASK_FILE, NAMED_TASK_REPO } from "./support/named-task.ts";
import { onWindows } from "./support/platform.ts";
import { runProcess, withTemporaryDirectory } from "./support/process.ts";

const packageRoot = join(import.meta.dir, "..");
const cliBin = join(packageRoot, "src", "cli.ts");
const runtimeModulePath = join(packageRoot, "src", "extensions", "runtime.ts");
const childLauncherPath = join(packageRoot, "src", "child-launcher.ts");
const toolsIndexPath = join(packageRoot, "..", "tools", "src", "index.ts");
const SECRET = "sk-compiled-extension-secret";

async function compileExecutable(entry: string, outfile: string): Promise<string> {
  const build = await runProcess([
    process.execPath,
    "build",
    entry,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--compile-autoload-package-json",
    "--outfile",
    outfile,
  ]);
  if (build.exitCode !== 0) {
    throw new Error(`bun build --compile failed (exit ${build.exitCode}):\n${build.stderr}`);
  }
  return outfile;
}

async function writeLocalExportPackage(
  extDir: string,
  pkgName: string,
  exportName: string,
  exportValue: string,
): Promise<void> {
  const localPkgDir = join(extDir, "node_modules", pkgName);
  await mkdir(join(localPkgDir, "dist"), { recursive: true });
  await writeFile(
    join(localPkgDir, "package.json"),
    JSON.stringify({
      name: pkgName,
      type: "module",
      exports: { ".": "./dist/entry.js" },
    }),
  );
  await writeFile(
    join(localPkgDir, "dist", "entry.js"),
    `export const ${exportName} = ${JSON.stringify(exportValue)};\n`,
  );
}

function compiledRuntimeExtensionSource(version: "v1" | "v2"): string {
  return [
    'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
    'import { exportedTag } from "ext-local-pkg";',
    'import { helperVersion } from "./helper.ts";',
    "export default defineExtension({",
    '  id: "compiled-ext",',
    "  setup(api) {",
    "    api.registerSystemPromptSection({",
    '      id: "compiled-sec",',
    `      render: (c) => "${version}:" + exportedTag + ":" + helperVersion + ":" + c.reason,`,
    "    });",
    "    api.registerTool({",
    '      name: "compiled_tool",',
    `      description: "Compiled Extension Tool ${version}",`,
    "      parameters: Type.Object({}),",
    '      mutation: "read_only",',
    "      async execute() {",
    `        return { isError: false, content: "${version}:" + exportedTag + ":" + helperVersion };`,
    "      },",
    "    });",
    ...(version === "v2"
      ? [
          "    api.registerTool({",
          '      name: "compiled_tool_v2",',
          '      description: "Added on reload",',
          "      parameters: Type.Object({}),",
          '      mutation: "read_only",',
          '      async execute() { return { isError: false, content: "added-v2" }; },',
          "    });",
        ]
      : []),
    "  },",
    "});",
  ].join("\n");
}

function anthropicToolUseSse(toolName: string): string {
  return [
    "event: message_start",
    'data: {"type":"message_start","message":{"id":"msg_tool_01","type":"message","role":"assistant","content":[],"model":"claude-haiku-4-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":50,"output_tokens":1}}}',
    "",
    "event: content_block_start",
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_compiled_01","name":${JSON.stringify(toolName)},"input":{}}}`,
    "",
    "event: content_block_stop",
    'data: {"type":"content_block_stop","index":0}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":12}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    "",
  ].join("\n");
}

describe("Extensions API compiled-binary verification (CDA-220)", () => {
  it("loads an external .ts extension importing SDK + local node_modules exports and reloads on-disk edits cleanly in a compiled binary", async () => {
    await withTemporaryDirectory(async (directory) => {
      const v2Source = compiledRuntimeExtensionSource("v2");
      const harnessEntry = join(directory, "compiled-runtime-harness.ts");
      await writeFile(
        harnessEntry,
        [
          'import { writeFileSync } from "node:fs";',
          `import { createConfiguredChildLauncher } from ${JSON.stringify(childLauncherPath)};`,
          `import { createStartupExtensionRuntime } from ${JSON.stringify(runtimeModulePath)};`,
          `import { createDefaultTools, createToolAcquirer, createWorkspaceResolver } from ${JSON.stringify(toolsIndexPath)};`,
          "",
          "const [repoRoot, extDir, extFile, helperFile, homeDir] = process.argv.slice(2);",
          "if (!repoRoot || !extDir || !extFile || !helperFile || !homeDir) {",
          '  throw new Error("missing arguments");',
          "}",
          "const workspace = await createWorkspaceResolver(repoRoot);",
          "if (!workspace.ok) throw new Error(workspace.message);",
          "const configured = createConfiguredChildLauncher();",
          "if (!configured.ok) throw new Error(configured.message);",
          "const baseTools = createDefaultTools(",
          "  configured.launcher,",
          "  createToolAcquirer({ launcher: configured.launcher, env: {} }),",
          ");",
          "",
          "const executeCompiledTool = async (registry: ReturnType<typeof createDefaultTools>) => {",
          '  const tool = registry.get("compiled_tool");',
          "  if (!tool) return undefined;",
          "  return tool.execute(",
          '    { toolName: "compiled_tool", input: {}, mutation: "read_only" },',
          "    { workspace: workspace.workspace, signal: new AbortController().signal },",
          "  );",
          "};",
          "",
          "const runtime = await createStartupExtensionRuntime({",
          '  mode: "interactive",',
          '  sessionId: "compiled-session-1",',
          "  codingAgentHome: homeDir,",
          "  repoRoot: workspace.workspace.repoRoot,",
          "  cwd: repoRoot,",
          "  noExtensions: true,",
          "  cliExtensions: [extDir],",
          "  redact: (text) => text,",
          "  cancelRun: async () => false,",
          "});",
          "if (runtime.fatalError) throw new Error(runtime.fatalError);",
          "const prepared = await runtime.binding!.prepare({ workspace: workspace.workspace, baseTools });",
          "if (!prepared.ok) throw new Error(prepared.message);",
          'await runtime.dispatchSessionStart("startup");',
          "",
          'const beforeSections = await prepared.active.renderSystemPromptSections("startup");',
          "const beforeSnap = prepared.active.snapshot();",
          "const beforeExec = await executeCompiledTool(beforeSnap.registry);",
          "",
          "// Edit both the extension entry and its relative helper on disk, then reload inside the compiled binary.",
          "writeFileSync(helperFile, 'export const helperVersion = \"helper-v2\";\\n');",
          `writeFileSync(extFile, ${JSON.stringify(v2Source)});`,
          "",
          'const reloaded = await runtime.reload("compiled-session-1");',
          'const afterSections = await prepared.active.renderSystemPromptSections("reload");',
          "const afterSnap = prepared.active.snapshot();",
          "const afterExec = await executeCompiledTool(afterSnap.registry);",
          "",
          'await runtime.shutdown("quit");',
          "console.log(JSON.stringify({",
          "  beforeSection: beforeSections[0]?.content,",
          "  beforeContent: beforeExec?.content,",
          '  beforeHasV2Tool: beforeSnap.registry.get("compiled_tool_v2") !== undefined,',
          "  reloadedIds: reloaded.loaded.map((entry) => entry.id),",
          "  reloadedFailed: reloaded.failed,",
          "  afterSection: afterSections[0]?.content,",
          "  afterContent: afterExec?.content,",
          '  afterHasV2Tool: afterSnap.registry.get("compiled_tool_v2") !== undefined,',
          "}));",
        ].join("\n"),
      );

      const outfile = await compileExecutable(
        harnessEntry,
        join(directory, onWindows ? "compiled-runtime.exe" : "compiled-runtime"),
      );

      // Place external .ts extension + local node_modules (with package.json `exports`) outside the repo.
      const repoRoot = join(directory, "repo");
      const homeDir = join(directory, "home");
      const extDir = join(directory, "ext-pkg");
      await mkdir(repoRoot, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await writeLocalExportPackage(extDir, "ext-local-pkg", "exportedTag", "pkg-exports-ok");

      const helperFile = join(extDir, "helper.ts");
      await writeFile(helperFile, 'export const helperVersion = "helper-v1";\n');

      const extFile = join(extDir, "index.ts");
      await writeFile(extFile, compiledRuntimeExtensionSource("v1"));

      const run = await runProcess([outfile, repoRoot, extDir, extFile, helperFile, homeDir], {
        cwd: directory,
      });
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        beforeSection: "v1:pkg-exports-ok:helper-v1:startup",
        beforeContent: "v1:pkg-exports-ok:helper-v1",
        beforeHasV2Tool: false,
        reloadedIds: ["compiled-ext"],
        reloadedFailed: [],
        afterSection: "v2:pkg-exports-ok:helper-v2:reload",
        afterContent: "v2:pkg-exports-ok:helper-v2",
        afterHasV2Tool: true,
      });
    });
  }, 60_000);

  it("compiles coding-agent CLI with CDA-220 autoload flags, loads an external .ts extension with local package.json exports, and executes its Extension Tool", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(await realpath(directory), "repo");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      const extDir = join(directory, "cli-ext");
      await writeLocalExportPackage(extDir, "cli-local-pkg", "label", "compiled-cli-exports-ok");
      await writeFile(
        join(extDir, "index.ts"),
        [
          'import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";',
          'import { label } from "cli-local-pkg";',
          "export default defineExtension({",
          '  id: "cli-compiled-ext",',
          "  setup(api) {",
          '    api.registerSystemPromptSection({ id: "cli-sec", render: () => label });',
          "    api.registerTool({",
          '      name: "cli_compiled_tool",',
          '      description: "Extension Tool from compiled CLI extension",',
          "      parameters: Type.Object({}),",
          '      mutation: "read_only",',
          "      async execute() { return { isError: false, content: label }; },",
          "    });",
          "  },",
          "});",
        ].join("\n"),
      );

      const textTurnFixture = await Bun.file(
        join(import.meta.dir, "fixtures", "anthropic", "text-turn.txt"),
      ).text();
      const capturedBodies: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          capturedBodies.push(await request.text());
          const body =
            capturedBodies.length === 1
              ? anthropicToolUseSse("cli_compiled_tool")
              : textTurnFixture;
          return new Response(body, {
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      try {
        const executable = await compileExecutable(
          cliBin,
          join(directory, onWindows ? "coding-agent.exe" : "coding-agent"),
        );
        const compiled = await runProcess(
          [
            executable,
            "run",
            "--task-file",
            NAMED_TASK_FILE,
            "--provider",
            "anthropic",
            "--model",
            "claude-haiku-4-5",
            "--approval-policy",
            "auto-approve",
            "--output-dir",
            "out-cli",
            "--repo-root",
            repoRoot,
            "--extension",
            extDir,
          ],
          {
            cwd: directory,
            env: { ANTHROPIC_API_KEY: SECRET, ANTHROPIC_BASE_URL: server.url.origin },
          },
        );
        expect(compiled.exitCode).toBe(0);
        const runJson = (await Bun.file(join(directory, "out-cli", "run.json")).json()) as {
          tools: string[];
          systemPrompt: string;
        };
        expect(runJson.tools).toContain("cli_compiled_tool");
        expect(runJson.systemPrompt).toContain("compiled-cli-exports-ok");
        // Turn 2 request must carry the tool_result returned by `cli_compiled_tool.execute()`.
        expect(capturedBodies).toHaveLength(2);
        expect(capturedBodies[1]).toContain("compiled-cli-exports-ok");
        expect(capturedBodies[1]).toContain("toolu_compiled_01");
      } finally {
        await server.stop(true);
      }
    });
  }, 60_000);
});
