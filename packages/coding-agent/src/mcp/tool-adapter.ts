import type { ToolError } from "@coding-agent/agent-core";
import type { TObject } from "typebox";
import { messageOf, type Redact } from "../diagnostics.ts";
import type { ExtensionToolDefinition } from "../extensions/public.ts";
import { fingerprintMcpTool } from "./fingerprint.ts";
import { allocateMcpToolNames, type McpToolIdentity } from "./naming.ts";
import {
  formatArguments,
  type McpProgress,
  type McpProgressTracker,
  mcpLabel,
  renderMcpCall,
  renderMcpResult,
  withMcpProgress,
} from "./render.ts";
import { type McpAdvertisedTool, type McpToolAnnotations, normalizeMcpTool } from "./schema.ts";
import { mcpFailure, mcpRequestFailure, serializeMcpToolResult } from "./serialize.ts";
import { redactedLine, redactedSnippet, shorten } from "./text.ts";

// Turns the tools MCP Servers list into Extension Tools (ADR 0021 §4).

// ADR 0021 §4.3: a server's annotations are hints it chose, so none of them can change this.
const MUTATION = "mutating";

const WARNING_NAME_LENGTH = 80;

export interface McpToolCallRequest extends McpToolIdentity {
  // Of the definition the call was approved for.
  readonly fingerprint: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  onProgress(progress: McpProgress): void;
}

/** What the adapted tools need from the MCP client manager. */
export interface McpToolPort {
  /** The fingerprint of the tool as the server lists it now, or undefined once it is gone. */
  liveFingerprint(server: string, rawName: string): string | undefined;
  /**
   * Sends `tools/call` and resolves with the raw result. A request that waited in a queue must be
   * rejected instead of sent when its `fingerprint` is no longer the live one. When the port cancels
   * a request for a reason other than `signal`, such as closing the server, it must reject with an
   * `AbortError`.
   */
  callTool(request: McpToolCallRequest): Promise<unknown>;
}

export interface AdaptedMcpTool extends McpToolIdentity {
  readonly fingerprint: string;
  // Not part of the fingerprint, but the definition shows them.
  readonly annotations: McpToolAnnotations | undefined;
  readonly definition: ExtensionToolDefinition<TObject>;
}

export interface McpToolAdaptation {
  readonly tools: readonly AdaptedMcpTool[];
  // One Session notice for each tool that was skipped.
  readonly warnings: readonly string[];
}

export interface AdaptMcpToolsOptions {
  readonly port: McpToolPort;
  readonly redact: Redact;
  // Whether core or another Extension owns the name.
  isForeignTool(name: string): boolean;
  readonly progress?: McpProgressTracker;
}

interface AdaptableTool extends McpToolIdentity {
  readonly schema: TObject;
  readonly description: string;
  readonly fingerprint: string;
  readonly annotations: McpToolAnnotations | undefined;
}

// Only the cues that warn. A server that calls its own tool read-only must not reassure anyone.
function riskCues(annotations: McpToolAnnotations | undefined): string[] {
  return [
    ...(annotations?.destructiveHint === true ? ["[destructive]"] : []),
    ...(annotations?.openWorldHint === true ? ["[external]"] : []),
  ];
}

function createDefinition(
  tool: AdaptableTool & { readonly name: string },
  { port, redact, progress }: AdaptMcpToolsOptions,
): ExtensionToolDefinition<TObject> {
  const { name, server, rawName, schema, description, fingerprint, annotations } = tool;
  const label = redact(mcpLabel(server, rawName));

  // An Approval covers the definition the person saw, so a changed one needs a new Agent Run.
  const definitionProblem = (): ToolError | undefined =>
    port.liveFingerprint(server, rawName) === fingerprint
      ? undefined
      : {
          code: "TOOL_INTERNAL_ERROR",
          message: `${label} was changed or removed by its MCP Server; retry in a new Agent Run`,
        };

  return {
    name,
    description: redact(description),
    parameters: schema,
    mutation: MUTATION,
    promptSnippet: redactedSnippet(description, redact),
    async prepare(input) {
      const problem = definitionProblem();
      if (problem !== undefined) return { ok: false, ...problem };
      // The arguments stay whole, as a command does, because the person approves all of them.
      const summary = [label, ...riskCues(annotations), formatArguments(input, redact)]
        .filter((part) => part !== "")
        .join(" ");
      return { ok: true, prepared: { input, paths: [], summary } };
    },
    async execute({ input }, { signal }) {
      const context = { action: `tools/call for ${label}`, signal, redact };
      if (signal.aborted) return mcpRequestFailure(undefined, context);
      const problem = definitionProblem();
      if (problem !== undefined) return mcpFailure(problem, redact);
      try {
        const raw = await withMcpProgress(progress, { server, tool: rawName }, (onProgress) =>
          port.callTool({
            server,
            rawName,
            fingerprint,
            arguments: input as Readonly<Record<string, unknown>>,
            signal,
            onProgress,
          }),
        );
        return serializeMcpToolResult(raw, redact);
      } catch (error) {
        return mcpRequestFailure(error, context);
      }
    },
    renderCall: (args) => renderMcpCall(label, args, redact),
    renderResult: (details, options) => renderMcpResult(label, details, options),
  };
}

/**
 * Adapts the tools of every connected MCP Server. Pass all servers at once, because name collisions
 * are settled across them. A tool that cannot be registered safely is skipped with a warning.
 */
export function adaptMcpTools(
  servers: readonly { readonly server: string; readonly tools: readonly McpAdvertisedTool[] }[],
  options: AdaptMcpToolsOptions,
): McpToolAdaptation {
  const warnings: string[] = [];
  const skip = ({ server, rawName }: McpToolIdentity, reason: string): void => {
    const shownName = shorten(redactedLine(rawName, options.redact), WARNING_NAME_LENGTH);
    warnings.push(`Skipped tool "${shownName}" of MCP Server "${server}": ${reason}`);
  };

  const adaptable: AdaptableTool[] = [];
  for (const { server, tools } of servers) {
    for (const tool of tools) {
      const identity = { server, rawName: tool.name };
      const normalized = normalizeMcpTool(server, tool);
      if (!normalized.ok) {
        skip(identity, normalized.reason);
        continue;
      }
      const bound = {
        ...identity,
        schema: normalized.schema,
        description: normalized.description,
        mutation: MUTATION,
      } as const;
      try {
        const fingerprint = fingerprintMcpTool(bound);
        adaptable.push({ ...bound, fingerprint, annotations: tool.annotations });
      } catch (error) {
        skip(identity, `its definition has no fingerprint: ${messageOf(error)}`);
      }
    }
  }

  const { allocated, skipped } = allocateMcpToolNames(adaptable, options.isForeignTool);
  for (const tool of skipped) skip(tool, tool.reason);
  return {
    tools: allocated.map((tool) => ({
      server: tool.server,
      rawName: tool.rawName,
      fingerprint: tool.fingerprint,
      annotations: tool.annotations,
      definition: createDefinition(tool, options),
    })),
    warnings,
  };
}
