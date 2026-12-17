import type { SettingScope } from "./descriptors.ts";

export type SettingsRead =
  | { readonly kind: "missing" }
  | { readonly kind: "text"; readonly text: string };

export interface RepoSettingsFile {
  readonly root: string;
  readonly path: string;
}

export type SettingsChange = (current: string | undefined) => string | undefined;

export interface RepoSettingsStatus {
  readonly exists: boolean;
  readonly sameAsGlobal: boolean;
}

export interface SettingsStorage {
  readonly globalPath: string;
  readonly repo?: RepoSettingsFile;
  repoStatus(): Promise<RepoSettingsStatus>;
  read(scope: SettingScope): Promise<SettingsRead>;
  update(scope: SettingScope, change: SettingsChange): Promise<void>;
}

export class SettingsStorageError extends Error {
  constructor(readonly fault: string) {
    super(fault);
    this.name = "SettingsStorageError";
  }
}

export interface InMemorySettingsTexts {
  readonly global?: string;
  readonly repo?: string;
}

export class InMemorySettingsStorage implements SettingsStorage {
  readonly globalPath: string;
  readonly repo: RepoSettingsFile;
  readonly #texts: { global?: string; repo?: string };

  constructor(
    texts: InMemorySettingsTexts = {},
    paths: { readonly global?: string; readonly repoRoot?: string; readonly repo?: string } = {},
  ) {
    this.#texts = { ...texts };
    this.globalPath = paths.global ?? "settings.json";
    this.repo = {
      root: paths.repoRoot ?? ".",
      path: paths.repo ?? ".coding-agent/settings.json",
    };
  }

  text(scope: SettingScope): string | undefined {
    return this.#texts[scope];
  }

  setText(scope: SettingScope, text: string | undefined): void {
    this.#texts[scope] = text;
  }

  async repoStatus(): Promise<RepoSettingsStatus> {
    return { exists: this.#texts.repo !== undefined, sameAsGlobal: false };
  }

  async read(scope: SettingScope): Promise<SettingsRead> {
    const text = this.#texts[scope];
    return text === undefined ? { kind: "missing" } : { kind: "text", text };
  }

  async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    const next = change(this.#texts[scope]);
    if (next !== undefined) this.#texts[scope] = next;
  }
}
