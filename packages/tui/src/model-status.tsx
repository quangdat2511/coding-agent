import { Text } from "ink";
import stringWidth from "string-width";
import { AMBER, AQUA, useColor } from "./colors.ts";
import { fit, oneLine, truncate } from "./text.ts";
import type { TuiSession } from "./types.ts";

export interface ModelStatusRow {
  readonly label: "Selected" | "Now" | "Next" | "Last run";
  readonly router?: string;
  readonly reference: string;
  readonly level: NonNullable<TuiSession["thinkingLevel"]> | "default";
}

const GAP = "   ";
const LEVEL_LABEL = "Thinking ";
const NO_MODEL = "No model selected · /login to sign in, /model to choose";

const ARROW = " → ";

// Give a short reference its full width and split the rest when both sides are long.
function routeText({ router, reference }: ModelStatusRow, columns: number): string {
  if (router === undefined) return reference;
  const room = Math.max(0, columns - stringWidth(ARROW));
  const left = Math.min(
    stringWidth(router),
    Math.max(Math.floor(room / 2), room - stringWidth(reference)),
  );
  return truncate(router, left) + ARROW + truncate(reference, room - left);
}

// No rows means that no model is selected.
export function ModelStatus({
  rows,
  columns,
  levelKey,
}: {
  rows: readonly ModelStatusRow[];
  columns: number;
  levelKey: string | undefined;
}) {
  const nextColor = useColor(AQUA);
  const noModelColor = useColor(AMBER);
  if (rows.length === 0) {
    return (
      <Text color={noModelColor} wrap="truncate-end">
        {NO_MODEL}
      </Text>
    );
  }
  const models = rows.map((row) => ({
    ...row,
    router: row.router && oneLine(row.router),
    reference: oneLine(row.reference),
  }));
  const prefixWidth = Math.max(0, ...models.map(({ label }) => label.length + 2));
  const modelWidth =
    prefixWidth + Math.max(0, ...models.map((row) => stringWidth(routeText(row, Infinity))));
  const levelWidth = Math.max(0, ...rows.map(({ level }) => level.length));
  const showLevelLabel = modelWidth + GAP.length + LEVEL_LABEL.length + levelWidth <= columns;
  const thinkingLabel = showLevelLabel ? LEVEL_LABEL : "";
  const thinkingWidth = Math.min(columns, thinkingLabel.length + levelWidth);
  const hint = levelKey === undefined ? "" : `${GAP}[${oneLine(levelKey)}]`;
  const showHint =
    hint !== "" &&
    showLevelLabel &&
    modelWidth + GAP.length + thinkingWidth + stringWidth(hint) <= columns;
  const hintWidth = showHint ? stringWidth(hint) : 0;
  const modelRoom = Math.max(0, columns - GAP.length - thinkingWidth - hintWidth);
  return models.map((row, index) => {
    const { label, level } = row;
    const prefix = `${label}: `;
    const prefixRoom = Math.min(prefixWidth, modelRoom);
    return (
      <Text key={label} wrap="truncate-end">
        <Text dimColor={label !== "Next"} color={label === "Next" ? nextColor : undefined}>
          {fit(prefix, prefixRoom)}
        </Text>
        {fit(routeText(row, modelRoom - prefixRoom), modelRoom - prefixRoom)}
        {" ".repeat(Math.min(GAP.length, columns - thinkingWidth))}
        <Text dimColor>{thinkingLabel}</Text>
        <Text bold>{fit(level, thinkingWidth - thinkingLabel.length)}</Text>
        {showHint && <Text dimColor>{index === 0 ? hint : " ".repeat(hintWidth)}</Text>}
      </Text>
    );
  });
}
