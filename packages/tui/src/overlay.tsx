import { Box, Text, Transform } from "ink";
import stringWidth from "string-width";
import { BORDER, type BoxGeometry, boxGeometry, MARGIN } from "./box.ts";
import { AMBER, useColor } from "./colors.ts";
import type { EditorView } from "./editor.ts";
import type { DialogGeometry, DialogView } from "./extension-ui.ts";
import { ALLOW_KEY, DENY_KEY } from "./input.ts";
import { wrap } from "./rows.ts";
import type { PendingApproval } from "./types.ts";

const CHOICES = `${ALLOW_KEY} allow · ${DENY_KEY} deny`;
const REASON_LABEL = "Reason: ";

// Where each part of the Approval overlay goes over a Session view `height` rows tall on a terminal
// `columns` wide. Drawing, the width the reason is typed in and the cursor all read it from here,
// so they agree on whether the overlay has a border.
export interface OverlayGeometry extends BoxGeometry {
  // The rows for the tool and its mutation summary. With none, nothing shows what a decision
  // would allow, so only deny is offered.
  readonly summaryRows: number;
  // The width the denial reason is typed in, and its first cell: the column and the row from the
  // top of the frame.
  readonly reasonColumns: number;
  readonly reasonOrigin: { readonly x: number; readonly y: number };
}

// The summary takes at most half the Session view's rows, so the choices always show and some of
// the Session view stays in view.
export function overlayGeometry(columns: number, height: number): OverlayGeometry {
  const box = boxGeometry(columns, height);
  const border = box.bordered ? BORDER : 0;
  return {
    ...box,
    summaryRows: Math.max(0, Math.min(height - 1 - 2 * border, Math.floor(height / 2) || 1)),
    reasonColumns: Math.max(1, box.textColumns - REASON_LABEL.length),
    reasonOrigin: { x: border + MARGIN.length + REASON_LABEL.length, y: height - 1 - border },
  };
}

// Allowing needs the person to have seen what they allow: the tool and its summary.
export function canAllow(geometry: OverlayGeometry): boolean {
  return geometry.summaryRows > 0;
}

// The Approval overlay, drawn over the bottom of the Session view so that the rows above it and the
// scroll position underneath stay as they were. It shows the tool and its mutation summary, then
// either the choices or, after n, the reason being typed.
//
// Ink writes only the cells a <Text> covers and leaves the rest of the box showing the Session view
// through it, so every row inside the border is padded to the full width, the margin on each side
// included. A Session view with no rows gets no overlay, though its keys still work.
export function ApprovalOverlay({
  approval,
  geometry,
  columns,
  reason,
}: {
  approval: PendingApproval;
  geometry: OverlayGeometry;
  columns: number;
  // The reason being typed, once the person has pressed n.
  reason: EditorView | undefined;
}) {
  const { height, bordered, inner, textColumns, summaryRows } = geometry;
  if (height <= 0) {
    return null;
  }
  const wrapped = wrap(`${approval.toolName} ${approval.summary}`, textColumns);
  const summary = wrapped.slice(0, summaryRows);
  if (wrapped.length > summary.length && summary.length > 0) {
    // Ink cuts the line at the row's width and ends it with an ellipsis. Wrapping leaves the space
    // the line was broken at, which would stand before it.
    summary[summary.length - 1] = `${summary.at(-1)?.trimEnd()}…`;
  }
  const choices = canAllow(geometry)
    ? CHOICES
    : `${approval.toolName} · ${DENY_KEY} deny · enlarge to allow`;
  const lastRow =
    reason === undefined
      ? `${MARGIN}${choices}`
      : `${MARGIN}${REASON_LABEL}${fill(reason.rows[0] ?? "", geometry.reasonColumns)}`;
  return (
    <Box
      position="absolute"
      bottom={0}
      left={0}
      width={columns}
      flexDirection="column"
      borderStyle={bordered ? "round" : undefined}
    >
      {[...summary.map((line) => `${MARGIN}${line}`), lastRow].map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
        <Text key={index} wrap="truncate-end">
          {fill(line, inner)}
        </Text>
      ))}
    </Box>
  );
}

// An Extension Dialog, a login dialog or the Trust dialog, drawn in the slot of the Approval
// overlay: over the bottom of the Session view, in a box as tall as its rows, with the rows above
// it and the scroll position underneath unchanged. Its keys are in the bottom border, as the
// Prompt's are. The selected option is in inverse video, and a placeholder and the position in a
// body that scrolls are dimmed; every row is padded to the full width for the reason the Approval
// overlay's are.
export function ExtensionDialogOverlay({
  view,
  geometry,
  columns,
}: {
  view: DialogView;
  geometry: DialogGeometry;
  columns: number;
}) {
  const problemColor = useColor(AMBER);
  if (geometry.height <= 0 || view.rows.length === 0) {
    return null;
  }
  return (
    <Box
      position="absolute"
      bottom={0}
      left={0}
      width={columns}
      flexDirection="column"
      borderStyle={geometry.bordered ? "round" : undefined}
    >
      {view.rows.map((row, index) => {
        const text = (
          <Text
            // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
            key={index}
            bold={row.kind === "title"}
            dimColor={row.kind === "placeholder" || row.kind === "position"}
            color={row.kind === "problem" ? problemColor : undefined}
            inverse={row.kind === "option" && row.selected}
            wrap="truncate-end"
          >
            {fill(`${MARGIN}${row.text}`, geometry.inner)}
          </Text>
        );
        return row.kind === "link" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the rows are laid out again each frame
          <Transform key={index} transform={(line) => line.replace(row.text, linkTo(row.url))}>
            {text}
          </Transform>
        ) : (
          text
        );
      })}
    </Box>
  );
}

// An OSC 8 link, so a click on any row of the URL opens the whole of it. The text stays the same, and a
// terminal without links shows it alone.
const linkTo = (url: string) => (text: string) => `\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`;

function fill(text: string, columns: number): string {
  return text + " ".repeat(Math.max(0, columns - stringWidth(text)));
}
