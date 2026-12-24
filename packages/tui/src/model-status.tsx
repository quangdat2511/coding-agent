import { Text } from "ink";
import stringWidth from "string-width";
import { AQUA, useColor } from "./colors.ts";
import { fit, oneLine } from "./text.ts";
import type { TuiSession } from "./types.ts";

export interface ModelStatusRow {
  readonly label: "Model" | "Now" | "Next";
  readonly reference: string;
  readonly level: NonNullable<TuiSession["thinkingLevel"]> | "default";
}

const GAP = "   ";
const LEVEL_LABEL = "Thinking ";
const MODEL_ROOM = 24;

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
  const models = rows.map((row) => ({ ...row, reference: oneLine(row.reference) }));
  const prefixWidth = Math.max(0, ...models.map(({ label }) => label.length + 2));
  const modelWidth =
    prefixWidth + Math.max(0, ...models.map(({ reference }) => stringWidth(reference)));
  const levelWidth = Math.max(0, ...rows.map(({ level }) => level.length));
  const showLevelLabel =
    Math.min(modelWidth, MODEL_ROOM) + GAP.length + LEVEL_LABEL.length + levelWidth <= columns;
  const thinkingLabel = showLevelLabel ? LEVEL_LABEL : "";
  const thinkingWidth = Math.min(columns, thinkingLabel.length + levelWidth);
  const hint = levelKey === undefined ? "" : `${GAP}[${oneLine(levelKey)}]`;
  const showHint =
    hint !== "" &&
    showLevelLabel &&
    modelWidth + GAP.length + thinkingWidth + stringWidth(hint) <= columns;
  const hintWidth = showHint ? stringWidth(hint) : 0;
  const modelRoom = Math.max(0, columns - GAP.length - thinkingWidth - hintWidth);
  return models.map(({ label, reference, level }, index) => {
    const prefix = `${label}: `;
    const prefixRoom = Math.min(prefixWidth, modelRoom);
    return (
      <Text key={label} wrap="truncate-end">
        <Text dimColor={label !== "Next"} color={label === "Next" ? nextColor : undefined}>
          {fit(prefix, prefixRoom)}
        </Text>
        {fit(reference, modelRoom - prefixRoom)}
        {" ".repeat(Math.min(GAP.length, columns - thinkingWidth))}
        <Text dimColor>{thinkingLabel}</Text>
        <Text bold>{fit(level, thinkingWidth - thinkingLabel.length)}</Text>
        {showHint && <Text dimColor>{index === 0 ? hint : " ".repeat(hintWidth)}</Text>}
      </Text>
    );
  });
}
