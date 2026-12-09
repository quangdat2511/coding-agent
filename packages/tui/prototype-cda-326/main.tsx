// PROTOTYPE (CDA-326): the interactive driver. It mounts the real Full-screen TUI of this branch
// behind a fake Session Controller that plays CDA-323's slash-command dispatch.
//
//   bun packages/tui/prototype-cda-326/main.tsx [--variant=A|B|C] [--feedback=1|2|3] [--scene=idle]
//
// Alt+V next variant, Alt+F next feedback style, Alt+S next scene, Alt+E toggles what Enter does
// on a command that takes arguments. Type "/" to start. Ctrl+C twice quits.
import { detectHintStyle, detectKeySet } from "../src/keys.ts";
import {
  enterMode,
  FEEDBACK_NAMES,
  FEEDBACKS,
  type Feedback,
  prototypeFeedback,
  prototypeVariant,
  setPrototypeFeedback,
  setPrototypeVariant,
  toggleEnterMode,
  VARIANT_NAMES,
  VARIANTS,
  type Variant,
} from "../src/prototype-cda-326.ts";
import { mountTui } from "../src/render.tsx";
import type { TuiActions, TuiHandlers, TuiModel } from "../src/types.ts";
import { FakeController } from "./controller.ts";
import { SCENES, type Scene, sceneModel } from "./scenes.ts";

const SHORTCUTS = [
  { command: "ext.proto.variant", key: "alt+v" },
  { command: "ext.proto.feedback", key: "alt+f" },
  { command: "ext.proto.scene", key: "alt+s" },
  { command: "ext.proto.enter", key: "alt+e" },
] as const;

const argument = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

let scene: Scene = (SCENES as readonly string[]).includes(argument("scene") ?? "")
  ? (argument("scene") as Scene)
  : "idle";
const v = argument("variant")?.toUpperCase();
if (VARIANTS.includes(v as Variant)) setPrototypeVariant(v as Variant);
const f = argument("feedback");
if (FEEDBACKS.includes(f as Feedback)) setPrototypeFeedback(f as Feedback);

function decorate(next: TuiModel): TuiModel {
  const variant = prototypeVariant();
  const feedback = prototypeFeedback();
  return {
    ...next,
    session: {
      ...next.session,
      name: `PROTO ${variant} ${VARIANT_NAMES[variant]} · ${feedback} ${FEEDBACK_NAMES[feedback]} · ${scene} · Enter:${enterMode()}`,
    },
    shortcuts: SHORTCUTS,
  };
}

const controller = new FakeController(
  sceneModel(scene),
  (model) => tui.update(decorate(model)),
  () => {
    setTimeout(() => void tui.unmount().then(() => process.exit(0)), 0);
  },
);

const reply = <T,>(value: T) => Promise.resolve(value);

const handlers: TuiHandlers = {
  onAction<K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]): TuiActions[K]["reply"] {
    const answer = (() => {
      switch (id) {
        case "session.submit": {
          const { text } = args as TuiActions["session.submit"]["args"];
          return reply(controller.submit(text));
        }
        case "run.cancel": {
          const { run: _, ...rest } = controller.model;
          controller.model = rest;
          tui.update(decorate(controller.model));
          return reply({ ok: true });
        }
        case "app.quit":
          setTimeout(() => void tui.unmount().then(() => process.exit(0)), 0);
          return { ok: true };
        case "session.list":
          return reply({ ok: true, root: controller.model.session.root, sessions: [] });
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
    model: decorate(controller.model),
    handlers,
    keySet: detectKeySet(process.platform, process.env),
    hints: detectHintStyle(process.platform),
    onExtensionShortcut: (command) => {
      switch (command) {
        case "ext.proto.variant":
          setPrototypeVariant(
            VARIANTS[(VARIANTS.indexOf(prototypeVariant()) + 1) % VARIANTS.length] ?? "A",
          );
          break;
        case "ext.proto.feedback":
          setPrototypeFeedback(
            FEEDBACKS[(FEEDBACKS.indexOf(prototypeFeedback()) + 1) % FEEDBACKS.length] ?? "1",
          );
          break;
        case "ext.proto.scene":
          scene = SCENES[(SCENES.indexOf(scene) + 1) % SCENES.length] ?? "idle";
          controller.model = sceneModel(scene);
          break;
        case "ext.proto.enter":
          toggleEnterMode();
          break;
      }
      tui.update(decorate(controller.model));
    },
  },
  { stdout: process.stdout, stdin: process.stdin },
  { kittyKeyboard: true },
);
