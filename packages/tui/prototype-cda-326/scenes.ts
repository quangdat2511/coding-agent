// PROTOTYPE (CDA-326): the scenes, each a TuiModel as the projection would build it.
import type { TuiModel } from "../src/types.ts";

type Entry = TuiModel["sessionView"][number];

export const SCENES = ["idle", "running", "busy-frame"] as const;
export type Scene = (typeof SCENES)[number];

export const SCENE_NOTES: Readonly<Record<Scene, string>> = {
  idle: "an idle Session after one Coding Task",
  running: "an Agent Run under way (turn 3): /compact is refused with run_active",
  "busy-frame": "a run with a Follow-up queued and an Extension Widget: the list competes for rows",
};

const SESSION: TuiModel["session"] = {
  id: "session-1",
  name: "",
  root: "/home/dev/shop",
  model: { provider: "anthropic", id: "claude-sonnet-5-5" },
  usage: { inputTokens: 412_000, outputTokens: 18_300, cacheReadTokens: 1_200_000, costUsd: 1.92 },
};

const WORK: readonly Entry[] = [
  { kind: "user", id: "task-1", text: "Add retry with exponential backoff to the payment client." },
  {
    kind: "assistant",
    id: "a-1",
    status: "completed",
    text: "I will read the client and its tests first.",
  },
  {
    kind: "tool_call",
    id: "t-1",
    toolName: "read",
    summary: "src/payment/client.ts",
    status: "succeeded",
    result: { content: "412 lines", isError: false },
  },
  {
    kind: "tool_call",
    id: "t-2",
    toolName: "bash",
    summary: "bun test tests/client.test.ts",
    status: "succeeded",
    result: { content: "15 pass", isError: false },
  },
  {
    kind: "assistant",
    id: "a-2",
    status: "completed",
    text: "Retry is in place: 3 tries, 200 ms base delay. All 15 tests pass.",
  },
];

export function sceneModel(scene: Scene): TuiModel {
  const base: TuiModel = { session: SESSION, queue: { items: [] }, sessionView: [...WORK] };
  switch (scene) {
    case "idle":
      return base;
    case "running":
      return {
        ...base,
        run: { id: "run-2", modelTurn: 3, maxModelTurns: 50 },
        sessionView: [
          ...WORK,
          { kind: "user", id: "task-2", text: "Now make refund() idempotent." },
          { kind: "assistant", id: "a-3", status: "streaming", text: "Reading refund()…" },
        ],
      };
    case "busy-frame":
      return {
        ...sceneModel("running"),
        queue: { items: [{ id: "q-1", kind: "followUp", text: "then update the CHANGELOG" }] },
        widgets: [
          {
            extensionId: "todos",
            key: "todos",
            lines: [
              [{ text: "todos ", tone: "accent" }, { text: "2 open · refund idempotency, docs" }],
            ],
          },
        ],
      };
  }
}
