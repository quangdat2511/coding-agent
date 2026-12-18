import { describe, expect, it } from "bun:test";
import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isWslMount, watchGitBranch } from "../src/git-branch-watcher.ts";
import { waitFor } from "./support/fake-tui.ts";
import { git, initRepository } from "./support/git.ts";
import { noUnusualFileNames, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

async function writeHead(directory: string, text: string) {
  const temporary = join(directory, "HEAD.lock");
  await writeFile(temporary, `${text}\n`);
  await rename(temporary, join(directory, "HEAD"));
}

const gitVersion = await git(import.meta.dir, "--version");
const [, major = "0", minor = "0"] = /git version (\d+)\.(\d+)/.exec(gitVersion) ?? [];
// Git before 2.45 has no reftable backend.
const noReftable = Number(major) < 2 || (Number(major) === 2 && Number(minor) < 45);
const noSymlinks = await symlinksDisallowed();

describe("the Git branch watcher", () => {
  it("reports null outside a Git checkout", async () => {
    await withTemporaryDirectory(async (root) => {
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch));
      try {
        expect(branches).toEqual([null]);
      } finally {
        watcher.dispose();
      }
    });
  });

  it("discovers a linked worktree from a nested directory and follows its own HEAD", async () => {
    await withTemporaryDirectory(async (root) => {
      const repo = join(root, "repo");
      const worktree = join(root, "worktree");
      const nested = join(worktree, "packages", "ai");
      await mkdir(repo);
      await initRepository(repo);
      await git(repo, "worktree", "add", "-b", "feature/login", worktree);

      const branches: Array<string | null> = [];
      // An unusable PATH makes this test fail if the files backend starts using Git.
      const watcher = watchGitBranch(nested, { PATH: root }, (branch) => branches.push(branch));
      try {
        expect(branches).toEqual(["feature/login"]);
        const unicodeBranch = "feature/space\u2028end\u00a0";
        await git(worktree, "switch", "-c", unicodeBranch);
        await waitFor(
          () => branches.at(-1) !== "feature/login",
          "the linked worktree's new branch",
        );
        expect(branches.at(-1)).toBe(unicodeBranch);
        await git(worktree, "switch", "--detach");
        await waitFor(
          () => branches.at(-1) === "(detached)",
          "the linked worktree's detached HEAD",
        );
        expect(await git(repo, "branch", "--show-current")).toBe("main");
      } finally {
        watcher.dispose();
      }
    });
  });

  it("resolves a relative gitdir without a commondir", async () => {
    await withTemporaryDirectory(async (root) => {
      const metadata = join(root, "metadata");
      const submodule = join(root, "submodule");
      await mkdir(metadata);
      await mkdir(submodule);
      await writeFile(join(submodule, ".git"), "gitdir: ../metadata\r\n");
      await writeHead(metadata, "ref: refs/heads/topic");
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(submodule, process.env, (branch) => branches.push(branch));
      try {
        expect(branches).toEqual(["topic"]);
      } finally {
        watcher.dispose();
      }
    });
  });

  it.skipIf(noUnusualFileNames)("preserves a newline in the gitdir pointer", async () => {
    await withTemporaryDirectory(async (root) => {
      const repo = join(root, "line\nbreak");
      const worktree = join(root, "worktree");
      await mkdir(repo);
      await initRepository(repo);
      await git(repo, "worktree", "add", "-b", "topic", worktree);
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(worktree, process.env, (branch) => branches.push(branch));
      try {
        expect(branches).toEqual(["topic"]);
      } finally {
        watcher.dispose();
      }
    });
  });

  it.skipIf(noSymlinks)("reads a symbolic link HEAD as a branch", async () => {
    await withTemporaryDirectory(async (root) => {
      await initRepository(root);
      const head = join(root, ".git", "HEAD");
      await unlink(head);
      await symlink("refs/heads/main", head, "file");
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch));
      try {
        expect(branches).toEqual(["main"]);
      } finally {
        watcher.dispose();
      }
    });
  });

  it("sees an atomic HEAD replacement during unrelated metadata renames", async () => {
    await withTemporaryDirectory(async (root) => {
      await initRepository(root);
      const metadata = join(root, ".git");
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch));
      let keepRenaming = true;
      const renames = (async () => {
        while (keepRenaming) {
          const lock = join(metadata, "unrelated.lock");
          await writeFile(lock, "");
          await rename(lock, join(metadata, "unrelated"));
          await Bun.sleep(75);
        }
      })();
      try {
        const temporary = join(metadata, "replacement");
        await writeFile(temporary, "ref: refs/heads/replaced\n");
        await rename(temporary, join(metadata, "HEAD"));
        await waitFor(
          () => branches.at(-1) === "replaced",
          "the replaced HEAD during other renames",
        );
      } finally {
        keepRenaming = false;
        watcher.dispose();
        await renames;
      }
    });
  }, 10_000);

  it.skipIf(noReftable)(
    "polls a reftable linked worktree's own tables.list and resolves branch and detached HEAD",
    async () => {
      await withTemporaryDirectory(async (root) => {
        const repo = join(root, "repo");
        const worktree = join(root, "worktree");
        await mkdir(repo);
        await git(repo, "init", "--ref-format=reftable", "-b", "main");
        await git(repo, "commit", "--allow-empty", "-m", "initial");
        await git(repo, "worktree", "add", "-b", "topic", worktree);
        const branches: Array<string | null> = [];
        const watcher = watchGitBranch(worktree, process.env, (branch) => branches.push(branch));
        try {
          expect(branches).toEqual(["topic"]);
          await git(worktree, "switch", "--detach");
          await waitFor(() => branches.at(-1) === "(detached)", "the reftable detached HEAD");
          await git(worktree, "switch", "topic");
          await waitFor(() => branches.at(-1) === "topic", "the reftable branch");
        } finally {
          watcher.dispose();
        }
      });
    },
    15_000,
  );

  it("debounces changes, runs one refresh at a time, and discards work on disposal", async () => {
    await withTemporaryDirectory(async (root) => {
      const metadata = join(root, ".git");
      await mkdir(metadata);
      await writeHead(metadata, "ref: refs/heads/.invalid");
      let changed = () => {};
      const refreshes: Array<{
        readonly signal: AbortSignal | undefined;
        readonly finish: (branch: string) => void;
      }> = [];
      const updates: Array<string | null> = [];
      const stopped: string[] = [];
      const watcher = watchGitBranch(root, process.env, (branch) => updates.push(branch), {
        watchHeadDirectory: (_head, onChange) => {
          changed = onChange;
          return () => stopped.push("directory");
        },
        poll: (path, interval) => {
          expect(path).toBe(join(metadata, "reftable", "tables.list"));
          expect(interval).toBe(250);
          return () => stopped.push("tables");
        },
        readSymbolicBranch: ({ signal }) => {
          const { promise, resolve } = Promise.withResolvers<string>();
          refreshes.push({ signal, finish: resolve });
          return promise;
        },
      });
      try {
        changed();
        changed();
        expect(refreshes).toHaveLength(0);
        await waitFor(() => refreshes.length === 1, "the first debounced refresh");
        changed();
        changed();
        await Bun.sleep(600);
        expect(refreshes).toHaveLength(1);
        refreshes[0]?.finish("first");
        await waitFor(() => refreshes.length === 2, "one coalesced refresh");
        expect(updates.at(-1)).toBe("first");
        changed();
        watcher.dispose();
        expect(stopped).toEqual(["directory", "tables"]);
        expect(refreshes[1]?.signal?.aborted).toBe(true);
        refreshes[1]?.finish("after disposal");
        await Bun.sleep(600);
        expect(updates.at(-1)).toBe("first");
        expect(refreshes).toHaveLength(2);
      } finally {
        watcher.dispose();
      }
    });
  });

  it("keeps polling a WSL checkout when native directory watching is unavailable", async () => {
    await withTemporaryDirectory(async (root) => {
      await initRepository(root);
      let pollTick = () => {};
      let stopped = false;
      const branches: Array<string | null> = [];
      const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch), {
        isWslMount: () => true,
        watchHeadDirectory: () => {
          throw new Error("native watch unavailable");
        },
        poll: (path, interval, changed) => {
          expect(path).toBe(join(root, ".git", "HEAD"));
          expect(interval).toBe(1_000);
          pollTick = changed;
          return () => {
            stopped = true;
          };
        },
      });
      try {
        expect(branches).toEqual(["main"]);
        await writeHead(join(root, ".git"), "ref: refs/heads/polled");
        pollTick();
        await waitFor(() => branches.at(-1) === "polled", "a WSL poll update");
      } finally {
        watcher.dispose();
      }
      expect(stopped).toBe(true);
    });
  });

  it("restarts reftable polling after a transient HEAD read failure", async () => {
    await withTemporaryDirectory(async (root) => {
      const metadata = join(root, ".git");
      const head = join(metadata, "HEAD");
      const reftableHead = "ref: refs/heads/.invalid";
      await mkdir(metadata);
      await writeHead(metadata, reftableHead);

      const branches: Array<string | null> = [];
      let changed = () => {};
      let tablesChanged = () => {};
      let activePolls = 0;
      let branch = "recovered";
      const watcher = watchGitBranch(root, process.env, (value) => branches.push(value), {
        watchHeadDirectory: (_head, onChange) => {
          changed = onChange;
          return () => {};
        },
        poll: (_path, _interval, onChange) => {
          tablesChanged = onChange;
          activePolls++;
          return () => activePolls--;
        },
        readSymbolicBranch: async () => branch,
      });
      try {
        expect(activePolls).toBe(1);
        await unlink(head);
        changed();
        await waitFor(() => activePolls === 0, "teardown after the failed read");
        await writeHead(metadata, reftableHead);
        await waitFor(() => branches.at(-1) === "recovered", "the retried reftable watcher", 6_000);
        expect(activePolls).toBe(1);
        branch = "after-recovery";
        tablesChanged();
        await waitFor(() => branches.at(-1) === "after-recovery", "the next reftable poll update");
      } finally {
        watcher.dispose();
      }
      expect(activePolls).toBe(0);
    });
  }, 10_000);

  // This reproduces the Linux native watcher staying attached to the old directory inode.
  it.skipIf(process.platform !== "linux")(
    "reattaches when the metadata directory is replaced before the debounce expires",
    async () => {
      await withTemporaryDirectory(async (root) => {
        const metadata = join(root, ".git");
        const replacement = join(root, "replacement");
        await mkdir(metadata);
        await writeHead(metadata, "ref: refs/heads/before");
        await mkdir(replacement);
        await writeHead(replacement, "ref: refs/heads/replacement");

        const branches: Array<string | null> = [];
        const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch));
        try {
          expect(branches).toEqual(["before"]);
          await rename(metadata, join(root, "old"));
          await rename(replacement, metadata);
          await waitFor(() => branches.at(-1) === "replacement", "watcher reattachment", 7_000);
          await writeHead(metadata, "ref: refs/heads/after");
          await waitFor(
            () => branches.at(-1) === "after",
            "an update in the new metadata directory",
          );
        } finally {
          watcher.dispose();
        }
      });
    },
    10_000,
  );

  it("tears down a failed watcher and rereads HEAD after the five-second retry", async () => {
    await withTemporaryDirectory(async (root) => {
      await initRepository(root);
      const branches: Array<string | null> = [];
      let failed = () => {};
      let watching = 0;
      const watcher = watchGitBranch(root, process.env, (branch) => branches.push(branch), {
        watchHeadDirectory: (_head, _changed, onError) => {
          watching++;
          failed = onError;
          return () => watching--;
        },
      });
      try {
        expect(branches).toEqual(["main"]);
        expect(watching).toBe(1);
        failed();
        expect(watching).toBe(0);
        await writeHead(join(root, ".git"), "ref: refs/heads/after-error");
        await Bun.sleep(600);
        expect(branches).toEqual(["main"]);
        expect(watching).toBe(0);
        await waitFor(() => branches.at(-1) === "after-error", "the retried watcher", 6_000);
        expect(watching).toBe(1);
      } finally {
        watcher.dispose();
      }
      expect(watching).toBe(0);
    });
  }, 10_000);
});

describe("WSL mount detection", () => {
  it("selects polling on Windows mounts, including WSL with interop disabled", () => {
    expect(isWslMount("/mnt/c/src/.git/HEAD", {}, "linux", "5.15-microsoft-standard")).toBe(true);
    expect(isWslMount("/mnt/d/src", { WSL_DISTRO_NAME: "Ubuntu" }, "linux", "custom")).toBe(true);
    expect(isWslMount("/home/dev/project", { WSL_INTEROP: "socket" }, "linux", "custom")).toBe(
      false,
    );
    expect(isWslMount("/mnt/c/src", {}, "linux", "6.12-generic")).toBe(false);
    expect(isWslMount("/mnt/c/src", { WSL_INTEROP: "socket" }, "win32", "11")).toBe(false);
  });
});
