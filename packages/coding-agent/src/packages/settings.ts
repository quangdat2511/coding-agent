import { redactPackageIdentity, withoutControls } from "../diagnostics.ts";
import type {
  SettingKeyDescriptor,
  SettingScope,
  SettingsSectionDescriptor,
  SettingValidation,
} from "../settings/descriptors.ts";
import type { PackageFilterConfig } from "./filter.ts";
import { type ParsedPackageSource, parsePackageSource } from "./source.ts";

// The `packages` setting (ADR 0030 §3.1). The Global and Repository lists stay apart, because
// each entry's Package Scope decides its store, its precedence and its `autoload: false` delta.

export type PackageEntry = PackageFilterConfig & { readonly source: string };

export interface PackageSettings {
  readonly global: readonly PackageEntry[];
  // Present only when the Repository Settings File loads. This does not mean the Packages may load:
  // the caller must also check `projectTrust.isTrusted("packages")` (ADR 0030 §3.2).
  readonly repository: readonly PackageEntry[];
}

const PATTERN_KEYS = ["extensions", "skills", "prompts"] as const;

const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isValidSource = (source: unknown): source is string =>
  typeof source === "string" && parsePackageSource(source).ok;

// A string entry loads everything, so it reads as an object with only `source`. Unknown keys stay
// for package discovery to report (ADR 0030 §1.4).
function readEntry(value: unknown, scope: SettingScope | undefined): PackageEntry | undefined {
  if (isValidSource(value)) return { source: value };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Readonly<Record<string, unknown>>;
  if (!isValidSource(entry.source)) return undefined;
  if (entry.autoload !== undefined && typeof entry.autoload !== "boolean") return undefined;
  // A delta filter narrows a Global Package, so the Global Settings File has nothing to narrow.
  if (entry.autoload === false && scope === "global") return undefined;
  if (PATTERN_KEYS.some((key) => entry[key] !== undefined && !isStringArray(entry[key]))) {
    return undefined;
  }
  return entry as PackageEntry;
}

// The positions are 1-based and no text of an entry appears, because a source can hold a secret.
function ignoredEntriesNotice(positions: readonly number[], file: string): string {
  const entries = positions.length === 1 ? "entry" : "entries";
  return (
    `Packages: ignored ${entries} ${positions.join(", ")} in ${file}. ` +
    "Use a Package Source, or an object with source and optional autoload, extensions, skills " +
    "and prompts. autoload: false is allowed only in the Repository Settings File."
  );
}

function validatePackages(
  value: unknown,
  scope?: SettingScope,
): SettingValidation<readonly PackageEntry[]> {
  if (!Array.isArray(value)) return { ok: false, rule: "must be an array" };
  const kept: PackageEntry[] = [];
  const ignored: number[] = [];
  for (const [index, item] of value.entries()) {
    const entry = readEntry(item, scope);
    if (entry === undefined) ignored.push(index + 1);
    else kept.push(entry);
  }
  return {
    ok: true,
    value: kept,
    ...(ignored.length === 0
      ? {}
      : { ignored: (file: string) => ignoredEntriesNotice(ignored, file) }),
  };
}

// The text of a source that is safe to show. A git URL can carry a token in its query, and so can
// an npm version that is a URL or has a query or a fragment.
function packageSourceLabel(source: ParsedPackageSource): string {
  if (source.kind === "npm") {
    const carriesText = source.version !== undefined && /[:?#]/.test(source.version);
    return withoutControls(carriesText ? source.canonicalIdentity : source.raw);
  }
  if (source.kind === "local") return withoutControls(source.raw);
  const identity = redactPackageIdentity(source.canonicalIdentity);
  return source.ref === undefined ? identity : `${identity}@${source.ref}`;
}

function labelOf({ source }: PackageEntry): string {
  const parsed = parsePackageSource(source);
  // Unreachable for a validated entry. Never show the raw text of one that does not parse.
  return parsed.ok ? packageSourceLabel(parsed.source) : "(invalid source)";
}

export const PACKAGES_SETTING: SettingKeyDescriptor<readonly PackageEntry[]> = {
  key: "packages",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: [],
  applies: "next_startup",
  validate: validatePackages,
  snapshotValue: (entries) => entries.map(labelOf),
  ui: {
    label: "Packages",
    description: "Installed Packages of Extensions, Skills and Prompt Templates.",
    kind: "readonly",
    readOnlyReason:
      "Edit packages in settings.json or .coding-agent/settings.json, or use coding-agent packages.",
    // Both files apply together, so show each file's list, not only the one that wins.
    showListValues: true,
  },
};

export const PACKAGES_SECTION: SettingsSectionDescriptor = {
  id: "packages",
  title: "Packages",
  keys: [PACKAGES_SETTING],
};
