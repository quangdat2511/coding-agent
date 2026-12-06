import type { TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import { messageOf } from "./diagnostics.ts";
import { projectSessionLogEntry } from "./projection.ts";
import type { ControllerState, ControllerUpdate, SessionController } from "./session-controller.ts";
import type { SessionLogEntry } from "./session-log.ts";

// The TUI adapter (ADR 0009 §7.1 and §7.2): it projects the Session Controller's updates into
// TuiModel and passes the TUI's Actions through unchanged. It decides nothing.

export type RenderTui = (props: {
  model: TuiModel;
  handlers: TuiHandlers;
  startInPicker?: boolean;
}) => TuiHandle;

export interface AttachOptions {
  // Opens the TUI with the Session picker showing, as `--resume` does (ADR 0009 §9.4).
  readonly startInPicker?: boolean;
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
} as const;

// The model of a Session with nothing in its Session view yet.
function emptyModel(state: ControllerState): TuiModel {
  return withState({ sessionView: [], session: state.session, queue: state.queue }, state);
}

// Maps the controller's state onto `session`, `run` and `queue`.
function withState(model: TuiModel, state: ControllerState): TuiModel {
  const { run: _shown, ...rest } = model;
  return state.run === undefined
    ? { ...rest, session: state.session, queue: state.queue }
    : { ...rest, session: state.session, run: state.run, queue: state.queue };
}

export function attachTui(
  controller: SessionController,
  render: RenderTui,
  options: AttachOptions = {},
): AttachedTui {
  let model = emptyModel(controller.state());
  // Rows the adapter adds itself, when an entry cannot be shown.
  let failures = 0;

  // `model` is the whole state, so a draw that failed is repaired by the next one. It gets no
  // notice of its own: a terminal that cannot draw the Session view cannot draw a notice either.
  function draw(): void {
    try {
      handle.update(model);
    } catch {}
  }

  // A failure here loses one entry from the display and never reaches the Agent Run.
  function project(entry: SessionLogEntry, prev: TuiModel): TuiModel {
    try {
      return projectSessionLogEntry(entry, prev);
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
        model = update.log.reduce(
          (drawn, entry) => project(entry, drawn),
          emptyModel(update.state),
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

  // The controller carries out every Action but dialog.resolve, which CDA-239 gives it together
  // with the dialogs it answers. Until then the model holds no dialog, so the TUI never sends it.
  const onAction: TuiHandlers["onAction"] = (id, args) => {
    if (id === "dialog.resolve") {
      return Promise.resolve({
        ok: false,
        reason: { code: "failed", message: "Extension Dialogs are not available yet" },
      }) as ReturnType<TuiHandlers["onAction"]>;
    }
    return controller.act(id, args as never) as ReturnType<TuiHandlers["onAction"]>;
  };

  const handle = render({
    model,
    handlers: { onAction },
    ...(options.startInPicker === true ? { startInPicker: true } : {}),
  });
  const detach = controller.subscribe(receive);
  return { handle, detach };
}
