import { Box, Text, useCursor } from "ink";
import type { ReactNode } from "react";
import stringWidth from "string-width";
import type { AutocompleteRow, AutocompleteSpan } from "./autocomplete.ts";
import { AMBER, BLUE, GREEN, TONE_COLOR, useColor } from "./colors.ts";
import type { EditorView } from "./editor.ts";
import type { DialogGeometry, DialogView } from "./extension-ui.ts";
import { Footer } from "./footer.tsx";
import type { KeyPress } from "./input.ts";
import type { ModelSelectorRow } from "./model-selector.ts";
import { ModelStatus, type ModelStatusRow } from "./model-status.tsx";
import { ApprovalOverlay, ExtensionDialogOverlay, type OverlayGeometry } from "./overlay.tsx";
import type { PickerMark, PickerRow } from "./picker.ts";
import { BADGE_COLUMNS, EDIT_MARKER, type QueueStripRow, textColumn } from "./queue-strip.ts";
import { type RowSpan, type SessionViewRow, TASK_CONTINUATION, TASK_MARKER } from "./rows.ts";
import { type ScopeKeys, ScopeStatus } from "./scope-status.tsx";
import { SessionView, ToneText } from "./session-view.tsx";
import type { SettingsRow } from "./settings-layout.ts";
import { SettingsView } from "./settings-view.tsx";
import { useTerminalInput, type WheelDirection } from "./terminal-input.ts";
import { fit, oneLine, oneRow, truncate } from "./text.ts";
import type { ThinkingLevelLayout } from "./thinking-level-mode.ts";
import { ThinkingLevelView } from "./thinking-level-view.tsx";
import type { ExtensionStyledSpan, PendingApproval, TuiModel, TuiSession } from "./types.ts";

// The stage 1 frame (ADR 0009 §8.2): a border around the whole screen. The top border shows the
// Repository Root, branch, and Session name, with the run state on the right. Inside, top to
// bottom: the Session view, a separator, the Queue strip and a second separator while something
// is queued, the Prompt, the Footer directly under it and a conditional Extension Status row. Extension Widgets sit between
// the Session view's separator and the Queue strip, and a separator above the Prompt shows while
// any of them or the Queue strip does. The bottom border holds the key hints of the current mode,
// or a notice in their place, with the queue's counts on the right.
// While the Session picker is open, it takes the place of the Session view and the Queue strip.

// The columns each side border takes with the space inside it: "│ " and " │".
const SIDE = 2;
// The share of the terminal's rows the Prompt grows to before it scrolls.
const PROMPT_SHARE = 0.3;
// The spinner of the running, compacting and Extension Command run states, one frame every
// SPINNER_MS.
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_MS = 80;

// How the frame shares out the rows of the terminal.
export interface FrameLayout {
  // Whether each border, the separator, the separator above the Prompt (the Prompt separator, under
  // the Queue strip or the Extension Widgets) and the Footer and Extension Status row show.
  readonly top: boolean;
  readonly separator: boolean;
  readonly queueSeparator: boolean;
  readonly footer: boolean;
  readonly modelRows: number;
  readonly scopeRow: boolean;
  readonly extensionStatus: boolean;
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

// On short terminals Extension Widgets give way before the Extension Status row, which in
// turn gives way before the last Session view row, including during autocomplete (ADR 0014 §5.5).
// D5 (CDA-413): the scope row, under the model rows, gives way before them and before the Extension
// Status row. The Footer keeps its existing drop priority.
export function frameLayout(
  screenRows: number,
  promptRows = 1,
  queueRows = 0,
  widgetRows = 0,
  autocompleteRows = 0,
  hasExtensionStatus = false,
  wantedModelRows = 0,
  hasScope = false,
): FrameLayout {
  const prompt = Math.max(1, Math.min(promptRows, screenRows));
  const spare = Math.max(0, screenRows - prompt);
  const bottom = spare >= 1;
  const top = spare >= 2;
  const insideBorders = spare - Number(bottom) - Number(top);
  const wantedQueue = Math.max(0, queueRows);
  const wantedStrip = wantedQueue + Number(wantedQueue > 0);
  const afterRequestedStrip = insideBorders - wantedStrip;
  const footerAndSessionRows = 2;
  const statusFitsWhenClosed = hasExtensionStatus && afterRequestedStrip > footerAndSessionRows;
  // If the closed layout shows status, keep a Session view row and the Footer. The status
  // gives up its row if the list needs it.
  const autocompleteBudget = statusFitsWhenClosed
    ? afterRequestedStrip - footerAndSessionRows
    : insideBorders;
  const autocomplete = Math.min(Math.max(0, autocompleteRows), autocompleteBudget);
  const inside = insideBorders - autocomplete;
  const queue = Math.min(wantedQueue, inside);
  const stripSeparator = queue > 0 && inside - queue >= 1;
  const afterQueue = inside - queue - Number(stripSeparator);
  const footer = afterQueue >= 1;
  const extensionStatus = hasExtensionStatus && afterQueue > footerAndSessionRows;
  const afterFooter = afterQueue - Number(footer) - Number(extensionStatus);
  const modelRows = Math.min(wantedModelRows, Math.max(0, afterFooter - 2));
  const scopeRow = hasScope && afterFooter - modelRows > 2;
  const viewAndSeparator = afterFooter - modelRows - Number(scopeRow);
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
    footer,
    modelRows,
    scopeRow,
    extensionStatus,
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
    height:
      promptTop +
      prompt +
      modelRows +
      Number(scopeRow) +
      Number(footer) +
      Number(extensionStatus) +
      Number(bottom),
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

// The left of the top border identifies the Repository Root, branch, and Session.
export function sessionTitle(session: TuiSession, home: string): string {
  const root = formatRoot(session.root, home);
  const branch = session.gitBranch;
  const checkout =
    branch === null ? root : branch === "(detached)" ? `${root} ${branch}` : `${root} (${branch})`;
  return session.name === "" ? checkout : `${checkout} · ${session.name}`;
}

// During an Agent Run, show a spinner, a working message or "running", and the Model Turn once it
// starts. With no run, no Manual Compaction and no routing shown, a running Extension Command shows
// the spinner and the name of the first one, with the count of the others (ADR 0017 §4, CDA-627).
// `columns` sets the message budget and `now` turns the spinner.
export function runState(
  {
    run,
    queue,
    compaction,
    routing,
    extensionCommands,
    workingMessage,
  }: Pick<
    TuiModel,
    "run" | "queue" | "compaction" | "routing" | "extensionCommands" | "workingMessage"
  >,
  columns: number,
  now: number,
): { readonly text: string; readonly color: string } {
  const spinner = SPINNER[Math.floor(now / SPINNER_MS) % SPINNER.length] ?? SPINNER[0];
  const prefix = `${spinner} `;
  const rightBudget = borderRightBudget(columns);
  if (run === undefined) {
    if (compaction !== undefined) {
      return { text: `${spinner} compacting`, color: BLUE };
    }
    if (routing !== undefined) {
      return { text: `${spinner} picking a model`, color: BLUE };
    }
    const [command, ...others] = extensionCommands ?? [];
    if (command !== undefined) {
      const more = others.length > 0 ? ` +${others.length}` : "";
      const name = oneLine(`/${command.command}`);
      const label = fitLabel(name, rightBudget, prefix + more) ?? "running";
      return { text: `${prefix}${label}${more}`, color: BLUE };
    }
    return queue.waiting === undefined
      ? { text: "● idle", color: GREEN }
      : { text: "! waiting", color: AMBER };
  }
  const turn = run.modelTurn > 0 ? ` · turn ${run.modelTurn}/${run.maxModelTurns}` : "";
  const message = oneLine(workingMessage ?? "");
  const label =
    (message === "" ? undefined : fitLabel(message, rightBudget, prefix + turn)) ?? "running";
  return { text: `${prefix}${label}${turn}`, color: BLUE };
}

// A label of the running indicator, cut to the working message cap: at most 40 columns and half of
// the border's right budget, after `reserved` (ADR 0017 §4). Undefined when fewer than four columns
// are left, so that the indicator says "running".
function fitLabel(label: string, rightBudget: number, reserved: string): string | undefined {
  const budget = Math.min(40, Math.floor(rightBudget / 2), rightBudget - stringWidth(reserved));
  return budget >= 4 ? truncate(label, budget) : undefined;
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
// the Prompt, the Footer and the conditional Extension Status row. mountTui decides everything on it and renders it again for
// each frame; this component draws it, places the terminal's cursor and hands keys, paste and wheel
// steps to mountTui.
export function Frame({
  rows,
  layout,
  columns,
  title,
  state,
  picker,
  modelSelector,
  thinkingLevel,
  modelRows,
  levelKey,
  scopeKeys,
  settings,
  widgets,
  queue,
  autocomplete,
  prompt,
  session,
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
  // The rows of the Model selector or of the Scoped Models list, whichever is open.
  modelSelector: readonly ModelSelectorRow[] | undefined;
  thinkingLevel: ThinkingLevelLayout | undefined;
  modelRows: readonly ModelStatusRow[];
  levelKey: string | undefined;
  scopeKeys: ScopeKeys;
  settings: readonly SettingsRow[] | undefined;
  // The rows of the Extension Widgets, as many as the layout gives them: all or none.
  widgets: readonly (readonly RowSpan[])[];
  // The rows of the Queue strip, as many as the layout gives it.
  queue: readonly QueueStripRow[];
  // The rows of Slash-command autocomplete, directly above the Prompt.
  autocomplete?: readonly AutocompleteRow[];
  // The rows of the Prompt in view.
  prompt: EditorView;
  session: TuiSession;
  // The key hints of the current mode.
  hints: string;
  // The queue's counts, on the right of the bottom border, or nothing.
  counts: string;
  // The styled Extension Status row, already fitted to the inner width.
  statuses: readonly ExtensionStyledSpan[];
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
  const warningColor = useColor(AMBER);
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
          {picker !== undefined ? (
            <PickerView rows={picker} height={layout.sessionViewHeight} />
          ) : thinkingLevel !== undefined ? (
            <ThinkingLevelView layout={thinkingLevel} columns={inner} />
          ) : modelSelector !== undefined ? (
            <Box flexDirection="column" height={layout.sessionViewHeight}>
              {modelSelector.map((row, index) => {
                const lead = oneRow(row.text);
                if (row.dimSuffix !== undefined) {
                  const prefix = truncate(lead, inner);
                  const remaining = Math.max(0, inner - stringWidth(prefix));
                  const suffix = remaining === 0 ? "" : fit(oneRow(row.dimSuffix), remaining);
                  return (
                    <Text
                      // biome-ignore lint/suspicious/noArrayIndexKey: rows are laid out again each frame
                      key={index}
                      wrap="truncate-end"
                    >
                      {prefix}
                      {suffix === "" ? null : <Text dimColor>{suffix}</Text>}
                    </Text>
                  );
                }
                return (
                  <Text
                    // biome-ignore lint/suspicious/noArrayIndexKey: rows are laid out again each frame
                    key={index}
                    inverse={row.selected}
                    dimColor={row.dimmed}
                    color={row.warning ? warningColor : undefined}
                    wrap="truncate-end"
                  >
                    {fit(lead, inner)}
                  </Text>
                );
              })}
            </Box>
          ) : settings !== undefined ? (
            <SettingsView rows={settings} height={layout.sessionViewHeight} />
          ) : (
            <SessionView rows={rows} height={layout.sessionViewHeight} />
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
            <ExtensionStyledRow key={index} spans={spans} />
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
      {layout.modelRows > 0 ? (
        <Sides height={layout.modelRows} inner={inner}>
          <ModelStatus
            rows={modelRows.slice(0, layout.modelRows)}
            columns={inner}
            levelKey={levelKey}
          />
        </Sides>
      ) : null}
      {layout.scopeRow && session.scope !== undefined ? (
        <Sides height={1} inner={inner}>
          <ScopeStatus scope={session.scope} keys={scopeKeys} columns={inner} />
        </Sides>
      ) : null}
      {layout.extensionStatus ? (
        <Sides height={1} inner={inner}>
          <ExtensionStyledRow spans={statuses} />
        </Sides>
      ) : null}
      {layout.footer ? (
        <Sides height={1} inner={inner}>
          <Footer session={session} columns={inner} />
        </Sides>
      ) : null}
      {layout.bottom ? (
        <BorderRow
          corners={["╰", "╯"]}
          left={notice === undefined ? { text: hints } : { text: notice, color: AMBER }}
          right={{ text: counts }}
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

// One styled line of an Extension Widget or the Extension Status row.
function ExtensionStyledRow({ spans }: { spans: readonly RowSpan[] }) {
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
  columns,
}: {
  corners: readonly [string, string];
  left: Segment;
  right?: Segment;
  columns: number;
}) {
  const leftColor = useColor(left.color);
  const rightColor = useColor(right?.color);
  const start = `${corners[0]}─`;
  const end = `─${corners[1]}`;
  // The space around each text.
  const room = borderRoom(columns);
  const rightLine = oneLine(right?.text ?? "");
  const rightText = rightLine === "" ? "" : ` ${rightLine} `;
  const keepRight = rightText !== "" && stringWidth(rightLine) <= borderRightBudget(columns);
  const rightWidth = keepRight ? stringWidth(rightText) : 0;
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
      {keepRight && right !== undefined ? <Text color={rightColor}>{rightText}</Text> : null}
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
