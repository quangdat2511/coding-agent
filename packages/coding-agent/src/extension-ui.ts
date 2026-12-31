import type {
  ExtensionDialogOptions,
  ExtensionNotifyLevel,
  ExtensionSelectOption,
  ExtensionStyledLine,
  ExtensionTone,
  ExtensionUIContext,
} from "./extensions/public.ts";

// The Extension UI store (ADR 0011 §5.2, §5.5): it holds what Extensions put on screen as plain
// JSON (no function crosses the Session Controller's boundary, ADR 0009 §7.1) and settles the
// Extension Dialogs. The Session Controller publishes its state, and `dialog.resolve` answers
// through it. `src/extensions/` never imports this file: the composition root hands it to the
// Extension runtime as a per-extension `ExtensionUIContext`.

export type PendingExtensionDialog =
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "select";
      readonly title: string;
      readonly options: readonly ExtensionSelectOption[];
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "confirm";
      readonly title: string;
      readonly message?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "input";
      readonly title: string;
      readonly placeholder?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "editor";
      readonly title: string;
      readonly prefill?: string;
      readonly deadlineMs?: number;
    };

export interface ExtensionStatusEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly spans: ExtensionStyledLine;
}

export interface ExtensionWidgetEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly lines: readonly ExtensionStyledLine[];
}

// A shortcut an Extension registered: its command `ext.<extension>.<name>` and default key.
export interface ExtensionShortcutEntry {
  readonly command: string;
  readonly key: string;
}

export interface ExtensionUiState {
  // Arrival order, the one an Approval and the Dialogs share (ADR 0011 §5.2).
  readonly pendingDialogs: readonly PendingExtensionDialog[];
  // Extension load order, then key.
  readonly statuses: readonly ExtensionStatusEntry[];
  readonly workingMessage?: string;
  readonly widgets: readonly ExtensionWidgetEntry[];
  readonly shortcuts: readonly ExtensionShortcutEntry[];
}

// What a client sends for a dialog, where `null` stands for no answer (Esc), because `undefined`
// cannot cross JSON.
export type DialogAnswer = string | boolean | null;

export type ResolveDialogResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "settled" }
  | { readonly ok: false; readonly code: "failed"; readonly message: string };

export interface ExtensionUiStore {
  // The UI of one Extension. Its dialogs queue by arrival, with the Approvals the controller reports.
  contextFor(extensionId: string): ExtensionUIContext;
  state(): ExtensionUiState;
  // Called after every change of the state. Returns the function that stops the calls.
  subscribe(listener: () => void): () => void;
  // Answers one dialog; refused with `settled` when it has closed already, and with `failed` when
  // the value does not suit the dialog's kind, which leaves the dialog open.
  resolveDialog(dialogId: string, value: DialogAnswer): ResolveDialogResult;
  // An Approval the person is asked for joins the shared queue, and leaves it once decided.
  approvalRequested(approvalId: string): void;
  approvalSettled(approvalId: string): void;
  clearApprovals(): void;
  // Closes every open dialog with its no-answer value (Agent Run cancellation, Session switch).
  closeDialogs(): void;
  // Drops the working message when its Agent Run ends.
  clearWorkingMessage(): void;
  // Closes every dialog and drops statuses, widgets, and the working message (Extension Reload,
  // session_shutdown).
  clear(): void;
  setShortcuts(shortcuts: readonly ExtensionShortcutEntry[]): void;
}

export interface ExtensionUiStoreOptions {
  // The Extension ids in load order, which orders statuses and widgets. An id it does not list
  // goes after those it does, in the order it first set one.
  readonly loadOrder?: () => readonly string[];
  // `ctx.ui.notify`: the Session notice is the caller's to word and redact.
  readonly onNotify: (extensionId: string, text: string, level: ExtensionNotifyLevel) => void;
  // Something an Extension did that the store could not honor, such as a malformed status.
  readonly onDiagnostic?: (extensionId: string, message: string) => void;
  readonly newDialogId?: () => string;
  // The clock the dialog deadline is measured on, in epoch ms. Defaults to the system clock.
  readonly now?: () => number;
  // Whether the Client can answer Extension Dialogs, as `ctx.hasUI` says (ADR 0025 §4.2). When it
  // is false, each dialog gets its no-answer value at once and is never queued. Defaults to true.
  readonly hasUI?: boolean;
}

const TONES: ReadonlySet<string> = new Set([
  "added",
  "removed",
  "meta",
  "accent",
  "warning",
  "error",
]);

const NOTIFY_LEVELS: ReadonlySet<string> = new Set(["info", "warning", "error"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A copy of a styled line, or undefined when it is not one: an array of `{ text, tone? }`.
export function styledLineOf(line: unknown): ExtensionStyledLine | undefined {
  if (!Array.isArray(line)) return undefined;
  const spans: { text: string; tone?: ExtensionTone }[] = [];
  for (const span of line as unknown[]) {
    if (!isRecord(span) || typeof span.text !== "string") return undefined;
    const { tone } = span;
    if (tone === undefined) {
      spans.push({ text: span.text });
    } else if (typeof tone === "string" && TONES.has(tone)) {
      spans.push({ text: span.text, tone: tone as ExtensionTone });
    } else {
      return undefined;
    }
  }
  return spans;
}

function styledLinesOf(lines: unknown): ExtensionStyledLine[] | undefined {
  if (!Array.isArray(lines)) return undefined;
  const copied: ExtensionStyledLine[] = [];
  for (const line of lines as unknown[]) {
    const copy = styledLineOf(line);
    if (copy === undefined) return undefined;
    copied.push(copy);
  }
  return copied;
}

function selectOptionsOf(options: unknown): ExtensionSelectOption[] | undefined {
  if (!Array.isArray(options)) return undefined;
  const normalized: ExtensionSelectOption[] = [];
  for (const option of options as unknown[]) {
    if (typeof option === "string") {
      normalized.push({ label: option, value: option });
    } else if (
      isRecord(option) &&
      typeof option.label === "string" &&
      typeof option.value === "string" &&
      (option.description === undefined || typeof option.description === "string")
    ) {
      normalized.push({
        label: option.label,
        value: option.value,
        ...(option.description === undefined ? {} : { description: option.description }),
      });
    } else {
      return undefined;
    }
  }
  return normalized;
}

type DialogSpec =
  | { readonly kind: "select"; readonly title: string; readonly options: ExtensionSelectOption[] }
  | { readonly kind: "confirm"; readonly title: string; readonly message?: string }
  | { readonly kind: "input"; readonly title: string; readonly placeholder?: string }
  | { readonly kind: "editor"; readonly title: string; readonly prefill?: string };

interface QueuedDialog {
  readonly dialogId: string;
  readonly extensionId: string;
  readonly spec: DialogSpec;
  readonly timeoutMs: number | undefined;
  // What the Extension is given: the answer, or its no-answer value when closed.
  readonly settle: (answer: string | boolean | undefined) => void;
  readonly noAnswer: string | boolean | undefined;
  readonly dispose: () => void;
  // Set once the dialog is at the head of the queue and a timeout, if any, has begun.
  activated: boolean;
  deadlineMs?: number;
  timer?: ReturnType<typeof setTimeout>;
}

type QueueItem =
  | { readonly type: "approval"; readonly approvalId: string }
  | { readonly type: "dialog"; readonly dialog: QueuedDialog };

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function createExtensionUiStore(options: ExtensionUiStoreOptions): ExtensionUiStore {
  const now = options.now ?? (() => Date.now());
  let dialogs = 0;
  const newDialogId = options.newDialogId ?? (() => `dialog-${++dialogs}`);
  const listeners = new Set<() => void>();
  // Approvals and Extension Dialogs wait in one first-in, first-out queue by arrival.
  const queue: QueueItem[] = [];
  const statuses = new Map<string, ExtensionStatusEntry>();
  const widgets = new Map<string, ExtensionWidgetEntry>();
  let workingMessage: string | undefined;
  let shortcuts: readonly ExtensionShortcutEntry[] = [];
  const contexts = new Map<string, ExtensionUIContext>();

  const changed = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {}
    }
  };

  const diagnose = (extensionId: string, message: string): void => {
    try {
      options.onDiagnostic?.(extensionId, message);
    } catch {}
  };

  // The dialog at the head of the queue starts its timeout, if it has one, now: a timeout counts
  // from the moment the person can see the dialog, not from the request (ADR 0011 §5.2).
  function activate(): void {
    const head = queue[0];
    if (head?.type !== "dialog" || head.dialog.activated) return;
    const { dialog } = head;
    dialog.activated = true;
    if (dialog.timeoutMs === undefined) return;
    const { timeoutMs } = dialog;
    dialog.deadlineMs = now() + timeoutMs;
    dialog.timer = setTimeout(() => close(dialog, dialog.noAnswer), timeoutMs);
  }

  // Takes the dialog out of the queue and gives the Extension its answer. Does nothing when it has
  // closed already, so a timeout, an abort and an answer that race settle it once.
  function close(dialog: QueuedDialog, answer: string | boolean | undefined): boolean {
    const index = queue.findIndex((item) => item.type === "dialog" && item.dialog === dialog);
    if (index === -1) return false;
    queue.splice(index, 1);
    if (dialog.timer !== undefined) clearTimeout(dialog.timer);
    dialog.dispose();
    dialog.settle(answer);
    activate();
    changed();
    return true;
  }

  function request(
    extensionId: string,
    spec: DialogSpec,
    dialogOptions: ExtensionDialogOptions | undefined,
    noAnswer: string | boolean | undefined,
  ): Promise<string | boolean | undefined> {
    const signal = isRecord(dialogOptions) ? dialogOptions.signal : undefined;
    const timeout = isRecord(dialogOptions) ? dialogOptions.timeout : undefined;
    // Nobody can answer, so the answer is no, at once (ADR 0025 §4).
    if (options.hasUI === false) return Promise.resolve(noAnswer);
    if (signal instanceof AbortSignal && signal.aborted) {
      // Never shown, and never queued.
      return Promise.resolve(noAnswer);
    }
    return new Promise((resolve) => {
      let abort: (() => void) | undefined;
      const dialog: QueuedDialog = {
        dialogId: newDialogId(),
        extensionId,
        spec,
        timeoutMs:
          typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0
            ? timeout
            : undefined,
        settle: resolve,
        noAnswer,
        dispose: () => {
          if (abort !== undefined && signal instanceof AbortSignal) {
            signal.removeEventListener("abort", abort);
          }
        },
        activated: false,
      };
      if (signal instanceof AbortSignal) {
        abort = () => {
          close(dialog, noAnswer);
        };
        signal.addEventListener("abort", abort, { once: true });
      }
      queue.push({ type: "dialog", dialog });
      activate();
      changed();
    });
  }

  function invalid<T>(extensionId: string, method: string, noAnswer: T): Promise<T> {
    diagnose(extensionId, `ctx.ui.${method} was called with invalid arguments`);
    return Promise.resolve(noAnswer);
  }

  const optionalString = (value: unknown): boolean =>
    value === undefined || typeof value === "string";

  function setWorkingMessage(text: string | undefined): void {
    if (text === workingMessage) return;
    workingMessage = text;
    changed();
  }

  function create(extensionId: string): ExtensionUIContext {
    return Object.freeze<ExtensionUIContext>({
      select(title, selectOptions, dialogOptions) {
        const normalized = selectOptionsOf(selectOptions);
        if (typeof title !== "string" || normalized === undefined) {
          return invalid<string | undefined>(extensionId, "select", undefined);
        }
        return request(
          extensionId,
          { kind: "select", title, options: normalized },
          dialogOptions,
          undefined,
        ) as Promise<string | undefined>;
      },
      confirm(title, message, dialogOptions) {
        if (typeof title !== "string" || !optionalString(message)) {
          return invalid(extensionId, "confirm", false);
        }
        return request(
          extensionId,
          { kind: "confirm", title, ...(message === undefined ? {} : { message }) },
          dialogOptions,
          false,
        ).then((answer) => answer === true);
      },
      input(title, placeholder, dialogOptions) {
        if (typeof title !== "string" || !optionalString(placeholder)) {
          return invalid<string | undefined>(extensionId, "input", undefined);
        }
        return request(
          extensionId,
          { kind: "input", title, ...(placeholder === undefined ? {} : { placeholder }) },
          dialogOptions,
          undefined,
        ) as Promise<string | undefined>;
      },
      editor(title, prefill, dialogOptions) {
        if (typeof title !== "string" || !optionalString(prefill)) {
          return invalid<string | undefined>(extensionId, "editor", undefined);
        }
        return request(
          extensionId,
          { kind: "editor", title, ...(prefill === undefined ? {} : { prefill }) },
          dialogOptions,
          undefined,
        ) as Promise<string | undefined>;
      },
      notify(text, level) {
        if (typeof text !== "string") {
          diagnose(extensionId, "ctx.ui.notify was called with invalid arguments");
          return;
        }
        const shown: ExtensionNotifyLevel =
          typeof level === "string" && NOTIFY_LEVELS.has(level) ? level : "info";
        options.onNotify(extensionId, text, shown);
      },
      setWorkingMessage(text) {
        if (!optionalString(text)) {
          diagnose(extensionId, "ctx.ui.setWorkingMessage was called with invalid arguments");
          return;
        }
        setWorkingMessage(text);
      },
      setStatus(key, spans) {
        updateKeyedEntry({
          extensionId,
          key,
          value: spans,
          target: statuses,
          method: "setStatus",
          malformedLabel: "spans",
          parse: styledLineOf,
          build: (line) => ({ extensionId, key, spans: line }),
        });
      },
      setWidget(key, lines) {
        updateKeyedEntry({
          extensionId,
          key,
          value: lines,
          target: widgets,
          method: "setWidget",
          malformedLabel: "lines",
          parse: styledLinesOf,
          build: (copied) => ({ extensionId, key, lines: copied }),
        });
      },
    });
  }

  function updateKeyedEntry<TValue extends readonly unknown[], TEntry>(params: {
    readonly extensionId: string;
    readonly key: unknown;
    readonly value: unknown;
    readonly target: Map<string, TEntry>;
    readonly method: "setStatus" | "setWidget";
    readonly malformedLabel: string;
    readonly parse: (value: unknown) => TValue | undefined;
    readonly build: (parsed: TValue) => TEntry;
  }): void {
    const { extensionId, key, value, target, method, malformedLabel, parse, build } = params;
    if (typeof key !== "string" || key === "") {
      diagnose(extensionId, `ctx.ui.${method} needs a non-empty key`);
      return;
    }
    const id = `${extensionId}\u0000${key}`;
    if (value === undefined) {
      if (target.delete(id)) changed();
      return;
    }
    const parsed = parse(value);
    if (parsed === undefined) {
      diagnose(extensionId, `ctx.ui.${method}("${key}") was given malformed ${malformedLabel}`);
      return;
    }
    // Nothing to show is the same as no status/widget.
    if (parsed.length === 0) {
      if (target.delete(id)) changed();
      return;
    }
    target.set(id, build(parsed));
    changed();
  }

  function ordered<T extends { readonly extensionId: string; readonly key: string }>(
    entries: Iterable<T>,
  ): T[] {
    const order = options.loadOrder?.() ?? [];
    const seen: string[] = [];
    const list = [...entries];
    for (const entry of list) {
      if (!seen.includes(entry.extensionId)) seen.push(entry.extensionId);
    }
    const rank = (extensionId: string): number => {
      const loaded = order.indexOf(extensionId);
      return loaded === -1 ? order.length + seen.indexOf(extensionId) : loaded;
    };
    return list.sort((a, b) => rank(a.extensionId) - rank(b.extensionId) || byKey(a.key, b.key));
  }

  function pendingOf(dialog: QueuedDialog): PendingExtensionDialog {
    const base = {
      dialogId: dialog.dialogId,
      extensionId: dialog.extensionId,
      ...(dialog.deadlineMs === undefined ? {} : { deadlineMs: dialog.deadlineMs }),
    };
    const { spec } = dialog;
    switch (spec.kind) {
      case "select":
        return {
          ...base,
          kind: "select",
          title: spec.title,
          options: spec.options.map((option) => ({ ...option })),
        };
      case "confirm":
        return {
          ...base,
          kind: "confirm",
          title: spec.title,
          ...(spec.message === undefined ? {} : { message: spec.message }),
        };
      case "input":
        return {
          ...base,
          kind: "input",
          title: spec.title,
          ...(spec.placeholder === undefined ? {} : { placeholder: spec.placeholder }),
        };
      case "editor":
        return {
          ...base,
          kind: "editor",
          title: spec.title,
          ...(spec.prefill === undefined ? {} : { prefill: spec.prefill }),
        };
      default: {
        const unhandled: never = spec;
        throw new Error(`Unhandled dialog: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  // Removes every queued dialog in one pass without transiently activating or emitting intermediate
  // states for dialogs that are about to close too.
  function removeAllDialogs(): boolean {
    const open: QueuedDialog[] = [];
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const item = queue[index];
      if (item?.type === "dialog") {
        queue.splice(index, 1);
        open.push(item.dialog);
      }
    }
    if (open.length === 0) return false;
    open.reverse();
    for (const dialog of open) {
      if (dialog.timer !== undefined) clearTimeout(dialog.timer);
      dialog.dispose();
      dialog.settle(dialog.noAnswer);
    }
    return true;
  }

  function closeAll(): void {
    if (!removeAllDialogs()) return;
    activate();
    changed();
  }

  // After one or more Approvals leave the queue, a dialog that was waiting behind them is shown
  // now, with its deadline computed from this moment.
  function activateAfterApprovalRemoval(): void {
    const head = queue[0];
    activate();
    if (head?.type === "dialog") changed();
  }

  return {
    contextFor(extensionId) {
      let context = contexts.get(extensionId);
      if (context === undefined) {
        context = create(extensionId);
        contexts.set(extensionId, context);
      }
      return context;
    },
    state() {
      return {
        pendingDialogs: queue.flatMap((item) =>
          item.type === "dialog" ? [pendingOf(item.dialog)] : [],
        ),
        statuses: ordered(statuses.values()),
        ...(workingMessage === undefined ? {} : { workingMessage }),
        widgets: ordered(widgets.values()),
        shortcuts: [...shortcuts],
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resolveDialog(dialogId, value) {
      const found = queue.find(
        (item) => item.type === "dialog" && item.dialog.dialogId === dialogId,
      );
      if (found?.type !== "dialog") return { ok: false, code: "settled" };
      const { dialog } = found;
      if (value === null) {
        close(dialog, dialog.noAnswer);
        return { ok: true };
      }
      const wanted = dialog.spec.kind === "confirm" ? "boolean" : "string";
      if (typeof value !== wanted) {
        return {
          ok: false,
          code: "failed",
          message: `A ${dialog.spec.kind} dialog takes a ${wanted} or null, not a ${typeof value}`,
        };
      }
      close(dialog, value);
      return { ok: true };
    },
    approvalRequested(approvalId) {
      if (queue.some((item) => item.type === "approval" && item.approvalId === approvalId)) return;
      queue.push({ type: "approval", approvalId });
      activate();
    },
    approvalSettled(approvalId) {
      const index = queue.findIndex(
        (item) => item.type === "approval" && item.approvalId === approvalId,
      );
      if (index === -1) return;
      queue.splice(index, 1);
      activateAfterApprovalRemoval();
    },
    clearApprovals() {
      let any = false;
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index]?.type === "approval") {
          queue.splice(index, 1);
          any = true;
        }
      }
      if (!any) return;
      activateAfterApprovalRemoval();
    },
    closeDialogs: closeAll,
    clearWorkingMessage: () => setWorkingMessage(undefined),
    clear() {
      const closedDialogs = removeAllDialogs();
      const hadEntries = statuses.size > 0 || widgets.size > 0 || workingMessage !== undefined;
      workingMessage = undefined;
      statuses.clear();
      widgets.clear();
      if (closedDialogs) activate();
      if (closedDialogs || hadEntries) changed();
    },
    setShortcuts(next) {
      shortcuts = next.map(({ command, key }) => ({ command, key }));
      changed();
    },
  };
}
