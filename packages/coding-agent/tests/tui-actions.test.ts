import { describe, expect, it } from "bun:test";
import type { TuiActions } from "@coding-agent/tui";
import type { ControllerActions, SessionController } from "../src/session-controller.ts";

// tui mirrors the Session Controller's Actions in TuiActions, because it imports nothing (ADR 0009
// §8.1). These checks fail the typecheck, not the run, when the two drift apart: the TUI must be
// able to send every Action it names with the args it builds, and read every reply the controller
// gives.

type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;

// dialog.resolve is the one Action the controller does not carry yet: CDA-239 adds it with the
// dialogs it answers, and removes this exception.
type NotCarriedYet = "dialog.resolve";
type MirroredAction = Exclude<keyof TuiActions, NotCarriedYet>;

type EveryTuiActionIsAControllerAction = Assert<
  Extends<Exclude<keyof TuiActions, keyof ControllerActions>, NotCarriedYet>
>;

// Each check is `true` for every Action, so indexing by every id gives `true`, and a single
// `false` makes it `boolean`.
type ArgsTheControllerTakes = Assert<
  {
    [K in MirroredAction]: K extends keyof ControllerActions
      ? Extends<TuiActions[K]["args"], ControllerActions[K]["args"]>
      : false;
  }[MirroredAction]
>;

type RepliesTheTuiReads = Assert<
  {
    [K in MirroredAction]: K extends keyof ControllerActions
      ? Extends<ControllerActions[K]["reply"], TuiActions[K]["reply"]>
      : false;
  }[MirroredAction]
>;

// The adapter passes the controller's `act` as the TUI's one handler.
const asHandler = (
  controller: SessionController,
): (<K extends MirroredAction>(id: K, args: TuiActions[K]["args"]) => TuiActions[K]["reply"]) =>
  controller.act;

describe("TuiActions", () => {
  it("mirrors the Session Controller's Actions", () => {
    const checks: [EveryTuiActionIsAControllerAction, ArgsTheControllerTakes, RepliesTheTuiReads] =
      [true, true, true];
    expect(checks).toEqual([true, true, true]);
    expect(typeof asHandler).toBe("function");
  });
});
