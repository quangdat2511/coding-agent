import { SettingsManager } from "../settings/manager.ts";
import type { GatedResource, ProjectTrustFlags, ProjectTrustService } from "./project-trust.ts";
import { createCodingAgentProjectTrust } from "./resources.ts";

// The Project Trust of the interactive path (ADR 0020 §5). Only `src/interactive.ts` builds it, so
// headless `coding-agent run` never loads `src/trust/` and never reads the Trust Store (§4).

export interface InteractiveProjectTrustOptions {
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  // The Repository Root that the decision is for. Under `--worktree`, the root of the checkout that
  // started the Session, so one decision covers its Worktrees (ADR 0020 §3).
  readonly repoRoot: string;
  // Where the Gated Resources are looked for: the Worktree's own root under `--worktree`.
  readonly sessionRoot: string;
  readonly flags: ProjectTrustFlags;
  // The Gated Resources of other features, registered after `"extensions"` and `"settings"` and
  // before the first resolve. Group 2 adds `"mcp"` here.
  readonly resources?: readonly GatedResource[];
  readonly platform?: NodeJS.Platform;
}

export interface InteractiveProjectTrust {
  readonly projectTrust: ProjectTrustService;
  // The value-free notices of the first resolve, such as a damaged Trust Store.
  readonly notices: readonly string[];
  // The first step of `/reload`: reads the Global Settings File and the Trust Store again, runs
  // every `detect` again and tells the listeners, before the Settings Files and the Extensions
  // load. It returns the new notices.
  refresh(): Promise<readonly string[]>;
}

// Builds the ProjectTrust with its Gated Resources registered and resolves it once.
export async function startInteractiveProjectTrust(
  options: InteractiveProjectTrustOptions,
): Promise<InteractiveProjectTrust> {
  const { home, platform } = options;
  // `defaultProjectTrust` is global-only (ADR 0020 §2, rule 5), and the Settings Manager evaluates
  // the Settings Trust Gate before it resolves any key. So a read-only reader of the Global Settings
  // File gives the value, and the Settings Manager still reports that file's problems once.
  const globalSettings = await SettingsManager.createReadOnly({ home, env: options.env });
  globalSettings.drainErrors();
  const projectTrust = createCodingAgentProjectTrust({
    home,
    repoRoot: options.repoRoot,
    sessionRoot: options.sessionRoot,
    flags: options.flags,
    defaultProjectTrust: () => globalSettings.getSettings().defaultProjectTrust,
    ...(platform === undefined ? {} : { platform }),
  });
  for (const resource of options.resources ?? []) projectTrust.registerResource(resource);
  await projectTrust.refresh();
  return {
    projectTrust,
    notices: projectTrust.drainNotices(),
    async refresh() {
      await globalSettings.reload();
      globalSettings.drainErrors();
      await projectTrust.refresh();
      return projectTrust.drainNotices();
    },
  };
}
