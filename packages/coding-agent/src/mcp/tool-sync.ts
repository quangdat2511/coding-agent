import { messageOf } from "../diagnostics.ts";
import type { ExtensionToolDefinition } from "../extensions/public.ts";
import type { BuiltinExtensionHost } from "../extensions/runtime.ts";
import type { McpClientManager } from "./client-manager.ts";
import type { McpLogger } from "./logger.ts";
import type { McpProgressTracker } from "./render.ts";
import { createMcpResourceTools, type McpResourceRequest } from "./resources.ts";
import { adaptMcpTools } from "./tool-adapter.ts";

// Keeps the Extension Tools of `builtin:mcp` in step with what its MCP Servers offer (ADR 0021 §4,
// §5).

const toolKey = (server: string, rawName: string): string => `${server}\0${rawName}`;

export interface McpToolSyncOptions {
  readonly manager: Pick<
    McpClientManager,
    "getAllSnapshots" | "callTool" | "listResources" | "listResourceTemplates" | "readResource"
  >;
  readonly host: BuiltinExtensionHost;
  readonly redact: (text: string) => string;
  readonly progress: McpProgressTracker;
  readonly logger: McpLogger;
  // Awaited before each request to a server.
  beforeRequest(server: string, signal: AbortSignal): Promise<void>;
  // Shows a warning, unless it was shown before.
  warnOnce(text: string): void;
}

/** Returns the function that updates the registered tools. */
export function createMcpToolSync(options: McpToolSyncOptions): () => void {
  const { manager, host, redact, progress, logger, beforeRequest, warnOnce } = options;
  // By the name each tool is registered under, what the registered definition was made from.
  let registered = new Map<string, string>();
  let fingerprints: ReadonlyMap<string, string> = new Map();

  const liveFingerprint = (server: string, rawName: string): string | undefined =>
    fingerprints.get(toolKey(server, rawName));

  const cursorOf = ({ params: { cursor } }: McpResourceRequest) =>
    cursor === undefined ? undefined : { cursor };

  const resourceTools = createMcpResourceTools({
    port: {
      servers: () =>
        manager.getAllSnapshots().map(({ name, state, supportsResources }) => ({
          name,
          connected: state === "connected",
          supportsResources,
        })),
      async listResources(request) {
        const { server, signal, onProgress } = request;
        await beforeRequest(server, signal);
        return manager.listResources(server, cursorOf(request), { signal, onProgress });
      },
      async listResourceTemplates(request) {
        const { server, signal, onProgress } = request;
        await beforeRequest(server, signal);
        return manager.listResourceTemplates(server, cursorOf(request), { signal, onProgress });
      },
      async readResource({ server, params: { uri = "" }, signal, onProgress }) {
        await beforeRequest(server, signal);
        return manager.readResource(server, { uri }, { signal, onProgress });
      },
    },
    redact,
    progress,
  });

  // Makes the registered tools match what the servers list now, in one update. An unchanged tool is
  // left alone, because registering it again would drop the wrappers of other Extensions.
  function sync(): void {
    const snapshots = manager.getAllSnapshots();
    const { tools, warnings } = adaptMcpTools(
      snapshots.map(({ name, tools: listed }) => ({ server: name, tools: listed })),
      {
        port: {
          liveFingerprint,
          async callTool({ server, rawName, fingerprint, signal, onProgress, ...request }) {
            await beforeRequest(server, signal);
            return manager.callTool(
              server,
              { name: rawName, arguments: { ...request.arguments } },
              {
                signal,
                onProgress,
                beforeSend: () => {
                  if (liveFingerprint(server, rawName) === fingerprint) return;
                  throw new Error("the tool was changed or removed; retry in a new Agent Run");
                },
              },
            );
          },
        },
        redact,
        isForeignTool: host.isForeignTool,
        progress,
      },
    );
    fingerprints = new Map(
      tools.map(({ server, rawName, fingerprint }) => [toolKey(server, rawName), fingerprint]),
    );
    for (const warning of warnings) warnOnce(warning);

    const wanted = new Map<string, { basis: string; definition: ExtensionToolDefinition }>();
    for (const { server, rawName, fingerprint, annotations, definition } of tools) {
      const basis = JSON.stringify([server, rawName, fingerprint, annotations]);
      wanted.set(definition.name, { basis, definition });
    }
    if (
      snapshots.some(({ state, supportsResources }) => state === "connected" && supportsResources)
    ) {
      for (const definition of resourceTools) {
        if (host.isForeignTool(definition.name)) {
          warnOnce(`The tool "${definition.name}" was skipped: another Extension owns the name`);
        } else {
          wanted.set(definition.name, { basis: "resources", definition });
        }
      }
    }

    const unregister = [...registered.keys()].filter((name) => !wanted.has(name));
    const register = [...wanted]
      .filter(([name, { basis }]) => registered.get(name) !== basis)
      .map(([, { definition }]) => definition);
    if (unregister.length === 0 && register.length === 0) return;
    try {
      host.updateTools({ unregister, register });
      registered = new Map([...wanted].map(([name, { basis }]) => [name, basis]));
    } catch (error) {
      logger.logEvent("*", "error", `the tools could not be updated: ${messageOf(error)}`);
      warnOnce(`The MCP tools could not be updated. See ${logger.logPath}`);
    }
  }

  return sync;
}
