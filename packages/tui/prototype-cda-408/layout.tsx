// PROTOTYPE (CDA-408): Frame footer & status layout variants A, B, and C.
// Throwaway code — never merges into main.

import { Box, Text } from "ink";
import type { ReactNode } from "react";
import stringWidth from "string-width";
import { AMBER, AQUA, BLUE, GREEN, TONE_COLOR, VIOLET } from "../src/colors.ts";
import { formatCost, formatTokens } from "../src/format.ts";
import { oneLine, truncate } from "../src/text.ts";
import type { ProtoContext, ProtoScene, ProtoStatusEntry, ProtoUsage, Variant } from "./scenes.ts";

const SIDE = 2;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const BORDER_CORNER_WIDTH = 2;
const BORDER_TEXT_PADDING = 2;
const BORDER_MIN_DASHES = 1;
const MIN_FOOTER_GAP = 2;
const MAX_WORKING_MSG_COLS = 40;

export function innerColumns(columns: number): number {
  return Math.max(1, columns - 2 * SIDE);
}

function borderRoom(columns: number): number {
  return Math.max(0, columns - 2 * BORDER_CORNER_WIDTH);
}

function borderRightBudget(columns: number): number {
  return Math.max(0, borderRoom(columns) - BORDER_TEXT_PADDING - BORDER_MIN_DASHES);
}

export interface ProtoFrameLayout {
  readonly top: boolean;
  readonly separator: boolean;
  readonly queueSeparator: boolean;
  readonly footerRows: number;
  readonly extStatusRow: boolean;
  readonly bottom: boolean;
  readonly sessionViewHeight: number;
  readonly widgets: number;
  readonly queue: number;
  readonly prompt: number;
  readonly height: number;
}

// Vertical drop order per CDA-407:
// 1. Extension Widgets (whole or none, before Session view loses its last row)
// 2. Conditional Extension Status row (dropped right after Widgets, before Session view loses its last row)
// 3. Session view separator -> Session view -> Footer row(s) -> Queue separator -> Queue -> Top -> Bottom
export function protoFrameLayout(
  screenRows: number,
  options: {
    readonly variant: Variant;
    readonly promptRows?: number;
    readonly queueRows?: number;
    readonly widgetRows?: number;
    readonly hasStatuses: boolean;
  },
): ProtoFrameLayout {
  const promptRows = options.promptRows ?? 1;
  const queueRows = options.queueRows ?? 0;
  const widgetRows = options.widgetRows ?? 0;
  const wantedFooterRows = options.variant === "B" ? 2 : 1;

  const prompt = Math.max(1, Math.min(promptRows, screenRows));
  const spare = Math.max(0, screenRows - prompt);
  const bottom = spare >= 1;
  const top = spare >= 2;
  const inside = Math.max(0, spare - (bottom ? 1 : 0) - (top ? 1 : 0));

  const queue = Math.min(Math.max(0, queueRows), inside);
  const stripSeparator = queue > 0 && inside - queue >= 1;
  const afterQueue = inside - queue - (stripSeparator ? 1 : 0);

  const footerRows = Math.min(wantedFooterRows, afterQueue);
  const afterFooter = afterQueue - footerRows;

  // Extension Status row shows only while Session view still keeps at least 1 row + separator
  // (or at least 1 row if no separator). Spec: dropped right after Widgets, before Session view loses its last row.
  const extStatusRow = options.hasStatuses && afterFooter >= 3;
  const afterStatus = afterFooter - (extStatusRow ? 1 : 0);

  const widgetSeparator = stripSeparator ? 0 : 1;
  const wantedWidgets = Math.max(0, widgetRows);
  const widgets =
    wantedWidgets > 0 && afterStatus - wantedWidgets - widgetSeparator >= 2 ? wantedWidgets : 0;
  const queueSeparator = stripSeparator || widgets > 0;
  const rest = afterStatus - (widgets > 0 ? widgets + widgetSeparator : 0);

  const separator = rest >= 2;
  const sessionViewHeight = rest - (separator ? 1 : 0);

  return {
    top,
    separator,
    queueSeparator,
    footerRows,
    extStatusRow,
    bottom,
    sessionViewHeight,
    widgets,
    queue,
    prompt,
    height:
      (top ? 1 : 0) +
      sessionViewHeight +
      (separator ? 1 : 0) +
      widgets +
      queue +
      (queueSeparator ? 1 : 0) +
      prompt +
      footerRows +
      (extStatusRow ? 1 : 0) +
      (bottom ? 1 : 0),
  };
}

function formatRootWithBranch(root: string, gitBranch: string | null): string {
  if (gitBranch === null) return root;
  const branchLabel = gitBranch === "detached" ? "(detached)" : `(${gitBranch})`;
  return `${root} ${branchLabel}`;
}

function formatTopLeft(scene: ProtoScene, variant: Variant): string {
  if (variant === "B") {
    return scene.sessionName === "" ? "new session" : scene.sessionName;
  }
  const rootPart = formatRootWithBranch(scene.root, scene.gitBranch);
  return scene.sessionName === "" ? rootPart : `${rootPart} · ${scene.sessionName}`;
}

function formatRunState(
  scene: ProtoScene,
  spinnerIndex: number,
  columns: number,
): { readonly text: string; readonly color: string } {
  const spinner = SPINNER[spinnerIndex % SPINNER.length] ?? SPINNER[0]!;
  switch (scene.run.kind) {
    case "idle":
      return { text: "● idle", color: GREEN };
    case "compacting":
      return { text: `${spinner} compacting`, color: BLUE };
    case "waiting":
      return { text: "! waiting", color: AMBER };
    case "running": {
      const turn =
        scene.run.modelTurn !== undefined && scene.run.maxModelTurns !== undefined
          ? ` · turn ${scene.run.modelTurn}/${scene.run.maxModelTurns}`
          : "";
      if (scene.run.workingMessage !== undefined && scene.run.workingMessage !== "") {
        const clean = oneLine(scene.run.workingMessage);
        const budget = borderRightBudget(columns);
        const prefixWidth = stringWidth(`${spinner} `) + stringWidth(turn);
        const msgBudget = Math.min(
          MAX_WORKING_MSG_COLS,
          Math.floor(budget / 2),
          Math.max(0, budget - prefixWidth),
        );
        if (msgBudget >= 4) {
          return { text: `${spinner} ${truncate(clean, msgBudget)}${turn}`, color: BLUE };
        }
      }
      return { text: `${spinner} running${turn}`, color: BLUE };
    }
  }
}

export interface FooterSegment {
  readonly text: string;
  readonly color?: string;
  readonly dim?: boolean;
}

export interface ResolvedFooter {
  readonly left: readonly FooterSegment[];
  readonly right: string;
  readonly tier: string;
}

function contextToneColor(context: ProtoContext | undefined): string | undefined {
  if (context === undefined || context.window === undefined || context.window <= 0) {
    return undefined;
  }
  const pct = (context.tokens / context.window) * 100;
  if (pct > 90) return TONE_COLOR.error;
  if (pct > 70) return TONE_COLOR.warning;
  return undefined;
}

function formatContextVariants(
  context: ProtoContext | undefined,
  compactStyle: boolean,
): readonly string[] {
  if (context === undefined) return [];
  const approx = context.estimated ? "~" : "";
  const tokens = `${approx}${formatTokens(context.tokens)}`;
  const auto = context.autoCompact ? " (auto)" : "";
  if (context.window === undefined) {
    return compactStyle
      ? [`${tokens}${auto}`, tokens]
      : [`context ${tokens}${auto}`, `context ${tokens}`];
  }
  const pct = Math.round((context.tokens / context.window) * 100);
  const share = `${approx}${pct}%`;
  const win = formatTokens(context.window);
  if (compactStyle) {
    return [`${share}/${win}${auto}`, `${share}/${win}`, `${share}${auto}`, share].filter(
      (v, i, arr) => arr.indexOf(v) === i,
    );
  }
  return [
    `context ${tokens} of ${win} (${share})${auto}`,
    `context ${share}${auto}`,
    `context ${share}`,
  ].filter((v, i, arr) => arr.indexOf(v) === i);
}

function formatCostPart(usage: ProtoUsage): string | undefined {
  if (usage.costUsd === undefined) {
    return usage.oauthSubscription ? "(sub)" : undefined;
  }
  const base = formatCost(usage.costUsd);
  return usage.oauthSubscription ? `${base} (sub)` : base;
}

function buildStatsLeft(
  usage: ProtoUsage,
  opts: {
    readonly includeCH: boolean;
    readonly includeW: boolean;
    readonly includeR: boolean;
    readonly costOnly?: boolean;
  },
): string {
  const cost = formatCostPart(usage);
  if (opts.costOnly) {
    return cost ?? `↑${formatTokens(usage.inputTokens)} ↓${formatTokens(usage.outputTokens)}`;
  }
  const parts: string[] = [
    `↑${formatTokens(usage.inputTokens)}`,
    `↓${formatTokens(usage.outputTokens)}`,
  ];
  if (opts.includeR && usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) {
    parts.push(`R${formatTokens(usage.cacheReadTokens)}`);
  }
  if (opts.includeW && usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens > 0) {
    parts.push(`W${formatTokens(usage.cacheWriteTokens)}`);
  }
  const hasCache =
    (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) ||
    (usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens > 0);
  if (opts.includeCH && hasCache && usage.cacheHitRatePct !== undefined) {
    parts.push(`CH${usage.cacheHitRatePct.toFixed(1)}%`);
  }
  if (cost !== undefined) {
    parts.push(cost);
  }
  return parts.join(" ");
}

function makeLeftSegments(
  statsText: string,
  ctxText: string | undefined,
  ctxColor: string | undefined,
): readonly FooterSegment[] {
  if (ctxText === undefined || ctxText === "") {
    return [{ text: statsText, dim: true }];
  }
  return [
    { text: `${statsText} · `, dim: true },
    { text: ctxText, color: ctxColor, dim: ctxColor === undefined },
  ];
}

function segmentsWidth(segments: readonly FooterSegment[]): number {
  return segments.reduce((sum, s) => sum + stringWidth(s.text), 0);
}

// Progressive narrowing per CDA-407:
// 1. Full left + full right (`provider/model • thinking`)
// 2. Drop `provider/` prefix on right -> `model • thinking`
// 3. Narrow context on left
// 4. Drop `CH%` on left
// 5. Drop `W`, then drop `R` on left
// 6. Truncate right (`model • thinking` -> `…`) to remaining width after left + 2 spaces; drop right if no space
// 7. Drop context completely (`↑ ↓ $[ (sub)]`), then keep `$[ (sub)]` alone, then truncate with `…`
export function resolveFooterRow(
  scene: ProtoScene,
  columns: number,
  variant: Variant,
): ResolvedFooter {
  const compactContext = variant === "C";
  const ctxColor = contextToneColor(scene.context);
  const ctxCandidates = formatContextVariants(scene.context, compactContext);
  const widestCtx = ctxCandidates[0];
  const narrowestCtx = ctxCandidates.at(-1);

  const thinkingSuffix =
    scene.reasoning && scene.thinkingLevel !== undefined ? ` • ${scene.thinkingLevel}` : "";
  const fullRight = `${scene.provider}/${scene.modelId}${thinkingSuffix}`;
  const shortRight = `${scene.modelId}${thinkingSuffix}`;

  const fits = (left: readonly FooterSegment[], right: string): boolean => {
    const lw = segmentsWidth(left);
    const rw = stringWidth(right);
    if (rw === 0) return lw <= columns;
    return lw + MIN_FOOTER_GAP + rw <= columns;
  };

  // Tier 1: Full left + full right
  const fullStats = buildStatsLeft(scene.usage, {
    includeCH: true,
    includeW: true,
    includeR: true,
  });
  const t1Left = makeLeftSegments(fullStats, widestCtx, ctxColor);
  if (fits(t1Left, fullRight)) {
    return { left: t1Left, right: fullRight, tier: "1: full" };
  }

  // Tier 2: Drop provider/ prefix on right
  if (fits(t1Left, shortRight)) {
    return { left: t1Left, right: shortRight, tier: "2: drop provider/" };
  }

  // Tier 3: Narrow context on left (with shortRight)
  for (let i = 1; i < ctxCandidates.length; i++) {
    const left = makeLeftSegments(fullStats, ctxCandidates[i], ctxColor);
    if (fits(left, shortRight)) {
      return { left, right: shortRight, tier: `3: narrow ctx (${ctxCandidates[i]})` };
    }
  }

  // Tier 4: Drop CH% on left (with narrowest ctx + shortRight)
  const noCH = buildStatsLeft(scene.usage, { includeCH: false, includeW: true, includeR: true });
  const t4Left = makeLeftSegments(noCH, narrowestCtx, ctxColor);
  if (fits(t4Left, shortRight)) {
    return { left: t4Left, right: shortRight, tier: "4: drop CH%" };
  }

  // Tier 5a: Drop W
  const noW = buildStatsLeft(scene.usage, { includeCH: false, includeW: false, includeR: true });
  const t5aLeft = makeLeftSegments(noW, narrowestCtx, ctxColor);
  if (fits(t5aLeft, shortRight)) {
    return { left: t5aLeft, right: shortRight, tier: "5a: drop W" };
  }

  // Tier 5b: Drop R
  const noR = buildStatsLeft(scene.usage, { includeCH: false, includeW: false, includeR: false });
  const t5bLeft = makeLeftSegments(noR, narrowestCtx, ctxColor);
  if (fits(t5bLeft, shortRight)) {
    return { left: t5bLeft, right: shortRight, tier: "5b: drop R" };
  }

  // Tier 6: Truncate right to remaining width after left + 2 spaces; drop right if < 4 cols remain
  const lw5b = segmentsWidth(t5bLeft);
  const remForRight = columns - lw5b - MIN_FOOTER_GAP;
  if (remForRight >= 4) {
    return {
      left: t5bLeft,
      right: truncate(shortRight, remForRight),
      tier: "6a: truncate right",
    };
  }
  if (lw5b <= columns) {
    return { left: t5bLeft, right: "", tier: "6b: drop right" };
  }

  // Tier 7a: Drop context completely (`↑ ↓ $[ (sub)]`)
  const t7aLeft = makeLeftSegments(noR, undefined, undefined);
  if (segmentsWidth(t7aLeft) <= columns) {
    return { left: t7aLeft, right: "", tier: "7a: drop context" };
  }

  // Tier 7b: Keep `$[ (sub)]` alone
  const costOnly = buildStatsLeft(scene.usage, {
    includeCH: false,
    includeW: false,
    includeR: false,
    costOnly: true,
  });
  return {
    left: [{ text: truncate(costOnly, columns), dim: true }],
    right: "",
    tier: "7b: cost only / truncate",
  };
}

function formatQueueCounts(steer: number, next: number): string {
  const parts: string[] = [];
  if (steer > 0) parts.push(`${steer} steer`);
  if (next > 0) parts.push(`${next} next`);
  return parts.join(" · ");
}

function truncateStatuses(
  statuses: readonly ProtoStatusEntry[],
  maxCols: number,
): readonly { readonly text: string; readonly color?: string; readonly dim?: boolean }[] {
  const out: { readonly text: string; readonly color?: string; readonly dim?: boolean }[] = [];
  let used = 0;
  for (let i = 0; i < statuses.length; i++) {
    const entry = statuses[i]!;
    const sep = i === 0 ? "" : " · ";
    const text = oneLine(entry.text);
    const fullPart = `${sep}${text}`;
    const w = stringWidth(fullPart);
    if (used + w <= maxCols) {
      if (sep !== "") out.push({ text: sep, dim: true });
      out.push({
        text,
        color: entry.tone !== undefined ? TONE_COLOR[entry.tone] : undefined,
        dim: entry.tone === undefined,
      });
      used += w;
    } else {
      const remaining = maxCols - used;
      if (remaining >= 2) {
        if (sep !== "" && remaining > stringWidth(sep) + 1) {
          out.push({ text: sep, dim: true });
          out.push({
            text: truncate(text, remaining - stringWidth(sep)),
            color: entry.tone !== undefined ? TONE_COLOR[entry.tone] : undefined,
            dim: entry.tone === undefined,
          });
        } else {
          out.push({ text: truncate(fullPart, remaining), dim: true });
        }
      }
      break;
    }
  }
  return out;
}

function Sides({
  height,
  inner,
  children,
}: {
  height: number;
  inner: number;
  children: ReactNode;
}) {
  return (
    <Box height={height} borderStyle="round" borderTop={false} borderBottom={false} borderDimColor>
      <Box flexDirection="column" marginX={1} width={inner} height={height}>
        {children}
      </Box>
    </Box>
  );
}

function Separator({ columns }: { columns: number }) {
  return (
    <Text dimColor wrap="truncate-end">
      {`├${"─".repeat(Math.max(0, columns - 2))}┤`}
    </Text>
  );
}

function BorderRow({
  corners,
  left,
  right,
  columns,
}: {
  corners: readonly [string, string];
  left: { readonly text: string; readonly color?: string };
  right?: { readonly text: string; readonly color?: string };
  columns: number;
}) {
  const start = `${corners[0]}─`;
  const end = `─${corners[1]}`;
  const room = borderRoom(columns);
  const rightBudget = borderRightBudget(columns);
  const rightLine = oneLine(right?.text ?? "");
  const rightText = rightLine === "" ? "" : ` ${rightLine} `;
  const keepRight = rightText !== "" && stringWidth(rightLine) <= rightBudget;
  const rightWidth = keepRight ? stringWidth(rightText) : 0;
  const leftRoom = room - rightWidth - BORDER_MIN_DASHES - BORDER_TEXT_PADDING;
  const leftLine = oneLine(left.text);
  const leftText = leftLine === "" || leftRoom < 1 ? "" : ` ${truncate(leftLine, leftRoom)} `;
  const dashes = Math.max(0, room - stringWidth(leftText) - rightWidth);
  return (
    <Text wrap="truncate-end">
      <Text dimColor>{start}</Text>
      {leftText === "" ? null : <Text color={left.color}>{leftText}</Text>}
      <Text dimColor>{"─".repeat(dashes)}</Text>
      {keepRight && right !== undefined ? <Text color={right.color}>{rightText}</Text> : null}
      <Text dimColor>{end}</Text>
    </Text>
  );
}

export function ProtoFrame({
  scene,
  variant,
  columns,
  rows,
  spinnerIndex = 0,
}: {
  scene: ProtoScene;
  variant: Variant;
  columns: number;
  rows: number;
  spinnerIndex?: number;
}) {
  const queueRows = (scene.queueSteer > 0 ? 1 : 0) + (scene.queueNext > 0 ? 1 : 0);
  const layout = protoFrameLayout(rows, {
    variant,
    promptRows: 1,
    queueRows,
    widgetRows: scene.widgets.length,
    hasStatuses: scene.statuses.length > 0,
  });
  const inner = innerColumns(columns);
  const topLeft = formatTopLeft(scene, variant);
  const topRight = formatRunState(scene, spinnerIndex, columns);
  const footer = resolveFooterRow(scene, inner, variant);
  const leftWidth = segmentsWidth(footer.left);
  const rightWidth = stringWidth(footer.right);
  const gap = footer.right === "" ? 0 : Math.max(1, inner - leftWidth - rightWidth);
  const counts = formatQueueCounts(scene.queueSteer, scene.queueNext);

  const statusSpans = truncateStatuses(scene.statuses, inner);
  const statusWidth = statusSpans.reduce((s, sp) => s + stringWidth(sp.text), 0);
  const statusPadLeft = variant === "C" ? Math.max(0, inner - statusWidth) : 0;

  return (
    <Box flexDirection="column" height={layout.height} width={columns}>
      {layout.top ? (
        <BorderRow
          corners={["╭", "╮"]}
          left={{ text: topLeft }}
          right={topRight}
          columns={columns}
        />
      ) : null}

      {layout.sessionViewHeight > 0 ? (
        <Sides height={layout.sessionViewHeight} inner={inner}>
          {scene.sessionLines.slice(0, layout.sessionViewHeight).map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static prototype lines
            <Text key={i} wrap="truncate-end" dimColor={line.startsWith("  ")}>
              {truncate(line, inner)}
            </Text>
          ))}
        </Sides>
      ) : null}

      {layout.separator ? <Separator columns={columns} /> : null}

      {layout.widgets > 0 ? (
        <Sides height={layout.widgets} inner={inner}>
          {scene.widgets.slice(0, layout.widgets).map((w, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static prototype widgets
            <Text key={i} color={BLUE} wrap="truncate-end">
              {truncate(w, inner)}
            </Text>
          ))}
        </Sides>
      ) : null}

      {layout.queue > 0 ? (
        <Sides height={layout.queue} inner={inner}>
          {scene.queueSteer > 0 ? (
            <Text wrap="truncate-end">
              <Text color={VIOLET}>STEER</Text>
              <Text dimColor> {truncate("Check narrowing at 50 columns too", inner - 6)}</Text>
            </Text>
          ) : null}
          {scene.queueNext > 0 ? (
            <Text wrap="truncate-end">
              <Text color={AQUA}>NEXT </Text>
              <Text dimColor> {truncate("Draft ADR 0017 once prototype settles", inner - 6)}</Text>
            </Text>
          ) : null}
        </Sides>
      ) : null}

      {layout.queueSeparator ? <Separator columns={columns} /> : null}

      <Sides height={layout.prompt} inner={inner}>
        <Text wrap="truncate-end">{`› ${scene.promptText}`}</Text>
      </Sides>

      {layout.footerRows >= 2 && variant === "B" ? (
        <Sides height={1} inner={inner}>
          <Text dimColor wrap="truncate-end">
            {truncate(formatRootWithBranch(scene.root, scene.gitBranch), inner)}
          </Text>
        </Sides>
      ) : null}

      {layout.footerRows >= 1 ? (
        <Sides height={1} inner={inner}>
          <Text wrap="truncate-end">
            {footer.left.map((seg, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: small footer segment list
              <Text key={i} color={seg.color} dimColor={seg.dim}>
                {seg.text}
              </Text>
            ))}
            {footer.right !== "" ? (
              <>
                <Text>{" ".repeat(gap)}</Text>
                <Text dimColor>{footer.right}</Text>
              </>
            ) : null}
          </Text>
        </Sides>
      ) : null}

      {layout.extStatusRow ? (
        <Sides height={1} inner={inner}>
          <Text wrap="truncate-end">
            {statusPadLeft > 0 ? <Text>{" ".repeat(statusPadLeft)}</Text> : null}
            {statusSpans.map((sp, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: small status span list
              <Text key={i} color={sp.color} dimColor={sp.dim}>
                {sp.text}
              </Text>
            ))}
          </Text>
        </Sides>
      ) : null}

      {layout.bottom ? (
        <BorderRow
          corners={["╰", "╯"]}
          left={
            scene.notice !== undefined
              ? { text: scene.notice, color: AMBER }
              : { text: scene.hints }
          }
          right={counts !== "" ? { text: counts } : undefined}
          columns={columns}
        />
      ) : null}
    </Box>
  );
}
