import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EXTENSIONS_SDK_SPECIFIER,
  registerExtensionHostPlugin,
} from "../../src/extensions/host-plugin.ts";
import { defineExtension, Type } from "../../src/extensions/public.ts";
import { withTemporaryDirectory } from "../support/process.ts";

describe("registerExtensionHostPlugin (ADR 0011 §2.3)", () => {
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

  it("does not inject react or ink for external extensions", async () => {
    registerExtensionHostPlugin();

    await withTemporaryDirectory(async (directory) => {
      const reactExtension = join(directory, "imports-react.ts");
      await Bun.write(reactExtension, 'import React from "react";\nexport default React;\n');

      const inkExtension = join(directory, "imports-ink.ts");
      await Bun.write(inkExtension, 'import { Box } from "ink";\nexport default Box;\n');

      await expect(import(pathToFileURL(reactExtension).href)).rejects.toThrow();
      await expect(import(pathToFileURL(inkExtension).href)).rejects.toThrow();
    });
  });
});
