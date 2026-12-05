import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shownPath } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal } from "./support/platform.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  startOnTerminal,
  withTemporaryDirectory,
} from "./support/process.ts";
import { anyAge, candidateRowsOf } from "./support/session-candidates.ts";
import {
  headerLine,
  promptLine,
  runLines,
  SAVED_SESSION_ID,
  writeSessionLines,
} from "./support/session-file.ts";

const command = (...flags: string[]) => [
  ...bunLikeShebang,
  join(import.meta.dir, "..", "src", "cli.ts"),
  ...["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model],
  ...flags,
];

interface Roots {
  // Neither root: a folder to start from.
  readonly folder: string;
  readonly shop: string;
  readonly api: string;
  readonly home: string;
}

// Two Repository Roots that share one CODING_AGENT_HOME.
const withTwoRoots = (body: (roots: Roots, env: Record<string, string>) => Promise<void>) =>
  withTemporaryDirectory(async (folder) => {
    const shop = join(folder, "shop");
    const api = join(folder, "api");
    await mkdir(shop);
    await mkdir(api);
    const home = join(folder, "agent-home");
    await body(
      { folder, shop, api, home },
      {
        GOOGLE_API_KEY: "sk-test-credential-value",
        CODING_AGENT_HOME: home,
        CODING_AGENT_OFFLINE: "1",
      },
    );
  });

const save = (home: string, root: string, sessionId: string, objective: string, minute = "11:00") =>
  writeSessionLines(sessionsFolder(home, root), sessionId, [
    headerLine(sessionId, root),
    promptLine(),
    ...runLines("run-1", objective, minute),
  ]);

async function waitForOutput(
  { child, output }: ReturnType<typeof startOnTerminal>,
  text: string,
): Promise<void> {
  for (const end = Date.now() + 15_000; !output().includes(text); await Bun.sleep(20)) {
    if (Date.now() > end) {
      throw new Error(`no "${text}" (exit code ${child.exitCode}):\n${output()}`);
    }
  }
}

describe("coding-agent --session as a real process", () => {
  it("exits 2 when no Repository Root has the Session, and creates nothing", async () => {
    await withTwoRoots(async ({ shop, api, home }, env) => {
      await save(home, api, "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b", "add retry to fetch");

      const { exitCode, stdout, stderr } = await runProcess(command("--session", "0b8f"), {
        cwd: shop,
        env,
      });

      expect(stderr).toBe("coding-agent: No Session 0b8f in any Repository Root\n");
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(existsSync(sessionsFolder(home, shop))).toBe(false);
    });
  });

  it("lists the candidates of an id that starts a Session in each root", async () => {
    await withTwoRoots(async ({ folder, shop, api, home }, env) => {
      await save(home, shop, SAVED_SESSION_ID, "fix login redirect", "11:00");
      await save(home, api, "0b8f9999-4c1d-4e5f-9a6b-7c8d9e0f1a2b", "add retry to fetch", "12:00");

      const { exitCode, stderr } = await runProcess(command("--session", "0b8f"), {
        cwd: folder,
        env,
      });

      expect(firstLine(stderr)).toBe(
        "coding-agent: Session 0b8f is ambiguous. The candidates are:",
      );
      expect(candidateRowsOf(stderr)).toEqual([
        ["0b8f9999", '"add retry to fetch"', shownPath(api, homedir()), anyAge],
        ["0b8f7a2e", '"fix login redirect"', shownPath(shop, homedir()), anyAge],
      ]);
      expect(exitCode).toBe(2);
    });
  });

  it("names the other root when --repo-root names one without the Session", async () => {
    await withTwoRoots(async ({ folder, shop, api, home }, env) => {
      await save(home, api, SAVED_SESSION_ID, "fix login redirect");

      const { exitCode, stderr } = await runProcess(
        command("--repo-root", shop, "--session", "0B8F7A2E"),
        { cwd: folder, env },
      );

      expect(firstLine(stderr)).toBe(
        `coding-agent: No Session 0B8F7A2E in ${shownPath(shop, homedir())}. ` +
          "Found in other Repository Roots:",
      );
      expect(candidateRowsOf(stderr)).toEqual([
        ["0b8f7a2e", '"fix login redirect"', shownPath(api, homedir()), anyAge],
      ]);
      expect(exitCode).toBe(2);
    });
  });

  it.skipIf(noPseudoTerminal)(
    "opens the other root's Session in that root, and prints the resume line at exit",
    async () => {
      await withTwoRoots(async ({ shop, api, home }, env) => {
        await save(home, api, SAVED_SESSION_ID, "fix login redirect");
        const started = startOnTerminal(command("--session", "0b8f"), { cwd: shop, env });
        try {
          await waitForOutput(started, "Done.");
          expect(started.output()).toContain("fix login redirect");
          expect(existsSync(join(sessionsFolder(home, api), `${SAVED_SESSION_ID}.lock`))).toBe(
            true,
          );
          expect(existsSync(sessionsFolder(home, shop))).toBe(false);

          started.child.kill("SIGTERM");
          expect(await started.child.exited).toBe(130);
          await waitForOutput(
            started,
            'Session "fix login redirect" saved. Resume: coding-agent --session 0b8f7a2e',
          );
        } finally {
          started.child.kill("SIGKILL");
          await started.child.exited;
        }
      });
    },
    30_000,
  );
});
