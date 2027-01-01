import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { redactPackageIdentity } from "../diagnostics.ts";
import { canonicalPathKey, isPathWithin } from "../extensions/path-key.ts";
import { DiskSettingsStorage } from "../settings/disk-storage.ts";
import { parsePackageSource } from "./source.ts";

// What Project Trust shows of a repository's Packages before the person decides (ADR 0030 §3.2).
// It reads only. A file that is missing or cannot be read or parsed shows nothing.

export interface RepositoryPackagesOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly platform?: NodeJS.Platform;
}

// The repository is not trusted yet, so what is read of it is bounded.
const MAX_MANIFEST_BYTES = 1_000_000;
const MAX_STORE_DEPTH = 24;
const MAX_STORE_FOLDERS = 2_000;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// The redacted Canonical Identity of each Package, listed sources first.
export async function repositoryPackagePaths(
  options: RepositoryPackagesOptions,
): Promise<readonly string[]> {
  const listed = await listedIdentities(options);
  const installed = await installedIdentities(options);
  return [...new Set([...listed, ...installed])].map((identity) =>
    redactPackageIdentity(identity, {
      repoRoot: options.repoRoot,
      codingAgentHome: options.home,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    }),
  );
}

async function listedIdentities(options: RepositoryPackagesOptions): Promise<string[]> {
  try {
    const storage = new DiskSettingsStorage(options);
    if ((await storage.repoStatus()).sameAsGlobal) return [];
    // The storage refuses a file that leaves the Repository Root.
    const read = await storage.read("repo");
    if (read.kind !== "text") return [];
    const parsed: unknown = JSON.parse(read.text.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed) || !Array.isArray(parsed.packages)) return [];
    return parsed.packages.flatMap((entry) => {
      const source = isRecord(entry) ? entry.source : entry;
      if (typeof source !== "string") return [];
      const result = parsePackageSource(source, {
        scope: "repository",
        repoRoot: options.repoRoot,
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
      return result.ok ? [result.source.canonicalIdentity] : [];
    });
  } catch {
    return [];
  }
}

async function installedIdentities(options: RepositoryPackagesOptions): Promise<string[]> {
  const folder = join(options.repoRoot, ".coding-agent");
  const store = join(folder, "packages");
  let root: string;
  try {
    root = await realpath(options.repoRoot);
    // Run from the home folder, the repository store is the Global one.
    const home = await realpath(options.home).catch(() => options.home);
    const key = (path: string) => canonicalPathKey(path, options.platform);
    if (key(home) === key(await realpath(folder))) return [];
  } catch {
    return [];
  }
  // A link can lead anywhere, such as to `/dev/zero` or to the person's own folders, so each path
  // that is read must still be inside the Repository Root after the links are followed.
  const inside: Inside = async (path) => {
    const real = await realpath(path).catch(() => undefined);
    return real !== undefined && isPathWithin(root, real, options.platform) ? real : undefined;
  };
  const [npm, git] = await Promise.all([
    npmIdentities(join(store, "npm"), inside),
    gitIdentities(join(store, "git"), inside),
  ]);
  return [...npm, ...git];
}

type Inside = (path: string) => Promise<string | undefined>;

// The dependencies of the store's `package.json`, or, when it names none, each folder that is in
// `node_modules`. The folders also hold the dependencies of dependencies, so they are second choice.
async function npmIdentities(store: string, inside: Inside): Promise<string[]> {
  const manifest = await inside(join(store, "package.json"));
  const names = manifest === undefined ? [] : await dependencyNames(manifest);
  const modules = names.length > 0 ? undefined : await inside(join(store, "node_modules"));
  const found = modules === undefined ? names : await moduleNames(modules);
  return found.map((name) => `npm:${name.toLowerCase()}`);
}

async function dependencyNames(path: string): Promise<string[]> {
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > MAX_MANIFEST_BYTES) return [];
    const text = await readFile(path, "utf8");
    const manifest: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!isRecord(manifest) || !isRecord(manifest.dependencies)) return [];
    return Object.keys(manifest.dependencies);
  } catch {
    return [];
  }
}

// A link is neither a folder nor a file here, so nothing below the start follows one.
async function entriesIn(path: string) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return {
    folders: entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(),
    hasFile: entries.some((entry) => entry.isFile()),
    hasGit: entries.some((entry) => entry.name === ".git"),
  };
}

async function moduleNames(modules: string): Promise<string[]> {
  const { folders } = await entriesIn(modules);
  const names: string[] = [];
  for (const name of folders.filter((folder) => !folder.startsWith("."))) {
    if (!name.startsWith("@")) names.push(name);
    else {
      const scoped = await entriesIn(join(modules, name));
      const children = scoped.folders.filter((child) => !child.startsWith("."));
      names.push(...children.map((child) => `${name}/${child}`));
    }
  }
  return names;
}

// Below `git/<host>/<owner>/`, a folder is a package when it holds `.git`, or holds files and no
// folder. Any other is part of a path, so a stray file such as `.DS_Store` hides nothing.
async function gitIdentities(store: string, inside: Inside): Promise<string[]> {
  const start = await inside(store);
  if (start === undefined) return [];
  const found: string[] = [];
  const pending: string[][] = [[]];
  for (let visited = 0; visited < MAX_STORE_FOLDERS; visited += 1) {
    const segments = pending.shift();
    if (segments === undefined) break;
    const { folders, hasFile, hasGit } = await entriesIn(join(start, ...segments));
    if (segments.length >= 3 && (hasGit || (hasFile && folders.length === 0))) {
      const [host = "", ...path] = segments;
      found.push(`git:${[host.toLowerCase(), ...path].join("/")}`);
    } else if (segments.length < MAX_STORE_DEPTH) {
      const below = folders.filter((name) => name !== ".git");
      pending.push(...below.map((name) => [...segments, name]));
    }
  }
  return found;
}
