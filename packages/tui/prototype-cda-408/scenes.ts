// PROTOTYPE (CDA-408): Throwaway scenes for Frame footer & status layout validation.
// Three variants of the upgraded Frame footer & status area across widths (120, 80, 50) and states.

import type { Tone } from "../src/colors.ts";

export type Variant = "A" | "B" | "C";

export const VARIANTS: readonly Variant[] = ["A", "B", "C"];

export const VARIANT_INFO: Readonly<
  Record<Variant, { readonly name: string; readonly summary: string }>
> = {
  A: {
    name: "CDA-407 Baseline (1-row Footer)",
    summary:
      "Top border: ~/root (branch) · session | run state. 1-row Footer: stats · context N of M (P%) | provider/model • thinking. Conditional Ext Status row.",
  },
  B: {
    name: "2-row Footer (Pi-style Path+Branch)",
    summary:
      "Top border: session | run state. Footer row 1: ~/root (branch). Footer row 2: stats · context | provider/model • thinking. Conditional Ext Status row.",
  },
  C: {
    name: "Compact Context (86%/200k, 1-row Footer)",
    summary:
      "Same 1-row Frame as A, but compact context `86%/200k (auto)` keeps CH%/W/R/model visible much longer at 80-col, with right-aligned Ext Statuses.",
  },
};

export interface ProtoUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  // Latest Model Turn cache hit rate (0-100), shown when cacheRead > 0 or cacheWrite > 0.
  readonly cacheHitRatePct?: number;
  readonly costUsd?: number;
  readonly oauthSubscription?: boolean;
}

export interface ProtoContext {
  readonly tokens: number;
  readonly window?: number;
  readonly estimated?: boolean;
  readonly autoCompact?: boolean;
}

export interface ProtoStatusEntry {
  readonly text: string;
  readonly tone?: Tone;
}

export interface ProtoRun {
  readonly kind: "idle" | "running" | "compacting" | "waiting";
  readonly modelTurn?: number;
  readonly maxModelTurns?: number;
  readonly workingMessage?: string;
}

export interface ProtoScene {
  readonly id: string;
  readonly label: string;
  readonly root: string;
  readonly gitBranch: string | null;
  readonly sessionName: string;
  readonly provider: string;
  readonly modelId: string;
  readonly reasoning: boolean;
  readonly thinkingLevel?: string;
  readonly run: ProtoRun;
  readonly usage: ProtoUsage;
  readonly context?: ProtoContext;
  readonly statuses: readonly ProtoStatusEntry[];
  readonly widgets: readonly string[];
  readonly queueSteer: number;
  readonly queueNext: number;
  readonly hints: string;
  readonly notice?: string;
  readonly promptText: string;
  readonly sessionLines: readonly string[];
}

export const SCENES: readonly ProtoScene[] = [
  {
    id: "idle",
    label: "1. Idle (normal, 28% ctx, thinking medium)",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "CDA-408-frame-footer",
    sessionName: "footer-design",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    reasoning: true,
    thinkingLevel: "medium",
    run: { kind: "idle" },
    usage: {
      inputTokens: 12_400,
      outputTokens: 2_800,
      cacheReadTokens: 48_000,
      cacheWriteTokens: 6_200,
      cacheHitRatePct: 72.1,
      costUsd: 0.14,
    },
    context: { tokens: 56_000, window: 200_000, autoCompact: true },
    statuses: [],
    widgets: [],
    queueSteer: 0,
    queueNext: 0,
    hints: "Enter send · Shift+Enter newline · / commands · Ctrl+C quit",
    promptText: "",
    sessionLines: [
      "› Inspect packages/tui/src/frame.tsx and summarize the current layout.",
      "  Read packages/tui/src/frame.tsx (708 lines)",
      "The Frame uses rounded borders with top/bottom status rows and 1 usage row.",
    ],
  },
  {
    id: "running",
    label: "2. Running + spinner + cache + thinking high + 1 ext status",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "CDA-408-frame-footer",
    sessionName: "footer-design",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    reasoning: true,
    thinkingLevel: "high",
    run: { kind: "running", modelTurn: 3, maxModelTurns: 12 },
    usage: {
      inputTokens: 42_000,
      outputTokens: 8_400,
      cacheReadTokens: 120_000,
      cacheWriteTokens: 18_000,
      cacheHitRatePct: 67.4,
      costUsd: 0.42,
    },
    context: { tokens: 108_000, window: 200_000, autoCompact: true },
    statuses: [{ text: "lint: 0 errors", tone: "added" }],
    widgets: [],
    queueSteer: 0,
    queueNext: 0,
    hints: "Enter steer · Alt+Enter queue · Esc cancel",
    promptText: "also check 50-col wrapping",
    sessionLines: [
      "› Update the Frame footer layout to show git branch and thinking level.",
      "  Editing packages/tui/src/frame.tsx…",
    ],
  },
  {
    id: "working-msg",
    label: "3. Running + setWorkingMessage + long branch + multi ext",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "feat/stage4-keybindings-and-status-footer-upgrade",
    sessionName: "adr-0017-work",
    provider: "openai-codex",
    modelId: "gpt-5.4",
    reasoning: true,
    thinkingLevel: "xhigh",
    run: {
      kind: "running",
      modelTurn: 7,
      maxModelTurns: 20,
      workingMessage: "Indexing 142 workspace files for typecheck",
    },
    usage: {
      inputTokens: 64_000,
      outputTokens: 14_200,
      cacheReadTokens: 210_000,
      cacheWriteTokens: 0,
      cacheHitRatePct: 76.6,
      costUsd: 0.0,
      oauthSubscription: true,
    },
    context: { tokens: 124_000, window: 200_000, autoCompact: true },
    statuses: [
      { text: "lint: 2 warn", tone: "warning" },
      { text: "mcp: 3/3" },
      { text: "timer: 04:12", tone: "meta" },
    ],
    widgets: [],
    queueSteer: 1,
    queueNext: 0,
    hints: "Enter steer · Alt+Enter queue · Esc cancel",
    promptText: "",
    sessionLines: [
      "› Run typecheck across all five workspace packages.",
      "  bash: bun run typecheck",
    ],
  },
  {
    id: "compacting",
    label: "4. Compacting + estimated ~92% red ctx + OAuth $0.00 (sub)",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "main",
    sessionName: "long-refactor",
    provider: "anthropic",
    modelId: "claude-opus-4-6",
    reasoning: true,
    thinkingLevel: "max",
    run: { kind: "compacting" },
    usage: {
      inputTokens: 184_000,
      outputTokens: 31_500,
      cacheReadTokens: 640_000,
      cacheWriteTokens: 82_000,
      cacheHitRatePct: 70.6,
      costUsd: 0.0,
      oauthSubscription: true,
    },
    context: { tokens: 184_000, window: 200_000, estimated: true, autoCompact: true },
    statuses: [{ text: "cache: warm", tone: "accent" }],
    widgets: [],
    queueSteer: 0,
    queueNext: 0,
    hints: "Esc cancel compaction",
    promptText: "",
    sessionLines: ["  Compacting conversation history (keeping last 20k tokens)…"],
  },
  {
    id: "queue-active",
    label: "5. Queue active (2 steer · 2 next) + notice + OAuth $0.42 (sub)",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "CDA-408-frame-footer",
    sessionName: "footer-design",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    reasoning: true,
    thinkingLevel: "high",
    run: { kind: "running", modelTurn: 5, maxModelTurns: 12 },
    usage: {
      inputTokens: 51_000,
      outputTokens: 9_800,
      cacheReadTokens: 145_000,
      cacheWriteTokens: 22_000,
      cacheHitRatePct: 66.5,
      costUsd: 0.42,
      oauthSubscription: true,
    },
    context: { tokens: 112_000, window: 200_000, autoCompact: true },
    statuses: [
      { text: "lint: 0 err", tone: "added" },
      { text: "tests: 412/412", tone: "added" },
    ],
    widgets: [],
    queueSteer: 2,
    queueNext: 2,
    hints: "Enter steer · Alt+Enter queue · Esc cancel",
    notice: "Queued as steer (press ↑ to edit queue)",
    promptText: "",
    sessionLines: [
      "› Refactor Frame borders and verify tests.",
      "  Running bun test packages/tui…",
    ],
  },
  {
    id: "oauth-non-reasoning",
    label: "6. OAuth $0.00 (sub) + non-reasoning model + (detached) HEAD",
    root: "~/work/scratch-repo",
    gitBranch: "detached",
    sessionName: "",
    provider: "openai-codex",
    modelId: "gpt-4.1-mini",
    reasoning: false,
    run: { kind: "idle" },
    usage: {
      inputTokens: 8_200,
      outputTokens: 1_900,
      costUsd: 0.0,
      oauthSubscription: true,
    },
    context: { tokens: 10_100, window: 128_000, autoCompact: false },
    statuses: [],
    widgets: [],
    queueSteer: 0,
    queueNext: 0,
    hints: "Enter send · / commands · Ctrl+C quit",
    promptText: "",
    sessionLines: [
      "› Explain why this detached commit fails lint.",
      "The file uses an unused import on line 14.",
    ],
  },
  {
    id: "ext-statuses-warning",
    label: "7. High context 78% amber warning + 4 Ext Statuses + 1 Widget",
    root: "~/HCMUS/Capstone-Project/coding-agent",
    gitBranch: "CDA-408-frame-footer",
    sessionName: "footer-design",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    reasoning: true,
    thinkingLevel: "high",
    run: { kind: "idle" },
    usage: {
      inputTokens: 98_000,
      outputTokens: 21_400,
      cacheReadTokens: 310_000,
      cacheWriteTokens: 44_000,
      cacheHitRatePct: 68.6,
      costUsd: 0.87,
    },
    context: { tokens: 156_000, window: 200_000, autoCompact: true },
    statuses: [
      { text: "lint: 0 err", tone: "added" },
      { text: "mcp: 3/3" },
      { text: "timer: 12:04", tone: "meta" },
      { text: "deploy: staging-ap-southeast", tone: "warning" },
    ],
    widgets: ["[widget] Cache warmer: next ping in 4m 12s (session active)"],
    queueSteer: 0,
    queueNext: 0,
    hints: "Enter send · / commands · Ctrl+O details · Ctrl+T thinking",
    promptText: "",
    sessionLines: [
      "› Check all four extension statuses on narrow terminals.",
      "Extension statuses render in load order, then key, joined with ' · '.",
    ],
  },
  {
    id: "ctx-error",
    label: "8. Critical context 94% red error + thinking off + non-git dir",
    root: "/tmp/no-git-workspace",
    gitBranch: null,
    sessionName: "debug-oom",
    provider: "google",
    modelId: "gemini-2.5-pro-preview-06-05",
    reasoning: true,
    thinkingLevel: "off",
    run: { kind: "waiting" },
    usage: {
      inputTokens: 172_000,
      outputTokens: 16_000,
      cacheReadTokens: 95_000,
      cacheWriteTokens: 12_000,
      cacheHitRatePct: 34.1,
      costUsd: 1.85,
    },
    context: { tokens: 188_000, window: 200_000, autoCompact: false },
    statuses: [
      { text: "profiler: 1.4GB RSS", tone: "error" },
      { text: "watch: paused", tone: "warning" },
    ],
    widgets: [],
    queueSteer: 0,
    queueNext: 3,
    hints: "Enter continue · /compact · Ctrl+C quit",
    promptText: "/compact",
    sessionLines: [
      "› Why did the worker OOM on large fixtures?",
      "  ! Waiting: 3 follow-ups paused after error.",
    ],
  },
];
