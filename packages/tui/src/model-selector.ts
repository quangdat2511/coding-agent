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
  readonly dimSuffix?: string;
  readonly selected?: boolean;
  readonly dimmed?: boolean;
  readonly warning?: boolean;
}

type ModelRef = NonNullable<TuiSession["model"]>;

export const modelRef = ({ provider, id }: ModelRef): string => `${provider}/${id}`;

export function sameModel(a: ModelRef, b: ModelRef): boolean {
  return a.provider === b.provider && a.id === b.id;
}

// A redacted provider/id can match another redacted placeholder; require availability or the
// controller's own current marker before treating a row as the Session's current model.
export function isCurrentModel(model: TuiSelectableModel, current: TuiSession["model"]): boolean {
  return current !== undefined && sameModel(model, current) && (model.available || model.current);
}

// A row that the person can select. A Scoped Model has two: one in the Scoped Models group and one
// under its Model Provider.
export interface ModelRow {
  readonly model: TuiSelectableModel;
  readonly inScope: boolean;
}

// The Scoped Models group comes first, in Settings File order, and is hidden during a search. It
// keeps a model that cannot be used now, so its reason shows without the all-models view.
export function modelRowsOf(state: ModelSelectorState): readonly ModelRow[] {
  const models = state.listed?.models ?? [];
  const tokens = state.query.text.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const scoped =
    tokens.length > 0
      ? []
      : models
          .filter(({ scoped }) => scoped !== null)
          .toSorted((a, b) => (a.scoped ?? 0) - (b.scoped ?? 0));
  const listed = models.filter((model) => {
    if (!state.all && !model.available) return false;
    const searchable = `${modelRef(model)} ${model.name}`.toLowerCase();
    return tokens.every((token) => searchable.includes(token));
  });
  return [
    ...scoped.map((model) => ({ model, inScope: true })),
    ...listed.map((model) => ({ model, inScope: false })),
  ];
}

// The row of `model` in the same group, else in the other one, else the first row.
export function modelRowIndex(
  rows: readonly ModelRow[],
  model: TuiSelectableModel | undefined,
  inScope: boolean,
): number {
  const same = rows.findIndex((row) => row.model === model && row.inScope === inScope);
  return Math.max(0, same >= 0 ? same : rows.findIndex((row) => row.model === model));
}

export function sortModelList(list: TuiModelList): TuiModelList {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    ...list,
    providers: list.providers.toSorted((a, b) => order(a.provider, b.provider)),
    models: list.models.toSorted((a, b) => order(a.provider, b.provider) || order(a.id, b.id)),
  };
}

const SEARCH = "Search ";
const MARK_COLUMNS = 4;
const COL_GAP = "  ";
const TAG_RESERVE = 7;
const SCOPED_GROUP = "Scoped models";

export function modelSearchLayout(columns: number): EditorLayout {
  return { kind: "row", columns: Math.max(1, columns - SEARCH.length) };
}

const tokenCount = (count: number | null) =>
  count === null ? "—" : formatTokens(count).replace(".0", "");
const LEVELS = ["off", "low", "medium", "high", "max"];

function compactLevels(levels: TuiSelectableModel["thinkingLevels"]): string {
  if (!levels?.length) return "—";
  if (levels.length > 1) {
    const start = LEVELS.indexOf(levels[0] ?? "");
    const contiguous =
      start >= 0 && levels.every((level, offset) => LEVELS.indexOf(level) === start + offset);
    if (contiguous) return `${levels[0]}–${levels.at(-1)}`;
  }
  return levels.join(",");
}

function selectorColumns(columns: number, widestTag: number) {
  const showThinking = columns >= 90;
  const showOutput = columns >= 76;
  const showContext = columns >= 45;
  const showName = columns >= 32;
  const gapWidth = COL_GAP.length;
  const thinkingWidth = 12;
  const outputWidth = 7;
  const contextWidth = 7;
  const tagWidth = Math.max(TAG_RESERVE, Math.min(widestTag, Math.floor(columns / 4)));
  const tagSpace = columns >= 20 ? gapWidth + tagWidth : 0;
  const modelWidth = showName
    ? Math.min(28, Math.floor(columns * 0.32))
    : Math.max(1, columns - MARK_COLUMNS - tagSpace);
  const nameWidth = Math.max(
    0,
    columns -
      MARK_COLUMNS -
      modelWidth -
      tagSpace -
      (showName ? gapWidth : 0) -
      (showContext ? gapWidth + contextWidth : 0) -
      (showOutput ? gapWidth + outputWidth : 0) -
      (showThinking ? gapWidth + thinkingWidth : 0),
  );
  return (fields: {
    readonly mark: string;
    readonly model: string;
    readonly name: string;
    readonly context: string;
    readonly output: string;
    readonly thinking: string;
    readonly tag: string;
  }) => {
    const cells = [fit(fields.model, modelWidth)];
    if (showName) cells.push(fit(fields.name, nameWidth));
    if (showContext) cells.push(fit(fields.context, contextWidth));
    if (showOutput) cells.push(fit(fields.output, outputWidth));
    if (showThinking) cells.push(fit(fields.thinking, thinkingWidth));
    if (fields.tag !== "") cells.push(fields.tag);
    return (fields.mark + cells.join(COL_GAP)).trimEnd();
  };
}

function detail(model: TuiSelectableModel): string {
  const ref = modelRef(model);
  const { refusal } = model;
  // Why the model cannot be used comes first; most reasons name the model themselves.
  const lead = refusal === null ? ref : refusal.includes(ref) ? refusal : `${ref} · ${refusal}`;
  if (model.kind === "virtual") return `${lead} · virtual`;
  const cost =
    model.cost === null
      ? "cost unknown"
      : `$${model.cost.input} in / $${model.cost.output} out per Mtok`;
  const levels = model.thinkingLevels?.length
    ? ` · thinking ${model.thinkingLevels.join(", ")}`
    : "";
  return `${lead} · ${cost}${levels}`;
}

function tagOf({ model, inScope }: ModelRow): string {
  // A provider's section heading says that its credential is missing; the group has no such heading.
  const unusable = model.blocked ? "blocked" : inScope && !model.available ? "no credential" : "";
  const star = !inScope && model.scoped !== null ? `★${model.scoped}` : "";
  // A narrow terminal cuts the end of the tag, so `default` goes last.
  return [star, unusable, model.isDefault ? "default" : ""].filter(Boolean).join(" · ");
}

export function modelSelectorLayout(
  state: ModelSelectorState,
  current: TuiSession["model"],
  columns: number,
  height: number,
  previousTop: number,
  keys: { readonly toggle?: string; readonly close?: string; readonly cycle?: string },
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
    query.text === ""
      ? { text: SEARCH, dimSuffix: "type to filter provider/id or name" }
      : { text: SEARCH + (search.rows[0] ?? "") },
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
            : `${keys.close} closes; the current model is kept.`,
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
  const noneAvailable = [
    "No available models.",
    ...(keys.toggle === undefined
      ? []
      : [`${keys.toggle} lists every model with its credential status.`]),
  ];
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
        : noneAvailable;
    return result([
      ...header,
      ...problems.slice(0, Math.max(0, height - header.length - empty.length)),
      ...empty.map((text) => ({ text, dimmed: true })),
    ]);
  }

  const selected = models[state.selected] ?? models[0];
  const details = selected === undefined ? [] : wrap(oneLine(detail(selected.model)), columns);
  // Reserve a provider heading, at least one model row, and the selected model's detail: all of it
  // when it says why the model cannot be used.
  const detailRows = selected?.model.refusal == null ? 1 : details.length;
  // The Scoped Models group can hold only models that cannot be used now, which leaves the rest of
  // the list empty. The group must not hide that, so it is said under the group.
  const empty = models.every(({ inScope }) => inScope) ? noneAvailable : [];
  const reserved = 3 + detailRows + empty.length;
  header.push(...problems.slice(0, Math.max(0, height - header.length - reserved)));
  const tags = new Map(models.map((item) => [item, tagOf(item)]));
  const row = selectorColumns(
    columns,
    Math.max(...[...tags.values()].map((tag) => stringWidth(tag))),
  );
  if (height - header.length >= reserved) {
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
  const body: ModelSelectorRow[] = [];
  let group: string | undefined;
  let selectedRow = 0;
  const headings = new Map<string, ModelSelectorRow>();
  const groupAt: string[] = [];
  for (const item of models) {
    const { model, inScope } = item;
    // No Model Provider id holds a space, so the group's key never meets one.
    const key = inScope ? SCOPED_GROUP : model.provider;
    if (group !== key) {
      group = key;
      const provider = inScope ? undefined : providers.get(key);
      const status = inScope
        ? `${listed.scopeFile}${keys.cycle === undefined ? "" : ` · ${keys.cycle} cycles`}`
        : model.kind === "virtual"
          ? "virtual"
          : (provider?.label ?? "");
      // Leave room for the status even if a long Custom Provider ID fills the row.
      const shownStatus = truncate(oneLine(status), Math.max(1, columns - 6));
      const shownProvider = truncate(key, columns - stringWidth(shownStatus) - 3);
      const gap = Math.max(1, columns - stringWidth(shownProvider + shownStatus) - 2);
      const heading = {
        text: `${shownProvider} ${"─".repeat(gap)} ${shownStatus}`,
        warning: provider?.state === "failing",
      };
      headings.set(key, heading);
      body.push(heading);
      groupAt.push(key);
    }
    const highlighted = item === selected;
    if (highlighted) selectedRow = body.length;
    const currentMark = isCurrentModel(model, current) ? "✓" : " ";
    body.push({
      text: row({
        mark: `${highlighted ? "›" : " "} ${currentMark} `,
        model: oneLine(inScope ? modelRef(model) : model.id),
        name: oneLine(model.name),
        context: tokenCount(model.contextWindow),
        output: tokenCount(model.maxOutputTokens),
        thinking: compactLevels(model.thinkingLevels),
        tag: tags.get(item) ?? "",
      }),
      selected: highlighted,
      dimmed: !model.available,
    });
    groupAt.push(key);
  }

  // A model row under its heading stays in view, then that nothing is available, then the detail.
  const underGroup = Math.max(0, height - header.length - 2);
  const detailRoom = Math.max(0, underGroup - Math.min(1, empty.length));
  const shownDetails = details.slice(0, detailRoom);
  const footer: ModelSelectorRow[] = [
    ...empty.slice(0, underGroup - shownDetails.length).map((text) => ({ text, dimmed: true })),
    ...shownDetails.map((text) => ({ text })),
  ];
  const room = Math.max(0, height - header.length - footer.length);
  let top = Math.min(previousTop, Math.max(0, body.length - room), selectedRow);
  if (selectedRow >= top + room) top = selectedRow - room + 1;
  if (body[top]?.selected !== undefined && room >= 2 && selectedRow >= top + room - 1) top += 1;
  const topGroup = groupAt[top];
  const heading =
    room >= 2 && body[top]?.selected !== undefined && topGroup !== undefined
      ? headings.get(topGroup)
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
