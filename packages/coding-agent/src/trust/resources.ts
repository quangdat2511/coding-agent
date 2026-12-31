import { join } from "node:path";
import { createDirectoryDiscoverySource } from "../extensions/discovery.ts";
import { repositoryPackagePaths } from "../packages/detect.ts";
import type { DefaultProjectTrust } from "../settings/default-project-trust.ts";
import { DiskSettingsStorage } from "../settings/disk-storage.ts";
import {
  createProjectTrust,
  type GatedResource,
  type ProjectTrustFlags,
  type ProjectTrustService,
} from "./project-trust.ts";
import { DiskTrustStore } from "./store.ts";

// The Gated Resources that Coding Agent registers itself (ADR 0020 §1, §5).

// Repository Extensions: the candidates that discovery finds in `<root>/.coding-agent/extensions/`,
// before any trust decision, so the Trust dialog can list what trusting would load.
export function repositoryExtensionsResource(
  platform: NodeJS.Platform = process.platform,
): GatedResource {
  return {
    id: "extensions",
    label: "Repository Extensions",
    async detect(repoRoot) {
      const source = createDirectoryDiscoverySource({
        name: "repo-local",
        directory: join(repoRoot, ".coding-agent", "extensions"),
        source: "repo",
        repoRoot,
        platform,
      });
      const { candidates } = await source.discover();
      return candidates.map(({ entryPath }) => entryPath);
    },
  };
}

// The Repository Settings File, when it is there and is not the Global Settings File itself.
export function repositorySettingsResource(options: {
  readonly home: string;
  readonly platform?: NodeJS.Platform;
}): GatedResource {
  return {
    id: "settings",
    label: "Repository Settings File",
    async detect(repoRoot) {
      const storage = new DiskSettingsStorage({ ...options, repoRoot });
      const status = await storage.repoStatus();
      return status.exists && !status.sameAsGlobal && storage.repo !== undefined
        ? [storage.repo.path]
        : [];
    },
  };
}

// The Packages that the Repository Settings File lists or that are already in the repository's
// package store (ADR 0030 §3.2). No setting is applied here.
export function repositoryPackagesResource(options: {
  readonly home: string;
  readonly platform?: NodeJS.Platform;
}): GatedResource {
  return {
    id: "packages",
    label: "Repository Packages",
    detect: (repoRoot) => repositoryPackagePaths({ ...options, repoRoot }),
  };
}

export interface CodingAgentProjectTrustOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly sessionRoot?: string;
  readonly flags?: ProjectTrustFlags;
  readonly defaultProjectTrust: () => DefaultProjectTrust;
  readonly platform?: NodeJS.Platform;
}

// The ProjectTrust of an interactive process, over the Trust Store in CODING_AGENT_HOME, with
// `"extensions"`, `"settings"` and `"packages"` registered. Other features register theirs before `refresh()`.
export function createCodingAgentProjectTrust(
  options: CodingAgentProjectTrustOptions,
): ProjectTrustService {
  const { home, platform } = options;
  const projectTrust = createProjectTrust({
    repoRoot: options.repoRoot,
    ...(options.sessionRoot === undefined ? {} : { sessionRoot: options.sessionRoot }),
    store: new DiskTrustStore({ home, ...(platform === undefined ? {} : { platform }) }),
    ...(options.flags === undefined ? {} : { flags: options.flags }),
    defaultProjectTrust: options.defaultProjectTrust,
    ...(platform === undefined ? {} : { platform }),
  });
  projectTrust.registerResource(repositoryExtensionsResource(platform));
  projectTrust.registerResource(
    repositorySettingsResource({ home, ...(platform === undefined ? {} : { platform }) }),
  );
  projectTrust.registerResource(
    repositoryPackagesResource({ home, ...(platform === undefined ? {} : { platform }) }),
  );
  return projectTrust;
}
