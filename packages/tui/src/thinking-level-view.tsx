import { Box, Text } from "ink";
import { AMBER, AQUA, GREEN, useColor } from "./colors.ts";
import { fit, truncate } from "./text.ts";
import type { ThinkingLevelLayout } from "./thinking-level-mode.ts";

const DESCRIPTION = {
  default: "Omit level · provider decides",
  off: "Request reasoning off",
  low: "Light reasoning",
  medium: "Moderate reasoning",
  high: "Deep reasoning",
  max: "Highest declared level",
} satisfies Record<ThinkingLevelLayout["choices"][number]["label"], string>;

export function ThinkingLevelView({
  layout,
  columns,
}: {
  layout: ThinkingLevelLayout;
  columns: number;
}) {
  const focusColor = useColor(AQUA);
  const currentColor = useColor(GREEN);
  const offColor = useColor(AMBER);
  const indent = columns >= 24 ? 2 : 0;
  const available = columns - indent;
  const labelWidth = 7; // "default" is the longest choice.
  const detailWidth = available - 4 - labelWidth - 2;
  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {layout.heading && <Text bold>{truncate("Thinking Level", available)}</Text>}
      {layout.scope && <Text dimColor>{truncate("✓ Set for the next Agent Run", available)}</Text>}
      {layout.gap && <Text> </Text>}
      {layout.choices.map(({ label, focused, current }) => (
        <Text key={label} wrap="truncate-end">
          <Text color={focusColor}>{focused ? "› " : "  "}</Text>
          <Text color={currentColor}>{current ? "✓ " : "  "}</Text>
          <Text
            bold={focused}
            color={label === "off" ? offColor : focused ? focusColor : undefined}
          >
            {detailWidth >= 10 ? fit(label, labelWidth) : label}
          </Text>
          {detailWidth >= 10 && (
            <Text dimColor>{`  ${truncate(DESCRIPTION[label], detailWidth)}`}</Text>
          )}
        </Text>
      ))}
      {layout.unavailable && (
        <Text dimColor>{truncate("No levels declared for this model.", available)}</Text>
      )}
    </Box>
  );
}
