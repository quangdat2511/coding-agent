import type { AddOnlyRedactor } from "../diagnostics.ts";
import { mcpAuthEntryKey, readMcpAuthStore, statMcpAuthStoreMtime } from "./auth-store.ts";
import type { McpClientManager, McpServerSnapshot, McpServerState } from "./client-manager.ts";
import {
  hasStaticAuthorizationHeader,
  type McpHttpServerConfig,
  type McpServerConfig,
} from "./config.ts";

// Follows the sign-ins that the MCP Auth Store holds, whichever Session or Worktree saved them
// (ADR 0021 §3.4).

export const usesOAuth = (config: McpServerConfig): config is McpHttpServerConfig =>
  config.transport === "streamable-http" && !hasStaticAuthorizationHeader(config.headers);

interface TriedSignIn {
  // The time of the file, which tells cheaply that nothing changed.
  readonly modified: number | undefined;
  readonly token?: string;
  readonly scope?: string;
}

// An Authorization Server may leave the scope out, and then only a request can tell.
function coversScope(granted: string | undefined, required: string | undefined): boolean {
  if (granted === undefined || required === undefined) return true;
  const scopes = new Set(granted.split(/\s+/));
  return required.split(/\s+/).every((scope) => scope === "" || scopes.has(scope));
}

export interface McpSignIns {
  // Told of every state change, to know which sign-in a server last tried.
  observe(server: McpServerSnapshot): void;
  // Reconnects the servers that wait for a sign-in when tokens were saved for them since they last
  // tried. `only` names one server.
  reconnectSignedIn(only?: string): Promise<void>;
  // The servers whose OAuth tokens are saved.
  signedInServers(): Promise<ReadonlySet<string>>;
}

export function createMcpSignIns(options: {
  readonly home: string;
  readonly redactor: AddOnlyRedactor;
  readonly manager: Pick<
    McpClientManager,
    "getAllSnapshots" | "getServerSnapshot" | "reconnectServer"
  >;
}): McpSignIns {
  const { home, redactor, manager } = options;
  // The MCP Auth Store as each server that needs a sign-in last tried it.
  const triedSignIns = new Map<string, Promise<TriedSignIn>>();
  const states = new Map<string, McpServerState>();

  function observe(server: McpServerSnapshot): void {
    const { name, state, requiredScope } = server;
    const previous = states.get(name);
    states.set(name, state);
    // A token saved while the server connects is new to it. One that the server refused for its
    // scope, or stopped accepting later, is not.
    const connecting = state === "connecting" || state === "reconnecting";
    const refused =
      state === "auth_required" && (requiredScope !== undefined || previous === "connected");
    if (connecting || refused) triedSignIns.set(name, readSignIn(server));
  }

  async function reconnectSignedIn(only?: string): Promise<void> {
    const waiting = manager
      .getAllSnapshots()
      .filter(({ name, state }) => state === "auth_required" && (only ?? name) === name);
    if (waiting.length === 0) return;
    const modified = await statMcpAuthStoreMtime(home);
    await Promise.all(
      waiting.map(async (server) => {
        const { name, requiredScope } = server;
        const tried = await triedSignIns.get(name);
        if (tried?.modified === modified) return;
        const found = await readSignIn(server);
        // Another caller may have reconnected the server meanwhile.
        if (manager.getServerSnapshot(name)?.state !== "auth_required") return;
        // The same token again: the file changed for another server.
        triedSignIns.set(name, Promise.resolve(found));
        if (found.token === undefined || found.token === tried?.token) return;
        if (!coversScope(found.scope, requiredScope)) return;
        await manager.reconnectServer(name).catch(() => undefined);
      }),
    );
  }

  async function readSignIn({ name, config: server }: McpServerSnapshot): Promise<TriedSignIn> {
    if (!usesOAuth(server)) return { modified: undefined };
    const store = await readMcpAuthStore(home, { redactor });
    if (store.status !== "loaded") return { modified: undefined };
    const tokens = store.entries.get(mcpAuthEntryKey(name, server.url))?.tokens;
    return {
      modified: store.mtimeMs,
      ...(tokens === undefined ? {} : { token: tokens.accessToken }),
      ...(tokens?.scope === undefined ? {} : { scope: tokens.scope }),
    };
  }

  async function signedInServers(): Promise<ReadonlySet<string>> {
    const store = await readMcpAuthStore(home, { redactor });
    if (store.status !== "loaded") return new Set();
    return new Set(
      manager
        .getAllSnapshots()
        .filter(
          ({ name, config: server }) =>
            usesOAuth(server) &&
            store.entries.get(mcpAuthEntryKey(name, server.url))?.tokens !== undefined,
        )
        .map(({ name }) => name),
    );
  }

  return { observe, reconnectSignedIn, signedInServers };
}
