import type { DefaultProjectTrust } from "../settings/default-project-trust.ts";
import { type SavedTrust, type TrustStore, trustKeyOf } from "./store.ts";

// The Project Trust seam of ADR 0020 §5: one service for each process that decides whether the
// Gated Resources of a Repository Root may load. It is internal to `@coding-agent/coding-agent`.
// Other features register their own Gated Resource before the first resolve, and Group 2 builds
// on `GatedResource`, so keep that type stable.

export type GatedResourceId = "extensions" | "settings" | "packages" | (string & {});

export interface GatedResource {
  readonly id: GatedResourceId;
  // Shown in the Trust dialog, for example "MCP servers".
  readonly label: string;
  // The paths found under the root, or [] when the resource is not there.
  detect(repoRoot: string): Promise<readonly string[]>;
}

export interface FoundGatedResource {
  readonly id: GatedResourceId;
  readonly label: string;
  readonly paths: readonly string[];
}

export type ProjectTrustDecision = "trusted" | "untrusted" | "undecided";
export type ProjectTrustSource = "flag" | "saved" | "session" | "default" | "none";

export interface ProjectTrustState {
  readonly decision: ProjectTrustDecision;
  readonly source: ProjectTrustSource;
  readonly decidedAt?: string;
  // True when Coding Agent should show the Trust dialog (ADR 0020 §4).
  readonly ask: boolean;
  // The Gated Resources present under the root, in registration order.
  readonly resources: readonly FoundGatedResource[];
}

export type ProjectTrustChoice = "trust" | "trust_session" | "distrust" | "later";

export type ProjectTrustDecideResult =
  | { readonly ok: true; readonly state: ProjectTrustState }
  | { readonly ok: false; readonly code: "write_failed"; readonly message: string };

export interface ProjectTrust {
  readonly repoRoot: string;
  state(): ProjectTrustState;
  isTrusted(resource: GatedResourceId): boolean;
  registerResource(resource: GatedResource): void;
  subscribe(listener: () => void): () => void;
  decide(choice: ProjectTrustChoice): Promise<ProjectTrustDecideResult>;
}

// What `refresh()` adds for the startup wiring and `/reload`. Features see only `ProjectTrust`.
export interface ProjectTrustService extends ProjectTrust {
  // Reads the Trust Store again, runs every `detect` again, and then tells the listeners. The first
  // call is the first resolve: `registerResource` throws after it starts.
  refresh(): Promise<ProjectTrustState>;
  // The value-free notices since the last drain, such as a damaged Trust Store.
  drainNotices(): readonly string[];
}

// The flags of the interactive command line (ADR 0020 §2, rules 1 to 3).
export interface ProjectTrustFlags {
  readonly trustProject?: boolean;
  readonly noTrustProject?: boolean;
  readonly trustRepoExtensions?: boolean;
  readonly trustRepoSettings?: boolean;
}

export interface ProjectTrustOptions {
  // The Repository Root that the decision is for. A `--worktree` Session passes the Repository Root
  // of the checkout that started it, so one decision covers its Worktrees (ADR 0020 §3).
  readonly repoRoot: string;
  // Where `detect` looks for Gated Resources: the root that the Session works in, a Worktree's own
  // root with `--worktree`. Defaults to `repoRoot`.
  readonly sessionRoot?: string;
  readonly store: TrustStore;
  readonly flags?: ProjectTrustFlags;
  // Read at each resolve, so `/reload` sees a changed Global Settings File.
  readonly defaultProjectTrust: () => DefaultProjectTrust;
  readonly platform?: NodeJS.Platform;
}

const NOT_RESOLVED = "Project Trust is not resolved yet";

export function createProjectTrust(options: ProjectTrustOptions): ProjectTrustService {
  const { repoRoot, store } = options;
  const sessionRoot = options.sessionRoot ?? repoRoot;
  const flags = options.flags ?? {};
  const key = trustKeyOf(repoRoot, options.platform);
  // Rule 3: each per-resource flag trusts only its own id.
  const flaggedResources = new Set<GatedResourceId>([
    ...(flags.trustRepoExtensions === true ? ["extensions"] : []),
    ...(flags.trustRepoSettings === true ? ["settings"] : []),
  ]);
  const resources: GatedResource[] = [];
  const listeners = new Set<() => void>();
  const notices: string[] = [];

  let started = false;
  let current: ProjectTrustState | undefined;
  let saved: SavedTrust | undefined;
  let defaultTrust: DefaultProjectTrust = "ask";
  let found: readonly FoundGatedResource[] = [];
  // "Trust this session only" lives in memory and survives `refresh()` (ADR 0020 §3, §5).
  let trustedForSession = false;
  // Esc stops the question for this process (ADR 0020 §7.2).
  let decideLater = false;
  let lastStoreProblem: string | undefined;
  // Refreshes and decisions run one at a time, in the order they were asked for.
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };

  // Rules 1, 2, the session choice, 4, 5 and 6 of ADR 0020 §2. Rule 3 never changes the state of
  // the root: it only widens `isTrusted` for one id.
  function compute(): ProjectTrustState {
    const base = ((): Pick<ProjectTrustState, "decision" | "source" | "decidedAt"> => {
      if (flags.noTrustProject === true) return { decision: "untrusted", source: "flag" };
      if (flags.trustProject === true) return { decision: "trusted", source: "flag" };
      if (trustedForSession) return { decision: "trusted", source: "session" };
      if (saved !== undefined) {
        return { decision: saved.decision, source: "saved", decidedAt: saved.decidedAt };
      }
      if (defaultTrust === "always") return { decision: "trusted", source: "default" };
      if (defaultTrust === "never") return { decision: "untrusted", source: "default" };
      return { decision: "undecided", source: "none" };
    })();
    // A resource that its own per-resource flag already allows needs no question.
    const ask =
      base.decision === "undecided" &&
      !decideLater &&
      found.some(({ id }) => !flaggedResources.has(id));
    return Object.freeze({ ...base, ask, resources: found });
  }

  function resolved(): ProjectTrustState {
    if (current === undefined) throw new Error(NOT_RESOLVED);
    return current;
  }

  function update(): ProjectTrustState {
    current = compute();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        notices.push("A Project Trust listener failed. The trust decision still applies.");
      }
    }
    return current;
  }

  async function detectAll(): Promise<readonly FoundGatedResource[]> {
    const results = await Promise.all(
      resources.map(async (resource): Promise<FoundGatedResource | undefined> => {
        let paths: readonly string[];
        try {
          paths = await resource.detect(sessionRoot);
        } catch {
          // An unknown resource stays unloaded, because only a trusted root loads it.
          notices.push(`Could not look for ${resource.label} in this repository.`);
          return undefined;
        }
        if (paths.length === 0) return undefined;
        return Object.freeze({
          id: resource.id,
          label: resource.label,
          paths: Object.freeze([...paths]),
        });
      }),
    );
    return Object.freeze(results.filter((result) => result !== undefined));
  }

  async function refreshNow(): Promise<ProjectTrustState> {
    const [read, detected] = await Promise.all([store.read(), detectAll()]);
    if (read.kind === "loaded") {
      saved = read.roots.get(key);
      lastStoreProblem = undefined;
    } else {
      saved = undefined;
      // One notice for each problem, not one for each `/reload` that finds it again.
      if (read.problem !== lastStoreProblem) notices.push(read.problem);
      lastStoreProblem = read.problem;
    }
    defaultTrust = options.defaultProjectTrust();
    found = detected;
    return update();
  }

  async function decideNow(choice: ProjectTrustChoice): Promise<ProjectTrustDecideResult> {
    resolved();
    switch (choice) {
      case "later":
        decideLater = true;
        break;
      case "trust_session":
        trustedForSession = true;
        break;
      case "trust":
      case "distrust": {
        const result = await store.save(repoRoot, choice === "trust" ? "trusted" : "untrusted");
        if (!result.ok) return result;
        saved = result.saved;
        // The saved decision is now the newest answer, so it replaces a session-only one.
        trustedForSession = false;
        break;
      }
    }
    return { ok: true, state: update() };
  }

  return {
    repoRoot,
    state: resolved,
    isTrusted(resource) {
      resolved();
      if (flags.noTrustProject === true) return false;
      if (flags.trustProject === true) return true;
      if (flaggedResources.has(resource)) return true;
      return resolved().decision === "trusted";
    },
    registerResource(resource) {
      if (started) {
        throw new Error(
          `Gated Resource "${resource.id}" must be registered before Project Trust resolves`,
        );
      }
      if (resources.some(({ id }) => id === resource.id)) {
        throw new Error(`Gated Resource "${resource.id}" is already registered`);
      }
      resources.push(resource);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    decide: (choice) => serial(() => decideNow(choice)),
    refresh() {
      started = true;
      return serial(refreshNow);
    },
    drainNotices() {
      return notices.splice(0);
    },
  };
}
