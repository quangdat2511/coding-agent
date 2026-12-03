import type { BunPlugin } from "bun";
import { defineExtension, Type } from "./public.ts";

export const EXTENSIONS_SDK_SPECIFIER = "@coding-agent/coding-agent/extensions";

let registered = false;

/**
 * Builds the host Bun plugin that resolves `@coding-agent/coding-agent/extensions` to the
 * in-process SDK singleton in both source mode and compiled binaries (ADR 0011 §2.3).
 *
 * Only this single specifier is injected; `react` and `ink` are never injected.
 */
export function createExtensionHostPlugin(): BunPlugin {
  return {
    name: "coding-agent-extensions-host",
    setup(build) {
      build.module(EXTENSIONS_SDK_SPECIFIER, () => ({
        exports: {
          defineExtension,
          Type,
        },
        loader: "object",
      }));
    },
  };
}

/**
 * Registers the host Bun plugin once per process (idempotent).
 */
export function registerExtensionHostPlugin(): void {
  if (registered) return;
  registered = true;
  Bun.plugin(createExtensionHostPlugin());
}
