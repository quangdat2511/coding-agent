import type { ModelControlRow, TuiActions, TuiSession } from "./types.ts";
import { windowTop } from "./viewport.ts";

type ActionArgs = TuiActions["thinking.set"]["args"];
type Level = ActionArgs["level"];

export interface ThinkingLevelState {
  readonly opening: number;
  readonly modelSelectionRevision?: number;
  readonly levels: readonly Level[];
  readonly selected: number;
  readonly pending?: boolean;
}

export function openThinkingLevelMode(session: TuiSession, opening: number): ThinkingLevelState {
  const levels = [null, ...(session.thinkingLevels ?? [])];
  return {
    opening,
    modelSelectionRevision: session.modelSelectionRevision,
    levels,
    selected: Math.max(0, levels.indexOf(session.thinkingLevel ?? null)),
  };
}

export function thinkingLevelRows(state: ThinkingLevelState, height: number, top: number) {
  const { levels, selected } = state;
  const heading = { text: "Thinking Level" };
  const visible = Math.max(1, height - 1 - Number(levels.length === 1 && height >= 3));
  const first = windowTop(selected, top, visible, levels.length);
  const rows: ModelControlRow[] = levels.slice(first, first + visible).map((level, index) => ({
    text:
      level === null
        ? "default · send no value; Model Provider decides"
        : level === "off"
          ? "off · explicitly request reasoning off"
          : level,
    selected: first + index === selected,
  }));
  if (levels.length === 1 && height >= 3) {
    rows.push({ text: "This model declares no Thinking Levels.", dimmed: true });
  }
  return { rows: height === 1 ? rows : [heading, ...rows], top: first };
}

export function nextThinkingLevel(session: TuiSession): Level {
  const levels: readonly Level[] = [
    null,
    ...(session.thinkingLevels ?? []).filter((level) => level !== "off"),
  ];
  const current = levels.indexOf(session.thinkingLevel ?? null);
  return levels[current + 1] ?? null;
}
