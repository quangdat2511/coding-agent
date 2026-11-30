// A stand-in for the Full-screen TUI: it records every model it is given and hands the test the
// handlers the host registered, so a test asks for Actions by calling them.
import type { TuiActions, TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";

export interface FakeTui {
  readonly render: (props: { model: TuiModel; handlers: TuiHandlers }) => TuiHandle;
  readonly mounted: () => boolean;
  readonly handlers: () => TuiHandlers;
  // Asks for an Action, as a key would.
  readonly act: <K extends keyof TuiActions>(
    id: K,
    args: TuiActions[K]["args"],
  ) => TuiActions[K]["reply"];
  readonly latest: () => TuiModel;
  // The model at the moment of unmount, undefined while the TUI is up.
  readonly unmountedWith: () => TuiModel | undefined;
  readonly updates: () => number;
}

// `onUpdate` runs after the model is recorded, and a throw from it is a draw that failed.
export function fakeTui(onUpdate?: (model: TuiModel, count: number) => void): FakeTui {
  let registered: TuiHandlers | undefined;
  let mounted = false;
  let latest: TuiModel | undefined;
  let atUnmount: TuiModel | undefined;
  let count = 0;
  const handlers = () => {
    if (registered === undefined) throw new Error("the TUI was never mounted");
    return registered;
  };
  return {
    render({ model, handlers }) {
      registered = handlers;
      mounted = true;
      latest = model;
      return {
        update(next) {
          latest = next;
          onUpdate?.(next, ++count);
        },
        async unmount() {
          atUnmount = latest;
        },
      };
    },
    mounted: () => mounted,
    handlers,
    act: (id, args) => handlers().onAction(id, args),
    latest() {
      if (latest === undefined) throw new Error("the TUI was never mounted");
      return latest;
    },
    unmountedWith: () => atUnmount,
    updates: () => count,
  };
}

export async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}
