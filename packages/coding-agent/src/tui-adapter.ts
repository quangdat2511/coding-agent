import type { renderTui, TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import type { TuiBoundary } from "./crash-boundary.ts";
import type { ExtensionToolRenderers } from "./extensions/tools.ts";
import { KEYBINDINGS_FILE_NAME } from "./keybindings-file.ts";
import { createSessionViewProjector, type ProjectionDiagnostic } from "./projection.ts";
import type { ControllerState, ControllerUpdate, SessionController } from "./session-controller.ts";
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

export type RenderTui = typeof renderTui;

export interface AttachOptions {
  readonly boundary?: TuiBoundary;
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
  // Diagnostic sinks feeding `DiagnosticStore` (ADR 0022 §5.3).
  readonly onProjectionDiagnostic?: (diagnostic: ProjectionDiagnostic) => void;
  readonly onShortcutConflict?: (conflict: ShortcutConflict) => void;
  readonly onKeyBindingProblem?: (problem: KeyBindingProblem) => void;
}

export interface AttachedTui {
  readonly handle: TuiHandle;
  // Stops the updates. The TUI stays up until its handle is unmounted.
  readonly detach: () => void;
}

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
  scopedModels: "the Scoped Models list",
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

  const boundary = options.boundary;
  function draw(): void {
    try {
      handle.update(model);
    } catch (error) {
      if (!boundary) throw error;
      boundary.renderError(error);
    }
  }

  const view = createSessionViewProjector({
    ...(options.renderersOf === undefined ? {} : { renderersOf: options.renderersOf }),
    ...(options.redact === undefined ? {} : { redact: options.redact }),
    ...(options.cacheWarmingNotices === undefined
      ? {}
      : { cacheWarmingNotices: options.cacheWarmingNotices }),
    ...(options.renderersOf === undefined
      ? {}
      : {
          onDiagnostic: (diag) => {
            options.onProjectionDiagnostic?.(diag);
            queueMicrotask(() => {
              controller.notice(
                `[${diag.extensionId}] tool "${diag.toolName}": ${diag.message}`,
                "warning",
              );
            });
          },
        }),
  });

  function receive(update: ControllerUpdate): void {
    switch (update.type) {
      case "opened":
        // A new or resumed Session is drawn again from an empty model.
        model = view.redraw(update.log, withTrust(emptyModel(update.state)));
        break;
      case "appended":
        model = view.project(update.entry, model);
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

  const onAction: TuiHandlers["onAction"] = (id, args) =>
    controller.act(id, args as never) as ReturnType<TuiHandlers["onAction"]>;

  const handle = render({
    ...(boundary && { onEmergencyReady: boundary.register, onWriteError: boundary.writeError }),
    model,
    handlers: { onAction },
    ...(options.startInPicker === true ? { startInPicker: true } : {}),
    onExtensionShortcut: (command) => controller.runShortcut(command),
    onShortcutConflicts: (conflicts) => {
      for (const conflict of conflicts) {
        options.onShortcutConflict?.(conflict);
        queueMicrotask(() => {
          controller.notice(describeShortcutConflict(conflict), "warning");
        });
      }
    },
    onKeyBindingProblems: (problems) => {
      for (const problem of problems) {
        options.onKeyBindingProblem?.(problem);
        queueMicrotask(() => {
          controller.notice(describeKeyBindingProblem(problem), "warning");
        });
      }
    },
    ...(options.requestArgumentCompletions === undefined
      ? {}
      : { onRequestArgumentCompletions: options.requestArgumentCompletions }),
  });
  boundary?.register((options) => handle.emergencyTeardown(options));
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
  if (!boundary) return { handle, detach };
  return {
    detach,
    handle: {
      update: (next) => handle.update(next),
      emergencyTeardown: (options) => handle.emergencyTeardown(options),
      async unmount() {
        try {
          await handle.unmount();
        } catch (error) {
          boundary.renderError(error);
        }
        boundary.register(undefined);
      },
    },
  };
}
