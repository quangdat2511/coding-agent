import type { SettingScalarValue, SettingScope } from "./descriptors.ts";
import {
  REPO_SETTINGS_LABEL,
  type SettingsManager,
  SettingsWriteError,
  type SettingsWriteErrorCode,
  type SettingsWriteOutcome,
} from "./manager.ts";
import type { SettingEntry, SettingsSnapshot } from "./snapshot.ts";

export type SettingsPort = Pick<SettingsManager, "getSnapshot" | "set" | "unset" | "flush">;

export interface SettingUpdate {
  readonly key: string;
  readonly scope: SettingScope;
  // `null` unsets the key, because `undefined` cannot cross JSON.
  readonly value: SettingScalarValue;
}

export interface AcceptedSettingUpdate {
  readonly snapshot: SettingsSnapshot;
  readonly persisted: boolean;
  readonly notice?: string;
}

export interface SettingUpdateRefusal {
  readonly code: Exclude<SettingsWriteErrorCode, "repo_unavailable"> | "write_failed";
}

type SettingUpdateReply =
  | ({ readonly ok: true } & AcceptedSettingUpdate)
  | { readonly ok: false; readonly reason: SettingUpdateRefusal };

const refused = (code: SettingUpdateRefusal["code"]) => ({ ok: false, reason: { code } }) as const;

export async function updateSetting(
  settings: SettingsPort,
  { key, scope, value }: SettingUpdate,
): Promise<SettingUpdateReply> {
  const edited = entryOf(settings.getSnapshot(), key);
  if (edited === undefined) return refused("unknown_key");
  if (edited.kind === "readonly") return refused("read_only");

  let write: Promise<SettingsWriteOutcome>;
  try {
    write = value === null ? settings.unset(key, scope) : settings.set(key, value, scope);
  } catch (error) {
    if (!(error instanceof SettingsWriteError)) throw error;
    // The snapshot shows a repository tier that does not exist as untrusted too.
    return refused(error.code === "repo_unavailable" ? "repo_untrusted" : error.code);
  }
  const { persisted } = await write;
  const { globalFile, repoFile } = settings.getSnapshot();
  await settings.flush();

  if (!persisted) {
    const { loadError } = scope === "global" ? globalFile : repoFile;
    if (loadError === undefined) {
      return refused(scope === "repo" && !repoFile.trusted ? "repo_untrusted" : "write_failed");
    }
    const notice = `Not saved: ${loadError}, so the file was not changed.`;
    return { ok: true, snapshot: settings.getSnapshot(), persisted, notice };
  }
  const snapshot = settings.getSnapshot();
  const notice = overrideNotice(entryOf(snapshot, key), scope);
  return { ok: true, snapshot, persisted, ...(notice === undefined ? {} : { notice }) };
}

function entryOf({ entries }: SettingsSnapshot, key: string): SettingEntry | undefined {
  return entries.find((entry) => entry.key === key);
}

function overrideNotice(entry: SettingEntry | undefined, scope: SettingScope): string | undefined {
  if (entry?.effectiveSource === "env") {
    return `Saved; ${entry.envVar} still pins it until unset.`;
  }
  if (entry?.effectiveSource === "repo" && scope === "global") {
    return `Saved; ${REPO_SETTINGS_LABEL} still overrides it until unset there.`;
  }
  return undefined;
}
