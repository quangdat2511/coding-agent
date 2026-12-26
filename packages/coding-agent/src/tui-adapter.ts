import type { renderTui, TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import { messageOf } from "./diagnostics.ts";
import type { ExtensionToolRenderers } from "./extensions/tools.ts";
import { KEYBINDINGS_FILE_NAME } from "./keybindings-file.ts";
import {
  projectTuiSessionLogEntry,
  type TuiProjectionOptions,
  type TuiProjectionState,
} from "./projection.ts";
import type { ControllerState, ControllerUpdate, SessionController } from "./session-controller.ts";
import type { SessionLogEntry } from "./session-log.ts";
import type { ProjectTrust } from "./trust/project-trust.ts";

// The TUI adapter (ADR 0009 §7.1 and §7.2): it projects the Session Controller's updates into
// TuiModel and passes the TUI's Actions through unchanged. It decides nothing.

type RenderTuiProps = Parameters<typeof renderTui>[0];
export type ShortcutConflict = Parameters<
  NonNullable<RenderTuiProps["onShortcutConflicts"]>
>[0][number];
export type KeyBindingProblem = Parameters<
  NonNullable<RenderTuiProps["onKeyBindingProblems"]>
>[0][number];
export type RequestArgumentCompletions = NonNullable<
  RenderTuiProps["onRequestArgumentCompletions"]
>;
export type ArgumentCompletionItem = NonNullable<
  Awaited<ReturnType<RequestArgumentCompletions>>
>[number];

export type RenderTui = (props: {
  model: TuiModel;
  handlers: TuiHandlers;
  startInPicker?: boolean;
  onExtensionShortcut?: (command: string) => void | Promise<void>;
  onShortcutConflicts?: (conflicts: readonly ShortcutConflict[]) => void;
  onKeyBindingProblems?: (problems: readonly KeyBindingProblem[]) => void;
  onRequestArgumentCompletions?: RequestArgumentCompletions;
}) => TuiHandle;

export interface AttachOptions {
  // Opens the TUI with the Session picker showing, as `--resume` does (ADR 0009 §9.4).
  readonly startInPicker?: boolean;
  // Looks up synchronous own-tool renderers (`renderCall` / `renderResult`) for projection
  // (ADR 0011 §5.3).
  readonly renderersOf?: (toolName: string) => ExtensionToolRenderers | undefined;
  readonly redact?: (text: string) => string;
  // Read at projection time so live setting changes apply to the current TUI.
  readonly cacheWarmingNotices?: () => boolean;
  // Fetches dynamic argument completions for an Extension Command (ADR 0014 §3.3, §5.6).
  readonly requestArgumentCompletions?: RequestArgumentCompletions;
  // The Project Trust of the process, mirrored into `TuiModel.projectTrust` for the Trust dialog
  // (ADR 0020 §7.1). Left out, the TUI has no Trust dialog and `/trust` opens nothing.
  readonly projectTrust?: Pick<ProjectTrust, "repoRoot" | "state" | "subscribe">;
}

export interface AttachedTui {
  readonly handle: TuiHandle;
  // Stops the updates. The TUI stays up until its handle is unmounted.
  readonly detach: () => void;
}

const shownEntry = {
  session_notice: "A Session notice",
  reasoning: "Stored reasoning",
  interrupted: "An interrupted Agent Run",
  extension_message: "An Extension Message",
  usage: "Usage entry",
  compaction: "A compaction",
  submission_not_started: "A Coding Task that did not start",
} as const;

// The model of a Session with nothing in its Session view yet.
function emptyModel(state: ControllerState): TuiModel {
  return withState({ sessionView: [], session: state.session, queue: state.queue }, state);
}

// Maps the controller's state onto `session`, `compaction`, `run`, `queue`, Slash Commands, and
// Extension UI JSON state.
function withState(model: TuiModel, state: ControllerState): TuiModel {
  const {
    compaction: _shownCompaction,
    run: _shownRun,
    pendingDialogs: _shownDialogs,
    loginDialog: _shownLoginDialog,
    statuses: _shownStatuses,
    workingMessage: _shownWorkingMessage,
    widgets: _shownWidgets,
    shortcuts: _shownShortcuts,
    keybindings: _shownKeybindings,
    keyTableRevision: _shownKeyTableRevision,
    slashCommands: _shownSlashCommands,
    ...rest
  } = model;
  return {
    ...rest,
    session: state.session,
    ...(state.compaction === undefined ? {} : { compaction: state.compaction }),
    ...(state.run === undefined ? {} : { run: state.run }),
    queue: state.queue,
    ...(state.pendingDialogs === undefined ? {} : { pendingDialogs: state.pendingDialogs }),
    ...(state.loginDialog === undefined ? {} : { loginDialog: state.loginDialog }),
    ...(state.statuses === undefined ? {} : { statuses: state.statuses }),
    ...(state.workingMessage === undefined ? {} : { workingMessage: state.workingMessage }),
    ...(state.widgets === undefined ? {} : { widgets: state.widgets }),
    ...(state.shortcuts === undefined ? {} : { shortcuts: state.shortcuts }),
    ...(state.keybindings === undefined ? {} : { keybindings: state.keybindings }),
    ...(state.keyTableRevision === undefined ? {} : { keyTableRevision: state.keyTableRevision }),
    slashCommands: state.slashCommands,
  };
}

type TuiProjectTrust = NonNullable<TuiModel["projectTrust"]>;

// The Trust dialog's copy of the Project Trust state: the decision, the Gated Resources found and
// whether to ask. The paths go through `redact`, as every other text the TUI shows.
function projectTrustModel(
  projectTrust: Pick<ProjectTrust, "repoRoot" | "state">,
  redact: (text: string) => string,
): TuiProjectTrust {
  const { decision, source, decidedAt, ask, resources } = projectTrust.state();
  return {
    repoRoot: redact(projectTrust.repoRoot),
    state: { decision, source, ...(decidedAt === undefined ? {} : { decidedAt }) },
    resources: resources.map(({ label, paths }) => ({ label, paths: paths.map(redact) })),
    ask,
  };
}

export function describeShortcutConflict(conflict: ShortcutConflict): string {
  switch (conflict.reason) {
    case "builtin":
      if (conflict.winner?.startsWith("ext.")) {
        return `Extension shortcut "${conflict.command}" (${conflict.key}) conflicts with "${conflict.winner}"; the earlier binding won.`;
      }
      return `Extension shortcut "${conflict.command}" (${conflict.key}) conflicts with built-in binding${conflict.winner === undefined ? "" : ` "${conflict.winner}"`}; built-in binding won.`;
    case "fixed":
      return `Extension shortcut "${conflict.command}" (${conflict.key}) conflicts with a reserved Prompt key; built-in binding won.`;
    case "unsupported":
      return `Extension shortcut "${conflict.command}" (${conflict.key}) was not bound: unsupported key.`;
    case "invalid":
      return `Extension shortcut "${conflict.command}" (${conflict.key}) was not bound: invalid command name.`;
    default: {
      const unhandled: never = conflict.reason;
      throw new Error(`Unhandled shortcut conflict reason: ${String(unhandled)}`);
    }
  }
}

// The name of a context in a notice.
const CONTEXT_NAMES = {
  prompt: "the Prompt",
  queue: "the queue selection mode",
  edit: "an edit",
  picker: "the Session picker",
  modelSelector: "the Model selector",
  thinkingLevel: "the Thinking Level mode",
} as const;

// An action as a warning names it, or "an entry" when it is too odd to name.
function entryOf(action: string | undefined): string {
  return action === undefined ? "an entry" : `"${action}"`;
}

// The warning for something in the Keybindings File that was not applied. It holds action ids and
// keys the TUI has read, and never what the person wrote (see KeyBindingProblem).
export function describeKeyBindingProblem(problem: KeyBindingProblem): string {
  const file = KEYBINDINGS_FILE_NAME;
  switch (problem.kind) {
    case "unknownAction":
      return problem.action === undefined
        ? `Ignored an entry in ${file}: it is not an action.`
        : `Ignored "${problem.action}" in ${file}: it is not an action.`;
    case "invalidKey":
      return problem.reason === "unsupported"
        ? `Ignored key ${problem.index + 1} of ${entryOf(problem.action)} in ${file}: "${problem.token}" is not a key or modifier this terminal UI can read.`
        : `Ignored key ${problem.index + 1} of ${entryOf(problem.action)} in ${file}: it is not a valid key.`;
    case "fixedKey":
      return `Ignored ${problem.key} for "${problem.action}" in ${file}: ${problem.contexts.map((context) => CONTEXT_NAMES[context]).join(" and ")} keep${problem.contexts.length === 1 ? "s" : ""} it for typing, moving or scrolling.`;
    case "conflict":
      return problem.loserFrom === "default"
        ? `${problem.key} in ${CONTEXT_NAMES[problem.context]} now belongs to "${problem.winner}" from ${file}, so "${problem.loser}" lost its default key.`
        : `${problem.key} in ${CONTEXT_NAMES[problem.context]} is bound to both "${problem.winner}" and "${problem.loser}" in ${file}; "${problem.winner}" keeps it.`;
    default: {
      const unhandled: never = problem;
      throw new Error(`Unhandled key binding problem: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function attachTui(
  controller: SessionController,
  render: RenderTui,
  options: AttachOptions = {},
): AttachedTui {
  const redact = options.redact ?? ((text: string) => text);
  const trust = options.projectTrust;
  // Kept across Session switches: Project Trust belongs to the process, not to a Session.
  const withTrust = (next: TuiModel): TuiModel =>
    trust === undefined ? next : { ...next, projectTrust: projectTrustModel(trust, redact) };
  // With `ask` set, the TUI mounts with the Trust dialog showing (ADR 0020 §7.2).
  let model = withTrust(emptyModel(controller.state()));
  // Projection-only state owned by the adapter (not on TuiModel). Reset when a Session is opened.
  let cacheWarmNotice: TuiProjectionState | undefined;
  // Rows the adapter adds itself, when an entry cannot be shown.
  let failures = 0;

  // `model` is the whole state, so a draw that failed is repaired by the next one. It gets no
  // notice of its own: a terminal that cannot draw the Session view cannot draw a notice either.
  function draw(): void {
    try {
      handle.update(model);
    } catch {}
  }

  const projectionOptions: TuiProjectionOptions = {
    ...(options.renderersOf === undefined ? {} : { renderersOf: options.renderersOf }),
    ...(options.redact === undefined ? {} : { redact: options.redact }),
    ...(options.cacheWarmingNotices === undefined
      ? {}
      : { cacheWarmingNotices: options.cacheWarmingNotices }),
    ...(options.renderersOf === undefined
      ? {}
      : {
          onDiagnostic: (diag) => {
            queueMicrotask(() => {
              controller.notice(
                `[${diag.extensionId}] tool "${diag.toolName}": ${diag.message}`,
                "warning",
              );
            });
          },
        }),
  };

  // A failure here loses one entry from the display and never reaches the Agent Run.
  function project(entry: SessionLogEntry, prev: TuiModel): TuiModel {
    try {
      const projected = projectTuiSessionLogEntry(entry, prev, projectionOptions, cacheWarmNotice);
      cacheWarmNotice = projected.cacheWarmNotice;
      return projected.model;
    } catch (error) {
      const shown =
        "sequence" in entry ? `Event ${entry.sequence} (${entry.type})` : shownEntry[entry.type];
      return {
        ...prev,
        sessionView: [
          ...prev.sessionView,
          {
            kind: "notice",
            id: `coding-agent/display-${++failures}`,
            text: `${shown} could not be shown: ${messageOf(error)}`,
          },
        ],
      };
    }
  }

  function receive(update: ControllerUpdate): void {
    switch (update.type) {
      case "opened":
        // A new or resumed Session is drawn again from an empty model.
        cacheWarmNotice = undefined;
        model = update.log.reduce(
          (drawn, entry) => project(entry, drawn),
          withTrust(emptyModel(update.state)),
        );
        break;
      case "appended":
        model = project(update.entry, model);
        break;
      case "state":
        model = withState(model, update.state);
        break;
      default: {
        const unhandled: never = update;
        throw new Error(`Unhandled controller update: ${JSON.stringify(unhandled)}`);
      }
    }
    draw();
  }

  const onAction: TuiHandlers["onAction"] = (id, args) => {
    if (id === "session.export") {
      return Promise.reject(
        new Error(`The Session Controller does not carry ${id} yet`),
      ) as ReturnType<TuiHandlers["onAction"]>;
    }
    return controller.act(id, args as never) as ReturnType<TuiHandlers["onAction"]>;
  };

  const handle = render({
    model,
    handlers: { onAction },
    ...(options.startInPicker === true ? { startInPicker: true } : {}),
    onExtensionShortcut: (command) => controller.runShortcut(command),
    onShortcutConflicts: (conflicts) => {
      for (const conflict of conflicts) {
        queueMicrotask(() => {
          controller.notice(describeShortcutConflict(conflict), "warning");
        });
      }
    },
    onKeyBindingProblems: (problems) => {
      for (const problem of problems) {
        queueMicrotask(() => {
          controller.notice(describeKeyBindingProblem(problem), "warning");
        });
      }
    },
    ...(options.requestArgumentCompletions === undefined
      ? {}
      : { onRequestArgumentCompletions: options.requestArgumentCompletions }),
  });
  const detachController = controller.subscribe(receive);
  // Project Trust tells its listeners after each resolve and each choice, also in the middle of a
  // `/reload`, so the Trust dialog asks as soon as a new Gated Resource needs a decision.
  const detachTrust = trust?.subscribe(() => {
    model = withTrust(model);
    draw();
  });
  const detach = () => {
    detachTrust?.();
    detachController();
  };
  return { handle, detach };
}
