import { Text } from "ink";
import stringWidth from "string-width";
import { TONE_COLOR, useColor } from "./colors.ts";
import { formatCost, formatTokens } from "./format.ts";
import { truncate } from "./text.ts";
import type { TuiSession } from "./types.ts";

const CONTEXT_SEPARATOR = " · ";

function contextDisplay({ context, autoCompactEnabled }: TuiSession) {
  if (context === undefined) return { variants: [""], tone: undefined } as const;
  const approx = context.estimated ? "~" : "";
  const auto = autoCompactEnabled ? " (auto)" : "";
  if (context.window === undefined) {
    const tokens = approx + formatTokens(context.tokens);
    return { variants: [tokens + auto, tokens], tone: undefined } as const;
  }
  const percent = (context.tokens / context.window) * 100;
  const share = `${approx}${Math.round(percent)}%`;
  const full = `${share}/${formatTokens(context.window)}`;
  const tone = percent > 90 ? "error" : percent > 70 ? "warning" : undefined;
  return { variants: [full + auto, full, share + auto, share], tone } as const;
}

function leftWidth(usage: string, context: string): number {
  return stringWidth(context === "" ? usage : usage + CONTEXT_SEPARATOR + context);
}

function footerLine(session: TuiSession, columns: number) {
  const { usage, cacheHitRate, subscriptionCost } = session;
  const tokens = `↑${formatTokens(usage?.inputTokens ?? 0)} ↓${formatTokens(usage?.outputTokens ?? 0)}`;
  const read = usage?.cacheReadTokens ?? 0;
  const write = usage?.cacheWriteTokens ?? 0;
  const cacheRead = read > 0 ? `R${formatTokens(read)}` : "";
  const cacheWrite = write > 0 ? `W${formatTokens(write)}` : "";
  const hitRate =
    (read > 0 || write > 0) && cacheHitRate !== undefined ? `CH${cacheHitRate.toFixed(1)}%` : "";
  const cost =
    usage?.costUsd === undefined
      ? ""
      : formatCost(usage.costUsd) +
        (subscriptionCost === undefined ? "" : ` (${subscriptionCost})`);
  const context = contextDisplay(session);
  const compactContext = context.variants.at(-1) ?? "";
  const usageText = (...cache: string[]) => [tokens, ...cache, cost].filter(Boolean).join(" ");
  const fullUsage = usageText(cacheRead, cacheWrite, hitRate);
  const essentialUsage = usageText();

  // Narrow context first, then drop CH, W and R in order.
  const candidates = [
    ...context.variants.map((variant) => ({ usage: fullUsage, context: variant })),
    { usage: usageText(cacheRead, cacheWrite), context: compactContext },
    { usage: usageText(cacheRead), context: compactContext },
    { usage: essentialUsage, context: compactContext },
  ];
  for (const candidate of candidates) {
    if (leftWidth(candidate.usage, candidate.context) <= columns) {
      return { ...candidate, tone: context.tone };
    }
  }
  const left = stringWidth(essentialUsage) <= columns ? essentialUsage : cost || tokens;
  return { usage: truncate(left, columns), context: "", tone: undefined };
}

export function Footer({ session, columns }: { session: TuiSession; columns: number }) {
  const line = footerLine(session, columns);
  const color = useColor(line.tone === undefined ? undefined : TONE_COLOR[line.tone]);
  return (
    <Text wrap="truncate-end">
      <Text dimColor>
        {line.usage}
        {line.context ? CONTEXT_SEPARATOR : ""}
      </Text>
      <Text color={color} dimColor={line.tone === undefined}>
        {line.context}
      </Text>
    </Text>
  );
}
