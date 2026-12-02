import { describe, expect, it } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  createSessionLocks,
  judgeLock,
  killProbe,
  type LockRecord,
  nodeHostProbes,
} from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal, noSignalHandlers } from "./support/platform.ts";
import { bunLikeShebang, withTemporaryDirectory } from "./support/process.ts";

// ADR 0009 §10: the Session lock with real Bun processes and real files, with CODING_AGENT_HOME in
// a temporary folder. CI runs them on Linux and Windows for each pull request, and on macOS after
// each push to main.

const takeLock = join(import.meta.dir, "support", "take-session-lock.ts");
const bin = join(import.meta.dir, "..", "src", "cli.ts");
const SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

interface Outcome {
  readonly outcome: "acquired" | "held" | "failed";
  readonly pid: number;
}

// A child that takes the lock at `startAt` and holds it until its standard input closes.
function startTaker(home: string, root: string, startAt = 0) {
  const child = Bun.spawn([...bunLikeShebang, takeLock, home, root, SESSION_ID, String(startAt)], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const outcome = (async (): Promise<Outcome> => {
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) {
        const stderr = await new Response(child.stderr).text();
        throw new Error(`the taker ended without an outcome: ${text}${stderr}`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text.split("\n")[0] ?? "") as Outcome;
  })();
  const finish = async () => {
    child.stdin.end();
    await child.exited;
  };
  return { child, outcome, finish };
}

const lockPath = (home: string, root: string) =>
  join(sessionsFolder(home, root), `${SESSION_ID}.lock`);

// A reaped child's PID, which no process holds until the system reuses it.
async function reapedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return child.pid;
}

const RACERS = 8;

describe("the Session lock across processes", () => {
  it(`gives one lock to exactly one of ${RACERS} racing processes`, async () => {
    await withTemporaryDirectory(async (home) => {
      const root = join(home, "shop");
      // Far enough ahead that every child has started and is waiting.
      const startAt = Date.now() + 1_500;
      const takers = Array.from({ length: RACERS }, () => startTaker(home, root, startAt));
      try {
        const outcomes = await Promise.all(takers.map((taker) => taker.outcome));
        expect(outcomes.filter(({ outcome }) => outcome === "acquired")).toHaveLength(1);
        expect(outcomes.filter(({ outcome }) => outcome === "held")).toHaveLength(RACERS - 1);
        const winner = outcomes.find(({ outcome }) => outcome === "acquired");
        const written = JSON.parse(await Bun.file(lockPath(home, root)).text()) as LockRecord;
        expect(written.pid).toBe(winner?.pid ?? -1);
      } finally {
        await Promise.all(takers.map((taker) => taker.finish()));
      }
    });
  }, 30_000);

  it("judges the lock of a holder killed with SIGKILL stale, and takes it over", async () => {
    await withTemporaryDirectory(async (home) => {
      const root = join(home, "shop");
      const holder = startTaker(home, root);
      expect((await holder.outcome).outcome).toBe("acquired");

      // While the holder lives, its lock is held.
      const held = await createSessionLocks({ home, repoRoot: root }).acquire(SESSION_ID);
      expect(held).toMatchObject({ ok: false, code: "held", owner: { pid: holder.child.pid } });

      holder.child.kill("SIGKILL");
      await holder.child.exited;
      expect(await Bun.file(lockPath(home, root)).exists()).toBe(true);

      const taken = await createSessionLocks({ home, repoRoot: root }).acquire(SESSION_ID);
      expect(taken.ok).toBe(true);
      const written = JSON.parse(await Bun.file(lockPath(home, root)).text()) as LockRecord;
      expect(written.pid).toBe(process.pid);
      if (taken.ok) taken.lock.release();
    });
  }, 30_000);

  it("gives a stale lock to one of two racing reclaimers", async () => {
    await withTemporaryDirectory(async (home) => {
      const root = join(home, "shop");
      const stale: LockRecord = {
        schemaVersion: 1,
        instanceId: crypto.randomUUID(),
        pid: await reapedPid(),
        hostname: hostname(),
        bootTime: nodeHostProbes.bootTime(),
        repoRoot: root,
        sessionId: SESSION_ID,
        acquiredAt: Date.now(),
      };
      await mkdir(sessionsFolder(home, root), { recursive: true });
      await writeFile(lockPath(home, root), JSON.stringify(stale));

      const startAt = Date.now() + 1_500;
      const reclaimers = [startTaker(home, root, startAt), startTaker(home, root, startAt)];
      try {
        const outcomes = await Promise.all(reclaimers.map((taker) => taker.outcome));
        expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual(["acquired", "held"]);
        // The guard is gone and the lock is the winner's.
        expect(await readdir(sessionsFolder(home, root))).toEqual([`${SESSION_ID}.lock`]);
        const written = JSON.parse(await Bun.file(lockPath(home, root)).text()) as LockRecord;
        const winner = outcomes.find(({ outcome }) => outcome === "acquired");
        expect(written.pid).toBe(winner?.pid ?? -1);
      } finally {
        await Promise.all(reclaimers.map((taker) => taker.finish()));
      }
    });
  }, 30_000);

  it("reports ESRCH from kill(pid, 0) for a reaped child", async () => {
    const pid = await reapedPid();

    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(killProbe(pid)).toBe("ESRCH");
    expect(killProbe(process.pid)).toBe("signalled");
  });

  it("judges a reaped child's lock stale through the real probes", async () => {
    const record: LockRecord = {
      schemaVersion: 1,
      instanceId: crypto.randomUUID(),
      pid: await reapedPid(),
      hostname: hostname(),
      bootTime: nodeHostProbes.bootTime(),
      repoRoot: "/shop",
      sessionId: SESSION_ID,
      acquiredAt: Date.now(),
    };
    const judged = judgeLock(JSON.stringify(record), {
      kill: killProbe,
      hostname: hostname(),
      bootTime: nodeHostProbes.bootTime(),
      now: Date.now(),
      mtimeMs: Date.now(),
      pid: process.pid,
      instanceId: crypto.randomUUID(),
    });
    expect(judged).toEqual({ state: "stale" });
  });

  // Windows cannot raise SIGHUP in another process: Bun ends the child at once, so no handler
  // runs. The interactive path needs a terminal, which Bun opens for a child only on POSIX.
  // Closing the terminal makes the kernel send SIGHUP, and the TUI then unmounts onto a terminal
  // that is gone, as when a person closes the window.
  it.skipIf(noSignalHandlers || noPseudoTerminal)(
    "releases the interactive path's lock when its terminal closes (SIGHUP) and exits 130",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        const home = join(cwd, "agent-home");
        let output = "";
        const decoder = new TextDecoder();
        const child = Bun.spawn(
          [bin, "--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model],
          {
            cwd,
            env: {
              PATH: process.env.PATH ?? "",
              GOOGLE_API_KEY: "sk-test-credential-value",
              CODING_AGENT_HOME: home,
            },
            terminal: {
              cols: 100,
              rows: 30,
              data(_terminal: unknown, data: Uint8Array) {
                output += decoder.decode(data, { stream: true });
              },
            },
          } as Parameters<typeof Bun.spawn>[1],
        );
        const locks = async () => {
          try {
            return (await readdir(join(home, "sessions"), { recursive: true })).filter((name) =>
              String(name).endsWith(".lock"),
            );
          } catch {
            return [];
          }
        };
        try {
          // The idle state in the top border shows on every platform; the key hints differ.
          for (const end = Date.now() + 15_000; !output.includes("● idle"); ) {
            if (child.exitCode !== null || Date.now() > end) {
              throw new Error(`no first frame (exit code ${child.exitCode}):\n${output}`);
            }
            await Bun.sleep(20);
          }
          expect(await locks()).toHaveLength(1);

          (child as unknown as { terminal?: { close(): void } }).terminal?.close();

          expect(await child.exited).toBe(130);
          expect(await locks()).toEqual([]);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      });
    },
    30_000,
  );
});
