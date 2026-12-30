import { describe, expect, it } from "bun:test";
import { NO_MODEL_SENTENCE } from "../src/refusal-sentences.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import { createSessionController, NO_MODEL_SELECTED } from "../src/session-controller.ts";
import type { SessionFile } from "../src/session-file.ts";

const noModel = { ok: false, reason: { code: "no_model" }, message: NO_MODEL_SENTENCE } as const;

function setup() {
  const written: PropertyKey[] = [];
  // Any write to the Session file is recorded by the name of its method.
  const file = new Proxy({} as SessionFile, {
    get: (_, name) => () => written.push(name),
  });
  const controller = createSessionController({
    session: { id: "session-1", systemPrompt: "prompt", file },
    root: "/repo",
    limits: RUN_LIMITS_BY_PROFILE.default,
    extensions: {
      dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
      rebuildSystemPrompt: async () => ({ ok: true, systemPrompt: "rebuilt", toolNames: ["bash"] }),
    },
    promptTemplates: [
      {
        name: "review",
        description: "Review",
        body: "Review it",
        source: "user",
        filePath: "/r.md",
      },
    ],
    models: {
      check: () => {
        throw new Error("no model is checked");
      },
      prepare: () => {
        throw new Error("no model is prepared");
      },
      thinkingLevels: () => {
        throw new Error("no model is looked up");
      },
    },
  });
  const submit = (text: string) => controller.act("session.submit", { text, kind: "steer" });
  return { controller, submit, written };
}

describe("SessionController with no model selected", () => {
  it("leaves the model out of its state", () => {
    const { session } = setup().controller.state();
    expect(session).not.toHaveProperty("model");
    expect(session).not.toHaveProperty("thinkingLevels");
  });

  it("refuses Coding Tasks and Manual Compaction before anything is written", async () => {
    const { controller, submit, written } = setup();
    expect(await submit("a task")).toEqual(noModel);
    expect(await submit("/review")).toEqual(noModel);
    expect(await submit("/compact")).toEqual(noModel);
    expect(await controller.act("session.compact", {})).toEqual(noModel);
    expect(await controller.act("thinking.set", { level: "high" })).toEqual({
      ok: false,
      reason: { code: "failed", message: NO_MODEL_SELECTED },
      message: NO_MODEL_SENTENCE,
    });
    expect(controller.state().run).toBeUndefined();
    expect(written).toEqual([]);
  });

  it("refuses the Coding Task of an Extension, and still takes a message that starts none", async () => {
    const { controller, written } = setup();
    const { sendMessage, sendUserMessage } = controller.commandActions;
    const refused = { ok: false, code: "failed", message: NO_MODEL_SELECTED };
    const message = { customType: "note", content: "context", display: true };
    // A changed tool registry makes the next Coding Task save a new system prompt.
    controller.toolRegistryChanged();
    expect(await sendUserMessage("a task")).toEqual(refused);
    expect(await sendMessage("ext", message, { triggerTurn: true })).toEqual(refused);
    expect(written).toEqual([]);
    expect(await sendMessage("ext", message)).toEqual({ ok: true });
    expect(written).toEqual(["saveExtensionMessage"]);
  });

  it("runs the Slash Commands that need no model", async () => {
    const { submit } = setup();
    for (const text of ["/help", "/hotkeys", "/settings", "/model", "/resume"]) {
      expect(await submit(text)).toMatchObject({ ok: true, handled: true });
    }
  });
});
