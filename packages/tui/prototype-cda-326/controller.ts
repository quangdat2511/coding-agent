// PROTOTYPE (CDA-326): a fake Session Controller that plays CDA-323's dispatch inside
// session.submit: Built-in > Extension > Prompt Template, unknown "/..." falls through as a task.
// It also routes each command's feedback to where the chosen Feedback style shows it.
import {
  type CommandEntry,
  prototypeFeedback,
  setPendingNotice,
  setToast,
  type ToastLine,
  VISIBLE,
} from "../src/prototype-cda-326.ts";
import type { TuiModel } from "../src/types.ts";

type Entry = TuiModel["sessionView"][number];
type Reply = { ok: true } | { ok: false; reason: { code: string; message: string } };

let counter = 0;
const id = (prefix: string) => `${prefix}-${++counter}`;

export function helpLines(): ToastLine[] {
  const width = Math.max(...VISIBLE.map((e) => `/${e.name} ${e.argumentHint ?? ""}`.length));
  return [
    { text: "Slash commands (Esc closes)", tone: "accent" },
    ...VISIBLE.map((e) => ({
      text:
        `/${e.name} ${e.argumentHint ?? ""}`.padEnd(width + 2) +
        e.description +
        (e.source === "built-in" ? "" : `  · ${e.source}`),
    })),
  ];
}

export class FakeController {
  constructor(
    public model: TuiModel,
    private readonly show: (model: TuiModel) => void,
    private readonly quit: () => void = () => {},
  ) {}

  private append(...entries: Entry[]) {
    this.model = { ...this.model, sessionView: [...this.model.sessionView, ...entries] };
  }

  // Where a command's result goes, by Feedback style. `refused` results also restore the Prompt,
  // which mountTui does on the refusal reply.
  private feedback(text: string, lines: string[], refused: boolean) {
    const tone = refused ? ("warning" as const) : undefined;
    switch (prototypeFeedback()) {
      case "1":
        if (lines.length > 1) {
          // /help: an ephemeral Session notice (CDA-323), several rows in the Session view.
          this.append(
            ...lines.map((line) => ({
              kind: "notice" as const,
              id: id("help"),
              text: line,
              tone: "meta" as const,
            })),
          );
        } else if (!refused) {
          setPendingNotice(lines[0] ?? "");
        }
        break;
      case "2":
        this.append(
          { kind: "notice", id: id("echo"), text: `› ${text}`, tone: "meta" },
          ...lines.map((line) => ({
            kind: "notice" as const,
            id: id("out"),
            text: line,
            ...(refused ? {} : { tone: "accent" as const }),
          })),
        );
        break;
      case "3":
        setToast(
          lines.length > 1
            ? helpLines()
            : [{ text: `${text}  →  ${lines[0] ?? ""}`, ...(tone === undefined ? {} : { tone }) }],
        );
        break;
    }
  }

  private ok(text: string, line: string): Reply {
    this.feedback(text, [line], false);
    this.show(this.model);
    return { ok: true };
  }

  private refuse(text: string, code: string, message: string): Reply {
    this.feedback(text, [message], true);
    this.show(this.model);
    return { ok: false, reason: { code, message } };
  }

  private task(text: string) {
    this.append(
      { kind: "user", id: id("task"), text },
      {
        kind: "assistant",
        id: id("a"),
        status: "completed",
        text: "PROTOTYPE: no model runs here; this row stands for the Agent Run.",
      },
    );
    this.show(this.model);
    return { ok: true } as const;
  }

  submit(text: string): Reply {
    if (!text.startsWith("/")) return this.task(text);
    const space = text.indexOf(" ");
    const name = space < 0 ? text.slice(1) : text.slice(1, space);
    const arg = space < 0 ? "" : text.slice(space + 1).trim();
    // Precedence: VISIBLE already hides shadowed templates, and lists built-ins first.
    const entry: CommandEntry | undefined = VISIBLE.find((e) => e.name === name);
    // Unknown "/..." falls through silently as a Coding Task (CDA-323).
    if (entry === undefined) return this.task(text);
    const running = this.model.run !== undefined;
    switch (entry.source) {
      case "built-in":
        return this.builtIn(text, name, arg, running);
      case "repo":
      case "user":
      case "cli":
        // A Prompt Template expands into the Coding Task (CDA-325): the row shows the expanded text.
        return this.task(
          `${entry.description}${arg === "" ? "" : `: ${arg}`}. [expanded from /${name}]`,
        );
      default:
        return this.extension(text, entry, arg);
    }
  }

  private builtIn(text: string, name: string, arg: string, running: boolean): Reply {
    switch (name) {
      case "help":
        this.feedback(
          text,
          helpLines().map((l) => l.text),
          false,
        );
        this.show(this.model);
        return { ok: true };
      case "compact":
        if (running) {
          return this.refuse(
            text,
            "run_active",
            "/compact waits until the Agent Run ends (Esc cancels the run)",
          );
        }
        return this.ok(text, `Compacting${arg === "" ? "" : ` with focus "${arg}"`}…`);
      case "new":
        if (running) return this.refuse(text, "run_active", "/new waits until the Agent Run ends");
        this.model = { ...this.model, sessionView: [] };
        return this.ok(text, "Started a new Session. The previous one is saved.");
      case "resume":
        return this.ok(text, "PROTOTYPE: the Session picker would open here (clientAction).");
      case "reload":
        return this.ok(text, "Reloaded 3 extensions and 5 prompt templates.");
      case "quit":
        if (running) return this.refuse(text, "run_active", "Quit waits until the Agent Run ends");
        this.quit();
        return { ok: true };
      default:
        return this.task(text);
    }
  }

  private extension(text: string, entry: CommandEntry, arg: string): Reply {
    if (entry.argumentHint?.startsWith("<") === true && arg === "") {
      const choices = entry.args === undefined ? "" : `: ${entry.args.join(", ")}`;
      return this.refuse(
        text,
        "invalid_args",
        `/${entry.name} needs ${entry.argumentHint}${choices}`,
      );
    }
    if (
      entry.args !== undefined &&
      arg !== "" &&
      entry.name === "deploy" &&
      !entry.args.includes(arg)
    ) {
      return this.refuse(text, "invalid_args", `/deploy: unknown env "${arg}"`);
    }
    const line =
      entry.name === "deploy"
        ? `deployer: deploying to ${arg}…`
        : entry.name === "review"
          ? `reviewer: reviewing ${arg === "" ? "the working tree" : arg} (3 files)`
          : "todos: 2 open — refund idempotency, docs";
    return this.ok(text, line);
  }
}
