// PROTOTYPE (CDA-297): the interactive driver. It mounts the real Full-screen TUI of this branch
// behind a fake Session Controller and plays Group 2's router for `/compact [focus]`.
//
//   bun packages/tui/prototype-cda-297/main.tsx [--variant=A|B|C] [--scene=<name>]
//
// Alt+V next variant, Alt+S next scene, Ctrl+O notes (B), Ctrl+K compact (C).
// Type `/compact` or `/compact keep the retry decisions` with no run, `::help` for the rest.
import { detectHintStyle, detectKeySet } from "../src/keys.ts";
import {
  notesExpanded,
  prototypeVariant,
  setNotesExpanded,
  setPrototypeVariant,
  VARIANT_NAMES,
  VARIANTS,
  type Variant,
} from "../src/prototype-cda-297.ts";
import { mountTui } from "../src/render.tsx";
import { COMPACTING, NOTHING_TO_COMPACT } from "../src/replies.ts";
import type { TuiActions, TuiHandlers, TuiModel } from "../src/types.ts";
import { CONTEXT_WINDOW, manualCompleted, SCENES, type Scene, sceneModel } from "./scenes.ts";

const MANUAL_MS = 5_000;
const AUTO_MS = 4_000;
const FOCUS_LIMIT = 2_000;

const SHORTCUTS = [
  { command: "ext.proto.variant", key: "alt+v" },
  { command: "ext.proto.scene", key: "alt+s" },
  { command: "ext.proto.notes", key: "ctrl+o" },
  { command: "ext.proto.compact", key: "ctrl+k" },
] as const;

const argument = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

let scene: Scene = (SCENES as readonly string[]).includes(argument("scene") ?? "")
  ? (argument("scene") as Scene)
  : "manual-done";
const startVariant = argument("variant")?.toUpperCase();
if (startVariant === "A" || startVariant === "B" || startVariant === "C") {
  setPrototypeVariant(startVariant);
}

let model: TuiModel = decorate(sceneModel(scene, Date.now()));
let timer: ReturnType<typeof setTimeout> | undefined;
let manualCount = 1;

// The Session name in the top border says which variant and scene are shown.
function decorate(next: TuiModel): TuiModel {
  const variant = prototypeVariant();
  return {
    ...next,
    session: {
      ...next.session,
      name: `PROTOTYPE ${variant} ${VARIANT_NAMES[variant]} · ${scene}`,
    },
    shortcuts: SHORTCUTS,
  };
}

function show(next: TuiModel) {
  model = decorate(next);
  tui.update(model);
}

function enterScene(next: Scene) {
  clearTimeout(timer);
  scene = next;
  show(sceneModel(scene, Date.now()));
  // The running Automatic Compaction completes on its own, as Agent Core would.
  if (scene === "auto-running") {
    timer = setTimeout(() => enterScene("auto-completed"), AUTO_MS);
  }
  if (scene === "manual-running" && model.compaction !== undefined) {
    finishManualLater(model.compaction.id, MANUAL_MS - 2_000);
  }
}

function notice(text: string) {
  show({
    ...model,
    sessionView: [
      ...model.sessionView,
      { kind: "notice", id: `notice-${Date.now()}`, text, tone: "meta" },
    ],
  });
}

const HELP = [
  "PROTOTYPE CDA-297.",
  "Alt+V next variant, Alt+S next scene, Ctrl+O notes (B), Ctrl+K compact (C).",
  "/compact [focus] runs a Manual Compaction with no run; Esc cancels it.",
  `::scene <name> with ${SCENES.join(", ")}.`,
  "::variant A|B|C, ::help. Esc Esc quits.",
].join(" ");

type Refusal = {
  readonly ok: false;
  readonly reason: { readonly code: string; readonly limit?: number };
};

// session.compact (CDA-296 §4), with the refusals in the order of its table.
function compact(focus: string | undefined): { ok: true } | Refusal {
  if (model.run !== undefined) return { ok: false, reason: { code: "run_active" } };
  if (model.compaction !== undefined) return { ok: false, reason: { code: "compacting" } };
  if (focus !== undefined && [...focus].length > FOCUS_LIMIT) {
    return { ok: false, reason: { code: "focus_too_long", limit: FOCUS_LIMIT } };
  }
  // Rule 3 of CDA-296 §3: right after a compaction there is nothing to compact.
  const last = model.sessionView.findLast((entry) => entry.kind !== "notice");
  if (last?.kind === "compaction" && last.status === "completed") {
    return { ok: false, reason: { code: "nothing_to_compact" } };
  }
  const id = `compaction-m${++manualCount}`;
  show({ ...model, compaction: { id, startedAt: Date.now() } });
  finishManualLater(id, MANUAL_MS);
  return { ok: true };
}

function finishManualLater(id: string, ms: number) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (model.compaction?.id !== id) return;
    // The controller appends the entry before it clears the field (CDA-296 §5).
    const { compaction: _, ...rest } = model;
    show({
      ...rest,
      sessionView: [...model.sessionView, manualCompleted(id)],
      session: {
        ...model.session,
        context: { tokens: 19_700, window: CONTEXT_WINDOW, estimated: true },
      },
    });
  }, ms);
}

function cancelCompaction(id: string) {
  if (model.compaction?.id !== id) return;
  clearTimeout(timer);
  const { compaction: _, ...rest } = model;
  show({
    ...rest,
    sessionView: [
      ...model.sessionView,
      { kind: "compaction", id, reason: "manual", status: "cancelled", costUsd: 0.006 },
    ],
  });
}

const reply = <T,>(value: T) => Promise.resolve(value);

const handlers: TuiHandlers = {
  onAction<K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]): TuiActions[K]["reply"] {
    const answer = (() => {
      switch (id) {
        case "session.submit": {
          const { text } = args as TuiActions["session.submit"]["args"];
          if (text.startsWith("::")) {
            const [command, value] = text.slice(2).split(/\s+/);
            if (command === "scene" && (SCENES as readonly string[]).includes(value ?? "")) {
              enterScene(value as Scene);
            } else if (
              command === "variant" &&
              VARIANTS.includes(value?.toUpperCase() as Variant)
            ) {
              setPrototypeVariant(value?.toUpperCase() as Variant);
              show(model);
            } else {
              notice(HELP);
            }
            return reply({ ok: true, handled: true });
          }
          if (text === "/compact" || text.startsWith("/compact ")) {
            const focus = text.slice("/compact".length).trim();
            const result = compact(focus === "" ? undefined : focus);
            return reply(result.ok ? { ok: true, handled: true } : result);
          }
          if (model.compaction !== undefined) {
            return reply({ ok: false, reason: { code: "compacting" } });
          }
          notice("PROTOTYPE: only /compact and :: commands do anything here.");
          return reply({ ok: true, handled: true });
        }
        case "run.cancel": {
          clearTimeout(timer);
          const sessionView = model.sessionView.map((entry) =>
            entry.kind === "compaction" && entry.status === "running"
              ? { ...entry, status: "cancelled" as const }
              : entry.kind === "assistant" && entry.status === "streaming"
                ? { ...entry, status: "cancelled" as const }
                : entry,
          );
          const { run: _, ...rest } = model;
          show({
            ...rest,
            sessionView: [
              ...sessionView,
              {
                kind: "outcome",
                id: `outcome-${Date.now()}`,
                status: "cancelled",
                workspaceChanged: true,
                partialChangesPossible: true,
              },
            ],
          });
          return reply({ ok: true });
        }
        case "app.quit":
          if (model.compaction !== undefined) return { ok: false, reason: { code: "compacting" } };
          setTimeout(() => {
            void tui.unmount().then(() => process.exit(0));
          }, 0);
          return { ok: true };
        case "session.new":
        case "session.resume":
          return reply(
            model.compaction !== undefined
              ? { ok: false, reason: { code: "compacting" } }
              : { ok: false, reason: { code: "failed", message: "PROTOTYPE: no other Sessions." } },
          );
        case "session.list":
          return reply({ ok: true, root: model.session.root, sessions: [] });
        case "queue.dequeue":
          return { ok: true, texts: [] };
        case "queue.sendNow":
        case "queue.edit":
        case "queue.editEnd":
        case "queue.delete":
          return { ok: true };
        default:
          return reply({ ok: true });
      }
    })();
    return answer as TuiActions[K]["reply"];
  },
};

const tui = mountTui(
  {
    model,
    handlers,
    keySet: detectKeySet(process.platform, process.env),
    hints: detectHintStyle(process.platform),
    onPrototypeCompactionCancel: cancelCompaction,
    onExtensionShortcut: (command) => {
      switch (command) {
        case "ext.proto.variant": {
          const next = VARIANTS[(VARIANTS.indexOf(prototypeVariant()) + 1) % VARIANTS.length];
          setPrototypeVariant(next ?? "A");
          show(model);
          return;
        }
        case "ext.proto.scene":
          enterScene(SCENES[(SCENES.indexOf(scene) + 1) % SCENES.length] ?? "manual-done");
          return;
        case "ext.proto.notes":
          if (prototypeVariant() === "B") {
            setNotesExpanded(!notesExpanded());
            show(model);
          }
          return;
        case "ext.proto.compact": {
          if (prototypeVariant() !== "C") return;
          const result = compact(undefined);
          // A shortcut has no reply, so a refusal reaches the bottom border as a failed shortcut.
          if (!result.ok) {
            throw new Error(
              result.reason.code === "nothing_to_compact"
                ? NOTHING_TO_COMPACT
                : result.reason.code === "compacting"
                  ? COMPACTING.compact
                  : result.reason.code,
            );
          }
          return;
        }
      }
    },
  },
  { stdout: process.stdout, stdin: process.stdin },
  { kittyKeyboard: true },
);

enterScene(scene);
