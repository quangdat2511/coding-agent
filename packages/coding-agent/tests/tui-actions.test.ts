import { describe, expect, it } from "bun:test";
import type { TuiActions, TuiHandlers } from "@coding-agent/tui";
import type { ControllerActions, SessionController } from "../src/session-controller.ts";

// tui mirrors the Session Controller's Actions in TuiActions, because it imports nothing (ADR 0009
// §8.1). These checks fail the typecheck, not the run, when the two drift apart: the TUI must be
// able to send every Action it names with the args it builds, and read every reply the controller
// gives.

type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;

type EveryTuiActionIsAControllerAction = Assert<Extends<keyof TuiActions, keyof ControllerActions>>;

// Each check is `true` for every Action, so indexing by every id gives `true`, and a single
// `false` makes it `boolean`.
type ArgsTheControllerTakes = Assert<
  {
    [K in keyof TuiActions]: K extends keyof ControllerActions
      ? Extends<TuiActions[K]["args"], ControllerActions[K]["args"]>
      : false;
  }[keyof TuiActions]
>;

type RepliesTheTuiReads = Assert<
  {
    [K in keyof TuiActions]: K extends keyof ControllerActions
      ? Extends<ControllerActions[K]["reply"], TuiActions[K]["reply"]>
      : false;
  }[keyof TuiActions]
>;

// The adapter passes the controller's `act` as the TUI's one handler.
const asHandler = (controller: SessionController): TuiHandlers["onAction"] => controller.act;

describe("TuiActions", () => {
  it("mirrors the Session Controller's Actions", () => {
    const checks: [EveryTuiActionIsAControllerAction, ArgsTheControllerTakes, RepliesTheTuiReads] =
      [true, true, true];
    expect(checks).toEqual([true, true, true]);
    expect(typeof asHandler).toBe("function");
  });
});
