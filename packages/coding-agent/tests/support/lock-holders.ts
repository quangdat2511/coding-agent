// Processes that hold, or once held, the ADR 0016 lock of a file, for the tests of its stale-lock
// recovery with real pids.
import { nodeHostProbes } from "../../src/session-lock.ts";
import { bunLikeShebang } from "./process.ts";

// A child that does nothing until its standard input closes, so its pid is alive meanwhile.
export function startIdleChild() {
  const child = Bun.spawn([...bunLikeShebang, "-e", "await Bun.stdin.text()"], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  return {
    pid: child.pid,
    end: async () => {
      child.stdin.end();
      await child.exited;
    },
  };
}

// The pid of a child that has exited and been reaped.
export async function deadPid(): Promise<number> {
  const child = Bun.spawn([...bunLikeShebang, "-e", ""], {
    env: { PATH: process.env.PATH ?? "" },
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  return child.pid;
}

// The lock record that another process on this host would leave (see `src/settings/lock.ts`).
export const lockRecord = (pid: number): string =>
  JSON.stringify({
    schemaVersion: 1,
    instanceId: "another-process",
    pid,
    hostname: nodeHostProbes.hostname(),
    bootTime: nodeHostProbes.bootTime(),
    acquiredAt: Date.now(),
    token: "another-token",
  });
