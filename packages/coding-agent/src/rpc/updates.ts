import type { AssistantMessage } from "@coding-agent/ai";
import type { ControllerState, ControllerUpdate } from "../session-controller.ts";
import type { SessionLogEntry } from "../session-log.ts";
import type { SlashCommandEntry } from "../slash-commands.ts";
import { stripRawUsage } from "../turn-cost.ts";
import {
  type RpcAssistantMessage,
  type RpcLogEntry,
  type RpcState,
  type RpcUpdate,
  STATE_KEYS_LEFT_OUT,
} from "./protocol.ts";

// What one Controller Update becomes on the wire. `history` holds the saved entries of a resumed
// Session, which go out at the reader's pace and before the reply to `initialize` (ADR 0025 §5.4).
export interface ForwardedUpdates {
  readonly history: readonly RpcUpdate[];
  readonly live: readonly RpcUpdate[];
}

export type UpdatesOf = (update: ControllerUpdate) => ForwardedUpdates;

const LEFT_OUT: ReadonlySet<string> = new Set(STATE_KEYS_LEFT_OUT);

export const rpcStateOf = (state: ControllerState): RpcState =>
  Object.fromEntries(Object.entries(state).filter(([key]) => !LEFT_OUT.has(key))) as RpcState;

function withoutProviderMessageData(message: AssistantMessage): RpcAssistantMessage {
  const { usage, content, ...rest } = message;
  return {
    ...rest,
    content: content.map((block) => {
      if (block.type === "text" || block.signature === undefined) return block;
      const { signature: _signature, ...kept } = block;
      return kept;
    }),
    ...(usage === undefined ? {} : { usage: stripRawUsage(usage) }),
  };
}

// Session log entries go out as they are, except provider data: `signature` and raw usage
// (ADR 0025 §5.7).
export function withoutProviderData(entry: SessionLogEntry): RpcLogEntry {
  switch (entry.type) {
    case "assistant_message_completed":
      return {
        ...entry,
        data: { ...entry.data, message: withoutProviderMessageData(entry.data.message) },
      };
    case "run_settled": {
      const { result } = entry.data;
      if (result.finalMessage === undefined) return entry as RpcLogEntry;
      return {
        ...entry,
        data: {
          ...entry.data,
          result: { ...result, finalMessage: withoutProviderMessageData(result.finalMessage) },
        },
      } as RpcLogEntry;
    }
    case "routing_call": {
      const { usage, ...call } = entry;
      return usage === undefined ? call : { ...call, usage: stripRawUsage(usage) };
    }
    default:
      return entry;
  }
}

const appended = (entry: SessionLogEntry): RpcUpdate => ({
  type: "appended",
  entry: withoutProviderData(entry),
});

/**
 * Maps what the Session Controller publishes to `session.update` (ADR 0025 §5.7). An RPC Session
 * is opened with `switchesSessions: false`, so the controller publishes `opened` once: the
 * opening. With `history` every entry of its log goes out as history, and without it only the
 * Session notices, which are never saved and so belong to this opening. Its state and Slash
 * Commands are in the reply to `initialize`. After that, a `state` goes out whole at each change,
 * followed by `commands` when the Slash Commands changed.
 */
export function rpcUpdates(options: { readonly history: boolean }): UpdatesOf {
  let commands: string | undefined;

  const commandsChanged = (current: readonly SlashCommandEntry[]): boolean => {
    const shown = JSON.stringify(current);
    if (shown === commands) return false;
    commands = shown;
    return true;
  };

  return (update) => {
    switch (update.type) {
      case "opened": {
        commandsChanged(update.state.slashCommands);
        if (options.history) return { history: update.log.map(appended), live: [] };
        const notices = update.log.filter((entry) => entry.type === "session_notice");
        return { history: [], live: notices.map(appended) };
      }
      case "appended":
        return { history: [], live: [appended(update.entry)] };
      case "state": {
        const live: RpcUpdate[] = [{ type: "state", state: rpcStateOf(update.state) }];
        if (commandsChanged(update.state.slashCommands)) {
          live.push({ type: "commands", commands: update.state.slashCommands });
        }
        return { history: [], live };
      }
    }
  };
}
