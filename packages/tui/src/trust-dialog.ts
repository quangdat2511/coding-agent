import { BORDER, boxGeometry } from "./box.ts";
import {
  type DialogGeometry,
  type DialogRow,
  type DialogView,
  SELECTED_MARKER,
  UNSELECTED_MARKER,
} from "./extension-ui.ts";
import { wrap } from "./rows.ts";
import { oneRow, truncate } from "./text.ts";
import type { TuiActions, TuiProjectTrust } from "./types.ts";

export type TrustChoice = TuiActions["trust.decide"]["args"]["choice"];

export const TRUST_OPTIONS = [
  {
    choice: "trust",
    label: "Trust",
    description: "load them now and remember for this folder",
  },
  {
    choice: "trust_session",
    label: "Trust this session only",
    description: "load them now, ask again next time",
  },
  { choice: "distrust", label: "Do not trust", description: "keep them off and remember" },
] as const satisfies readonly {
  readonly choice: TrustChoice;
  readonly label: string;
  readonly description: string;
}[];

export interface TrustDialogState {
  // Set by `/trust`, which shows the dialog with nothing to ask.
  readonly requested: boolean;
  // Hides the question from the person's answer until the model stops asking.
  readonly answered: boolean;
  // Whether a key has been accepted since the dialog opened.
  readonly engaged: boolean;
  readonly selected: number;
  // The first body row in view, when the body scrolls.
  readonly top: number;
}

export const INITIAL_TRUST_DIALOG: TrustDialogState = {
  requested: false,
  answered: false,
  engaged: false,
  selected: TRUST_OPTIONS.length - 1,
  top: 0,
};

export interface TrustDialogLayout {
  readonly view: DialogView;
  readonly geometry: DialogGeometry;
  // False when the terminal has no room for the options and a part of the body.
  readonly answerable: boolean;
  // The body rows in view when not all of them fit.
  readonly page?: number;
}

const TITLE = "Trust this folder?";
const ALWAYS_LOADED = "Skills, Prompt Templates and AGENTS.md load either way.";
const TOO_SHORT = "Enlarge the terminal to decide.";
const INDENT = "  ";
const MAX_PATHS = 3;
// The terminal width from which the options show their descriptions.
const DESCRIBED_COLUMNS = 80;
// A shorter dialog gives the rows of its border to the body.
const BORDERED_HEIGHT = 10;
// The options, one body row and the row that says the body scrolls.
const MIN_ROWS = TRUST_OPTIONS.length + 2;

function decisionLine({
  decision,
  source,
  decidedAt,
}: TuiProjectTrust["state"]): string | undefined {
  if (decision === "undecided") {
    return undefined;
  }
  const trusted = decision === "trusted";
  const word = trusted ? "Trusted" : "Not trusted";
  switch (source) {
    case "saved":
      return `${word}, saved${decidedAt === undefined ? "" : ` ${localDate(decidedAt)}`}`;
    case "session":
      return `${word} for this session only`;
    case "flag":
      return `${word} by ${trusted ? "--trust-project" : "--no-trust-project"}`;
    case "default":
      return `${word} by defaultProjectTrust in the Global Settings File`;
    case "none":
      return word;
    default: {
      const unhandled: never = source;
      throw new Error(`Unhandled trust source: ${JSON.stringify(unhandled)}`);
    }
  }
}

function localDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function bodyRows(trust: TuiProjectTrust, columns: number): DialogRow[] {
  const rows = (text: string, depth = 0, kind: "title" | "message" = "message"): DialogRow[] => {
    const indent = INDENT.repeat(depth);
    return wrap(oneRow(text), Math.max(1, columns - indent.length)).map((line) => ({
      kind,
      text: `${indent}${line}`,
    }));
  };
  return [
    ...rows(decisionLine(trust.state) ?? ""),
    ...rows(TITLE, 0, "title"),
    ...rows(trust.repoRoot, 1),
    ...trust.resources.flatMap(({ label, paths }) => [
      ...rows(label, 1),
      ...paths.slice(0, MAX_PATHS).flatMap((path) => rows(path, 2)),
      ...(paths.length > MAX_PATHS ? rows(`+${paths.length - MAX_PATHS} more`, 2) : []),
    ]),
    ...rows(ALWAYS_LOADED),
  ];
}

function optionRows(selected: number, columns: number, described: boolean): DialogRow[] {
  return TRUST_OPTIONS.map(({ label, description }, index) => {
    const isSelected = index === selected;
    const marker = isSelected ? SELECTED_MARKER : UNSELECTED_MARKER;
    const text = described ? `${label} — ${description}` : label;
    return { kind: "option", text: truncate(`${marker}${text}`, columns), selected: isSelected };
  });
}

// `columns` and `height` are those of the Session view the dialog covers. A body with more rows than
// fit scrolls, so the person can read all of it on any terminal the dialog can be answered on.
export function trustDialogLayout(
  trust: TuiProjectTrust,
  state: TrustDialogState,
  {
    columns,
    height,
    terminalColumns,
    scrollKeys,
  }: {
    readonly columns: number;
    readonly height: number;
    readonly terminalColumns: number;
    readonly scrollKeys: string;
  },
): TrustDialogLayout {
  const box = boxGeometry(columns, height, BORDERED_HEIGHT);
  const rows = box.height - (box.bordered ? 2 * BORDER : 0);
  const geometry = { ...box, rows };
  if (rows < MIN_ROWS) {
    const text = truncate(TOO_SHORT, box.textColumns);
    const shown: DialogRow[] = rows > 0 ? [{ kind: "message", text }] : [];
    return { view: { rows: shown, top: 0 }, geometry, answerable: false };
  }
  const body = bodyRows(trust, box.textColumns);
  const options = optionRows(state.selected, box.textColumns, terminalColumns >= DESCRIBED_COLUMNS);
  const room = rows - options.length;
  if (body.length <= room) {
    const blank: DialogRow[] = body.length < room ? [{ kind: "message", text: "" }] : [];
    return {
      view: { rows: [...body, ...blank, ...options], top: 0 },
      geometry,
      answerable: true,
    };
  }
  const page = room - 1;
  const top = Math.max(0, Math.min(state.top, body.length - page));
  const place: DialogRow = {
    kind: "placeholder",
    text: truncate(
      `Rows ${top + 1}-${top + page} of ${body.length} · ${scrollKeys} scroll`,
      box.textColumns,
    ),
  };
  return {
    view: { rows: [...body.slice(top, top + page), place, ...options], top },
    geometry,
    answerable: true,
    page,
  };
}
