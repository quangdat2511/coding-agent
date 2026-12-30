import type { TuiActions, TuiSession } from "./types.ts";
import { windowTop } from "./viewport.ts";

type ActionArgs = TuiActions["thinking.set"]["args"];
type Level = ActionArgs["level"];

export interface ThinkingLevelState {
  readonly virtual?: true;
  readonly opening: number;
  readonly modelSelectionRevision?: number;
  readonly levels: readonly Level[];
  readonly selected: number;
  readonly pending?: boolean;
}

export function openThinkingLevelMode(session: TuiSession, opening: number): ThinkingLevelState {
  const levels = [null, ...(session.thinkingLevels ?? [])];
  const current = session.thinkingLevel ?? null;
  return {
    virtual: session.virtual,
    opening,
    modelSelectionRevision: session.modelSelectionRevision,
    levels,
    selected: Math.max(0, levels.indexOf(current)),
  };
}

export function thinkingLevelLayout(
  state: ThinkingLevelState,
  session: TuiSession,
  height: number,
  top: number,
) {
  const { levels, selected } = state;
  const current =
    state.modelSelectionRevision === session.modelSelectionRevision
      ? (session.thinkingLevel ?? null)
      : undefined;
  const heading = height >= 2;
  const defaultOnly = levels.length === 1;
  const unavailable = defaultOnly && height >= 3;
  const scope = height >= (defaultOnly ? 4 : 5);
  // Leave a gap only when all the choices and their context fit together.
  const gap = scope && height > levels.length + 2 + Number(unavailable);
  const slots = Math.max(
    0,
    height - Number(heading) - Number(scope) - Number(gap) - Number(unavailable),
  );
  const first = windowTop(selected, top, slots, levels.length);
  return {
    virtual: state.virtual,
    heading,
    scope,
    gap,
    unavailable,
    top: first,
    choices: levels.slice(first, first + slots).map((level, index) => ({
      label: level ?? ("default" as const),
      focused: first + index === selected,
      current: level === current,
    })),
  };
}

export type ThinkingLevelLayout = ReturnType<typeof thinkingLevelLayout>;

export function nextThinkingLevel(session: TuiSession): Level {
  const levels: readonly Level[] = [
    null,
    ...(session.thinkingLevels ?? []).filter((level) => level !== "off"),
  ];
  const current = levels.indexOf(session.thinkingLevel ?? null);
  return levels[current + 1] ?? null;
}
