import { describe, expect, it } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createDefaultDiscoverySources,
  discoverExtensions,
} from "../../src/extensions/discovery.ts";
import { EXTENSIONS_SDK_SPECIFIER } from "../../src/extensions/host-plugin.ts";
import {
  type BuiltinExtensionDescriptor,
  deriveDefaultExtensionId,
  evictExtensionCaches,
  loadExtensions,
  validateExtensionId,
} from "../../src/extensions/loader.ts";
import { createPreProjectTrustGate } from "../../src/extensions/trust.ts";
import { withTemporaryDirectory } from "../support/process.ts";

describe("validateExtensionId (ADR 0011 §6.2)", () => {
  it("accepts plain and scoped npm user extension ids up to 128 chars", () => {
    expect(validateExtensionId("my-ext_1.0", "user-extension")).toEqual({ ok: true });
    expect(validateExtensionId("@acme/my-ext", "user-extension")).toEqual({ ok: true });
    expect(validateExtensionId("@org.1_a/Ext_2-beta.1", "user-extension")).toEqual({ ok: true });
  });

  it("rejects builtin: prefix on user extensions and accepts it on built-in extensions", () => {
    const userRes = validateExtensionId("builtin:mcp", "user-extension");
    expect(userRes.ok).toBe(false);
    if (!userRes.ok) {
      expect(userRes.reason).toContain("builtin:");
    }

    expect(validateExtensionId("builtin:mcp", "builtin")).toEqual({ ok: true });
    expect(validateExtensionId("not-builtin", "builtin").ok).toBe(false);
  });

  it("rejects empty, oversized (>128), and malformed ids", () => {
    expect(validateExtensionId("", "user-extension").ok).toBe(false);
    expect(validateExtensionId("bad id with spaces", "user-extension").ok).toBe(false);
    expect(validateExtensionId("a".repeat(65), "user-extension").ok).toBe(false);
    expect(validateExtensionId(`@${"a".repeat(70)}/${"b".repeat(60)}`, "user-extension").ok).toBe(
      false,
    );
  });
});

describe("loadExtensions (ADR 0011 §2, §6)", () => {
  it("resolves ids in precedence order (defineExtension.id -> package.json name -> file stem / dir name) and supports scoped npm ids", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(join(userExtDir, "01-explicit-id"), { recursive: true });
      await mkdir(join(userExtDir, "02-scoped-pkg"), { recursive: true });
      await mkdir(join(userExtDir, "03-dir-fallback"), { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(
        join(userExtDir, "01-explicit-id", "package.json"),
        JSON.stringify({ name: "pkg-name-overridden" }),
      );
      await Bun.write(
        join(userExtDir, "01-explicit-id", "index.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "explicit-id", setup() {} });',
        ].join("\n"),
      );

      await Bun.write(
        join(userExtDir, "02-scoped-pkg", "package.json"),
        JSON.stringify({ name: "@acme/scoped-ext" }),
      );
      await Bun.write(join(userExtDir, "02-scoped-pkg", "index.ts"), "export default () => {};\n");

      await Bun.write(
        join(userExtDir, "03-dir-fallback", "index.ts"),
        "export default () => {};\n",
      );

      await Bun.write(join(userExtDir, "04-file-stem.ts"), "export default () => {};\n");

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({ candidates: discovered.candidates });

      expect(result.failed).toEqual([]);
      expect(result.skipped).toEqual([]);
      expect(result.loaded.map((ext) => ext.id)).toEqual([
        "explicit-id",
        "@acme/scoped-ext",
        "03-dir-fallback",
        "04-file-stem",
      ]);
    });
  });

  it("derives id 'index' for a single-file extension named index.ts and directory name for directory index.ts (including custom sources without directoryName)", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(join(userExtDir, "my-dir-ext"), { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      const singleIndex = join(userExtDir, "index.ts");
      const dirIndex = join(userExtDir, "my-dir-ext", "index.ts");
      await Bun.write(singleIndex, "export default () => {};\n");
      await Bun.write(dirIndex, "export default () => {};\n");

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({ candidates: discovered.candidates });

      expect(result.failed).toEqual([]);
      expect(result.loaded.map((e) => e.id)).toEqual(["index", "my-dir-ext"]);

      // Custom #20 source omitting directoryName still distinguishes directory vs single-file index.ts.
      const canonicalDir = await realpath(join(userExtDir, "my-dir-ext"));
      const canonicalDirIndex = await realpath(dirIndex);
      const canonicalSingleIndex = await realpath(singleIndex);
      expect(
        deriveDefaultExtensionId({
          entryPath: dirIndex,
          canonicalPath: canonicalDirIndex,
          rootDir: canonicalDir,
          source: "user",
        }),
      ).toBe("my-dir-ext");
      expect(
        deriveDefaultExtensionId({
          entryPath: singleIndex,
          canonicalPath: canonicalSingleIndex,
          rootDir: canonicalSingleIndex,
          source: "user",
        }),
      ).toBe("index");
    });
  });

  it("rejects User Extensions claiming a builtin: id", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(
        join(userExtDir, "impersonator.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "builtin:mcp", setup() {} });',
        ].join("\n"),
      );

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({ candidates: discovered.candidates });

      expect(result.loaded).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.code).toBe("invalid_id");
      expect(result.failed[0]?.fatal).toBe(false);
      expect(result.failed[0]?.message).toContain("builtin:");
    });
  });

  it("enforces global id uniqueness: first-wins skip for auto-discovered, fail-fast fatal error for CLI --extension", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const cliFile = join(directory, "cli-dup.ts");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoExtDir, { recursive: true });

      const extSource = [
        `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
        'export default defineExtension({ id: "dup-id", setup() {} });',
      ].join("\n");

      await Bun.write(join(userExtDir, "first.ts"), extSource);
      await Bun.write(join(repoExtDir, "second.ts"), extSource);
      await Bun.write(cliFile, extSource);

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliFile],
        }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        trustGate: createPreProjectTrustGate({ trustRepoExtensions: true }),
      });

      expect(result.loaded.map((e) => ({ id: e.id, source: e.source }))).toEqual([
        { id: "dup-id", source: "user" },
      ]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.source).toBe("repo");
      expect(result.skipped[0]?.code).toBe("duplicate_extension_id");
      expect(result.skipped[0]?.reason).toContain("dup-id");
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.source).toBe("cli");
      expect(result.failed[0]?.code).toBe("duplicate_extension_id");
      expect(result.failed[0]?.fatal).toBe(true);
      expect(result.failed[0]?.message).toContain("dup-id");
    });
  });

  it("allows a later extension with the same id to load when the earlier extension fails setup", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const cliFallback = join(directory, "cli-fallback.ts");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(
        join(userExtDir, "01-broken.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "shared-id", setup() { throw new Error("init failed"); } });',
        ].join("\n"),
      );
      await Bun.write(
        cliFallback,
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "shared-id", setup() {} });',
        ].join("\n"),
      );

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliFallback],
        }),
      );
      const result = await loadExtensions({ candidates: discovered.candidates });

      expect(result.skipped).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.code).toBe("setup_failed");
      expect(result.loaded.map((e) => ({ id: e.id, source: e.source }))).toEqual([
        { id: "shared-id", source: "cli" },
      ]);
    });
  });

  it("skips replaceable built-in factories when replaced via defineExtension or package.json, and protects non-replaceable built-ins", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(join(userExtDir, "pkg-replacer"), { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(
        join(userExtDir, "def-replacer.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension({",
          '  id: "custom-mcp",',
          '  replaces: ["builtin:mcp", "builtin:core-locked"],',
          "  setup() {},",
          "});",
        ].join("\n"),
      );

      await Bun.write(
        join(userExtDir, "pkg-replacer", "package.json"),
        JSON.stringify({
          name: "pkg-replacer",
          codingAgent: {
            extensions: ["./index.ts"],
            replaces: ["builtin:search"],
          },
        }),
      );
      await Bun.write(join(userExtDir, "pkg-replacer", "index.ts"), "export default () => {};\n");

      const invoked: string[] = [];
      const builtins: BuiltinExtensionDescriptor[] = [
        {
          id: "builtin:mcp",
          replaceable: true,
          setup() {
            invoked.push("builtin:mcp");
          },
        },
        {
          id: "builtin:search",
          replaceable: true,
          setup() {
            invoked.push("builtin:search");
          },
        },
        {
          id: "builtin:core-locked",
          replaceable: false,
          setup() {
            invoked.push("builtin:core-locked");
          },
        },
        {
          id: "builtin:untouched",
          replaceable: true,
          setup() {
            invoked.push("builtin:untouched");
          },
        },
      ];

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        builtins,
      });

      expect(result.failed).toEqual([]);
      expect(invoked).toEqual(["builtin:core-locked", "builtin:untouched"]);
      expect(result.replacedBuiltins).toEqual(["builtin:mcp", "builtin:search"]);
      expect(result.loaded.map((e) => e.id)).toEqual([
        "builtin:core-locked",
        "builtin:untouched",
        "custom-mcp",
        "pkg-replacer",
      ]);
    });
  });

  it("keeps a replaceable built-in active when its replacer fails setup, and lets a fallback extension with the same id replace it", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      // Case A: sole replacer fails setup -> replaceable built-in is NOT lost
      await Bun.write(
        join(userExtDir, "01-failing-replacer.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension({",
          '  id: "same-mcp",',
          '  replaces: ["builtin:mcp"],',
          '  setup() { throw new Error("replacer failed"); },',
          "});",
        ].join("\n"),
      );

      let mcpInvokedCaseA = false;
      const discoveredA = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const resultA = await loadExtensions({
        candidates: discoveredA.candidates,
        builtins: [
          {
            id: "builtin:mcp",
            replaceable: true,
            setup() {
              mcpInvokedCaseA = true;
            },
          },
        ],
      });

      expect(mcpInvokedCaseA).toBe(true);
      expect(resultA.replacedBuiltins).toEqual([]);
      expect(resultA.loaded.map((e) => e.id)).toEqual(["builtin:mcp"]);
      expect(resultA.failed).toHaveLength(1);
      expect(resultA.failed[0]?.code).toBe("setup_failed");

      // Case B: A (id "same-mcp") fails setup, B (id "same-mcp", replaces ["builtin:mcp"]) commits
      // -> B loads AND builtin:mcp is skipped (single unified rule, never both active)
      await Bun.write(
        join(userExtDir, "02-healthy-replacer.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension({",
          '  id: "same-mcp",',
          '  replaces: ["builtin:mcp"],',
          "  setup() {},",
          "});",
        ].join("\n"),
      );

      let mcpInvokedCaseB = false;
      const discoveredB = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const resultB = await loadExtensions({
        candidates: discoveredB.candidates,
        builtins: [
          {
            id: "builtin:mcp",
            replaceable: true,
            setup() {
              mcpInvokedCaseB = true;
            },
          },
        ],
      });

      expect(mcpInvokedCaseB).toBe(false);
      expect(resultB.replacedBuiltins).toEqual(["builtin:mcp"]);
      expect(resultB.loaded.map((e) => e.id)).toEqual(["same-mcp"]);
      expect(resultB.failed).toHaveLength(1);
    });
  });

  it("does not allow a duplicate-id extension that will be skipped to suppress a replaceable built-in", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoExtDir, { recursive: true });

      await Bun.write(
        join(userExtDir, "01-winner.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "same-id", setup() {} });',
        ].join("\n"),
      );
      await Bun.write(
        join(repoExtDir, "02-dup-replacer.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension({ id: "same-id", replaces: ["builtin:mcp"], setup() {} });',
        ].join("\n"),
      );

      let builtinInvoked = false;
      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        trustGate: createPreProjectTrustGate({ trustRepoExtensions: true }),
        builtins: [
          {
            id: "builtin:mcp",
            replaceable: true,
            setup() {
              builtinInvoked = true;
            },
          },
        ],
      });

      expect(builtinInvoked).toBe(true);
      expect(result.replacedBuiltins).toEqual([]);
      expect(result.loaded.map((e) => e.id)).toEqual(["builtin:mcp", "same-id"]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.code).toBe("duplicate_extension_id");
    });
  });

  it("skips untrusted repo-local extensions without importing them, and loads them when trusted", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const markerFile = join(directory, "imported-marker.txt");
      await mkdir(repoExtDir, { recursive: true });

      await Bun.write(
        join(repoExtDir, "repo-ext.ts"),
        [
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(markerFile)}, "imported");`,
          "export default () => {};",
        ].join("\n"),
      );

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );

      // Default pre-#16 gate: fail-closed, module must NOT be imported
      const skippedResult = await loadExtensions({ candidates: discovered.candidates });
      expect(skippedResult.loaded).toEqual([]);
      expect(skippedResult.skipped).toHaveLength(1);
      expect(skippedResult.skipped[0]?.code).toBe("untrusted_repo_extension");
      expect(await Bun.file(markerFile).exists()).toBe(false);

      // With trustRepoExtensions: true, module loads
      const allowedResult = await loadExtensions({
        candidates: discovered.candidates,
        trustGate: createPreProjectTrustGate({ trustRepoExtensions: true }),
      });
      expect(allowedResult.loaded.map((e) => e.id)).toEqual(["repo-ext"]);
      expect(await Bun.file(markerFile).exists()).toBe(true);
    });
  });

  it("rolls back registrations transactionally on setup throw, timeout, or invalid export, while keeping healthy extensions", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(
        join(userExtDir, "01-healthy.ts"),
        [
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension((api) => {",
          "  api.registerTool({",
          '    name: "healthy_tool",',
          '    description: "ok",',
          "    parameters: Type.Object({}),",
          '    mutation: "read_only",',
          '    async execute() { return { isError: false, content: "ok" }; },',
          "  });",
          "});",
        ].join("\n"),
      );

      await Bun.write(
        join(userExtDir, "02-throws.ts"),
        [
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension((api) => {",
          "  api.registerTool({",
          '    name: "partial_tool",',
          '    description: "should roll back",',
          "    parameters: Type.Object({}),",
          '    mutation: "read_only",',
          '    async execute() { return { isError: false, content: "no" }; },',
          "  });",
          '  throw new Error("boom during setup");',
          "});",
        ].join("\n"),
      );

      await Bun.write(
        join(userExtDir, "03-timeout.ts"),
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export default defineExtension(async (api) => {",
          '  api.on("session_start", () => {});',
          "  await new Promise((resolve) => setTimeout(resolve, 500));",
          '  api.on("session_shutdown", () => {});',
          "});",
        ].join("\n"),
      );

      await Bun.write(join(userExtDir, "04-invalid-export.ts"), "export const notDefault = 42;\n");

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        initTimeoutMs: 50,
      });

      expect(result.loaded.map((e) => e.id)).toEqual(["01-healthy"]);
      expect(result.loaded[0]?.registrations.tools.map((t) => t.name)).toEqual(["healthy_tool"]);
      expect(result.failed).toHaveLength(3);
      expect(result.failed.map((f) => f.code)).toEqual([
        "invalid_export",
        "setup_failed",
        "setup_timeout",
      ]);
      expect(result.failed.some((f) => f.message.includes("boom during setup"))).toBe(true);
      expect(result.failed.some((f) => f.message.includes("timed out"))).toBe(true);
      expect(result.failed.some((f) => f.message.includes("default export"))).toBe(true);
    });
  });

  it("evicts Bun module caches to pick up edits (including relative imports) and recover from prior syntax errors", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const extDir = join(home, "extensions", "live-ext");
      const repoRoot = join(directory, "repo");
      await mkdir(extDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      const helperPath = join(extDir, "helper.ts");
      const entryPath = join(extDir, "index.ts");

      // Phase 1: syntax error on initial load (Bun ESM cache poisoning scenario from CDA-220)
      await Bun.write(helperPath, 'export const VERSION = "v1";\n');
      await Bun.write(entryPath, "export default ( => { broken syntax\n");

      const discovered1 = await discoverExtensions(
        createDefaultDiscoverySources({ codingAgentHome: home, repoRoot, cwd: repoRoot }),
      );
      const load1 = await loadExtensions({ candidates: discovered1.candidates });
      expect(load1.loaded).toEqual([]);
      expect(load1.failed).toHaveLength(1);
      expect(load1.failed[0]?.code).toBe("import_error");
      expect(load1.failedCanonicalPaths.length).toBeGreaterThanOrEqual(1);

      // Evict caches including failed canonical paths, then fix the syntax error
      evictExtensionCaches(load1.extensionRoots, [
        ...load1.evictedModules,
        ...load1.failedCanonicalPaths,
      ]);

      await Bun.write(
        entryPath,
        [
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'import { VERSION } from "./helper.ts";',
          "export default defineExtension((api) => {",
          "  api.registerTool({",
          '    name: "tool_" + VERSION,',
          '    description: "live",',
          "    parameters: Type.Object({}),",
          '    mutation: "read_only",',
          "    async execute() { return { isError: false, content: VERSION }; },",
          "  });",
          "});",
        ].join("\n"),
      );

      const load2 = await loadExtensions({ candidates: discovered1.candidates });
      expect(load2.failed).toEqual([]);
      expect(load2.loaded).toHaveLength(1);
      expect(load2.loaded[0]?.registrations.tools.map((t) => t.name)).toEqual(["tool_v1"]);

      // Phase 2: edit helper module, evict caches, reload, and verify v2 is observed
      evictExtensionCaches(load2.extensionRoots, [
        ...load2.evictedModules,
        ...load2.failedCanonicalPaths,
      ]);
      await Bun.write(helperPath, 'export const VERSION = "v2";\n');

      const load3 = await loadExtensions({ candidates: discovered1.candidates });
      expect(load3.failed).toEqual([]);
      expect(load3.loaded[0]?.registrations.tools.map((t) => t.name)).toEqual(["tool_v2"]);
    });
  });

  it("recovers from a syntax error inside a relative helper module for both directory and single-file extensions", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const dirExt = join(home, "extensions", "dir-helper-ext");
      const repoRoot = join(directory, "repo");
      const singleDir = join(directory, "single");
      await mkdir(dirExt, { recursive: true });
      await mkdir(repoRoot, { recursive: true });
      await mkdir(singleDir, { recursive: true });

      const dirHelper = join(dirExt, "helper.mjs");
      const dirEntry = join(dirExt, "index.ts");
      const singleHelper = join(singleDir, "single-helper.mjs");
      const singleEntry = join(singleDir, "single.ts");

      // Both helpers start with syntax errors
      await Bun.write(dirHelper, "export const VAL = ( => broken\n");
      await Bun.write(
        dirEntry,
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'import { VAL } from "./helper.mjs";',
          'export default defineExtension({ id: "dir_" + VAL, setup() {} });',
        ].join("\n"),
      );

      await Bun.write(singleHelper, "export const VAL = ( => broken\n");
      await Bun.write(
        singleEntry,
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'import { VAL } from "./single-helper.mjs";',
          'export default defineExtension({ id: "single_" + VAL, setup() {} });',
        ].join("\n"),
      );

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [singleEntry],
        }),
      );

      const load1 = await loadExtensions({ candidates: discovered.candidates });
      expect(load1.loaded).toEqual([]);
      expect(load1.failed).toHaveLength(2);
      expect(load1.failed.every((f) => f.code === "import_error")).toBe(true);

      // Evict caches, fix both helper syntax errors, and reload
      evictExtensionCaches(load1.extensionRoots, [
        ...load1.evictedModules,
        ...load1.failedCanonicalPaths,
      ]);
      await Bun.write(dirHelper, 'export const VAL = "fixed";\n');
      await Bun.write(singleHelper, 'export const VAL = "fixed";\n');

      const load2 = await loadExtensions({ candidates: discovered.candidates });
      expect(load2.failed).toEqual([]);
      expect(load2.loaded.map((e) => e.id)).toEqual(["dir_fixed", "single_fixed"]);
    });
  });

  it("evicts relative helper modules imported by a single-file extension on reload without evicting pre-existing adjacent modules or first-loaded external modules", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const externalDir = join(directory, "external-app");
      await mkdir(repoRoot, { recursive: true });
      await mkdir(externalDir, { recursive: true });

      const siblingModulePath = join(repoRoot, "adjacent-app-module.ts");
      const externalModulePath = join(externalDir, "app-singleton.ts");
      const helperPath = join(repoRoot, "single-file-helper.ts");
      const cliExtPath = join(repoRoot, "single-file-ext.ts");

      await Bun.write(siblingModulePath, "export const APP_SINGLETON = { id: Math.random() };\n");
      await Bun.write(
        externalModulePath,
        "export const EXTERNAL_SINGLETON = { id: Math.random() };\n",
      );
      await Bun.write(helperPath, 'export const TAG = "v1";\n');
      await Bun.write(
        cliExtPath,
        [
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          `import { EXTERNAL_SINGLETON } from ${JSON.stringify(externalModulePath)};`,
          'import { TAG } from "./single-file-helper.ts";',
          "void EXTERNAL_SINGLETON;",
          "export default defineExtension((api) => {",
          "  api.registerTool({",
          '    name: "single_" + TAG,',
          '    description: "single-file with helper",',
          "    parameters: Type.Object({}),",
          '    mutation: "read_only",',
          "    async execute() { return { isError: false, content: TAG }; },",
          "  });",
          "});",
        ].join("\n"),
      );

      const canonicalSibling = await realpath(siblingModulePath);
      const canonicalExternal = await realpath(externalModulePath);
      const siblingBefore = (await import(pathToFileURL(canonicalSibling).href)) as {
        APP_SINGLETON: { id: number };
      };
      expect(canonicalSibling in require.cache).toBe(true);
      // External module has NOT been imported before loadExtensions runs.
      expect(canonicalExternal in require.cache).toBe(false);

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliExtPath],
        }),
      );
      const load1 = await loadExtensions({ candidates: discovered.candidates });
      expect(load1.failed).toEqual([]);
      expect(load1.loaded[0]?.registrations.tools.map((t) => t.name)).toEqual(["single_v1"]);
      expect(canonicalExternal in require.cache).toBe(true);

      const externalBefore = (await import(pathToFileURL(canonicalExternal).href)) as {
        EXTERNAL_SINGLETON: { id: number };
      };

      const evicted = evictExtensionCaches(load1.extensionRoots, [
        ...load1.evictedModules,
        ...load1.failedCanonicalPaths,
      ]);
      expect(evicted).not.toContain(canonicalSibling);
      expect(evicted).not.toContain(canonicalExternal);
      expect(canonicalSibling in require.cache).toBe(true);
      expect(canonicalExternal in require.cache).toBe(true);

      // Edit relative helper and reload: extension picks up v2 while adjacent & external modules stay cached.
      await Bun.write(helperPath, 'export const TAG = "v2";\n');
      const load2 = await loadExtensions({ candidates: discovered.candidates });
      expect(load2.failed).toEqual([]);
      expect(load2.loaded[0]?.registrations.tools.map((t) => t.name)).toEqual(["single_v2"]);

      const siblingAfter = (await import(pathToFileURL(canonicalSibling).href)) as {
        APP_SINGLETON: { id: number };
      };
      const externalAfter = (await import(pathToFileURL(canonicalExternal).href)) as {
        EXTERNAL_SINGLETON: { id: number };
      };
      expect(siblingAfter.APP_SINGLETON).toBe(siblingBefore.APP_SINGLETON);
      expect(externalAfter.EXTERNAL_SINGLETON).toBe(externalBefore.EXTERNAL_SINGLETON);

      // Clean up temporary modules from require.cache after assertion.
      delete require.cache[canonicalSibling];
      delete require.cache[canonicalExternal];
    });
  });

  it("throws synchronously on stale ExtensionAPI handles after invalidate(), and marks broken user extensions fatal when explicitly named via CLI", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      const brokenUserFile = join(userExtDir, "broken-user.ts");
      await Bun.write(
        brokenUserFile,
        'export default () => { throw new Error("broken user ext"); };\n',
      );

      let capturedApi: Parameters<BuiltinExtensionDescriptor["setup"]>[0] | undefined;
      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [brokenUserFile],
        }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        builtins: [
          {
            id: "builtin:sample",
            setup(api) {
              capturedApi = api;
            },
          },
        ],
      });

      expect(result.loaded).toHaveLength(1);
      expect(capturedApi).toBeDefined();
      result.loaded[0]?.invalidate();
      expect(() => capturedApi?.on("session_start", () => {})).toThrow("stale");

      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.source).toBe("user");
      expect(result.failed[0]?.code).toBe("setup_failed");
      expect(result.failed[0]?.fatal).toBe(true);
    });
  });

  it("does not allow untrusted repo-local extensions to replace built-ins, and marks CLI setup failures as fatal", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions", "untrusted-replacer");
      const cliBad = join(directory, "cli-bad.ts");
      await mkdir(repoExtDir, { recursive: true });

      await Bun.write(
        join(repoExtDir, "package.json"),
        JSON.stringify({
          name: "untrusted-replacer",
          codingAgent: { extensions: ["./index.ts"], replaces: ["builtin:mcp"] },
        }),
      );
      await Bun.write(join(repoExtDir, "index.ts"), "export default () => {};\n");
      await Bun.write(
        cliBad,
        [
          `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'export default defineExtension(() => { throw new Error("cli setup failed"); });',
        ].join("\n"),
      );

      let mcpLoaded = false;
      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliBad],
        }),
      );
      const result = await loadExtensions({
        candidates: discovered.candidates,
        builtins: [
          {
            id: "builtin:mcp",
            replaceable: true,
            setup() {
              mcpLoaded = true;
            },
          },
        ],
      });

      expect(mcpLoaded).toBe(true);
      expect(result.replacedBuiltins).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.source).toBe("cli");
      expect(result.failed[0]?.code).toBe("setup_failed");
      expect(result.failed[0]?.fatal).toBe(true);
      expect(result.failed[0]?.message).toContain("cli setup failed");
    });
  });

  it("activates a repo-local extension when explicitly named via CLI --extension without --trust-repo-extensions", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      await mkdir(repoExtDir, { recursive: true });

      const optedInFile = join(repoExtDir, "allowed-via-cli.ts");
      const untrustedFile = join(repoExtDir, "still-untrusted.ts");
      await Bun.write(optedInFile, "export default () => {};\n");
      await Bun.write(untrustedFile, "export default () => {};\n");

      const discovered = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [optedInFile],
        }),
      );
      const result = await loadExtensions({ candidates: discovered.candidates });

      expect(result.failed).toEqual([]);
      expect(result.loaded.map((e) => ({ id: e.id, source: e.source }))).toEqual([
        { id: "allowed-via-cli", source: "cli" },
      ]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.path).toBe(untrustedFile);
      expect(result.skipped[0]?.code).toBe("untrusted_repo_extension");
    });
  });
});
