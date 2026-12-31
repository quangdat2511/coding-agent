import { Text } from "ink";
import stringWidth from "string-width";
import { fit } from "./text.ts";
import type { TuiSession } from "./types.ts";

export interface ScopeKeys {
  readonly next?: string;
  readonly previous?: string;
  readonly list?: string;
}

const SEPARATOR = " · ";
const GAP = 3;

// The scope row (ADR 0009 §8.2). On a narrow screen the key labels go, last one first, before any
// of the row's own text.
export function ScopeStatus({
  scope,
  keys,
  columns,
}: {
  scope: NonNullable<TuiSession["scope"]>;
  keys: ScopeKeys;
  columns: number;
}) {
  const place = scope.position === null ? "outside" : `${scope.position}/${scope.usable}`;
  const text = `scope ${place}${scope.skipped === 0 ? "" : ` (${scope.skipped} skipped)`}`;
  const labels = [
    keys.next === undefined ? undefined : `${keys.next} next`,
    keys.previous === undefined ? undefined : `${keys.previous} prev`,
    keys.list === undefined ? undefined : `${keys.list} list`,
  ].filter((label) => label !== undefined);
  const room = columns - stringWidth(text) - GAP;
  while (labels.length > 0 && stringWidth(labels.join(SEPARATOR)) > room) labels.pop();
  const hint = labels.join(SEPARATOR);
  return (
    <Text dimColor wrap="truncate-end">
      {fit(text, Math.max(0, columns - stringWidth(hint))) + hint}
    </Text>
  );
}
