import { constants, type Stats } from "node:fs";
import { access, chmod, mkdir, open, realpath, rmdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { RunLimits } from "@coding-agent/agent-core";
import {
  type Model,
  PROVIDER_CREDENTIAL_ENV_VARS,
  PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER,
  type Provider,
  type ThinkingLevel,
} from "@coding-agent/ai";
import { errnoOf, normalizeWindowsShellPath } from "@coding-agent/tools";
import {
  type AddOnlyRedactor,
  createAddOnlyRedactor,
  type Redact,
  redactorOfFlagDiagnostics,
} from "./diagnostics.ts";
import { readAtMost } from "./files.ts";
import type { AgentRunFlags, ProviderId } from "./flags.ts";
import { providerOfModelReference, resolveModelReference } from "./model-reference.ts";
import {
  createProviderDirectoryOwner,
  type ModelBinding,
  modelInventoryOf,
  type ProviderDirectoryOwner,
  type ProviderDirectoryView,
  resolveDirectoryModel,
} from "./provider-directory.ts";
import type { Profile, RunArgs } from "./run-args.ts";
import { unsupportedThinkingLevel } from "./thinking-level.ts";

// The ADR 0003 §4 defaults. CDA-59 chose cancellationGraceMs: long enough for a tool or
// Verification child to go from SIGTERM to SIGKILL, and short enough that a cancelled run still
// writes its files inside the 10 s `docker stop` allows before it kills the container.
const DEFAULT_RUN_LIMITS: RunLimits = Object.freeze({
  maxModelTurns: 30,
  maxToolCalls: 100,
  maxDurationMs: 600_000,
  maxConsecutiveRecoverableFailures: 3,
  cancellationGraceMs: 5_000,
});

// The Evaluation Profiles of ADR 0005 §5. A profile selects only RunLimits: every other part of
// the configuration is the same under each, so the evaluated agent is the MVP with a larger budget.
// The values live here, not in a flag or an environment variable, so a build fixes them.
export const RUN_LIMITS_BY_PROFILE: Readonly<Record<Profile, RunLimits>> = Object.freeze({
  default: DEFAULT_RUN_LIMITS,
  terminalbench: Object.freeze({
    maxModelTurns: 250,
    maxToolCalls: 1_000,
    maxDurationMs: 3_600_000,
    maxConsecutiveRecoverableFailures: 10,
    cancellationGraceMs: DEFAULT_RUN_LIMITS.cancellationGraceMs,
  }),
});

// null leaves a setting to the provider's own default.
export interface SamplingSettings {
  readonly maxOutputTokens: number | null;
  readonly temperature: number | null;
}

// Anthropic requires a cap, and ai otherwise sends 4,096 tokens, too few for a large write.
export const SAMPLING_BY_PROVIDER: Readonly<Record<ProviderId, SamplingSettings>> = Object.freeze({
  anthropic: Object.freeze({ maxOutputTokens: 32_000, temperature: null }),
  google: Object.freeze({ maxOutputTokens: null, temperature: null }),
  openai: Object.freeze({ maxOutputTokens: null, temperature: null }),
  openrouter: Object.freeze({ maxOutputTokens: null, temperature: null }),
  xai: Object.freeze({ maxOutputTokens: null, temperature: null }),
  opencode: Object.freeze({ maxOutputTokens: null, temperature: null }),
});

// The only way to configure a verification command, for every entry point. It is not a flag,
// because ADR 0005 §3 fixes the command line, and not a repository file, because the repository
// the agent works on must not choose a command that runs without an Approval. The headless
// evaluation path leaves it unset (ADR 0005 §5).
export const VERIFICATION_COMMAND_ENV_VAR = "CODING_AGENT_VERIFICATION_COMMAND";

// An objective is a prompt, not a data file. A larger task file is almost certainly the wrong path,
// so no more than one byte past this limit is ever read, whatever size the file system reports.
export const MAX_TASK_FILE_BYTES = 1024 * 1024;

const TASK_OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);

const tooLarge = `is larger than ${MAX_TASK_FILE_BYTES / (1024 * 1024)} MiB`;

// The value lives in a closure, so serializing or inspecting a configuration never shows it.
export interface ResolvedCredential {
  readonly variable: string;
  reveal(): string;
}

// Closure-held startup snapshot of all present PROVIDER_CREDENTIAL_ENV_VARS (ADR 0001 §8).
// Kept behind closure methods so serialization, inspection, and User Extensions cannot read keys
// back out of `process.env`.
export interface CredentialSnapshot {
  resolve(variables: readonly string[]): ResolvedCredential | undefined;
  all(): readonly ResolvedCredential[];
  scrubVariables?(): readonly string[];
  [Symbol.iterator](): Iterator<ResolvedCredential>;
}

export type CredentialSource = Readonly<Record<string, string | undefined>> | CredentialSnapshot;

const snapshotRegistry = new WeakSet<object>();

const envKeyOf = (name: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? name.toUpperCase() : name;

export const credentialVariablesWith = (
  extraVariables: readonly string[] = [],
): readonly string[] =>
  extraVariables.length === 0
    ? PROVIDER_CREDENTIAL_ENV_VARS
    : [...new Set([...PROVIDER_CREDENTIAL_ENV_VARS, ...extraVariables])];

const credentialKeysByPlatform = (
  platform: NodeJS.Platform,
  extraVariables: readonly string[] = [],
): ReadonlySet<string> =>
  new Set(credentialVariablesWith(extraVariables).map((variable) => envKeyOf(variable, platform)));

function readSnapshotCredential(
  variable: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): ResolvedCredential | undefined {
  const value = Object.hasOwn(env, variable) ? env[variable] : undefined;
  const direct = typeof value === "string" ? value.trim() : undefined;
  if (direct) return { variable, reveal: () => direct };
  if (platform !== "win32") return undefined;
  const upper = variable.toUpperCase();
  for (const [key, rawValue] of Object.entries(env)) {
    if (key.toUpperCase() !== upper) continue;
    const trimmed = rawValue?.trim();
    if (trimmed) return { variable, reveal: () => trimmed };
  }
  return undefined;
}

export function captureCredentialSnapshot(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  extraVariables: readonly string[] = [],
): CredentialSnapshot {
  const variables = credentialVariablesWith(extraVariables);
  const byVariable = new Map<string, ResolvedCredential>();
  for (const variable of variables) {
    const credential = readSnapshotCredential(variable, env, platform);
    if (credential !== undefined) {
      byVariable.set(variable, credential);
    }
  }
  const frozenExtra = Object.freeze([...new Set(extraVariables)]);
  const snapshot: CredentialSnapshot = {
    resolve: (wanted) => {
      for (const variable of wanted) {
        const found = byVariable.get(variable);
        if (found !== undefined) return found;
      }
      return undefined;
    },
    all: () => [...byVariable.values()],
    scrubVariables: () => frozenExtra,
    [Symbol.iterator]: () => byVariable.values(),
  };
  snapshotRegistry.add(snapshot);
  return snapshot;
}

export function isCredentialSnapshot(source: CredentialSource): source is CredentialSnapshot {
  return typeof source === "object" && source !== null && snapshotRegistry.has(source);
}

export function scrubProcessCredentials(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  extraVariables: readonly string[] = [],
): void {
  const variables = credentialVariablesWith(extraVariables);
  const targetKeys = credentialKeysByPlatform(platform, extraVariables);
  for (const key of Object.keys(env)) {
    if (targetKeys.has(envKeyOf(key, platform))) {
      delete env[key];
    }
  }
  for (const variable of variables) {
    if (Object.hasOwn(env, variable) || env[variable] !== undefined) {
      delete env[variable];
    }
  }
}

function createCaseInsensitiveEnvProxy(
  record: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const keysByUpper = new Map<string, string>();
  for (const key of Object.keys(record)) {
    keysByUpper.set(key.toUpperCase(), key);
  }
  return new Proxy(record, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !Object.hasOwn(target, prop)) {
        const mapped = keysByUpper.get(prop.toUpperCase());
        if (mapped !== undefined) return target[mapped];
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (typeof prop === "string" && !Object.hasOwn(target, prop)) {
        return keysByUpper.has(prop.toUpperCase());
      }
      return Reflect.has(target, prop);
    },
  });
}

export function scrubCredentialRecord(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  extraVariables: readonly string[] = [],
): Record<string, string | undefined> {
  const targetKeys = credentialKeysByPlatform(platform, extraVariables);
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => !targetKeys.has(envKeyOf(key, platform))),
  );
  // Preserve Windows `process.env` case-insensitive property lookup semantics after copying.
  return platform === "win32" ? createCaseInsensitiveEnvProxy(clean) : clean;
}

export interface ProcessCredentials {
  readonly credentials: CredentialSnapshot;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  readonly redactor: AddOnlyRedactor;
}

/**
 * Captures provider credentials in a closure, scrubs `process.env`, and returns a scrubbed copy
 * of `env` plus an add-only redactor covering every captured credential.
 */
export function prepareProcessCredentials(
  env: Readonly<Record<string, string | undefined>>,
  provided?: CredentialSnapshot,
  platform: NodeJS.Platform = process.platform,
  extraVariables: readonly string[] = [],
  providedRedactor?: AddOnlyRedactor,
): ProcessCredentials {
  const allExtra = [...new Set([...extraVariables, ...(provided?.scrubVariables?.() ?? [])])];
  const credentials = provided ?? captureCredentialSnapshot(env, platform, allExtra);
  scrubProcessCredentials(process.env, platform, allExtra);
  const redactor = providedRedactor ?? createAddOnlyRedactor();
  for (const credential of credentials) {
    redactor.add(credential);
  }
  return {
    credentials,
    env: scrubCredentialRecord(env, platform, allExtra),
    redact: redactor.redact,
    redactor,
  };
}

export interface VerificationConfig {
  readonly command: string | null;
}

// What every entry point resolves before it opens an Agent Run: the model, its credential and
// the repository. `coding-agent run` adds a task and an output directory to it; the interactive
// path adds neither, because the person types the Coding Task and nothing is written to files.
export interface AgentRunSettings {
  readonly thinkingLevel?: ThinkingLevel;
  readonly model: Model;
  readonly variant?: Provider["variant"];
  readonly credential?: ResolvedCredential;
  readonly bindModel: () => ModelBinding | undefined;
  readonly sampling: SamplingSettings;
  // The canonical Repository Root.
  readonly repoRoot: string;
  // The root as the command line spelled it, resolved against the working directory. It may pass
  // through a symbolic link, and the Workspace Resolver needs it to move an absolute path spelled
  // through it onto `repoRoot`.
  readonly givenRepoRoot: string;
  readonly verification: VerificationConfig;
}

export interface RunConfig extends AgentRunSettings {
  readonly objective: string;
  readonly taskFile: string;
  readonly approvalPolicy: RunArgs["approvalPolicy"];
  readonly outputDir: string;
  readonly profile: Profile;
  readonly limits: RunLimits;
}

// The configuration of a run whose Virtual Model has not picked a model yet.
export type UnroutedRunConfig = Omit<
  RunConfig,
  "model" | "variant" | "credential" | "bindModel" | "sampling"
>;

export type ResolveRunConfigResult =
  | ((
      | { readonly config: RunConfig; readonly virtualModel?: undefined }
      | { readonly config: UnroutedRunConfig; readonly virtualModel: ModelId }
    ) & {
      readonly ok: true;
      // The output directories this run created, for removeCreated when no Agent Run opens.
      readonly createdDirectories: readonly string[];
    })
  | {
      readonly ok: false;
      readonly code: "INVALID_CONFIGURATION";
      readonly message: string;
      readonly field: string;
    };

export interface ResolveRunConfigContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentials?: CredentialSnapshot;
  readonly providerDirectory?: ProviderDirectoryOwner;
  readonly isReservedProvider?: (providerId: string) => boolean;
}

type Refusal = Extract<ResolveRunConfigResult, { code: "INVALID_CONFIGURATION" }>;

// What each check returns: the value it resolved, or the refusal that ends resolution.
type Checked<T> = { readonly ok: true; readonly value: T } | Refusal;

const pass = <T>(value: T): Checked<T> => ({ ok: true, value });

const refuse = (field: string, message: string): Refusal => ({
  ok: false,
  code: "INVALID_CONFIGURATION",
  field,
  message,
});

// Resolve a command-line path, accepting the Git Bash, MSYS, Cygwin, and WSL drive spelling on
// Windows.
function resolveInput(cwd: string, given: string): string {
  return resolve(cwd, normalizeWindowsShellPath(given));
}

// Describes why a path given on the command line could not be used, as the end of a sentence that
// starts with the flag and the path.
function unusable(error: unknown, action: "read" | "created"): string {
  switch (errnoOf(error)) {
    case "ENOENT":
    case "ENOTDIR":
      return "does not exist";
    case "EACCES":
    case "EPERM":
      return `cannot be ${action}: permission denied`;
    default:
      return `cannot be ${action}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

interface RepoRoot {
  readonly canonical: string;
  readonly given: string;
}

const REPO_ROOT_FLAG = "--repo-root";

// The command lines fill an omitted --repo-root with the working directory, so say so rather than
// name a flag that was never passed.
const rootSubjectOf = (cwd: string, given: string): string =>
  given === cwd
    ? `the working directory "${cwd}" (the default --repo-root)`
    : `--repo-root "${given}"`;

// The canonical path of the Repository Root a command line gives, which must be a directory. It
// neither reads nor writes the root, so `coding-agent sessions` lists a root it could not work in.
export async function canonicalRepoRoot(
  cwd: string,
  given: string,
  subject = rootSubjectOf(cwd, given),
): Promise<Checked<RepoRoot>> {
  const path = resolveInput(cwd, given);
  try {
    const root = await realpath(path);
    if (!(await stat(root)).isDirectory())
      return refuse(REPO_ROOT_FLAG, `${subject} is not a directory`);
    return pass({ canonical: root, given: path });
  } catch (error) {
    return refuse(REPO_ROOT_FLAG, `${subject} ${unusable(error, "read")}`);
  }
}

async function resolveRepoRoot(
  cwd: string,
  given: string,
  subject = rootSubjectOf(cwd, given),
): Promise<Checked<RepoRoot>> {
  const found = await canonicalRepoRoot(cwd, given, subject);
  if (!found.ok) return found;
  const root = found.value.canonical;
  try {
    await access(root, constants.R_OK | constants.X_OK);
  } catch (error) {
    return refuse(REPO_ROOT_FLAG, `${subject} ${unusable(error, "read")}`);
  }
  // write and edit Tool Calls and the verification command change files below the root.
  try {
    await access(root, constants.W_OK);
  } catch {
    return refuse(REPO_ROOT_FLAG, `${subject} is not writable`);
  }
  return found;
}

// Why a task file cannot be read as an objective, or undefined when it can.
function unfitTaskFile(found: Stats): string | undefined {
  if (found.isDirectory()) return "is a directory";
  if (!found.isFile()) return "is not a regular file";
  if (found.size > MAX_TASK_FILE_BYTES) return tooLarge;
  return undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

interface Task {
  readonly path: string;
  readonly objective: string;
}

async function readObjective(cwd: string, given: string): Promise<Checked<Task>> {
  const flag = "--task-file";
  const path = resolveInput(cwd, given);
  let bytes: Uint8Array;
  try {
    // Opening a pipe would block and opening a device can have side effects, so the path is
    // checked before it is opened. The open does not block, and the handle is checked again in
    // case the path was replaced in between.
    const unfit = unfitTaskFile(await stat(path));
    if (unfit) return refuse(flag, `${flag} "${given}" ${unfit}`);
    const handle = await open(path, TASK_OPEN_FLAGS);
    try {
      const reopened = unfitTaskFile(await handle.stat());
      if (reopened) return refuse(flag, `${flag} "${given}" ${reopened}`);
      bytes = await readAtMost(handle, MAX_TASK_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }
  } catch (error) {
    return refuse(flag, `${flag} "${given}" ${unusable(error, "read")}`);
  }
  // The size checks above trust the file system. A file that grew after them, or one under /proc
  // or a FUSE mount that reports the wrong size, is caught here, after one byte too many.
  if (bytes.byteLength > MAX_TASK_FILE_BYTES) {
    return refuse(flag, `${flag} "${given}" ${tooLarge}`);
  }
  let objective: string;
  try {
    objective = utf8.decode(bytes);
  } catch {
    return refuse(flag, `${flag} "${given}" is not valid UTF-8`);
  }
  return objective.trim() === ""
    ? refuse(flag, `${flag} "${given}" is blank`)
    : pass({ path, objective });
}

// The directories that creating `path` would add, shallowest first: empty when `path` exists, or
// when a component above it is not a directory.
async function missingDirectories(path: string): Promise<string[]> {
  const missing: string[] = [];
  for (let dir = path; missing[0] !== dir; dir = dirname(dir)) {
    try {
      await stat(dir);
      break;
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") break;
      missing.unshift(dir);
    }
  }
  return missing;
}

// Windows reports a directory creation below a regular file as ENOENT rather than ENOTDIR, so the
// error alone cannot tell that case from a dangling symbolic link. Exported with an injectable
// stat so the unit test can reproduce that Windows error on any host.
type DirectoryStat = (path: string) => Promise<{ isDirectory(): boolean }>;

export async function parentIsFile(path: string, statPath: DirectoryStat = stat): Promise<boolean> {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      return !(await statPath(dir)).isDirectory();
    } catch (error) {
      if (errnoOf(error) !== "ENOENT" || dirname(dir) === dir) return false;
    }
  }
}

// Removes the directories this run created, deepest first, so a run that is refused after creating
// them leaves nothing behind. They are this run's own, so each first gets owner rwx back in case
// the umask created it read-only. rmdir never removes a directory something else has filled, and a
// failure leaves the rest in place: the refusal is what the caller reports.
export async function removeCreated(created: readonly string[]): Promise<void> {
  for (const dir of created) {
    await stat(dir)
      .then(({ mode }) => chmod(dir, (mode & 0o7777) | 0o700))
      .catch(() => undefined);
  }
  for (const dir of [...created].reverse()) await rmdir(dir).catch(() => undefined);
}

interface OutputDir {
  readonly path: string;
  // The directories this run created, shallowest first; empty when the directory already existed.
  readonly created: readonly string[];
}

async function prepareOutputDir(cwd: string, given: string): Promise<Checked<OutputDir>> {
  const flag = "--output-dir";
  const path = resolveInput(cwd, given);
  // One level at a time, and never recursive: a directory is this run's only when its own mkdir
  // succeeded. EEXIST means something else made it first, so it is never removed.
  const created: string[] = [];
  const refuseAndRemove = async (reason: string): Promise<Refusal> => {
    await removeCreated(created);
    return refuse(flag, `${flag} "${given}" ${reason}`);
  };
  let found: Stats;
  try {
    for (const dir of await missingDirectories(path)) {
      try {
        await mkdir(dir);
        created.push(dir);
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      }
    }
    found = await stat(path);
  } catch (error) {
    switch (errnoOf(error)) {
      case "ENOTDIR":
        return refuseAndRemove("cannot be created: a parent is not a directory");
      // A dangling symbolic link: mkdir finds the name taken, and stat finds nothing behind it.
      case "ENOENT":
        return refuseAndRemove(
          (await parentIsFile(path))
            ? "cannot be created: a parent is not a directory"
            : "is not a directory",
        );
      default:
        return refuseAndRemove(unusable(error, "created"));
    }
  }
  if (!found.isDirectory()) return refuseAndRemove("is not a directory");
  try {
    await access(path, constants.W_OK | constants.X_OK);
  } catch {
    return refuseAndRemove("is not writable");
  }
  return pass({ path, created });
}

export interface ModelId {
  readonly provider: string;
  readonly id: string;
}

export type ModelSettings = Pick<
  AgentRunSettings,
  "model" | "variant" | "credential" | "bindModel" | "sampling"
>;

// Each entry point words it for where the model came from.
export type ModelProblem =
  | { readonly code: "unknown_model" }
  | { readonly code: "unusable_provider"; readonly message?: string }
  | { readonly code: "no_credential"; readonly variables?: readonly [string, ...string[]] };

export type ResolvedModel =
  | { readonly ok: true; readonly value: ModelSettings }
  | { readonly ok: false; readonly problem: ModelProblem };

// What a model reference selects. A Virtual Model has no settings of its own: it picks a physical
// model before each Agent Run.
export type SelectedModel =
  | (ModelSettings & { readonly virtual?: undefined })
  | { readonly virtual: ModelId };

const snapshotOf = (source: CredentialSource): CredentialSnapshot =>
  isCredentialSnapshot(source) ? source : captureCredentialSnapshot(source);

export const isProviderId = (provider: string): provider is ProviderId =>
  Object.hasOwn(PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER, provider);

const DEFAULT_CUSTOM_SAMPLING: SamplingSettings = Object.freeze({
  maxOutputTokens: null,
  temperature: null,
});

export function resolveModelSettings(
  { provider, id }: ModelId,
  owner: ProviderDirectoryView,
): ResolvedModel {
  const resolved = resolveDirectoryModel(owner, provider, id);
  if (!resolved.ok) {
    if (resolved.code === "no_credential") {
      const fallbackVars = isProviderId(provider)
        ? PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER[provider]
        : undefined;
      const variables = resolved.variables ?? fallbackVars;
      return {
        ok: false,
        problem: { code: "no_credential", ...(variables === undefined ? {} : { variables }) },
      };
    }
    if (resolved.code === "unusable_provider") {
      return {
        ok: false,
        problem: {
          code: "unusable_provider",
          ...(resolved.message === undefined ? {} : { message: resolved.message }),
        },
      };
    }
    return { ok: false, problem: { code: "unknown_model" } };
  }

  return {
    ok: true,
    value: {
      model: resolved.model,
      variant: resolved.variant,
      ...(resolved.credential === undefined ? {} : { credential: resolved.credential }),
      bindModel: resolved.bindModel,
      sampling: isProviderId(provider) ? SAMPLING_BY_PROVIDER[provider] : DEFAULT_CUSTOM_SAMPLING,
    },
  } as const;
}

export function providerCredentials(source: CredentialSource): ResolvedCredential[] {
  return [...snapshotOf(source).all()];
}

export function givenModelRefusal(given: ModelId, problem: ModelProblem): Refusal {
  switch (problem.code) {
    case "unknown_model":
      return refuse("--model", `--model "${given.id}" is not a known ${given.provider} model`);
    case "unusable_provider":
      return refuse(
        "--provider",
        problem.message ?? `configuration for --provider ${given.provider} is unusable`,
      );
    case "no_credential":
      return refuse(
        problem.variables?.[0] ?? "--provider",
        `no credential for --provider ${given.provider}${problem.variables === undefined ? "" : `: set ${problem.variables.join(" or ")}`}`,
      );
    default: {
      const unhandled: never = problem;
      throw new Error(`Unhandled model problem: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function resolveGivenModel(
  text: string,
  provider: string | undefined,
  owner: ProviderDirectoryOwner,
  credentials?: CredentialSource,
): Checked<SelectedModel> {
  const reference = resolveModelReference(
    modelInventoryOf(owner.reader.snapshot()),
    text,
    provider,
  );
  if (!reference.ok) {
    const redact = redactorOfFlagDiagnostics(snapshotOf(credentials ?? {}));
    return refuse(reference.field, redact(reference.message));
  }

  const resolvedProvider = reference.model.provider;
  if (reference.model.kind === "virtual") {
    return pass({ virtual: { provider: resolvedProvider, id: reference.model.id } });
  }
  const model = resolveModelSettings({ provider: resolvedProvider, id: reference.model.id }, owner);
  if (model.ok) return model;
  if (model.problem.code === "no_credential") {
    const { variables } = model.problem;
    return refuse(
      variables?.[0] ?? "--model",
      `no credential for ${resolvedProvider}/${reference.model.id}${variables === undefined ? "" : `: set ${variables.join(" or ")}`}`,
    );
  }
  return givenModelRefusal({ provider: resolvedProvider, id: reference.model.id }, model.problem);
}

export type WorkspaceSettings = Pick<
  AgentRunSettings,
  "repoRoot" | "givenRepoRoot" | "verification"
>;

export async function resolveWorkspaceSettings(
  flags: Pick<AgentRunFlags, "repoRoot">,
  { cwd, env }: ResolveRunConfigContext,
  rootSubject?: string,
): Promise<Checked<WorkspaceSettings>> {
  const command = env[VERIFICATION_COMMAND_ENV_VAR];
  if (command !== undefined && command.trim() === "") {
    return refuse(
      VERIFICATION_COMMAND_ENV_VAR,
      `${VERIFICATION_COMMAND_ENV_VAR} is set but blank; unset it to configure no command`,
    );
  }

  const repoRoot = await resolveRepoRoot(cwd, flags.repoRoot, rootSubject);
  if (!repoRoot.ok) return repoRoot;

  return pass({
    repoRoot: repoRoot.value.canonical,
    givenRepoRoot: repoRoot.value.given,
    verification: { command: command ?? null },
  });
}

function resolveRunModel(
  flags: Pick<AgentRunFlags, "model" | "provider" | "thinking">,
  context: ResolveRunConfigContext,
): Checked<SelectedModel> {
  const credentials = context.credentials ?? context.env;
  const resolved = resolveGivenModel(
    flags.model,
    flags.provider,
    providerDirectoryOf(context),
    credentials,
  );
  if (!resolved.ok || resolved.value.virtual !== undefined) return resolved;
  const thinkingLevel = flags.thinking === "default" ? undefined : flags.thinking;
  if (thinkingLevel !== undefined) {
    const reason = unsupportedThinkingLevel(
      resolved.value.model,
      thinkingLevel,
      resolved.value.variant,
    );
    if (reason !== undefined) return refuse("--thinking", reason);
  }
  return resolved;
}

function providerDirectoryOf(context: ResolveRunConfigContext): ProviderDirectoryOwner {
  const credentials = context.credentials ?? context.env;
  return (
    context.providerDirectory ??
    createProviderDirectoryOwner(
      isCredentialSnapshot(credentials) ? credentials : captureCredentialSnapshot(credentials),
    )
  );
}

export async function resolveAgentRunSettings(
  flags: AgentRunFlags,
  context: ResolveRunConfigContext,
): Promise<Checked<AgentRunSettings>> {
  const model = resolveRunModel(flags, context);
  if (!model.ok) return model;
  if (model.value.virtual !== undefined) {
    return refuse("--model", `--model "${flags.model}" is a Virtual Model`);
  }
  const thinkingLevel = flags.thinking === "default" ? undefined : flags.thinking;
  const workspace = await resolveWorkspaceSettings(flags, context);
  if (!workspace.ok) return workspace;
  return pass({
    ...model.value,
    ...workspace.value,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  });
}

// Validate the task and pin the Repository Root before Extension setup. With explicit Extensions,
// model selection waits for their registrations to commit.
export async function resolveRunConfig(
  args: RunArgs,
  context: ResolveRunConfigContext,
  prepareStartup?: (
    workspace: WorkspaceSettings,
  ) => Promise<{ readonly field?: string; readonly message: string } | undefined>,
): Promise<ResolveRunConfigResult> {
  const givenProvider = providerOfModelReference(
    args.model,
    modelInventoryOf(providerDirectoryOf(context).reader.snapshot()).providers,
    args.provider,
  );
  const earlyModel =
    prepareStartup === undefined ||
    (givenProvider !== undefined && context.isReservedProvider?.(givenProvider) === true)
      ? resolveRunModel(args, context)
      : undefined;
  if (earlyModel?.ok === false) return earlyModel;
  const workspace = await resolveWorkspaceSettings(args, context);
  if (!workspace.ok) return workspace;
  const task = await readObjective(context.cwd, args.taskFile);
  if (!task.ok) return task;
  const outputDir = await prepareOutputDir(context.cwd, args.outputDir);
  if (!outputDir.ok) return outputDir;
  let accepted = false;
  try {
    const startupFailure = await prepareStartup?.(workspace.value);
    if (startupFailure !== undefined) {
      return refuse(startupFailure.field ?? "--extension", startupFailure.message);
    }
    const model = earlyModel ?? resolveRunModel(args, context);
    if (!model.ok) return model;
    const thinkingLevel = args.thinking === "default" ? undefined : args.thinking;
    accepted = true;

    const createdDirectories = outputDir.value.created;
    const config: UnroutedRunConfig = {
      ...workspace.value,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      objective: task.value.objective,
      taskFile: task.value.path,
      approvalPolicy: args.approvalPolicy,
      outputDir: outputDir.value.path,
      profile: args.profile,
      limits: RUN_LIMITS_BY_PROFILE[args.profile],
    };
    if (model.value.virtual !== undefined) {
      return { ok: true, createdDirectories, config, virtualModel: model.value.virtual };
    }
    return { ok: true, createdDirectories, config: { ...config, ...model.value } };
  } finally {
    if (!accepted) await removeCreated(outputDir.value.created);
  }
}
