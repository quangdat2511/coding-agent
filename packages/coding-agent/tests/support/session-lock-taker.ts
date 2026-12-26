import { join } from "node:path";
import { bunLikeShebang } from "./process.ts";

const takeLock = join(import.meta.dir, "take-session-lock.ts");

export interface LockOutcome {
  readonly outcome: "acquired" | "held" | "failed";
  readonly pid: number;
}

// A child that takes the lock at `startAt` and holds it until its standard input closes.
export function startLockTaker(home: string, root: string, sessionId: string, startAt = 0) {
  const child = Bun.spawn([...bunLikeShebang, takeLock, home, root, sessionId, String(startAt)], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const outcome = (async (): Promise<LockOutcome> => {
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) {
        const stderr = await new Response(child.stderr).text();
        throw new Error(`the taker ended without an outcome: ${text}${stderr}`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text.split("\n")[0] ?? "") as LockOutcome;
  })();
  const finish = async () => {
    child.stdin.end();
    await child.exited;
  };
  return { child, outcome, finish };
}
