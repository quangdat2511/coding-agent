import type { SettingEntry, SettingsSnapshot, TuiActions } from "../../src/types.ts";

type SettingValue = SettingEntry["effectiveValue"];
type DescribedSetting = Omit<
  SettingEntry,
  "effectiveValue" | "effectiveSource" | "envValue" | "globalValue" | "repoValue"
>;

const THINKING_LEVELS = ["off", "low", "medium", "high", "max"];
const DELIVERY = ["one-at-a-time", "all"];

const CATALOG: readonly DescribedSetting[] = [
  {
    key: "cacheWarming",
    label: "Cache warming",
    section: "Runtime & Notices",
    description: "Repeats the last request to keep the prompt cache of the provider warm.",
    kind: "enum",
    options: ["off", "streaming", "idle"],
    globalOnly: true,
    applies: "immediate",
    envVar: "CODING_AGENT_CACHE_WARMING",
    defaultValue: "idle",
  },
  {
    key: "notices.cacheWarming",
    label: "Cache warming notices",
    section: "Runtime & Notices",
    description: "Shows a notice for each cache warming request.",
    kind: "boolean",
    globalOnly: false,
    applies: "immediate",
    envVar: "CODING_AGENT_CACHE_WARMING_NOTICES",
    defaultValue: false,
  },
  {
    key: "steeringMode",
    label: "Steering mode",
    section: "Prompt Queue",
    description: "How many waiting Steers the next Model Turn takes.",
    kind: "enum",
    options: DELIVERY,
    globalOnly: false,
    applies: "immediate",
    defaultValue: "one-at-a-time",
  },
  {
    key: "followUpMode",
    label: "Follow-up mode",
    section: "Prompt Queue",
    description: "How many waiting Follow-ups start together.",
    kind: "enum",
    options: DELIVERY,
    globalOnly: false,
    applies: "immediate",
    defaultValue: "one-at-a-time",
  },
  {
    key: "compaction.enabled",
    label: "Automatic Compaction",
    section: "Compaction",
    description: "Compacts the Transcript before it outgrows the Context Window.",
    kind: "boolean",
    globalOnly: true,
    applies: "next_run",
    envVar: "CODING_AGENT_COMPACTION",
    defaultValue: true,
  },
  {
    key: "compaction.outputReserve",
    label: "Output reserve",
    section: "Compaction",
    description: "Tokens kept free for the answer of the model.",
    kind: "integer",
    min: 1,
    globalOnly: true,
    applies: "next_run",
    defaultValue: 16_384,
  },
  {
    key: "compaction.keptMessagesBudget",
    label: "Kept messages budget",
    section: "Compaction",
    description: "Tokens of recent messages a compaction keeps as they are.",
    kind: "integer",
    min: 1,
    globalOnly: true,
    applies: "next_run",
    defaultValue: 20_000,
  },
  {
    key: "compaction.contextWindow",
    label: "Context window",
    section: "Compaction",
    description: "The Context Window assumed for a model that names none.",
    kind: "integer",
    min: 1,
    globalOnly: true,
    applies: "next_run",
    defaultValue: 1_000_000,
  },
  {
    key: "retry.enabled",
    label: "Transport retries",
    section: "Transport Retry",
    description: "Sends a model request again after a transport failure.",
    kind: "boolean",
    globalOnly: true,
    applies: "next_run",
    defaultValue: true,
  },
  {
    key: "retry.maxRetries",
    label: "Max transport retries",
    section: "Transport Retry",
    description: "How often a model request is sent again.",
    kind: "integer",
    min: 0,
    max: 10,
    globalOnly: true,
    applies: "next_run",
    defaultValue: 2,
  },
  {
    key: "defaultModel",
    label: "Default model",
    section: "Models",
    description: "The model a new Session starts with.",
    kind: "model_reference",
    clearable: true,
    globalOnly: false,
    applies: "next_startup",
    defaultValue: null,
  },
  {
    key: "defaultThinkingLevel",
    label: "Default thinking level",
    section: "Models",
    description: "The Thinking Level a new Session starts with.",
    kind: "enum",
    options: THINKING_LEVELS,
    clearable: true,
    globalOnly: false,
    applies: "immediate",
    defaultValue: null,
  },
  {
    key: "scopedModels",
    label: "Scoped models",
    section: "Models",
    description: "The models one Action switches between.",
    kind: "readonly",
    globalOnly: false,
    applies: "immediate",
    defaultValue: [],
    readOnlyReason: "Edit scopedModels in settings.json.",
  },
];

export interface FakeSettings {
  readonly env?: Readonly<Record<string, NonNullable<SettingEntry["envValue"]>>>;
  readonly repo?: Readonly<Record<string, SettingValue>>;
  readonly global?: Readonly<Record<string, SettingValue>>;
  readonly globalFile?: Partial<SettingsSnapshot["globalFile"]>;
  readonly repoFile?: Partial<SettingsSnapshot["repoFile"]>;
}

export function settingsSnapshot({
  env = {},
  repo = {},
  global = {},
  globalFile,
  repoFile,
}: FakeSettings = {}): SettingsSnapshot {
  const repository = {
    path: "/repo/.coding-agent/settings.json",
    exists: true,
    trusted: true,
    ...repoFile,
  };
  const resolved = (described: DescribedSetting): SettingEntry => {
    const envValue = env[described.key];
    const readsRepo = repository.trusted && !described.globalOnly;
    const tiers = {
      ...described,
      ...(envValue === undefined ? {} : { envValue }),
      globalValue: global[described.key] ?? null,
      repoValue: readsRepo ? (repo[described.key] ?? null) : null,
    };
    if (envValue !== undefined) {
      return { ...tiers, effectiveValue: envValue, effectiveSource: "env" };
    }
    if (tiers.repoValue !== null) {
      return { ...tiers, effectiveValue: tiers.repoValue, effectiveSource: "repo" };
    }
    if (tiers.globalValue !== null) {
      return { ...tiers, effectiveValue: tiers.globalValue, effectiveSource: "global" };
    }
    return { ...tiers, effectiveValue: described.defaultValue, effectiveSource: "default" };
  };
  return {
    globalFile: { path: "/home/dev/.coding-agent/settings.json", ...globalFile },
    repoFile: repository,
    entries: CATALOG.map(resolved),
  };
}

type SettingsReplies = {
  readonly [K in "session.submit" | "settings.get" | "settings.update"]: (
    args: TuiActions[K]["args"],
  ) => TuiActions[K]["reply"];
};

export function fakeSettings(initial: FakeSettings = {}): SettingsReplies {
  let current = initial;
  return {
    "session.submit": () =>
      Promise.resolve({ ok: true, handled: true, clientAction: { type: "open_settings" } }),
    "settings.get": () => Promise.resolve({ ok: true, snapshot: settingsSnapshot(current) }),
    "settings.update": ({ key, scope, value }) => {
      current = { ...current, [scope]: { ...current[scope], [key]: value } };
      return Promise.resolve({ ok: true, snapshot: settingsSnapshot(current), persisted: true });
    },
  };
}
