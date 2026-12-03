import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginBuilder } from "bun";
import {
  createExtensionHostPlugin,
  EXTENSIONS_SDK_SPECIFIER,
  registerExtensionHostPlugin,
} from "../../src/extensions/host-plugin.ts";
import { defineExtension, Type } from "../../src/extensions/public.ts";
import { onWindows } from "../support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "../support/process.ts";

const hostPluginModulePath = join(
  import.meta.dir,
  "..",
  "..",
  "src",
  "extensions",
  "host-plugin.ts",
);
const publicModulePath = join(import.meta.dir, "..", "..", "src", "extensions", "public.ts");

describe("registerExtensionHostPlugin (ADR 0011 §2.3)", () => {
  it("registers only @coding-agent/coding-agent/extensions with the exact two runtime exports", () => {
    const plugin = createExtensionHostPlugin();
    const registeredModules: { specifier: string; callback: () => unknown }[] = [];
    const fakeBuilder = {
      module(specifier: string, callback: () => unknown) {
        registeredModules.push({ specifier, callback });
        return fakeBuilder;
      },
    } as unknown as PluginBuilder;

    plugin.setup(fakeBuilder);

    expect(registeredModules.map((entry) => entry.specifier)).toEqual([EXTENSIONS_SDK_SPECIFIER]);
    const result = registeredModules[0]?.callback() as {
      exports: Record<string, unknown>;
      loader: string;
    };
    expect(result.loader).toBe("object");
    expect(Object.keys(result.exports).sort()).toEqual(["Type", "defineExtension"]);
    expect(result.exports.defineExtension).toBe(defineExtension);
    expect(result.exports.Type).toBe(Type);
  });

  it("resolves @coding-agent/coding-agent/extensions to the host singleton for external temp .ts files", async () => {
    registerExtensionHostPlugin();
    // Idempotent when called more than once.
    registerExtensionHostPlugin();

    await withTemporaryDirectory(async (directory) => {
      const extensionFile = join(directory, "external-ext.ts");
      await Bun.write(
        extensionFile,
        [
          `import * as sdk from "${EXTENSIONS_SDK_SPECIFIER}";`,
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          "export const keys = Object.keys(sdk).sort();",
          "export const importedDefineExtension = defineExtension;",
          "export const importedType = Type;",
          "export default defineExtension({",
          '  id: "external-temp-ext",',
          "  setup() {},",
          "});",
        ].join("\n"),
      );

      const loaded = (await import(pathToFileURL(extensionFile).href)) as {
        keys: string[];
        importedDefineExtension: unknown;
        importedType: unknown;
        default: { id: string };
      };

      expect(loaded.keys).toEqual(["Type", "defineExtension"]);
      expect(loaded.importedDefineExtension).toBe(defineExtension);
      expect(loaded.importedType).toBe(Type);
      expect(loaded.default.id).toBe("external-temp-ext");
    });
  });

  it("fails cleanly on missing react/ink imports under --no-install without auto-installing or injecting them", async () => {
    await withTemporaryDirectory(async (directory) => {
      const runner = join(directory, "runner.ts");
      await Bun.write(
        runner,
        [
          `import { registerExtensionHostPlugin } from ${JSON.stringify(hostPluginModulePath)};`,
          'import { pathToFileURL } from "node:url";',
          "registerExtensionHostPlugin();",
          "await import(pathToFileURL(process.argv[2]!).href);",
        ].join("\n"),
      );

      for (const bareSpecifier of ["react", "ink"]) {
        const extFile = join(directory, `imports-${bareSpecifier}.ts`);
        await Bun.write(
          extFile,
          [
            `import { defineExtension } from "${EXTENSIONS_SDK_SPECIFIER}";`,
            `import pkg from "${bareSpecifier}";`,
            "export default defineExtension(() => { void pkg; });",
          ].join("\n"),
        );

        const result = await runProcess([...bunLikeShebang, runner, extFile], { cwd: directory });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toMatch(
          new RegExp(`Cannot find (module|package) ['"]${bareSpecifier}['"]`),
        );
      }
    });
  });

  it("resolves the SDK singleton and extension-local package.json exports in a compiled binary", async () => {
    await withTemporaryDirectory(async (directory) => {
      const harnessEntry = join(directory, "compiled-host.ts");
      await Bun.write(
        harnessEntry,
        [
          `import { registerExtensionHostPlugin } from ${JSON.stringify(hostPluginModulePath)};`,
          `import { defineExtension, Type } from ${JSON.stringify(publicModulePath)};`,
          'import { pathToFileURL } from "node:url";',
          "registerExtensionHostPlugin();",
          "const loaded = await import(pathToFileURL(process.argv[2]!).href);",
          "console.log(JSON.stringify({",
          "  sameDefineExtension: loaded.importedDefineExtension === defineExtension,",
          "  sameType: loaded.importedType === Type,",
          "  keys: loaded.keys,",
          "  localPkgValue: loaded.localPkgValue,",
          "}));",
        ].join("\n"),
      );

      const outfile = join(directory, onWindows ? "compiled-host.exe" : "compiled-host");
      const build = await runProcess([
        process.execPath,
        "build",
        harnessEntry,
        "--compile",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--compile-autoload-package-json",
        "--outfile",
        outfile,
      ]);
      expect(build.exitCode).toBe(0);

      // Place the extension and its local node_modules in an isolated directory outside the repo.
      const extDir = join(directory, "ext-root");
      const localPkgDir = join(extDir, "node_modules", "ext-local-pkg");
      await mkdir(join(localPkgDir, "lib"), { recursive: true });
      await Bun.write(
        join(localPkgDir, "package.json"),
        JSON.stringify({
          name: "ext-local-pkg",
          type: "module",
          exports: { ".": "./lib/entry.js" },
        }),
      );
      await Bun.write(
        join(localPkgDir, "lib", "entry.js"),
        'export const value = "from-exports";\n',
      );

      const extFile = join(extDir, "ext.ts");
      await Bun.write(
        extFile,
        [
          `import * as sdk from "${EXTENSIONS_SDK_SPECIFIER}";`,
          `import { defineExtension, Type } from "${EXTENSIONS_SDK_SPECIFIER}";`,
          'import { value } from "ext-local-pkg";',
          "export const keys = Object.keys(sdk).sort();",
          "export const importedDefineExtension = defineExtension;",
          "export const importedType = Type;",
          "export const localPkgValue = value;",
          "export default defineExtension(() => {});",
        ].join("\n"),
      );

      const run = await runProcess([outfile, extFile], { cwd: extDir });
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        sameDefineExtension: true,
        sameType: true,
        keys: ["Type", "defineExtension"],
        localPkgValue: "from-exports",
      });
    });
  });
});
