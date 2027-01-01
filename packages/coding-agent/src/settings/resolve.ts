import type { SettingKeyDescriptor, SettingScope, SettingSource } from "./descriptors.ts";
import type { SettingsError } from "./errors.ts";
import { keySegments, NOT_AN_OBJECT, readPath, type SettingsObject } from "./objects.ts";

export interface SettingResolution {
  readonly key: string;
  readonly value: unknown;
  readonly source: SettingSource;
  readonly envVar?: string;
  readonly envValue?: unknown;
  readonly globalValue?: unknown;
  readonly repoValue?: unknown;
  readonly defaultValue: unknown;
}

export interface SettingsTiers {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly global: Readonly<SettingsObject>;
  readonly repo: Readonly<SettingsObject> | undefined;
}

export type SettingsFileNames = Readonly<
  Record<SettingScope, { readonly label: string; readonly path: string }>
>;

export interface ResolveResult {
  readonly resolution: SettingResolution;
  readonly problems: readonly SettingsError[];
}

type TierCheck =
  | { readonly state: "absent" }
  | {
      readonly state: "valid";
      readonly value: unknown;
      readonly ignored?: (file: string) => string;
    }
  | { readonly state: "invalid"; readonly rule: string };

const ABSENT: TierCheck = { state: "absent" };

export function resolveSetting(
  descriptor: SettingKeyDescriptor,
  tiers: SettingsTiers,
  files: SettingsFileNames,
): ResolveResult {
  const segments = keySegments(descriptor.key);
  const env = checkVariable(descriptor, tiers.env);
  const global = checkValue(descriptor, readPath(tiers.global, segments), "global");
  const repo =
    descriptor.globalOnly || tiers.repo === undefined
      ? ABSENT
      : checkValue(descriptor, readPath(tiers.repo, segments), "repo");

  const [source, selected]: readonly [SettingSource, unknown] =
    env.state === "valid"
      ? ["env", env.value]
      : repo.state === "valid"
        ? ["repo", repo.value]
        : global.state === "valid"
          ? ["global", global.value]
          : ["default", descriptor.defaultValue];

  let value = selected;
  if (descriptor.combine !== undefined && source !== "env") {
    value = descriptor.defaultValue;
    for (const tier of [global, repo]) {
      if (tier.state === "valid") value = descriptor.combine(value, tier.value);
    }
  }

  const resolution: SettingResolution = {
    key: descriptor.key,
    value,
    source,
    ...(descriptor.envOverride === undefined ? {} : { envVar: descriptor.envOverride.variable }),
    ...(env.state === "valid" ? { envValue: env.value } : {}),
    ...(global.state === "valid" ? { globalValue: global.value } : {}),
    ...(repo.state === "valid" ? { repoValue: repo.value } : {}),
    defaultValue: descriptor.defaultValue,
  };

  const problems: SettingsError[] = [];
  const variable = descriptor.envOverride?.variable;
  if (env.state === "invalid" && variable !== undefined) {
    problems.push({
      kind: "env",
      variable,
      message: `Ignored ${variable}: it ${env.rule}.`,
      refusal: `invalid configuration: ${variable} ${env.rule}`,
    });
  }
  for (const [scope, check] of [
    ["global", global],
    ["repo", repo],
  ] as const) {
    const { label, path } = files[scope];
    if (check.state === "invalid") {
      problems.push({
        kind: "value",
        scope,
        key: descriptor.key,
        message: `Ignored ${descriptor.key} in ${label}: it ${check.rule}.${usingText(descriptor, resolution, files)}`,
        refusal: `invalid configuration: ${descriptor.key} in ${path} ${check.rule}`,
      });
    } else if (check.state === "valid" && check.ignored !== undefined) {
      problems.push({
        kind: "value",
        scope,
        key: descriptor.key,
        message: check.ignored(label),
        refusal: `invalid configuration: ${check.ignored(path)}`,
      });
    }
  }
  return { resolution, problems };
}

function checkVariable(
  descriptor: SettingKeyDescriptor,
  env: Readonly<Record<string, string | undefined>>,
): TierCheck {
  const override = descriptor.envOverride;
  if (override === undefined) return ABSENT;
  const text = env[override.variable]?.trim() ?? "";
  if (text === "") return ABSENT;
  const validation = override.parse(text);
  return validation.ok
    ? { state: "valid", value: validation.value }
    : { state: "invalid", rule: validation.rule };
}

function checkValue(
  descriptor: SettingKeyDescriptor,
  value: unknown,
  scope: SettingScope,
): TierCheck {
  if (value === undefined) return ABSENT;
  const validation = descriptor.validate(value, scope);
  if (value === null || value === NOT_AN_OBJECT) {
    const fallbackRule = value === null ? "must not be null" : "must be inside an object";
    return { state: "invalid", rule: validation.ok ? fallbackRule : validation.rule };
  }
  if (!validation.ok) return { state: "invalid", rule: validation.rule };
  return {
    state: "valid",
    value: validation.value,
    ...(validation.ignored === undefined ? {} : { ignored: validation.ignored }),
  };
}

function usingText(
  descriptor: SettingKeyDescriptor,
  resolution: SettingResolution,
  files: SettingsFileNames,
): string {
  if (descriptor.formatValue === undefined || resolution.value === undefined) return "";
  if (resolution.source === "global" || resolution.source === "repo") {
    return ` Using the value in ${files[resolution.source].label}.`;
  }
  return ` Using ${descriptor.formatValue(resolution.value)}.`;
}

export function globalOnlyProblems(
  descriptors: Iterable<SettingKeyDescriptor>,
  repo: Readonly<SettingsObject>,
  files: SettingsFileNames,
): SettingsError[] {
  const byParent = new Map<string, SettingKeyDescriptor[]>();
  for (const descriptor of descriptors) {
    const parent = keySegments(descriptor.key)[0] ?? descriptor.key;
    byParent.set(parent, [...(byParent.get(parent) ?? []), descriptor]);
  }
  const problem = (key: string): SettingsError => ({
    kind: "global_only",
    scope: "repo",
    key,
    message: `Ignored ${key} in ${files.repo.label}: it can only be set in the Global Settings File.`,
  });
  const problems: SettingsError[] = [];
  for (const [parent, children] of byParent) {
    if (!Object.hasOwn(repo, parent)) continue;
    if (children.every((child) => child.globalOnly)) {
      problems.push(problem(parent));
      continue;
    }
    for (const child of children) {
      if (!child.globalOnly) continue;
      const value = readPath(repo, keySegments(child.key));
      if (value !== undefined && value !== NOT_AN_OBJECT) problems.push(problem(child.key));
    }
  }
  return problems;
}
