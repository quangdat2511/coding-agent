// A child process that takes one Session lock, for the tests of ADR 0009 §10 that need real
// processes. Arguments: CODING_AGENT_HOME, the Repository Root, the Session id, and the epoch ms to
// wait for, so racing children try at the same moment. It prints the outcome as one JSON line,
// then holds the lock until its standard input closes, and exits without releasing it.
import { createSessionLocks } from "../../src/session-lock.ts";

const [home, repoRoot, sessionId, startAt] = process.argv.slice(2);
if (home === undefined || repoRoot === undefined || sessionId === undefined) {
  process.stderr.write("usage: take-session-lock.ts <home> <repo-root> <session-id> [start-at]\n");
  process.exit(2);
}

const start = Number(startAt ?? 0);
// A busy wait, since a timer would add its own scheduling delay to the race.
while (Date.now() < start) {}

const taken = await createSessionLocks({ home, repoRoot }).acquire(sessionId);
process.stdout.write(
  `${JSON.stringify(
    taken.ok
      ? { outcome: "acquired", pid: process.pid }
      : {
          outcome: taken.code,
          pid: process.pid,
          ownerPid: taken.code === "held" ? taken.owner?.pid : undefined,
        },
  )}\n`,
);
await Bun.stdin.text();
