import { Box, Text, useCursor } from "ink";
import type { ReactNode } from "react";
import stringWidth from "string-width";
import type { AutocompleteRow, AutocompleteSpan } from "./autocomplete.ts";
import { AMBER, BLUE, GREEN, TONE_COLOR, useColor } from "./colors.ts";
import type { EditorView } from "./editor.ts";
import {
  bottomRightSpans,
  type DialogGeometry,
  type DialogView,
  spansWidth,
} from "./extension-ui.ts";
import { formatCost, formatTokens } from "./format.ts";
import type { KeyPress } from "./input.ts";
import { ApprovalOverlay, ExtensionDialogOverlay, type OverlayGeometry } from "./overlay.tsx";
import type { PickerMark, PickerRow } from "./picker.ts";
import { BADGE_COLUMNS, EDIT_MARKER, type QueueStripRow, textColumn } from "./queue-strip.ts";
import { type RowSpan, type SessionViewRow, TASK_CONTINUATION, TASK_MARKER } from "./rows.ts";
import { SessionView, ToneText } from "./session-view.tsx";
import { useTerminalInput, type WheelDirection } from "./terminal-input.ts";
import { oneLine, truncate } from "./text.ts";
import type {
  ExtensionStatusEntry,
  ExtensionStyledSpan,
  PendingApproval,
  SessionContextTokens,
  SessionUsage,
  TuiCompaction,
  TuiQueue,
  TuiRun,
  TuiSession,
} from "./types.ts";

// The stage 1 frame (ADR 0009 §8.2): a border around the whole screen. The top border names the
// Session, its Repository Root and its model, with the run state on the right. Inside, top to
// bottom: the Session view, a separator, the Queue strip and a second separator while something
// is queued, the Prompt, and the Session Usage row directly under it. Extension Widgets sit between
// the Session view's separator and the Queue strip, and a separator above the Prompt shows while
// any of them or the Queue strip does. The bottom border holds the key hints of the current mode,
// or a notice in their place, with the queue's counts on the right.
// While the Session picker is open, it takes the place of the Session view and the Queue strip.

// The columns each side border takes with the space inside it: "│ " and " │".
const SIDE = 2;
// The share of the terminal's rows the Prompt grows to before it scrolls.
const PROMPT_SHARE = 0.3;
// The spinner of the running and compacting run states, one frame every SPINNER_MS.
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_MS = 80;

// How the frame shares out the rows of the terminal.
export interface FrameLayout {
  // Whether each border, the separator, the separator above the Prompt (the Prompt separator, under
  // the Queue strip or the Extension Widgets) and the Session Usage row show.
  readonly top: boolean;
  readonly separator: boolean;
  readonly queueSeparator: boolean;
  readonly usage: boolean;
  readonly bottom: boolean;
  // The rows the Session view gets.
  readonly sessionViewHeight: number;
  // The rows the Extension Widgets get: all of them or none, 0 while there are none.
  readonly widgets: number;
  // The rows the Queue strip gets, 0 while nothing is queued.
  readonly queue: number;
  // The rows Slash-command autocomplete gets, 0 while closed.
  readonly autocomplete: number;
  // The rows the Prompt shows.
  readonly prompt: number;
  // The frame row of the Session view's first row, of the first Extension Widget's, of the Queue
  // strip's, of Slash-command autocomplete's, and of the Prompt's.
  readonly sessionViewTop: number;
  readonly widgetsTop: number;
  readonly queueTop: number;
  readonly autocompleteTop: number;
  readonly promptTop: number;
  // The rows of the whole frame, always the terminal's rows.
  readonly height: number;
}

// The most rows the Prompt shows on a terminal `screenRows` tall, one at least.
export function maxPromptRows(screenRows: number): number {
  return Math.max(1, Math.floor(screenRows * PROMPT_SHARE));
}

// The columns inside the side borders on a terminal `columns` wide, one at least.
export function innerColumns(columns: number): number {
  return Math.max(1, columns - 2 * SIDE);
}

// How a terminal `screenRows` tall is shared out when the Prompt shows `promptRows` rows and the
// Queue strip asks for `queueRows`. The Prompt always shows, then the borders, then the Queue strip,
// whose rows the person typed and which the Session view gives way to, then the Session Usage row,
// then the Extension Widgets, which ask for `widgetRows` rows, and last the Session view and its
// separator. The widgets show whole or not at all, and only while the Session view keeps a row and
// its separator, so a short terminal drops them before it takes the Session view's last row. A
// shorter terminal drops the separator first, then the Session view, the Session Usage row, the
// strip's separator, the strip's rows, the top border and the bottom border, so the frame always
// fills the screen and is never taller.
export function frameLayout(
  screenRows: number,
  promptRows = 1,
  queueRows = 0,
  widgetRows = 0,
  autocompleteRows = 0,
): FrameLayout {
  const prompt = Math.max(1, Math.min(promptRows, screenRows));
  const spare = Math.max(0, screenRows - prompt);
  const bottom = spare >= 1;
  const top = spare >= 2;
  const beforeAutocomplete = Math.max(0, spare - (bottom ? 1 : 0) - (top ? 1 : 0));
  // Autocomplete claims rows between the borders/Prompt and the Queue strip (ADR 0014 §5.5).
  const autocomplete = Math.min(Math.max(0, autocompleteRows), beforeAutocomplete);
  const inside = beforeAutocomplete - autocomplete;
  const queue = Math.min(Math.max(0, queueRows), inside);
  const stripSeparator = queue > 0 && inside - queue >= 1;
  const afterQueue = inside - queue - (stripSeparator ? 1 : 0);
  const usage = afterQueue >= 1;
  const viewAndSeparator = afterQueue - (usage ? 1 : 0);
  // The widgets need the separator above the Prompt, which the strip may already have.
  const widgetSeparator = stripSeparator ? 0 : 1;
  const wanted = Math.max(0, widgetRows);
  const widgets = wanted > 0 && viewAndSeparator - wanted - widgetSeparator >= 2 ? wanted : 0;
  const queueSeparator = stripSeparator || widgets > 0;
  const rest = viewAndSeparator - (widgets > 0 ? widgets + widgetSeparator : 0);
  // The separator under the Session view shows only with a row of the Session view above it.
  const separator = rest >= 2;
  const sessionViewHeight = rest - (separator ? 1 : 0);
  const sessionViewTop = top ? 1 : 0;
  const widgetsTop = sessionViewTop + sessionViewHeight + (separator ? 1 : 0);
  const queueTop = widgetsTop + widgets;
  const autocompleteTop = queueTop + queue + (queueSeparator ? 1 : 0);
  const promptTop = autocompleteTop + autocomplete;
  return {
    top,
    separator,
    queueSeparator,
    usage,
    bottom,
    sessionViewHeight,
    widgets,
    queue,
    autocomplete,
    prompt,
    sessionViewTop,
    widgetsTop,
    queueTop,
    autocompleteTop,
    promptTop,
    height: promptTop + prompt + (usage ? 1 : 0) + (bottom ? 1 : 0),
  };
}

// The Repository Root as the top border shows it: under the home directory, from "~". A Windows
// home, which starts with a drive letter, is matched without regard to case, as Windows matches
// paths. A home that ends in a separator, as HOME=/home/dev/ gives, matches the same way, as in
// Coding Agent's own notices (shownPath in session-lock.ts).
export function formatRoot(root: string, homeDirectory: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(homeDirectory);
  const home = homeDirectory.replace(/[\\/]$/, "");
  const prefix = root.slice(0, home.length);
  const under = windows ? prefix.toLowerCase() === home.toLowerCase() : prefix === home;
  if (home === "" || !under) {
    return root;
  }
  const rest = root.slice(home.length);
  if (rest === "") {
    return "~";
  }
  return rest.startsWith("/") || rest.startsWith("\\") ? `~${rest}` : root;
}

// The left of the top border: the Session name, empty until the first Coding Task, the Repository
// Root and the Session's model.
export function sessionTitle(session: TuiSession, home: string): string {
  return [
    session.name,
    formatRoot(session.root, home),
    `${session.model.provider}/${session.model.id}`,
  ]
    .filter((part) => part !== "")
    .join(" · ");
}

// The right of the top border. During a run, a spinner with the Model Turn under way, which is 0
// until the first one starts; during a Manual Compaction, a spinner with "compacting"; an amber
// "! waiting" while Follow-ups wait; otherwise idle. `now` turns the spinner.
export function runState(
  run: TuiRun | undefined,
  now: number,
  waiting?: TuiQueue["waiting"],
  compaction?: TuiCompaction,
): { readonly text: string; readonly color: string } {
  const spinner = SPINNER[Math.floor(now / SPINNER_MS) % SPINNER.length] ?? SPINNER[0];
  if (run === undefined) {
    if (compaction !== undefined) {
      return { text: `${spinner} compacting`, color: BLUE };
    }
    return waiting === undefined
      ? { text: "● idle", color: GREEN }
      : { text: "! waiting", color: AMBER };
  }
  const turn = run.modelTurn > 0 ? ` · turn ${run.modelTurn}/${run.maxModelTurns}` : "";
  return { text: `${spinner} running${turn}`, color: BLUE };
}

// One optional cache field, shown only once a Model Turn has reported above 0 and formatted with
// its prefix: "R" for cache reads, "W" for cache writes.
function reportedTokens(prefix: string, tokens: number | undefined): string | undefined {
  return tokens !== undefined && tokens > 0 ? `${prefix}${formatTokens(tokens)}` : undefined;
}

// The context part of the Session Usage row, widest first: `context 171k of 200k (86%)`, then
// `context 86%`. "~" marks an estimate. Without a Context Window both are `context 171k`.
function contextParts(context: SessionContextTokens): readonly string[] {
  const approx = context.estimated ? "~" : "";
  const tokens = `${approx}${formatTokens(context.tokens)}`;
  if (context.window === undefined) return [`context ${tokens}`];
  const share = `${approx}${Math.round((context.tokens / context.window) * 100)}%`;
  return [`context ${tokens} of ${formatTokens(context.window)} (${share})`, `context ${share}`];
}

// The Session Usage row inside the frame, directly under the Prompt: ↑ ↓ R W $ in order, then the
// context part. It narrows the context part, then drops it, then drops W, then R, then ↑↓, then
// truncates with "…" so "$" stays while cost is known (and ↑↓ stay last when cost is unknown).
export function sessionUsageLine(
  usage: SessionUsage | undefined,
  columns: number,
  context?: SessionContextTokens,
): string {
  const input = `↑${formatTokens(usage?.inputTokens ?? 0)}`;
  const output = `↓${formatTokens(usage?.outputTokens ?? 0)}`;
  const cacheRead = reportedTokens("R", usage?.cacheReadTokens);
  const cacheWrite = reportedTokens("W", usage?.cacheWriteTokens);
  const cost = usage?.costUsd !== undefined ? formatCost(usage.costUsd) : undefined;

  // Widest first: the whole row with each context part, then without one, then without W, then
  // without R, then "$" alone when cost is known. The first that fits `columns` is the row.
  const line = (...parts: readonly (string | undefined)[]) =>
    parts.filter((part): part is string => part !== undefined).join(" ");
  const full = line(input, output, cacheRead, cacheWrite, cost);
  const candidates = [
    ...(context === undefined ? [] : contextParts(context).map((part) => `${full} · ${part}`)),
    full,
    line(input, output, cacheRead, cost),
    line(input, output, cost),
    ...(cost === undefined ? [] : [cost]),
  ];

  for (const candidate of candidates) {
    if (stringWidth(candidate) <= columns) {
      return candidate;
    }
  }
  return truncate(candidates.at(-1) ?? "", columns);
}

// The overlay as it is drawn: the Approval, where its parts go, and the reason once one is typed.
export interface OverlayProps {
  readonly approval: PendingApproval;
  readonly geometry: OverlayGeometry;
  readonly reason: EditorView | undefined;
}

// The Extension Dialog on top, in the slot of the Approval overlay.
export interface DialogProps {
  readonly view: DialogView;
  readonly geometry: DialogGeometry;
}

// The whole frame: the borders, the Session view rows in view with the Approval overlay over them,
// the Prompt, and the Session Usage row. mountTui decides everything on it and renders it again for
// each frame; this component draws it, places the terminal's cursor and hands keys, paste and wheel
// steps to mountTui.
export function Frame({
  rows,
  layout,
  columns,
  title,
  state,
  picker,
  widgets,
  queue,
  autocomplete,
  prompt,
  usage,
  context,
  hints,
  counts,
  statuses,
  notice,
  overlay,
  dialog,
  cursor,
  interactive,
  onKey,
  onPaste,
  onWheel,
}: {
  rows: readonly SessionViewRow[];
  layout: FrameLayout;
  // The width of the terminal.
  columns: number;
  // The left and the right of the top border.
  title: string;
  state: { readonly text: string; readonly color: string };
  // The rows of the Session picker while it is open, drawn in place of the Session view.
  picker: readonly PickerRow[] | undefined;
  // The rows of the Extension Widgets, as many as the layout gives them: all or none.
  widgets: readonly (readonly RowSpan[])[];
  // The rows of the Queue strip, as many as the layout gives it.
  queue: readonly QueueStripRow[];
  // The rows of Slash-command autocomplete, directly above the Prompt.
  autocomplete?: readonly AutocompleteRow[];
  // The rows of the Prompt in view.
  prompt: EditorView;
  // The Session Usage to show directly under the Prompt, when the layout gives it a row.
  usage: SessionUsage | undefined;
  // The context part at the end of the Session Usage row.
  context: SessionContextTokens | undefined;
  // The key hints of the current mode.
  hints: string;
  // The queue's counts, on the right of the bottom border, or nothing.
  counts: string;
  // The Extension Statuses, on the right of the bottom border alongside counts, or undefined.
  statuses?: readonly ExtensionStatusEntry[];
  // A refusal, a confirmation or the request to press again for Quit, shown in amber in place of
  // the key hints.
  notice: string | undefined;
  // Undefined while the Prompt has the keys.
  overlay: OverlayProps | undefined;
  // The Extension Dialog on top, which has the keys in place of the Approval overlay.
  dialog: DialogProps | undefined;
  // The cell, counted from the top-left corner of the screen, of the text that has the keys, where
  // the next character goes. Undefined while allow or deny is chosen, when no text has the keys.
  cursor: { readonly x: number; readonly y: number } | undefined;
  // Whether mountTui draws on a terminal.
  interactive: boolean;
  onKey(input: string, key: KeyPress): void;
  onPaste(text: string): void;
  onWheel(direction: WheelDirection): void;
}) {
  useTerminalInput({ interactive, onKey, onPaste, onWheel });

  // The terminal's own cursor marks where the next character goes. Unlike a cell drawn in inverse
  // video it shows when colors are off, and an input method draws the letter it is composing there.
  const { setCursorPosition } = useCursor();
  setCursorPosition(cursor === undefined ? undefined : inkCursorPosition(cursor));

  const inner = innerColumns(columns);
  return (
    <Box flexDirection="column" height={layout.height} width={columns}>
      {layout.top ? (
        <BorderRow
          corners={["╭", "╮"]}
          left={{ text: title }}
          right={{ text: state.text, color: state.color }}
          columns={columns}
        />
      ) : null}
      {layout.sessionViewHeight > 0 ? (
        <Sides height={layout.sessionViewHeight} inner={inner}>
          {picker === undefined ? (
            <SessionView rows={rows} height={layout.sessionViewHeight} />
          ) : (
            <PickerView rows={picker} height={layout.sessionViewHeight} />
          )}
          {overlay === undefined || picker !== undefined ? null : (
            <ApprovalOverlay
              approval={overlay.approval}
              geometry={overlay.geometry}
              columns={inner}
              reason={overlay.reason}
            />
          )}
          {dialog === undefined || picker !== undefined ? null : (
            <ExtensionDialogOverlay view={dialog.view} geometry={dialog.geometry} columns={inner} />
          )}
        </Sides>
      ) : null}
      {layout.separator ? <Separator columns={columns} /> : null}
      {layout.widgets > 0 ? (
        <Sides height={layout.widgets} inner={inner}>
          {widgets.map((spans, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
            <WidgetRow key={index} spans={spans} />
          ))}
        </Sides>
      ) : null}
      {layout.queue > 0 ? (
        <Sides height={layout.queue} inner={inner}>
          {queue.map((row, index) => (
            <QueueRow
              key={row.kind === "item" ? `${row.id}-${row.line}` : `${row.kind}-${index}`}
              row={row}
            />
          ))}
        </Sides>
      ) : null}
      {layout.queueSeparator ? <Separator columns={columns} /> : null}
      {layout.autocomplete > 0 && autocomplete !== undefined ? (
        <Sides height={layout.autocomplete} inner={inner}>
          {autocomplete.slice(0, layout.autocomplete).map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: autocomplete rows are laid out each frame
            <AutocompleteRowView key={index} spans={row} />
          ))}
        </Sides>
      ) : null}
      <Sides height={layout.prompt} inner={inner}>
        {prompt.rows.map((text, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
          <Text key={index} wrap="truncate-end">
            {(prompt.firstRow + index === 0 ? TASK_MARKER : TASK_CONTINUATION) + text}
          </Text>
        ))}
      </Sides>
      {layout.usage ? (
        <Sides height={1} inner={inner}>
          <Text dimColor>{sessionUsageLine(usage, inner, context)}</Text>
        </Sides>
      ) : null}
      {layout.bottom ? (
        <BorderRow
          corners={["╰", "╯"]}
          left={notice === undefined ? { text: hints } : { text: notice, color: AMBER }}
          rightSpans={bottomRightSpans(statuses, counts, borderRightBudget(columns))}
          columns={columns}
        />
      ) : null}
    </Box>
  );
}

// The Session picker in a box exactly `height` rows tall, as the Session view is drawn. The selected
// row is drawn in inverse video, and held, damaged and newer rows are dimmed.
function PickerView({ rows, height }: { rows: readonly PickerRow[]; height: number }) {
  return (
    <Box flexDirection="column" height={height}>
      {rows.map((row, index) => {
        switch (row.kind) {
          case "heading":
            return (
              <Text key="heading" bold wrap="truncate-end">
                {row.text}
              </Text>
            );
          case "blank":
            return <Text key="blank"> </Text>;
          case "empty":
            return (
              <Text key="empty" dimColor wrap="truncate-end">
                {row.text}
              </Text>
            );
          case "session":
            return (
              <Text key={row.id} wrap="truncate-end" dimColor={row.dimmed} inverse={row.selected}>
                <StatusMark mark={row.mark} />
                {` ${row.text}`}
              </Text>
            );
          default: {
            const unhandled: never = row;
            throw new Error(`Unhandled picker row ${index}: ${JSON.stringify(unhandled)}`);
          }
        }
      })}
    </Box>
  );
}

// The mark of a Session row, in the color of its status unless the styling gate is closed.
function StatusMark({ mark }: { mark: PickerMark }) {
  const color = useColor(mark.color);
  return <Text color={color}>{mark.text}</Text>;
}

// One line of an Extension Widget, a span for each tone, in the color of its tone unless the
// styling gate is closed.
function WidgetRow({ spans }: { spans: readonly RowSpan[] }) {
  return (
    <Text wrap="truncate-end">
      {spans.length === 0
        ? " "
        : spans.map((span, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line has a few spans, laid out again each frame
            <ToneText key={index} span={span} />
          ))}
    </Text>
  );
}

function AutocompleteSpanText({ span }: { span: AutocompleteSpan }) {
  const color = useColor(span.tone === undefined ? undefined : TONE_COLOR[span.tone]);
  return (
    <Text color={color} dimColor={span.dim} inverse={span.inverse}>
      {span.text}
    </Text>
  );
}

function AutocompleteRowView({ spans }: { spans: AutocompleteRow }) {
  return (
    <Text wrap="truncate-end">
      {spans.length === 0
        ? " "
        : spans.map((span, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: autocomplete spans are laid out each frame
            <AutocompleteSpanText key={index} span={span} />
          ))}
    </Text>
  );
}

function Separator({ columns }: { columns: number }) {
  return (
    <Text dimColor wrap="truncate-end">
      {`├${"─".repeat(Math.max(0, columns - 2))}┤`}
    </Text>
  );
}

// One row of the Queue strip: an item with its badge and its first line dimmed, the row that says
// why Follow-ups wait in amber, or the count of the items that do not show. The selected item is
// not dimmed, and its rows after the first are indented under its text, as are an edit's, which
// shows EDIT_MARKER after the badge.
function QueueRow({ row }: { row: QueueStripRow }) {
  const waiting = useColor(AMBER);
  const badge = useColor(row.kind === "item" ? row.badge.color : undefined);
  switch (row.kind) {
    case "waiting":
      return (
        <Text color={waiting} wrap="truncate-end">
          {row.text}
        </Text>
      );
    case "more":
      return (
        <Text dimColor wrap="truncate-end">
          {`${" ".repeat(BADGE_COLUMNS + 1)}${row.text}`}
        </Text>
      );
    case "item": {
      const lead =
        row.line === 0 ? (
          <>
            <Text color={badge} inverse={row.selected}>
              {row.badge.text.padEnd(BADGE_COLUMNS)}
            </Text>
            <Text> </Text>
            {row.edit ? <Text color={waiting}>{EDIT_MARKER}</Text> : null}
          </>
        ) : (
          <Text>{" ".repeat(textColumn(row.edit))}</Text>
        );
      return (
        <Text wrap="truncate-end">
          {lead}
          <Text dimColor={!row.selected}>{row.text}</Text>
        </Text>
      );
    }
    default: {
      const unhandled: never = row;
      throw new Error(`Unhandled Queue strip row: ${JSON.stringify(unhandled)}`);
    }
  }
}

// Rows `height` tall between the side borders, with a space inside each, so the content has
// `inner` columns. A child placed absolutely, as the Approval overlay is, is placed within them.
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

interface Segment {
  readonly text: string;
  readonly color?: string;
}

// BorderRow chrome widths: each corner-dash pair ("╰─" / "─╯"), the single space padding each
// side of a border text, and the minimum dash separating text from the rest of the border.
const BORDER_CORNER_WIDTH = 2;
const BORDER_TEXT_PADDING = 2;
const BORDER_MIN_DASHES = 1;

function borderRoom(columns: number): number {
  return columns - 2 * BORDER_CORNER_WIDTH;
}

// The maximum display width of right-side content on a BorderRow.
function borderRightBudget(columns: number): number {
  return borderRoom(columns) - BORDER_TEXT_PADDING - BORDER_MIN_DASHES;
}

// A border row: a corner and a dash, the left text, dashes to the right text, then a dash and the
// other corner. The left text is cut to make room for the right one, and the right one is dropped
// when nothing else fits.
function BorderRow({
  corners,
  left,
  right,
  rightSpans,
  columns,
}: {
  corners: readonly [string, string];
  left: Segment;
  right?: Segment;
  rightSpans?: readonly ExtensionStyledSpan[];
  columns: number;
}) {
  const leftColor = useColor(left.color);
  const rightColor = useColor(right?.color);
  const start = `${corners[0]}─`;
  const end = `─${corners[1]}`;
  // The space around each text.
  const room = borderRoom(columns);
  const rightBudget = borderRightBudget(columns);
  const hasSpans = rightSpans !== undefined && rightSpans.length > 0;
  const spansContentWidth = hasSpans ? spansWidth(rightSpans) : 0;
  const keepSpans = hasSpans && spansContentWidth <= rightBudget;
  const rightLine = keepSpans ? "" : oneLine(right?.text ?? "");
  const rightText = rightLine === "" ? "" : ` ${rightLine} `;
  const keepRight = !keepSpans && rightText !== "" && stringWidth(rightLine) <= rightBudget;
  const rightWidth = keepSpans
    ? spansContentWidth + BORDER_TEXT_PADDING
    : keepRight
      ? stringWidth(rightText)
      : 0;
  // The left text with a space each side, and at least one dash after it.
  const leftRoom = room - rightWidth - BORDER_MIN_DASHES - BORDER_TEXT_PADDING;
  const leftLine = oneLine(left.text);
  const leftText = leftLine === "" || leftRoom < 1 ? "" : ` ${truncate(leftLine, leftRoom)} `;
  const dashes = Math.max(0, room - stringWidth(leftText) - rightWidth);
  return (
    <Text wrap="truncate-end">
      <Text dimColor>{start}</Text>
      {leftText === "" ? null : <Text color={leftColor}>{leftText}</Text>}
      <Text dimColor>{"─".repeat(dashes)}</Text>
      {keepSpans ? (
        <>
          <Text> </Text>
          {rightSpans.map((span, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a border has a few spans, laid out again each frame
            <ToneText key={index} span={span} />
          ))}
          <Text> </Text>
        </>
      ) : keepRight && right !== undefined ? (
        <Text color={rightColor}>{rightText}</Text>
      ) : null}
      <Text dimColor>{end}</Text>
    </Text>
  );
}

// The position to give Ink for the cell at column `x` of frame row `y`. Ink moves the cursor up
// from the row after its output (buildCursorSuffix in ink/build/cursor-helpers.js), but a frame
// that fills the screen, as this one always does, ends without a newline (ink/build/ink.js), so
// the cursor starts on the last row instead and Ink would land one row too high.
function inkCursorPosition(cell: { readonly x: number; readonly y: number }): {
  x: number;
  y: number;
} {
  return { x: cell.x, y: cell.y + 1 };
}

// The cell of the Prompt's column `column` on its row `row`, counted from the top-left corner of
// the screen.
export function promptCell(
  layout: FrameLayout,
  row: number,
  column: number,
): { x: number; y: number } {
  return { x: SIDE + TASK_MARKER.length + column, y: layout.promptTop + row };
}

// The cell of the Queue strip's column `column` on its row `row`.
export function queueCell(
  layout: FrameLayout,
  row: number,
  column: number,
): { x: number; y: number } {
  return { x: SIDE + column, y: layout.queueTop + row };
}

// The cell of the Session view's column `x` on its row `y`.
export function sessionViewCell(
  layout: FrameLayout,
  x: number,
  y: number,
): { x: number; y: number } {
  return { x: SIDE + x, y: layout.sessionViewTop + y };
}
