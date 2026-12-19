import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  SettingKeyDescriptor,
  SettingScope,
  SettingsSectionDescriptor,
  SettingValidation,
} from "../../src/settings/descriptors.ts";
import {
  InMemorySettingsStorage,
  type RepoSettingsStatus,
  type SettingsChange,
  type SettingsRead,
  type SettingsStorage,
} from "../../src/settings/storage.ts";
import { createPreProjectSettingsTrustGate } from "../../src/settings/trust.ts";
import { withTemporaryDirectory } from "../support/process.ts";

export class RecordingStorage implements SettingsStorage {
  readonly reads: SettingScope[] = [];
  readonly updates: SettingScope[] = [];

  constructor(private readonly inner: SettingsStorage) {}

  get globalPath(): string {
    return this.inner.globalPath;
  }

  get repo(): SettingsStorage["repo"] {
    return this.inner.repo;
  }

  async repoStatus(): Promise<RepoSettingsStatus> {
    return await this.inner.repoStatus();
  }

  async read(scope: SettingScope): Promise<SettingsRead> {
    this.reads.push(scope);
    return await this.inner.read(scope);
  }

  async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    this.updates.push(scope);
    await this.inner.update(scope, change);
  }
}

export const SECRET = "sk-pasted-by-mistake";

export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const BOOLEAN_RULE = "must be true or false";
const POSITIVE_RULE = "must be a whole number above zero";

const booleanValue = (value: unknown): SettingValidation<boolean> =>
  typeof value === "boolean" ? { ok: true, value } : { ok: false, rule: BOOLEAN_RULE };

const positiveInteger = (value: unknown): SettingValidation<number> =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? { ok: true, value }
    : { ok: false, rule: POSITIVE_RULE };

const booleanVariable = (text: string): SettingValidation<boolean> => {
  const given = text.toLowerCase();
  if (given === "true" || given === "1") return { ok: true, value: true };
  if (given === "false" || given === "0") return { ok: true, value: false };
  return { ok: false, rule: "must be true, 1, false or 0" };
};

type Theme = "light" | "dark";
const isTheme = (value: unknown): value is Theme => value === "light" || value === "dark";

export const THEME: SettingKeyDescriptor<Theme> = {
  key: "theme",
  globalOnly: false,
  headlessRelevant: false,
  envOverride: {
    variable: "TEST_THEME",
    parse: (text) =>
      isTheme(text) ? { ok: true, value: text } : { ok: false, rule: "must be light or dark" },
  },
  defaultValue: "light",
  applies: "immediate",
  validate: (value) =>
    isTheme(value) ? { ok: true, value } : { ok: false, rule: "must be light or dark" },
  formatValue: (value) => value,
  ui: { label: "Theme", description: "Colors of the Session view.", kind: "enum" },
};

export const NOTICES_TIPS: SettingKeyDescriptor<boolean> = {
  key: "notices.tips",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: false,
  applies: "immediate",
  validate: booleanValue,
  formatValue: String,
  ui: { label: "Tips", description: "Show tips as Session notices.", kind: "boolean" },
};

export const ACCENT: SettingKeyDescriptor<string> = {
  key: "appearance.colors.accent",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: "blue",
  applies: "immediate",
  validate: (value) =>
    value === "blue" || value === "green"
      ? { ok: true, value }
      : { ok: false, rule: "must be blue or green" },
  ui: "hidden",
};

export const SPEND_MODE: SettingKeyDescriptor<"off" | "on"> = {
  key: "spendMode",
  globalOnly: true,
  headlessRelevant: false,
  defaultValue: "off",
  applies: "immediate",
  validate: (value) =>
    value === "off" || value === "on"
      ? { ok: true, value }
      : { ok: false, rule: "must be off or on" },
  ui: { label: "Spend mode", description: "Background requests.", kind: "enum" },
};

export const BUDGET_ENABLED: SettingKeyDescriptor<boolean> = {
  key: "budget.enabled",
  globalOnly: true,
  headlessRelevant: true,
  envOverride: { variable: "TEST_BUDGET", parse: booleanVariable },
  defaultValue: true,
  applies: "next_run",
  validate: booleanValue,
  formatValue: String,
  ui: { label: "Budget", description: "Whether the budget applies.", kind: "boolean" },
};

export const BUDGET_LIMIT: SettingKeyDescriptor<number> = {
  key: "budget.limit",
  globalOnly: true,
  headlessRelevant: true,
  defaultValue: 1_000_000,
  applies: "next_run",
  validate: positiveInteger,
  formatValue: (value) => value.toLocaleString("en-US"),
  ui: { label: "Budget limit", description: "Tokens per run.", kind: "integer", min: 1 },
};

export const NETWORK_PROXY: SettingKeyDescriptor<string> = {
  key: "network.proxy",
  globalOnly: true,
  headlessRelevant: false,
  defaultValue: undefined,
  applies: "next_startup",
  validate: (value) =>
    typeof value === "string" && value !== ""
      ? { ok: true, value }
      : { ok: false, rule: "must be a URL" },
  ui: "hidden",
};

export const NETWORK_TIMEOUT: SettingKeyDescriptor<number> = {
  key: "network.timeout",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: 30,
  applies: "next_run",
  validate: positiveInteger,
  formatValue: String,
  ui: "hidden",
};

export const FAVORITES: SettingKeyDescriptor<readonly string[]> = {
  key: "favorites",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: [],
  applies: "immediate",
  validate: (value) => {
    if (!Array.isArray(value)) return { ok: false, rule: "must be an array" };
    const kept: string[] = [];
    const ignored: number[] = [];
    for (const [index, entry] of value.entries()) {
      if (typeof entry === "string" && /^[a-z]+\/[a-z0-9-]+$/u.test(entry)) kept.push(entry);
      else ignored.push(index + 1);
    }
    if (ignored.length === 0) return { ok: true, value: kept };
    return {
      ok: true,
      value: kept,
      ignored: (file) => `Favorites: ignored entries ${ignored.join(", ")} in ${file}.`,
    };
  },
  ui: { label: "Favorites", description: "Models to switch between.", kind: "readonly" },
};

export const TEST_SECTIONS: readonly SettingsSectionDescriptor[] = [
  { id: "display", title: "Display", keys: [THEME, NOTICES_TIPS, ACCENT, SPEND_MODE] },
  {
    id: "budget",
    title: "Budget",
    parentObjectKey: "budget",
    keys: [BUDGET_ENABLED, BUDGET_LIMIT],
  },
  {
    id: "network",
    title: "Network",
    parentObjectKey: "network",
    keys: [NETWORK_PROXY, NETWORK_TIMEOUT],
  },
  { id: "models", title: "Models", keys: [FAVORITES] },
];

export function refusalOf(write: () => unknown): { code: string; message: string } {
  try {
    write();
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    if (message.includes(SECRET)) throw new Error(`a refusal shows the secret: ${message}`);
    return { code, message };
  }
  throw new Error("the write was not refused");
}

export function expectNoSecret(texts: readonly { readonly message: string }[]): void {
  for (const { message } of texts) {
    if (message.includes(SECRET)) throw new Error(`a settings text shows the secret: ${message}`);
  }
}

export class SlowWriteStorage extends RecordingStorage {
  active = 0;
  mostActive = 0;

  override async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    this.active += 1;
    this.mostActive = Math.max(this.mostActive, this.active);
    try {
      await Bun.sleep(5);
      await super.update(scope, change);
    } finally {
      this.active -= 1;
    }
  }
}

export class SlowReadStorage extends RecordingStorage {
  override async read(scope: SettingScope): Promise<SettingsRead> {
    await Bun.sleep(5);
    return await super.read(scope);
  }
}

export const accessDenied = (): Error =>
  Object.assign(new Error(`EACCES: permission denied, ${SECRET}`), { code: "EACCES" });

export class UnreadableStorage extends RecordingStorage {
  override async read(scope: SettingScope): Promise<SettingsRead> {
    if (scope === "global") throw accessDenied();
    return await super.read(scope);
  }
}

export class UnwritableStorage extends InMemorySettingsStorage {
  writable = false;
  beforeFailure: () => void = () => undefined;

  override async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    if (this.writable) return await super.update(scope, change);
    this.beforeFailure();
    throw accessDenied();
  }
}

export class HeldWriteStorage extends InMemorySettingsStorage {
  readonly #stored = Promise.withResolvers<void>();
  readonly #released = Promise.withResolvers<void>();

  get stored(): Promise<void> {
    return this.#stored.promise;
  }

  release(): void {
    this.#released.resolve();
  }

  override async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    await super.update(scope, change);
    this.#stored.resolve();
    await this.#released.promise;
  }
}

export const TRUSTING_GATE = createPreProjectSettingsTrustGate({ trustRepoSettings: true });

export interface SettingsLayout {
  readonly home: string;
  readonly repoRoot: string;
  readonly globalFile: string;
  readonly repoFolder: string;
  readonly repoFile: string;
}

export async function withSettingsLayout(
  body: (layout: SettingsLayout) => Promise<void>,
): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    const repoRoot = join(directory, "repo");
    await mkdir(repoRoot);
    await body({
      home,
      repoRoot,
      globalFile: join(home, "settings.json"),
      repoFolder: join(repoRoot, ".coding-agent"),
      repoFile: join(repoRoot, ".coding-agent", "settings.json"),
    });
  });
}
