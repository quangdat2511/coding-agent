import { describe, expect, it } from "bun:test";
import type { TuiActions, TuiModel } from "@coding-agent/tui";
import type {
  ControllerActions,
  ControllerState,
  SessionController,
} from "../src/session-controller.ts";
import type { ProjectTrustState } from "../src/trust/project-trust.ts";

// tui mirrors the Session Controller's Actions in TuiActions, and its Extension UI JSON state and
// running compaction in TuiModel, because it imports nothing (ADR 0009 §8.1, ADR 0011 §5.5). These
// checks fail the typecheck, not the run, when the two drift apart: the TUI must be able to send
// every Action it names with the args it builds, read every reply the controller gives, and accept
// the controller's Extension UI state and running compaction unchanged.

type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;
type Bidirectional<A, B> = Extends<A, B> extends true ? Extends<B, A> : false;

type NotCarriedYet = "session.export";
type MirroredAction = Exclude<keyof TuiActions, NotCarriedYet>;

type EveryTuiActionIsAControllerAction = Assert<
  Bidirectional<Exclude<keyof TuiActions, keyof ControllerActions>, NotCarriedYet>
>;

// Each check is `true` for every Action, so indexing by every id gives `true`, and a single
// `false` makes it `boolean`.
type ArgsTheControllerTakes = Assert<
  {
    [K in MirroredAction]: Extends<TuiActions[K]["args"], ControllerActions[K]["args"]>;
  }[MirroredAction]
>;

type RepliesTheTuiReads = Assert<
  {
    [K in MirroredAction]: Extends<ControllerActions[K]["reply"], TuiActions[K]["reply"]>;
  }[MirroredAction]
>;

// Requiring every field in the comparison makes optional fields count in the mirror check.
type RequiredSession<T extends { readonly model: object }> = Required<T> & {
  readonly model: Required<T["model"]>;
};
type SessionMirror = Assert<
  Bidirectional<RequiredSession<ControllerState["session"]>, RequiredSession<TuiModel["session"]>>
>;

// Extension UI JSON mirror types stay in sync in both directions between ControllerState and TuiModel.
type PendingDialogsMirror = Assert<
  Bidirectional<
    NonNullable<ControllerState["pendingDialogs"]>,
    NonNullable<TuiModel["pendingDialogs"]>
  >
>;
type WorkingMessageMirror = Assert<
  Bidirectional<Pick<ControllerState, "workingMessage">, Pick<TuiModel, "workingMessage">>
>;
type StatusesMirror = Assert<
  Bidirectional<NonNullable<ControllerState["statuses"]>, NonNullable<TuiModel["statuses"]>>
>;
type WidgetsMirror = Assert<
  Bidirectional<NonNullable<ControllerState["widgets"]>, NonNullable<TuiModel["widgets"]>>
>;
type ShortcutsMirror = Assert<
  Bidirectional<NonNullable<ControllerState["shortcuts"]>, NonNullable<TuiModel["shortcuts"]>>
>;
// The Keybindings File's keys go to the TUI as they are.
type KeybindingsMirror = Assert<
  Bidirectional<NonNullable<ControllerState["keybindings"]>, NonNullable<TuiModel["keybindings"]>>
>;
type KeyTableRevisionMirror = Assert<
  Bidirectional<
    Required<Pick<ControllerState, "keyTableRevision">>,
    Required<Pick<TuiModel, "keyTableRevision">>
  >
>;
type CompactionMirror = Assert<
  Bidirectional<NonNullable<ControllerState["compaction"]>, NonNullable<TuiModel["compaction"]>>
>;
// The adapter copies the Project Trust state into the Trust dialog's model field by field.
type TuiProjectTrust = NonNullable<TuiModel["projectTrust"]>;
type ProjectTrustMirror = Assert<
  Bidirectional<
    Required<Pick<ProjectTrustState, "decision" | "source" | "decidedAt">>,
    Required<TuiProjectTrust["state"]>
  >
>;
type ProjectTrustAskMirror = Assert<
  Bidirectional<ProjectTrustState["ask"], TuiProjectTrust["ask"]>
>;
type SlashCommandsMirror = Assert<
  Bidirectional<ControllerState["slashCommands"], NonNullable<TuiModel["slashCommands"]>>
>;

// The adapter passes the controller's `act` as the TUI's one handler.
const asHandler = (
  controller: SessionController,
): (<K extends MirroredAction>(id: K, args: TuiActions[K]["args"]) => TuiActions[K]["reply"]) =>
  controller.act;

describe("TuiActions and TuiModel mirror types", () => {
  it("mirrors the Session Controller's Actions and TUI state", () => {
    const checks: [
      EveryTuiActionIsAControllerAction,
      ArgsTheControllerTakes,
      RepliesTheTuiReads,
      SessionMirror,
      PendingDialogsMirror,
      StatusesMirror,
      WorkingMessageMirror,
      WidgetsMirror,
      ShortcutsMirror,
      KeybindingsMirror,
      KeyTableRevisionMirror,
      SlashCommandsMirror,
      CompactionMirror,
      ProjectTrustMirror,
      ProjectTrustAskMirror,
    ] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
    expect(checks.every((check) => check === true)).toBe(true);
    expect(typeof asHandler).toBe("function");
  });
});
