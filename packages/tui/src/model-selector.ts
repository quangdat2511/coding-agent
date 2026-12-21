import stringWidth from "string-width";
import { type Editor, type EditorLayout, editorView } from "./editor.ts";
import { formatTokens } from "./format.ts";
import { wrap } from "./rows.ts";
import { fit, oneLine, truncate } from "./text.ts";
import type { TuiModelList, TuiSelectableModel, TuiSession } from "./types.ts";

export interface ModelSelectorState {
  readonly opening: number;
  readonly query: Editor;
  readonly all: boolean;
  readonly selected: number;
  readonly listed?: TuiModelList;
  readonly error?: string;
}

export interface ModelSelectorRow {
  readonly text: string;
  readonly selected?: boolean;
  readonly dimmed?: boolean;
  readonly warning?: boolean;
}

export const modelRef = ({ provider, id }: TuiSession["model"]): string => `${provider}/${id}`;

export function sameModel(a: TuiSession["model"], b: TuiSession["model"]): boolean {
  return a.provider === b.provider && a.id === b.id;
}

export function modelRowsOf(state: ModelSelectorState): readonly TuiSelectableModel[] {
  const tokens = state.query.text.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  return (state.listed?.models ?? []).filter((model) => {
    if (!state.all && !model.available) return false;
    const searchable = `${modelRef(model)} ${model.name}`.toLowerCase();
    return tokens.every((token) => searchable.includes(token));
  });
}

export function sortModelList(list: TuiModelList): TuiModelList {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    ...list,
    models: list.models.toSorted((a, b) => order(a.provider, b.provider) || order(a.id, b.id)),
  };
}

const SEARCH = "Search ";
const MARK_COLUMNS = 4;
const DEFAULT_COLUMNS = 9;

export function modelSearchLayout(columns: number): EditorLayout {
  return { kind: "row", columns: Math.max(1, columns - SEARCH.length) };
}

const tokenCount = (count: number | null) =>
  count === null ? "—" : formatTokens(count).replace(".0", "");
const LEVELS = ["off", "low", "medium", "high", "max"];

function compactLevels(levels: TuiSelectableModel["thinkingLevels"]): string {
  if (!levels?.length) return "—";
  const first = levels[0];
  const last = levels.at(-1);
  if (
    first !== undefined &&
    last !== undefined &&
    levels.length > 1 &&
    LEVELS.indexOf(last) - LEVELS.indexOf(first) + 1 === levels.length
  ) {
    return `${first}–${last}`;
  }
  return levels.join(",");
}

function selectorColumns(columns: number) {
  const showThinking = columns >= 90;
  const showOutput = columns >= 76;
  const showContext = columns >= 45;
  const showName = columns >= 32;
  const modelWidth = showName
    ? Math.min(30, Math.floor(columns * 0.36))
    : Math.max(1, columns - MARK_COLUMNS);
  const thinkingWidth = 12;
  const outputWidth = 9;
  const contextWidth = 9;
  const nameWidth = Math.max(
    0,
    columns -
      MARK_COLUMNS -
      modelWidth -
      DEFAULT_COLUMNS -
      (showThinking ? thinkingWidth : 0) -
      (showOutput ? outputWidth : 0) -
      (showContext ? contextWidth : 0),
  );
  return (fields: {
    readonly mark: string;
    readonly model: string;
    readonly name: string;
    readonly context: string;
    readonly output: string;
    readonly thinking: string;
    readonly tag: string;
  }) =>
    (
      fields.mark +
      fit(fields.model, modelWidth) +
      (showName ? fit(fields.name, nameWidth) : "") +
      (showContext ? fit(fields.context, contextWidth) : "") +
      (showOutput ? fit(fields.output, outputWidth) : "") +
      (showThinking ? fit(fields.thinking, thinkingWidth) : "") +
      fields.tag
    ).trimEnd();
}

function detail(model: TuiSelectableModel): string {
  const cost =
    model.cost === null
      ? "cost unknown"
      : `$${model.cost.input} in / $${model.cost.output} out per Mtok`;
  const levels = model.thinkingLevels?.length
    ? ` · thinking ${model.thinkingLevels.join(", ")}`
    : "";
  return `${modelRef(model)} · ${cost}${levels}`;
}

export function modelSelectorLayout(
  state: ModelSelectorState,
  current: TuiSession["model"],
  columns: number,
  height: number,
  previousTop: number,
  keys: { readonly toggle?: string; readonly close?: string },
): {
  readonly rows: readonly ModelSelectorRow[];
  readonly top: number;
  readonly pageSize: number;
  readonly cursor?: { readonly x: number; readonly y: number };
} {
  const { listed, query, all } = state;
  const count = listed?.models.filter(({ available }) => available).length;
  const search = editorView(query, modelSearchLayout(columns));
  const header: ModelSelectorRow[] = [
    {
      text:
        count === undefined
          ? "Select a model"
          : all
            ? `Select a model · ${listed?.models.length} models · ${count} available`
            : `Select a model · ${count} available`,
    },
    {
      text:
        SEARCH +
        (query.text === "" ? "  type to filter provider/id or name" : (search.rows[0] ?? "")),
    },
  ];
  const cursor =
    height >= 2 && columns > SEARCH.length
      ? { x: SEARCH.length + search.cursor.column, y: 1 }
      : undefined;
  const result = (rows: readonly ModelSelectorRow[], top = 0, pageSize = 1) => ({
    rows: rows.slice(0, height),
    top,
    pageSize,
    cursor,
  });
  if (state.error !== undefined) {
    return result([
      ...header,
      { text: `Could not list models: ${state.error}`, warning: true },
      {
        text:
          keys.close === undefined
            ? "The current model is kept."
            : `${keys.close} closes, keeping the current model.`,
      },
    ]);
  }
  if (listed === undefined) return result([...header, { text: "Loading models…" }]);

  const models = modelRowsOf(state);
  const providers = new Map(listed.providers.map((provider) => [provider.provider, provider]));
  const missing = listed.providers.filter(({ state }) => state === "missing");
  const problems = listed.problems.map((text) => ({ text: `! ${text}`, warning: true }));
  if (!all && missing.length > 0) {
    const lead = `${missing.length} ${missing.length === 1 ? "provider needs" : "providers need"} a credential`;
    const hint = keys.toggle === undefined ? "" : ` · ${keys.toggle} shows them`;
    const names = truncate(
      ` (${missing.map(({ provider }) => provider).join(", ")})`,
      columns - stringWidth(lead + hint),
    );
    problems.push({ text: lead + names + hint, warning: false });
  }
  if (models.length === 0) {
    const searching = query.text.trim() !== "";
    const empty = searching
      ? [
          `No models match "${query.text}".`,
          ...(all || keys.toggle === undefined
            ? []
            : [`${keys.toggle} also searches models without a credential.`]),
        ]
      : all
        ? ["No models to list."]
        : [
            "No available models.",
            ...(keys.toggle === undefined
              ? []
              : [`${keys.toggle} lists every model with its credential status.`]),
          ];
    return result([
      ...header,
      ...problems.slice(0, Math.max(0, height - header.length - empty.length)),
      ...empty.map((text) => ({ text, dimmed: true })),
    ]);
  }

  // Reserve a provider heading, at least one model row, and the selected model's detail.
  header.push(...problems.slice(0, Math.max(0, height - header.length - 4)));
  const row = selectorColumns(columns);
  if (height - header.length >= 4) {
    header.push({
      text: row({
        mark: "    ",
        model: "MODEL",
        name: "NAME",
        context: "CONTEXT",
        output: "MAX OUT",
        thinking: "THINKING",
        tag: "",
      }),
      dimmed: true,
    });
  }
  const selected = models[state.selected] ?? models[0];
  const body: ModelSelectorRow[] = [];
  let providerId: string | undefined;
  let selectedRow = 0;
  const headings = new Map<string, ModelSelectorRow>();
  const groupAt: string[] = [];
  for (const model of models) {
    if (providerId !== model.provider) {
      providerId = model.provider;
      const provider = providers.get(providerId);
      const status = provider?.label ?? "";
      // Leave room for the status even if a long Custom Provider ID fills the row.
      const shownStatus = truncate(oneLine(status), Math.max(1, columns - 6));
      const shownProvider = truncate(providerId, columns - stringWidth(shownStatus) - 3);
      const gap = Math.max(1, columns - stringWidth(shownProvider + shownStatus) - 2);
      const heading = {
        text: `${shownProvider} ${"─".repeat(gap)} ${shownStatus}`,
        warning: provider?.state === "failing",
      };
      headings.set(providerId, heading);
      body.push(heading);
      groupAt.push(providerId);
    }
    const highlighted = model === selected;
    if (highlighted) selectedRow = body.length;
    const currentMark = sameModel(model, current) && (model.available || model.current) ? "✓" : " ";
    body.push({
      text: row({
        mark: `${highlighted ? "›" : " "} ${currentMark} `,
        model: oneLine(model.id),
        name: oneLine(model.name),
        context: tokenCount(model.contextWindow),
        output: tokenCount(model.maxOutputTokens),
        thinking: compactLevels(model.thinkingLevels),
        tag: model.isDefault ? "default" : "",
      }),
      selected: highlighted,
      dimmed: !model.available,
    });
    groupAt.push(providerId);
  }

  const detailRoom = Math.max(0, height - header.length - 2);
  const footer =
    selected === undefined
      ? []
      : wrap(oneLine(detail(selected)), columns)
          .slice(0, detailRoom)
          .map((text) => ({ text }));
  const room = Math.max(0, height - header.length - footer.length);
  let top = Math.min(previousTop, Math.max(0, body.length - room), selectedRow);
  if (selectedRow >= top + room) top = selectedRow - room + 1;
  if (body[top]?.selected !== undefined && room >= 2 && selectedRow >= top + room - 1) top += 1;
  const group = groupAt[top];
  const heading =
    room >= 2 && body[top]?.selected !== undefined && group !== undefined
      ? headings.get(group)
      : undefined;
  return result(
    [
      ...header,
      ...(heading === undefined ? [] : [heading]),
      ...body.slice(top, top + room - Number(heading !== undefined)),
      ...footer,
    ],
    top,
    Math.max(1, room - 1),
  );
}
