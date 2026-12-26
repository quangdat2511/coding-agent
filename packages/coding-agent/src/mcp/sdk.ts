// Lazy loader for `@modelcontextprotocol/client` v2 (ADR 0021 §1.1).
// Never imported at module top level so Sessions with zero enabled MCP Servers
// pay zero startup cost.

export type McpClientSdk = typeof import("@modelcontextprotocol/client");

let cachedSdkPromise: Promise<McpClientSdk> | undefined;
let sdkLoaded = false;

export function isMcpClientSdkLoaded(): boolean {
  return sdkLoaded;
}

export function loadMcpClientSdk(): Promise<McpClientSdk> {
  if (cachedSdkPromise === undefined) {
    cachedSdkPromise = import("@modelcontextprotocol/client").then((mod) => {
      sdkLoaded = true;
      return mod;
    });
  }
  return cachedSdkPromise;
}
