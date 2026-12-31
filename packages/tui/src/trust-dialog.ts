import {
  type DialogGeometry,
  type DialogRow,
  type DialogView,
  dialogGeometry,
  optionRow,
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
  readonly openedByCommand: boolean;
  readonly answered: boolean;
  readonly engaged: boolean;
  readonly selected: number;
  readonly bodyTop: number;
}

export const INITIAL_TRUST_DIALOG: TrustDialogState = {
  openedByCommand: false,
  answered: false,
  engaged: false,
  selected: TRUST_OPTIONS.length - 1,
  bodyTop: 0,
};

export interface TrustDialogLayout {
  readonly view: DialogView;
  readonly geometry: DialogGeometry;
  readonly answerable: boolean;
  readonly scrollPage?: number;
}

const TITLE = "Trust this folder?";
const ALWAYS_LOADED = "Standalone Skills, Prompt Templates and AGENTS.md load either way.";
const TOO_SHORT = "Enlarge the terminal to decide.";
const INDENT = "  ";
const MAX_PATHS = 3;
const MIN_COLUMNS_FOR_DESCRIPTIONS = 80;
const MIN_HEIGHT_FOR_BORDER = 10;
const SCROLL_POSITION_ROWS = 1;
const MIN_ANSWERABLE_ROWS = TRUST_OPTIONS.length + SCROLL_POSITION_ROWS + 1;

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
  const decision = decisionLine(trust.state);
  return [
    ...(decision === undefined ? [] : rows(decision)),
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

export function trustDialogLayout(
  trust: TuiProjectTrust,
  state: TrustDialogState,
  {
    viewColumns,
    viewHeight,
    terminalColumns,
    scrollKeys,
  }: {
    readonly viewColumns: number;
    readonly viewHeight: number;
    readonly terminalColumns: number;
    readonly scrollKeys: string;
  },
): TrustDialogLayout {
  const geometry = dialogGeometry(viewColumns, viewHeight, MIN_HEIGHT_FOR_BORDER);
  const { rows, textColumns } = geometry;
  if (rows < MIN_ANSWERABLE_ROWS) {
    const text = truncate(TOO_SHORT, textColumns);
    const shown: DialogRow[] = rows > 0 ? [{ kind: "message", text }] : [];
    return { view: { rows: shown, top: 0 }, geometry, answerable: false };
  }
  const body = bodyRows(trust, textColumns);
  const described = terminalColumns >= MIN_COLUMNS_FOR_DESCRIPTIONS;
  const options = TRUST_OPTIONS.map((option, index) =>
    optionRow(described ? option : { label: option.label }, index === state.selected, textColumns),
  );
  const room = rows - options.length;
  if (body.length <= room) {
    const blank: DialogRow[] = body.length < room ? [{ kind: "message", text: "" }] : [];
    return {
      view: { rows: [...body, ...blank, ...options], top: 0 },
      geometry,
      answerable: true,
    };
  }
  const scrollPage = room - SCROLL_POSITION_ROWS;
  const top = Math.max(0, Math.min(state.bodyTop, body.length - scrollPage));
  const position = `Rows ${top + 1}-${top + scrollPage} of ${body.length} · ${scrollKeys} scroll`;
  return {
    view: {
      rows: [
        ...body.slice(top, top + scrollPage),
        { kind: "position", text: truncate(position, textColumns) },
        ...options,
      ],
      top,
    },
    geometry,
    answerable: true,
    scrollPage,
  };
}
