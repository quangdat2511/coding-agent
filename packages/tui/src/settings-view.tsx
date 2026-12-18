import { Box, Text } from "ink";
import { useColor } from "./colors.ts";
import type { SettingsRow, SettingsSpan } from "./settings-layout.ts";

export function SettingsView({ rows, height }: { rows: readonly SettingsRow[]; height: number }) {
  return (
    <Box flexDirection="column" height={height}>
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
        <Text key={index} wrap="truncate-end">
          {row.length === 0
            ? " "
            : row.map((span, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a row has a few spans, laid out again each frame
                <SettingsSpanText key={at} span={span} />
              ))}
        </Text>
      ))}
    </Box>
  );
}

function SettingsSpanText({ span }: { span: SettingsSpan }) {
  const color = useColor(span.color);
  return (
    <Text color={color} bold={span.bold} dimColor={span.dim} inverse={span.inverse}>
      {span.text}
    </Text>
  );
}
