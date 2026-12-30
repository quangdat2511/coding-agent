// A stand-in for the Full-screen TUI: it records every model it is given and hands the test the
// handlers the host registered, so a test asks for Actions by calling them.
import type { TuiActions, TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import type { ControllerActions } from "../../src/session-controller.ts";
import type {
  ArgumentCompletionItem,
  KeyBindingProblem,
  RequestArgumentCompletions,
} from "../../src/tui-adapter.ts";

export interface FakeTui {
  readonly render: (props: {
    model: TuiModel;
    handlers: TuiHandlers;
    startInPicker?: boolean;
    onExtensionShortcut?: (command: string) => void | Promise<void>;
    onKeyBindingProblems?: (problems: readonly KeyBindingProblem[]) => void;
    onRequestArgumentCompletions?: RequestArgumentCompletions;
  }) => TuiHandle;
  readonly mounted: () => boolean;
  // Whether the host asked for the Session picker to show at mount.
  readonly startedInPicker: () => boolean;
  readonly handlers: () => TuiHandlers;
  // Invokes a registered Extension Shortcut callback, as a key press would.
  readonly triggerShortcut: (command: string) => Promise<void>;
  // Reports what the TUI did not apply of the Keybindings File, as the real TUI does at mount.
  readonly reportKeyBindingProblems: (problems: readonly KeyBindingProblem[]) => void;
  // Invokes the argument-completion callback wired by the TUI adapter.
  readonly requestArgumentCompletions: (
    command: string,
    argumentPrefix: string,
    signal?: AbortSignal,
  ) => Promise<readonly ArgumentCompletionItem[] | null>;
  // Invokes `extensions.reload` on the Session Controller without an intermediate cast in tests.
  readonly reloadExtensions: () => ControllerActions["extensions.reload"]["reply"];
  // Asks for `model.cycle`, which the TUI does not name in its own Actions yet.
  readonly cycleModel: (
    direction: ControllerActions["model.cycle"]["args"]["direction"],
  ) => ControllerActions["model.cycle"]["reply"];
  // Asks for an Action, as a key would. The reply is the controller's, which also carries the
  // sentence of a refusal that the TUI does not read.
  readonly act: <K extends keyof TuiActions>(
    id: K,
    args: TuiActions[K]["args"],
  ) => ControllerActions[K]["reply"];
  readonly latest: () => TuiModel;
  // The model at the moment of unmount, undefined while the TUI is up.
  readonly unmountedWith: () => TuiModel | undefined;
  readonly updates: () => number;
}

// `onUpdate` runs after the model is recorded, and a throw from it is a draw that failed.
export function fakeTui(onUpdate?: (model: TuiModel, count: number) => void): FakeTui {
  let registered: TuiHandlers | undefined;
  let onShortcut: ((command: string) => void | Promise<void>) | undefined;
  let onCompletions: RequestArgumentCompletions | undefined;
  let onProblems: ((problems: readonly KeyBindingProblem[]) => void) | undefined;
  let mounted = false;
  let latest: TuiModel | undefined;
  let atUnmount: TuiModel | undefined;
  let count = 0;
  let inPicker = false;
  const handlers = () => {
    if (registered === undefined) throw new Error("the TUI was never mounted");
    return registered;
  };
  return {
    render({
      model,
      handlers,
      startInPicker,
      onExtensionShortcut,
      onKeyBindingProblems,
      onRequestArgumentCompletions,
    }) {
      registered = handlers;
      onShortcut = onExtensionShortcut;
      onProblems = onKeyBindingProblems;
      onCompletions = onRequestArgumentCompletions;
      inPicker = startInPicker === true;
      mounted = true;
      latest = model;
      return {
        update(next) {
          latest = next;
          onUpdate?.(next, ++count);
        },
        emergencyTeardown() {},
        async unmount() {
          atUnmount = latest;
        },
      };
    },
    mounted: () => mounted,
    startedInPicker: () => inPicker,
    handlers,
    async triggerShortcut(command) {
      if (onShortcut === undefined) throw new Error("no extension shortcut handler was registered");
      await onShortcut(command);
    },
    reportKeyBindingProblems(problems) {
      if (onProblems === undefined)
        throw new Error("no key binding problem handler was registered");
      onProblems(problems);
    },
    async requestArgumentCompletions(command, argumentPrefix, signal) {
      if (onCompletions === undefined) {
        throw new Error("no argument completion handler was registered");
      }
      return await onCompletions(command, argumentPrefix, signal ?? new AbortController().signal);
    },
    reloadExtensions: () =>
      (
        handlers().onAction as (
          id: "extensions.reload",
          args: ControllerActions["extensions.reload"]["args"],
        ) => ControllerActions["extensions.reload"]["reply"]
      )("extensions.reload", {}),
    cycleModel: (direction) =>
      (
        handlers().onAction as (
          id: "model.cycle",
          args: ControllerActions["model.cycle"]["args"],
        ) => ControllerActions["model.cycle"]["reply"]
      )("model.cycle", { direction }),
    act: <K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]) =>
      handlers().onAction(id, args) as ControllerActions[K]["reply"],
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

export const awaitApproval = (tui: FakeTui) =>
  waitFor(() => tui.latest().pendingApproval !== undefined, "an Approval to be requested");

export const awaitIdle = (tui: FakeTui) =>
  waitFor(() => tui.latest().run === undefined, "no Agent Run to be shown");
