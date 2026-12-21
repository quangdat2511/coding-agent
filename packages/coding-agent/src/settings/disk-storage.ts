import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { canonicalPathKey, isPathWithin } from "../extensions/path-key.ts";
import type { SettingScope } from "./descriptors.ts";
import { withSettingsLock } from "./lock.ts";
import { type ReplaceFileOptions, replaceFile } from "./replace-file.ts";
import {
  type RepoSettingsFile,
  type RepoSettingsStatus,
  type SettingsChange,
  type SettingsRead,
  type SettingsStorage,
  SettingsStorageError,
} from "./storage.ts";

export interface DiskSettingsStorageOptions {
  readonly home: string;
  readonly repoRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly rename?: (from: string, to: string) => Promise<void>;
}

interface SettingsFilePolicy {
  readonly path: string;
  readonly containedIn?: string;
  readonly newFolderMode: number;
  readonly newFileMode?: number;
}

const UMASK_FOLDER_MODE = 0o777;
const NEW_GLOBAL_FILE_MODE = 0o600;
const NEW_GLOBAL_FOLDER_MODE = 0o700;

const isMissing = (error: unknown): boolean => {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

async function unlessMissing<T>(action: Promise<T>): Promise<T | undefined> {
  try {
    return await action;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function isPresent(path: string): Promise<boolean> {
  try {
    return (await unlessMissing(lstat(path))) !== undefined;
  } catch {
    return true;
  }
}

async function canonicalFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {}
  try {
    return join(await realpath(dirname(path)), basename(path));
  } catch {
    return resolve(path);
  }
}

export class DiskSettingsStorage implements SettingsStorage {
  readonly globalPath: string;
  readonly repo?: RepoSettingsFile;
  readonly #platform: NodeJS.Platform;
  readonly #replaceOptions: ReplaceFileOptions;

  constructor(options: DiskSettingsStorageOptions) {
    this.globalPath = join(options.home, "settings.json");
    if (options.repoRoot !== undefined) {
      this.repo = {
        root: options.repoRoot,
        path: join(options.repoRoot, ".coding-agent", "settings.json"),
      };
    }
    this.#platform = options.platform ?? process.platform;
    this.#replaceOptions = {
      platform: this.#platform,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      ...(options.rename === undefined ? {} : { rename: options.rename }),
    };
  }

  async repoStatus(): Promise<RepoSettingsStatus> {
    const repo = this.repo;
    if (repo === undefined) return { exists: false, sameAsGlobal: false };
    const [exists, global, repoFile] = await Promise.all([
      isPresent(repo.path),
      canonicalFile(this.globalPath),
      canonicalFile(repo.path),
    ]);
    const key = (path: string) => canonicalPathKey(path, this.#platform);
    return { exists, sameAsGlobal: key(global) === key(repoFile) };
  }

  async read(scope: SettingScope): Promise<SettingsRead> {
    const policy = this.#policyOf(scope);
    const path = policy === undefined ? undefined : await this.#fileToRead(policy);
    const text = path === undefined ? undefined : await unlessMissing(readFile(path, "utf8"));
    return text === undefined ? { kind: "missing" } : { kind: "text", text };
  }

  async update(scope: SettingScope, change: SettingsChange): Promise<void> {
    const policy = this.#policyOf(scope);
    if (policy === undefined) return;
    const target = await this.#fileToWrite(policy);
    await withSettingsLock(target, async () => {
      const next = change(await unlessMissing(readFile(target, "utf8")));
      if (next !== undefined) await this.#replace(target, next, policy.newFileMode);
    });
  }

  #policyOf(scope: SettingScope): SettingsFilePolicy | undefined {
    if (scope === "global") {
      return {
        path: this.globalPath,
        newFolderMode: NEW_GLOBAL_FOLDER_MODE,
        newFileMode: NEW_GLOBAL_FILE_MODE,
      };
    }
    if (this.repo === undefined) return undefined;
    return { path: this.repo.path, containedIn: this.repo.root, newFolderMode: UMASK_FOLDER_MODE };
  }

  async #existingFile(policy: SettingsFilePolicy): Promise<string | undefined> {
    const file = await unlessMissing(realpath(policy.path));
    if (file !== undefined) return await this.#contained(policy, file);
    if ((await unlessMissing(lstat(policy.path)))?.isSymbolicLink()) {
      throw new SettingsStorageError("is a symbolic link to a missing file");
    }
    return undefined;
  }

  async #fileToRead(policy: SettingsFilePolicy): Promise<string | undefined> {
    const file = await this.#existingFile(policy);
    if (file !== undefined) return file;
    const folder = await unlessMissing(realpath(dirname(policy.path)));
    if (folder !== undefined) await this.#contained(policy, folder);
    return undefined;
  }

  // The real path, so the lock, the temporary file and the rename land beside a link's target.
  async #fileToWrite(policy: SettingsFilePolicy): Promise<string> {
    const file = await this.#existingFile(policy);
    if (file !== undefined) return file;
    await mkdir(dirname(policy.path), { recursive: true, mode: policy.newFolderMode });
    const folder = await this.#contained(policy, await realpath(dirname(policy.path)));
    return join(folder, basename(policy.path));
  }

  async #contained(policy: SettingsFilePolicy, realPath: string): Promise<string> {
    if (policy.containedIn === undefined) return realPath;
    if (!isPathWithin(await realpath(policy.containedIn), realPath, this.#platform)) {
      throw new SettingsStorageError("resolves outside the Repository Root");
    }
    return realPath;
  }

  async #replace(target: string, text: string, newFileMode: number | undefined): Promise<void> {
    const existingMode = (await unlessMissing(stat(target)))?.mode;
    const mode = existingMode === undefined ? newFileMode : existingMode & 0o777;
    await replaceFile(target, text, mode, this.#replaceOptions);
  }
}
