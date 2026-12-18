import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  type Stats,
  statSync,
  unwatchFile,
  watch,
  watchFile,
} from "node:fs";
import { lstat, readFile, readlink, stat } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";

const GITDIR_PREFIX = "gitdir: ";
const REFTABLE_HEAD = "ref: refs/heads/.invalid";
const DETACHED_HEAD = "(detached)";
const SYMBOLIC_REF = ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"];
const GIT_OPTIONS = { encoding: "utf8", timeout: 5_000, windowsHide: true } as const;
const REFRESH_DELAY_MS = 500;
const RETRY_DELAY_MS = 5_000;

interface GitCheckout {
  readonly root: string;
  readonly head: string;
  readonly tables: readonly string[];
}

function trimLineEndings(value: string): string {
  return value.replace(/[\r\n]+$/, "");
}

function readGitFile(path: string): string | undefined {
  try {
    if (statSync(path).isFile()) return trimLineEndings(readFileSync(path, "utf8"));
  } catch {}
  return undefined;
}

function findCheckout(root: string): GitCheckout | undefined {
  for (let directory = root; ; directory = dirname(directory)) {
    const dotGit = join(directory, ".git");
    const info = statSync(dotGit, { throwIfNoEntry: false });
    if (info !== undefined) {
      let gitDir = dotGit;
      if (!info.isDirectory()) {
        const gitFile = readGitFile(dotGit);
        if (!gitFile?.startsWith(GITDIR_PREFIX) || gitFile.length === GITDIR_PREFIX.length) {
          return undefined;
        }
        gitDir = resolve(directory, gitFile.slice(GITDIR_PREFIX.length));
      }
      const common = readGitFile(join(gitDir, "commondir"));
      const directories = new Set([gitDir, common ? resolve(gitDir, common) : gitDir]);
      return {
        root: directory,
        head: join(gitDir, "HEAD"),
        // A linked worktree has a private stack for HEAD and shares the repository's branch refs.
        tables: Array.from(directories, (dir) => join(dir, "reftable", "tables.list")),
      };
    }
    if (dirname(directory) === directory) return undefined;
  }
}

function headFromLink(target: string): string | undefined {
  // Older files-backend repositories can store HEAD as a link to its branch.
  const ref = process.platform === "win32" ? target.replaceAll("\\", "/") : target;
  return ref.startsWith("refs/heads/") ? `ref: ${ref}` : undefined;
}

function readInitialHead(path: string): string | undefined {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return headFromLink(readlinkSync(path));
  if (info.isFile()) return trimLineEndings(readFileSync(path, "utf8"));
  return undefined;
}

async function readLiveHead(path: string): Promise<string | undefined> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return headFromLink(await readlink(path));
  if (info.isFile()) return trimLineEndings(await readFile(path, "utf8"));
  return undefined;
}

function branchFromHead(head: string | undefined): string | null {
  const branch = head?.match(/^ref: refs\/heads\/([^\r\n]+)$/)?.[1];
  if (branch !== undefined) return branch;
  return head !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head) ? DETACHED_HEAD : null;
}

export function isWslMount(
  path: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  kernelRelease = release(),
): boolean {
  return (
    platform === "linux" &&
    path.startsWith("/mnt/") &&
    (env.WSL_DISTRO_NAME !== undefined ||
      env.WSL_INTEROP !== undefined ||
      /microsoft/i.test(kernelRelease))
  );
}

function poll(path: string, interval: number, changed: () => void): () => void {
  watchFile(path, { interval, persistent: false }, changed);
  return () => unwatchFile(path, changed);
}

function watchHeadDirectory(
  head: string,
  changed: (resetDebounce?: boolean) => void,
  failed: () => void,
): () => void {
  const watcher = watch(dirname(head), { persistent: false }, (event, filename) => {
    if (filename === null || filename === "HEAD" || filename === "HEAD.lock") {
      changed();
    } else if (event === "rename") {
      // Some backends report only the source name. Check HEAD without extending a pending debounce
      // for unrelated renames, such as frequent updates to the Git index.
      changed(false);
    }
  });
  // FSWatcher emits errors at runtime, but Bun's FSWatcher type omits .on().
  EventEmitter.prototype.on.call(watcher, "error", failed);
  return () => watcher.close();
}

function readSymbolicBranch(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<string | null> {
  return new Promise((done) => {
    execFile("git", SYMBOLIC_REF, { ...GIT_OPTIONS, ...options }, (error, stdout) =>
      done(error ? (error.code === 1 ? DETACHED_HEAD : null) : trimLineEndings(stdout) || null),
    );
  });
}

const branchIo = { watchHeadDirectory, poll, readSymbolicBranch, isWslMount };

interface Connection {
  readonly checkout: GitCheckout;
  readonly directory: Stats;
  stopNative?: () => void;
  stopHeadPoll?: () => void;
  readonly stopTablePolls: Array<() => void>;
}

export function watchGitBranch(
  root: string,
  env: NodeJS.ProcessEnv,
  publish: (branch: string | null) => void,
  overrides?: Partial<typeof branchIo>,
): { dispose(): void } {
  const io = { ...branchIo, ...overrides };
  const lifetime = new AbortController();
  // Resolve the checkout found by the watcher even if the parent shell points Git elsewhere.
  const gitEnv = { ...env };
  delete gitEnv.GIT_DIR;
  delete gitEnv.GIT_WORK_TREE;
  delete gitEnv.GIT_COMMON_DIR;
  let connection: Connection | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let refreshDue = false;
  let refreshing = false;

  function updateTablePolling(active: Connection, reftable: boolean): void {
    if (connection !== active) return;
    if (reftable && active.stopTablePolls.length === 0) {
      for (const table of active.checkout.tables) {
        active.stopTablePolls.push(io.poll(table, 250, () => changed(active)));
      }
    } else if (!reftable) {
      for (const stop of active.stopTablePolls.splice(0)) stop();
    }
  }

  function disconnect(): void {
    const active = connection;
    connection = undefined;
    clearTimeout(debounce);
    debounce = undefined;
    refreshDue = false;
    if (active !== undefined) {
      active.stopNative?.();
      active.stopHeadPoll?.();
      for (const stop of active.stopTablePolls) stop();
    }
  }

  function retryLater(): void {
    clearTimeout(retry);
    retry = setTimeout(() => {
      disconnect();
      connect(false);
    }, RETRY_DELAY_MS);
    retry.unref();
  }

  function reconnectLater(): void {
    disconnect();
    retryLater();
  }

  async function readBranch(active: Connection): Promise<string | null> {
    const { checkout } = active;
    const head = await readLiveHead(checkout.head);
    // A native watcher can keep following the old directory after Git metadata is replaced.
    const directory = await stat(dirname(checkout.head));
    if (connection !== active) return null;
    if (directory.dev !== active.directory.dev || directory.ino !== active.directory.ino) {
      throw new Error("Git metadata directory was replaced");
    }
    updateTablePolling(active, head === REFTABLE_HEAD);
    if (head !== REFTABLE_HEAD) return branchFromHead(head);
    return io.readSymbolicBranch({ cwd: checkout.root, env: gitEnv, signal: lifetime.signal });
  }

  async function refresh(): Promise<void> {
    if (refreshing || !refreshDue || connection === undefined) return;
    refreshDue = false;
    refreshing = true;
    const active = connection;
    try {
      const branch = await readBranch(active);
      if (connection === active) publish(branch);
    } catch {
      if (connection === active) reconnectLater();
    } finally {
      refreshing = false;
      if (refreshDue) void refresh();
    }
  }

  function changed(active: Connection, resetDebounce = true): void {
    if (connection !== active || (!resetDebounce && (debounce !== undefined || refreshDue))) {
      return;
    }
    clearTimeout(debounce);
    refreshDue = false;
    debounce = setTimeout(() => {
      debounce = undefined;
      refreshDue = true;
      void refresh();
    }, REFRESH_DELAY_MS);
    debounce.unref();
  }

  function connect(initial: boolean): void {
    let active: Connection;
    try {
      const checkout = findCheckout(root);
      if (checkout === undefined) {
        publish(null);
        // Only retry discovery for a checkout that was previously found or failed to open.
        if (!initial) reconnectLater();
        return;
      }
      active = { checkout, directory: statSync(dirname(checkout.head)), stopTablePolls: [] };
    } catch {
      if (initial) publish(null);
      reconnectLater();
      return;
    }
    const { checkout } = active;
    connection = active;
    const onChange = (resetDebounce?: boolean) => changed(active, resetDebounce);
    const nativeFailed = () => {
      if (connection !== active) return;
      active.stopNative?.();
      active.stopNative = undefined;
      // Keep the WSL and reftable polling fallbacks active while waiting to reopen fs.watch.
      retryLater();
    };
    try {
      if (io.isWslMount(checkout.head, env) || io.isWslMount(root, env)) {
        active.stopHeadPoll = io.poll(checkout.head, 1_000, onChange);
      }
      active.stopNative = io.watchHeadDirectory(checkout.head, onChange, nativeFailed);
    } catch {
      nativeFailed();
    }

    if (!initial) {
      refreshDue = true;
      void refresh();
      return;
    }

    let head: string | undefined;
    try {
      head = readInitialHead(checkout.head);
    } catch {
      reconnectLater();
      publish(null);
      return;
    }
    if (head !== REFTABLE_HEAD) {
      publish(branchFromHead(head));
      return;
    }
    try {
      updateTablePolling(active, true);
    } catch {
      reconnectLater();
    }
    let branch: string | null;
    try {
      const stdout = execFileSync("git", SYMBOLIC_REF, {
        ...GIT_OPTIONS,
        cwd: checkout.root,
        env: gitEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      branch = trimLineEndings(stdout) || null;
    } catch (error) {
      branch = (error as { status?: number }).status === 1 ? DETACHED_HEAD : null;
    }
    publish(branch);
  }

  connect(true);
  return {
    dispose() {
      disconnect();
      clearTimeout(retry);
      lifetime.abort();
    },
  };
}
