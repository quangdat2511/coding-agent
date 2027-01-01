import type {
  AssistantMessageCompletedEvent,
  CancelledResult,
  FailedResult,
  RunEventEnvelope,
  RunSettledEvent,
  SucceededResult,
  UsageTotals,
} from "@coding-agent/agent-core";
import type { AssistantMessage, ReasoningBlock, TextBlock, ToolCallBlock } from "@coding-agent/ai";
import type { SessionRefusalCode } from "../open-session.ts";
import type { ControllerActions, ControllerState, SubmitOutcome } from "../session-controller.ts";
import type { SessionLogEntry, SessionRoutingCall } from "../session-log.ts";
import type { SlashCommandEntry } from "../slash-commands.ts";

export const RPC_PROTOCOL_VERSION = 1;

type ExposedActions = Pick<
  ControllerActions,
  | "session.submit"
  | "session.compact"
  | "session.export"
  | "compaction.cancel"
  | "run.cancel"
  | "run.resolveApproval"
  | "dialog.resolve"
  | "trust.decide"
  | "model.list"
  | "model.select"
  | "thinking.set"
  | "queue.sendNow"
  | "queue.delete"
  | "queue.dequeue"
  | "extensions.reload"
  | "extensions.cancelReload"
  | "packages.list"
>;

export type RpcAction = keyof ExposedActions;
export type RpcMethod = "initialize" | RpcAction;
export type RpcId = string | number;

export type RpcMcpProtocolPreference = "auto" | "2026-07-28";
export type RpcMcpOAuthClientRegistration = "auto" | "dcr" | "cimd";

export interface RpcMcpOAuthConfig {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopes?: readonly string[];
  /** @asType integer */
  readonly callbackPort?: number;
  readonly callbackUrl?: string;
  readonly clientMetadataUrl?: string;
  readonly authServerMetadataUrl?: string;
  readonly clientRegistration?: RpcMcpOAuthClientRegistration;
}

interface RpcMcpServerShared {
  readonly enabled?: boolean;
  readonly timeout?: number;
  readonly connectTimeout?: number;
  readonly protocol?: RpcMcpProtocolPreference;
  readonly description?: string;
}

export interface RpcMcpStdioServerConfig extends RpcMcpServerShared {
  readonly type?: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface RpcMcpHttpServerConfig extends RpcMcpServerShared {
  readonly type?: "http" | "streamable-http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: RpcMcpOAuthConfig;
}

export type RpcMcpServerConfig = RpcMcpStdioServerConfig | RpcMcpHttpServerConfig;
export type RpcMcpServers = Readonly<Record<string, RpcMcpServerConfig>>;

export interface InitializeParams {
  /** @asType integer */
  readonly protocolVersion: number;
  readonly client: { readonly name: string; readonly version: string };
  readonly dialogs: boolean;
  readonly history?: boolean;
  readonly parentId?: string;
  readonly mcpServers?: RpcMcpServers;
}

export interface InitializeResult {
  readonly protocolVersion: typeof RPC_PROTOCOL_VERSION;
  readonly agent: { readonly version: string };
  readonly state: RpcState;
  readonly commands: readonly SlashCommandEntry[];
}

export type InitializeRefusal =
  | { readonly code: "unsupported_version"; readonly supported: readonly number[] }
  | { readonly code: "already_initialized" }
  | { readonly code: SessionRefusalCode };

type NotInitialized = { readonly code: "not_initialized" };

type ActionReply<A extends RpcAction> = Awaited<ExposedActions[A]["reply"]>;
type SuccessOf<R> = R extends { readonly ok: true } ? Omit<R, "ok"> : never;
type RefusalOf<R> = R extends { readonly ok: false; readonly reason: infer Reason }
  ? Reason
  : never;

export type RpcParams = { readonly initialize: InitializeParams } & {
  readonly [A in RpcAction]: ExposedActions[A]["args"];
};

export type RpcResults = {
  readonly initialize: InitializeResult;
  readonly "session.submit": SubmitOutcome;
} & {
  readonly [A in Exclude<RpcAction, "session.submit">]: SuccessOf<ActionReply<A>>;
};

export type RpcRefusals = { readonly initialize: InitializeRefusal } & {
  readonly [A in RpcAction]: NotInitialized | RefusalOf<ActionReply<A>>;
};

interface RequestHead<M extends RpcMethod> {
  readonly jsonrpc: "2.0";
  readonly id: RpcId;
  readonly method: M;
}

export type OptionalParamsAction =
  | "session.compact"
  | "session.export"
  | "run.cancel"
  | "model.list"
  | "queue.dequeue"
  | "extensions.reload"
  | "extensions.cancelReload"
  | "packages.list";

export type RpcRequest =
  | {
      [M in Exclude<keyof RpcParams, OptionalParamsAction>]: RequestHead<M> & {
        readonly params: RpcParams[M];
      };
    }[Exclude<keyof RpcParams, OptionalParamsAction>]
  | {
      [M in OptionalParamsAction]: RequestHead<M> & { readonly params?: RpcParams[M] };
    }[OptionalParamsAction];

export interface RpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: RpcId;
  readonly result: object;
}

export interface RpcRefusalError {
  readonly code: 1;
  readonly message: string;
  readonly data: { readonly code: string };
}

export type RpcFailure =
  | {
      readonly jsonrpc: "2.0";
      readonly id: RpcId;
      readonly error:
        | RpcRefusalError
        | { readonly code: -32601; readonly message: string }
        | {
            readonly code: -32602;
            readonly message: string;
            readonly data: { readonly field: string };
          };
    }
  | {
      readonly jsonrpc: "2.0";
      readonly id: null;
      readonly error: { readonly code: -32700 | -32600; readonly message: string };
    };

export const STATE_KEYS_LEFT_OUT = [
  "slashCommands",
  "shortcuts",
  "keybindings",
  "keyTableRevision",
  "loginDialog",
  // The TUI's Package progress, which stays off `stdout` (ADR 0030 §4.3).
  "reload",
] as const;

export type RpcState = Omit<ControllerState, (typeof STATE_KEYS_LEFT_OUT)[number]>;

export interface RpcAssistantMessage extends Omit<AssistantMessage, "content" | "usage"> {
  readonly content: readonly (
    | TextBlock
    | Omit<ToolCallBlock, "signature">
    | Omit<ReasoningBlock, "signature" | "textField">
  )[];
  readonly usage?: UsageTotals;
}

type RpcAgentResult =
  | (Omit<SucceededResult, "finalMessage"> & { readonly finalMessage: RpcAssistantMessage })
  | (Omit<FailedResult, "finalMessage"> & { readonly finalMessage?: RpcAssistantMessage })
  | (Omit<CancelledResult, "finalMessage"> & { readonly finalMessage?: RpcAssistantMessage });

export type RpcLogEntry =
  | Exclude<
      SessionLogEntry,
      { readonly type: "assistant_message_completed" | "run_settled" | "routing_call" }
    >
  | RunEventEnvelope<
      "assistant_message_completed",
      Omit<AssistantMessageCompletedEvent["data"], "message"> & { message: RpcAssistantMessage }
    >
  | RunEventEnvelope<
      "run_settled",
      Omit<RunSettledEvent["data"], "result"> & { result: RpcAgentResult }
    >
  | (Omit<SessionRoutingCall, "usage"> & { readonly usage?: UsageTotals });

export type RpcUpdate =
  | { readonly type: "appended"; readonly entry: RpcLogEntry }
  | { readonly type: "state"; readonly state: RpcState }
  | { readonly type: "commands"; readonly commands: readonly SlashCommandEntry[] };

export interface RpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: "session.update";
  readonly params: RpcUpdate;
}

export type RpcAgentMessage = RpcSuccess | RpcFailure | RpcNotification;
