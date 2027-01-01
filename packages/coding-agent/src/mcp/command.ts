import type {
  ExtensionCommandCompletionItem,
  ExtensionCommandContext,
  ExtensionCommandOptions,
  ExtensionNotifyLevel,
} from "../extensions/public.ts";
import type { McpServerState } from "./client-manager.ts";
import type { McpConfigScope, McpServerSourceInfo } from "./config.ts";
import type { McpOAuthLoginResult } from "./oauth-callback.ts";
import { counted, oneLine, shorten } from "./text.ts";

// The `/mcp` Extension Command (ADR 0021 §7.1, §7.2). It asks and answers through `ctx.ui`; the port
// does the work.

export interface McpServerView {
  readonly name: string;
  readonly transport: "stdio" | "streamable-http";
  // The command without its arguments, or the URL without its query.
  readonly target: string;
  readonly state: McpServerState;
  readonly enabled: boolean;
  readonly toolNames: readonly string[];
  readonly lastError?: string;
  // Whether `/mcp login` and `/mcp logout` apply: an HTTP server without its own Authorization header.
  readonly usesOAuth: boolean;
  readonly source: McpServerSourceInfo;
}

export type McpActionResult =
  | { readonly ok: true; readonly notices?: readonly string[] }
  | { readonly ok: false; readonly message: string };

export interface McpLoginPrompts {
  readonly signal: AbortSignal;
  onAuthorizationUrl(url: string): void;
  // Left out where the Client cannot show a text field.
  promptForRedirectUrl?(url: string, signal: AbortSignal): Promise<string | undefined>;
}

export interface McpCommandPort {
  readonly globalConfigPath: string;
  readonly logPath: string;
  servers(): readonly McpServerView[];
  isRepoTrusted(): boolean;
  // The servers whose OAuth tokens are saved.
  signedInServers(): Promise<ReadonlySet<string>>;
  // Both settle once the server connected or failed to, which its view then shows.
  reconnect(server: string): Promise<void>;
  setEnabled(server: string, enabled: boolean, scope?: McpConfigScope): Promise<McpActionResult>;
  // `busy` names the server of the one sign-in that may run in a Session.
  login(
    server: string,
    prompts: McpLoginPrompts,
  ): Promise<McpOAuthLoginResult | { readonly status: "busy"; readonly server: string }>;
  logout(server: string): Promise<McpActionResult>;
  // False where a Client with a UI still cannot show a text field, as ACP in an editor without
  // forms, whose `input` dialog gets its no-answer value at once (ADR 0028 §6). Defaults to true.
  readonly textFields?: boolean;
}

interface ServerSubcommandInfo {
  // Shown in the completions, and as the title of the picker.
  readonly description: string;
  // The action's label in the hub.
  readonly label: string;
  // Completes "There is no MCP server to ...".
  readonly verb: string;
  readonly takesScope?: boolean;
  // Whether a server can take the subcommand, for the hub, the pickers and the completions.
  applies(server: McpServerView): boolean;
}

type ServerSubcommand = "status" | "reconnect" | "enable" | "disable" | "login" | "logout";
type Subcommand = "list" | ServerSubcommand;

const LIST_DESCRIPTION = "Show every MCP server and its actions";

export function clientManagedServerMessage(name: string, action: "enable" | "disable"): string {
  return `MCP server "${name}" came from the editor or program, so it cannot be ${action}d.`;
}

// In the order that the hub and the completions show them.
const SERVER_SUBCOMMANDS: Readonly<Record<ServerSubcommand, ServerSubcommandInfo>> = {
  status: {
    description: "Inspect a server",
    label: "Inspect",
    verb: "inspect",
    applies: () => true,
  },
  reconnect: {
    description: "Reconnect a server",
    label: "Reconnect",
    verb: "reconnect",
    applies: ({ enabled }) => enabled,
  },
  enable: {
    description: "Enable and connect a server",
    label: "Enable",
    verb: "enable",
    takesScope: true,
    applies: ({ enabled, source }) => !enabled && source.winning !== "client",
  },
  disable: {
    description: "Disable and disconnect a server",
    label: "Disable",
    verb: "disable",
    takesScope: true,
    applies: ({ enabled, source }) => enabled && source.winning !== "client",
  },
  login: {
    description: "Sign in to a server with OAuth",
    label: "Login",
    verb: "sign in to",
    applies: ({ usesOAuth }) => usesOAuth,
  },
  logout: {
    description: "Delete a server's saved sign-in",
    label: "Logout",
    verb: "sign out of",
    applies: ({ usesOAuth }) => usesOAuth,
  },
};

const isServerSubcommand = (text: string): text is ServerSubcommand =>
  Object.hasOwn(SERVER_SUBCOMMANDS, text);
const isSubcommand = (text: string): text is Subcommand =>
  text === "list" || isServerSubcommand(text);
const serverSubcommands = Object.keys(SERVER_SUBCOMMANDS).filter(isServerSubcommand);

const ARGUMENT_HINT =
  "[list | status | reconnect | enable | disable | login | logout] [server] [--repo | --global]";

const SCOPE_FLAGS: Readonly<Record<string, McpConfigScope>> = {
  "--repo": "repo",
  "--global": "global",
};

const MAX_LISTED_TOOLS = 50;
const MAX_NAME_LENGTH = 64;

const takesScope = (subcommand: Subcommand): boolean =>
  subcommand !== "list" && SERVER_SUBCOMMANDS[subcommand].takesScope === true;

const transportLabel = ({ transport }: McpServerView): string =>
  transport === "stdio" ? "stdio" : "http";

export function mcpStateLabel({ enabled, state }: McpServerView): string {
  if (!enabled) return "disabled";
  return state === "auth_required" ? "needs auth" : state;
}

const describe = (server: McpServerView): string =>
  [mcpStateLabel(server), transportLabel(server), counted(server.toolNames.length, "tool")].join(
    " · ",
  );

const needsAuthFirst = (servers: readonly McpServerView[]): readonly McpServerView[] =>
  servers.toSorted(
    (a, b) => Number(b.state === "auth_required") - Number(a.state === "auth_required"),
  );

// What a command tells the person once it is done.
interface Reply {
  readonly text: string;
  readonly level: ExtensionNotifyLevel;
}

interface ParsedArguments {
  readonly subcommand: Subcommand;
  readonly server?: string;
  readonly scope?: McpConfigScope;
}

function parseArguments(args: string): ParsedArguments | undefined {
  const [subcommand = "list", ...rest] = args.split(/\s+/).filter((token) => token !== "");
  if (!isSubcommand(subcommand)) return undefined;
  const scopes = rest.filter((token) => token.startsWith("--"));
  const servers = rest.filter((token) => !token.startsWith("--"));
  const [flag] = scopes;
  const [server] = servers;
  if (servers.length > (subcommand === "list" ? 0 : 1)) return undefined;
  if (scopes.length > (takesScope(subcommand) ? 1 : 0)) return undefined;
  if (flag !== undefined && !Object.hasOwn(SCOPE_FLAGS, flag)) return undefined;
  const scope = flag === undefined ? undefined : SCOPE_FLAGS[flag];
  return {
    subcommand,
    ...(server === undefined ? {} : { server }),
    ...(scope === undefined ? {} : { scope }),
  };
}

export function createMcpCommand(port: McpCommandPort): ExtensionCommandOptions {
  const find = (name: string): McpServerView | undefined =>
    port.servers().find((server) => server.name === name);

  // The servers a subcommand can act on, the likeliest first.
  async function candidatesFor(subcommand: ServerSubcommand): Promise<readonly McpServerView[]> {
    const servers = port.servers().filter(SERVER_SUBCOMMANDS[subcommand].applies);
    if (subcommand === "reconnect") {
      return servers.toSorted(
        (a, b) => Number(a.state === "connected") - Number(b.state === "connected"),
      );
    }
    if (subcommand === "login") return needsAuthFirst(servers);
    if (subcommand !== "logout") return servers;
    const signedIn = await port.signedInServers();
    return servers.filter(({ name }) => signedIn.has(name));
  }

  // Why a server that the person named cannot take the subcommand.
  function refusal(subcommand: ServerSubcommand, server: McpServerView): string | undefined {
    if (
      (subcommand === "enable" || subcommand === "disable") &&
      server.source.winning === "client"
    ) {
      return clientManagedServerMessage(server.name, subcommand);
    }
    if (SERVER_SUBCOMMANDS[subcommand].applies(server)) return undefined;
    if (subcommand === "reconnect") {
      if (server.source.winning === "client") {
        return `MCP server "${server.name}" is disabled and came from the editor or program, so it cannot be enabled.`;
      }
      return `MCP server "${server.name}" is disabled. Run /mcp enable ${server.name} first.`;
    }
    if (subcommand === "login" || subcommand === "logout") {
      return `MCP server "${server.name}" does not sign in with OAuth.`;
    }
    return undefined;
  }

  // The state a command leaves the server in, or undefined for one that is disabled.
  function stateReply(name: string): Reply | undefined {
    const server = find(name);
    if (server === undefined || !server.enabled) return undefined;
    const subject = `MCP server "${name}"`;
    switch (server.state) {
      case "connected": {
        const tools = counted(server.toolNames.length, "tool");
        return { text: `${subject} is connected (${tools}).`, level: "info" };
      }
      case "auth_required":
        return { text: `${subject} needs auth. Run /mcp login ${name}.`, level: "warning" };
      case "failed":
        return {
          text: `${subject} failed to connect. Run /mcp status ${name} for details.`,
          level: "error",
        };
      default:
        return { text: `${subject} is ${server.state}.`, level: "info" };
    }
  }

  function inspect(server: McpServerView): Reply {
    const listed = server.toolNames.slice(0, MAX_LISTED_TOOLS);
    const omitted = server.toolNames.length - listed.length;
    const more = omitted > 0 ? ` and ${omitted} more` : "";
    const lines = [
      `MCP server "${server.name}": ${mcpStateLabel(server)}`,
      `Transport: ${transportLabel(server)} (${server.target})`,
      `Tools: ${listed.length === 0 ? "none" : `${listed.join(", ")}${more}`}`,
      ...(server.lastError === undefined ? [] : [`Last error: ${server.lastError}`]),
      `Log: ${port.logPath}`,
    ];
    return { text: lines.join("\n"), level: "info" };
  }

  async function setEnabled(
    ctx: ExtensionCommandContext,
    name: string,
    enabled: boolean,
    scope?: McpConfigScope,
  ): Promise<Reply | undefined> {
    const result = await port.setEnabled(name, enabled, scope);
    if (!result.ok) return { text: result.message, level: "error" };
    for (const notice of result.notices ?? []) ctx.ui.notify(notice, "warning");
    // The other MCP Configuration File overrides the one just written, as the notice says.
    if (find(name)?.enabled !== enabled) return undefined;
    return enabled
      ? stateReply(name)
      : { text: `MCP server "${name}" is disabled.`, level: "info" };
  }

  async function login(ctx: ExtensionCommandContext, name: string): Promise<Reply | undefined> {
    const result = await port.login(name, {
      signal: ctx.signal,
      onAuthorizationUrl: (url) =>
        ctx.ui.notify(`Open this URL to sign in to MCP server "${name}":\n${url}`, "info"),
      // Where the Client cannot show a text field, its dialog would answer at once and cancel the
      // sign-in, so the sign-in waits for the browser alone (ADR 0025 §8).
      ...(ctx.hasUI && port.textFields !== false
        ? {
            promptForRedirectUrl: (url: string, signal: AbortSignal) =>
              ctx.ui.input(
                `Sign in to MCP server "${name}" in your browser at ${url}\nIf the browser cannot return here, paste the URL it was sent to`,
                "http://127.0.0.1/callback?code=...&state=...",
                { signal },
              ),
          }
        : {}),
    });
    // The Session that asked is gone.
    if (ctx.signal.aborted) return undefined;
    switch (result.status) {
      case "authenticated": {
        const text = `Signed in to MCP server "${name}".`;
        const state = stateReply(name);
        return state === undefined
          ? { text, level: "info" }
          : { text: `${text} ${state.text}`, level: state.level };
      }
      case "cancelled":
        return { text: `Sign-in to MCP server "${name}" was cancelled.`, level: "info" };
      case "busy":
        return {
          text: `A sign-in to MCP server "${result.server}" is already under way.`,
          level: "warning",
        };
      case "store_error":
        return { text: result.notice, level: "error" };
      default:
        return {
          text: `Sign-in to MCP server "${name}" failed: ${result.message}`,
          level: "error",
        };
    }
  }

  async function act(
    ctx: ExtensionCommandContext,
    subcommand: ServerSubcommand,
    name: string,
    scope?: McpConfigScope,
  ): Promise<Reply | undefined> {
    const server = find(name);
    if (server === undefined) {
      const shown = shorten(oneLine(name), MAX_NAME_LENGTH);
      return { text: `MCP server "${shown}" is not configured.`, level: "error" };
    }
    const refused = refusal(subcommand, server);
    if (refused !== undefined) return { text: refused, level: "warning" };
    switch (subcommand) {
      case "status":
        return inspect(server);
      case "reconnect":
        await port.reconnect(name);
        return stateReply(name);
      case "enable":
      case "disable":
        return await setEnabled(ctx, name, subcommand === "enable", scope);
      case "login":
        return await login(ctx, name);
      case "logout": {
        const result = await port.logout(name);
        return result.ok
          ? { text: `Signed out of MCP server "${name}".`, level: "info" }
          : { text: result.message, level: "error" };
      }
      default: {
        const unhandled: never = subcommand;
        throw new Error(`Unhandled /mcp subcommand: ${String(unhandled)}`);
      }
    }
  }

  const pick = (
    ctx: ExtensionCommandContext,
    title: string,
    servers: readonly McpServerView[],
  ): Promise<string | undefined> =>
    ctx.ui.select(
      title,
      servers.map((server) => ({
        label: server.name,
        value: server.name,
        description: describe(server),
      })),
      { signal: ctx.signal },
    );

  // The scope to save in, or "cancelled". Only a server that a trusted repository does not mention
  // yet leaves a choice (ADR 0021 §7.2).
  async function pickScope(
    ctx: ExtensionCommandContext,
    server: McpServerView,
  ): Promise<McpConfigScope | undefined | "cancelled"> {
    if (!port.isRepoTrusted() || server.source.repo) return undefined;
    const picked = await ctx.ui.select(
      `${server.enabled ? "Disable" : "Enable"} MCP server "${server.name}" in`,
      [
        { label: "Global", value: "global" },
        { label: "This repository (override)", value: "repo" },
      ],
      { signal: ctx.signal },
    );
    return picked === "global" || picked === "repo" ? picked : "cancelled";
  }

  async function openHub(ctx: ExtensionCommandContext): Promise<Reply | undefined> {
    const name = await pick(ctx, "MCP servers", port.servers());
    const server = name === undefined ? undefined : find(name);
    if (server === undefined) return undefined;
    const signedIn = server.usesOAuth && (await port.signedInServers()).has(server.name);
    const actions = serverSubcommands
      .filter(
        (action) => SERVER_SUBCOMMANDS[action].applies(server) && (action !== "logout" || signedIn),
      )
      .map((value) => ({ label: SERVER_SUBCOMMANDS[value].label, value }));
    const picked = await ctx.ui.select(
      `MCP server "${server.name}" (${mcpStateLabel(server)})`,
      actions,
      { signal: ctx.signal },
    );
    const action = actions.find(({ value }) => value === picked)?.value;
    if (action === undefined) return undefined;
    const scope = takesScope(action) ? await pickScope(ctx, server) : undefined;
    if (scope === "cancelled") return undefined;
    return await act(ctx, action, server.name, scope);
  }

  async function run(args: string, ctx: ExtensionCommandContext): Promise<Reply | undefined> {
    const parsed = parseArguments(args);
    if (parsed === undefined) return { text: `Usage: /mcp ${ARGUMENT_HINT}`, level: "warning" };
    if (port.servers().length === 0) {
      return {
        text: `No MCP server is configured. Add one to ${port.globalConfigPath} and run /reload.`,
        level: "info",
      };
    }
    const { subcommand, scope } = parsed;
    if (subcommand === "list") return await openHub(ctx);
    let { server } = parsed;
    if (server === undefined) {
      const candidates = await candidatesFor(subcommand);
      if (candidates.length === 0) {
        return {
          text: `There is no MCP server to ${SERVER_SUBCOMMANDS[subcommand].verb}.`,
          level: "info",
        };
      }
      server = await pick(ctx, SERVER_SUBCOMMANDS[subcommand].description, candidates);
      if (server === undefined) return undefined;
    }
    return await act(ctx, subcommand, server, scope);
  }

  async function complete(prefix: string): Promise<ExtensionCommandCompletionItem[]> {
    const tokens = prefix.trimStart().split(/\s+/);
    const typed = tokens.at(-1) ?? "";
    const [subcommand = "", server = ""] = tokens;
    // The value replaces everything after `/mcp `.
    const items = (
      before: readonly string[],
      options: readonly { readonly label: string; readonly description?: string }[],
    ): ExtensionCommandCompletionItem[] =>
      options
        .filter(({ label }) => label.startsWith(typed))
        .map((option) => ({ ...option, value: [...before, option.label].join(" ") }));

    if (tokens.length === 1) {
      return items(
        [],
        [
          { label: "list", description: LIST_DESCRIPTION },
          ...serverSubcommands.map((label) => ({
            label,
            description: SERVER_SUBCOMMANDS[label].description,
          })),
        ],
      );
    }
    if (!isServerSubcommand(subcommand)) return [];
    if (tokens.length === 2) {
      const servers = await candidatesFor(subcommand);
      return items(
        [subcommand],
        servers.map((view) => ({ label: view.name, description: describe(view) })),
      );
    }
    if (tokens.length === 3 && takesScope(subcommand)) {
      return items(
        [subcommand, server],
        [
          { label: "--global", description: "Save in the Global MCP Configuration File" },
          ...(port.isRepoTrusted()
            ? [{ label: "--repo", description: "Save as an override of this repository" }]
            : []),
        ],
      );
    }
    return [];
  }

  return {
    description: "Show and manage MCP servers",
    argumentHint: ARGUMENT_HINT,
    getArgumentCompletions: complete,
    async handler(args, ctx) {
      const reply = await run(args, ctx);
      if (reply !== undefined) ctx.ui.notify(reply.text, reply.level);
    },
  };
}
