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

const LABEL_WIDTH = 7; // "default" is the longest choice.
const CHOICE_PREFIX_WIDTH = 4 + LABEL_WIDTH + 2; // Two markers, the label, and the gap.
const COMPACT_PREFIX_WIDTH = 3 + LABEL_WIDTH + 1;
const SHORT_DESCRIPTION = { default: "No value", off: "Send off" };
const SHORT_DETAIL_WIDTH = SHORT_DESCRIPTION.default.length;
const FULL_DETAIL_WIDTH = Math.max(...Object.values(DESCRIPTION).map(({ length }) => length));
const WIDE_INDENT = 2;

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
  // Add padding only when it cannot take columns away from a description.
  const indent = columns >= CHOICE_PREFIX_WIDTH + FULL_DETAIL_WIDTH + WIDE_INDENT ? WIDE_INDENT : 0;
  const available = columns - indent;
  const compact = available < CHOICE_PREFIX_WIDTH + SHORT_DETAIL_WIDTH;
  const detailWidth = available - (compact ? COMPACT_PREFIX_WIDTH : CHOICE_PREFIX_WIDTH);
  const showDetails = detailWidth >= SHORT_DETAIL_WIDTH;
  const markerGap = compact ? "" : " ";
  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {layout.heading && <Text bold>{truncate("Thinking Level", available)}</Text>}
      {layout.scope && (
        <Text dimColor>
          {truncate(
            layout.virtual
              ? "Router can override your level. The physical model adjusts it."
              : "✓ Set for the next Agent Run",
            available,
          )}
        </Text>
      )}
      {layout.gap && <Text> </Text>}
      {layout.choices.map(({ label, focused, current }) => {
        const full =
          layout.virtual && label === "default" ? "No level sent to router" : DESCRIPTION[label];
        const description =
          full.length <= detailWidth
            ? full
            : label === "default" || label === "off"
              ? SHORT_DESCRIPTION[label]
              : undefined;
        return (
          <Text key={label} wrap="truncate-end">
            <Text color={focusColor}>{`${focused ? "›" : " "}${markerGap}`}</Text>
            <Text color={currentColor}>{`${current ? "✓" : " "} `}</Text>
            <Text
              bold={focused}
              color={label === "off" ? offColor : focused ? focusColor : undefined}
            >
              {showDetails ? fit(label, LABEL_WIDTH) : label}
            </Text>
            {showDetails && description !== undefined && (
              <Text dimColor>{`${compact ? " " : "  "}${description}`}</Text>
            )}
          </Text>
        );
      })}
      {layout.unavailable && (
        <Text dimColor>{truncate("No levels declared for this model.", available)}</Text>
      )}
    </Box>
  );
}
