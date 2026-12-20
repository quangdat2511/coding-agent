import { describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nodeHostProbes } from "../../src/session-lock.ts";
import { SETTINGS_LOCK_WAIT_MS } from "../../src/settings/lock.ts";
import { SettingsManager } from "../../src/settings/manager.ts";
import { onWindows } from "../support/platform.ts";
import { bunLikeShebang, runProcess } from "../support/process.ts";
import { type SettingsLayout, withSettingsLayout } from "./support.ts";

// ADR 0016 §2.2 and its unrun assumptions: the `wx` lock of a Settings File with real Bun
// processes, both run by Bun and compiled with `bun build --compile`, and real files. CI runs them
// on Linux and Windows for each pull request, and on macOS after each push to main. On Windows the
// writes also go through the real rename, with its retries on EPERM, EBUSY and EACCES.

const writer = join(import.meta.dir, "..", "support", "write-settings.ts");
const PROCESS_TEST_MS = 30_000;
// `bun build --compile` takes several seconds, most on Windows.
const COMPILED_TEST_MS = 90_000;

// The flags of the shipped executable (see `packages/coding-agent/README.md`), so the compiled
// writer runs as the Coding Agent does.
async function compileWriter(directory: string): Promise<readonly string[]> {
  const outfile = join(directory, onWindows ? "write-settings.exe" : "write-settings");
  const build = await runProcess([
    process.execPath,
    "build",
    writer,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--compile-autoload-package-json",
    "--outfile",
    outfile,
  ]);
  if (build.exitCode !== 0) throw new Error(`bun build --compile failed:\n${build.stderr}`);
  return [outfile];
}

// How a writer child starts. Each gets the temporary folder of its test, beside the layout.
const writerLaunches = [
  {
    name: "run by Bun",
    command: async (): Promise<readonly string[]> => [...bunLikeShebang, writer],
    timeout: PROCESS_TEST_MS,
  },
  { name: "compiled into an executable", command: compileWriter, timeout: COMPILED_TEST_MS },
];

type Change = readonly [key: string, value: unknown, scope: "global" | "repo"];

interface WriterResult {
  readonly persisted: readonly boolean[];
  readonly errors: readonly string[];
}

// Reads the child's standard output one line at a time.
function lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return async (): Promise<string> => {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`the child ended before a full line: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
    const end = text.indexOf("\n");
    const line = text.slice(0, end);
    text = text.slice(end + 1);
    return line;
  };
}

function startWriter(
  command: readonly string[],
  { home, repoRoot }: SettingsLayout,
  changes: readonly Change[],
) {
  const child = Bun.spawn([...command, home, repoRoot, JSON.stringify(changes)], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const next = lines(child.stdout);
  const failure = async (error: unknown): Promise<never> => {
    const stderr = await new Response(child.stderr).text();
    throw new Error(`${String(error)}\n${stderr}`);
  };
  return {
    ready: next().catch(failure),
    go: () => {
      child.stdin.write("go\n");
      child.stdin.flush();
    },
    result: async (): Promise<WriterResult> => {
      const line = await next().catch(failure);
      await child.exited;
      return JSON.parse(line) as WriterResult;
    },
  };
}

// A child that does nothing until its standard input closes, so its pid is alive meanwhile.
function startIdleChild() {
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
async function deadPid(): Promise<number> {
  const child = Bun.spawn([...bunLikeShebang, "-e", ""], {
    env: { PATH: process.env.PATH ?? "" },
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  return child.pid;
}

// The lock record that another process on this host would leave (see `src/settings/lock.ts`).
const lockRecord = (pid: number): string =>
  JSON.stringify({
    schemaVersion: 1,
    instanceId: "another-process",
    pid,
    hostname: nodeHostProbes.hostname(),
    bootTime: nodeHostProbes.bootTime(),
    acquiredAt: Date.now(),
    token: "another-token",
  });

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

async function withLayout(body: (layout: SettingsLayout) => Promise<void>): Promise<void> {
  await withSettingsLayout(async (layout) => {
    await mkdir(layout.home);
    await mkdir(layout.repoFolder);
    await body(layout);
  });
}

describe("Settings Files written by several processes at once", () => {
  for (const launch of writerLaunches) {
    test(
      `keep every change of every process, and every key that none of them knows, when the writers are ${launch.name}`,
      async () => {
        await withLayout(async (layout) => {
          const { home, globalFile, repoFolder, repoFile } = layout;
          await writeFile(
            globalFile,
            JSON.stringify({
              $schema: "./schema.json",
              compaction: { enabled: true, futureKey: "keep" },
              retry: { baseDelayMs: 500 },
              futureGroup: { nested: { list: [1, 2, 3] } },
            }),
          );
          await writeFile(
            repoFile,
            JSON.stringify({ $schema: "./repo.json", notices: { futureNotice: "keep" } }),
          );
          // Distinct keys, and distinct children of one parent, so each write must keep the
          // others'. Four processes write the Global Settings File and two the Repository one.
          const plans: readonly (readonly Change[])[] = [
            [100_001, 100_002, 100_003].map((value) => [
              "compaction.contextWindow",
              value,
              "global",
            ]),
            [8_001, 8_002, 8_003].map((value) => ["compaction.outputReserve", value, "global"]),
            [3, 4, 5].map((value) => ["retry.maxRetries", value, "global"]),
            [
              ["retry.enabled", false, "global"],
              ["steeringMode", "all", "global"],
              ["cacheWarming", "streaming", "global"],
            ],
            [
              ["notices.cacheWarming", true, "repo"],
              ["followUpMode", "all", "repo"],
              ["defaultThinkingLevel", "high", "repo"],
            ],
            [
              ["steeringMode", "one-at-a-time", "repo"],
              ["defaultModel", "anthropic/model-a", "repo"],
              ["defaultModel", "anthropic/model-b", "repo"],
            ],
          ];
          const command = await launch.command(dirname(home));
          const writers = plans.map((plan) => startWriter(command, layout, plan));
          expect(await Promise.all(writers.map(({ ready }) => ready))).toEqual(
            plans.map(() => "ready"),
          );

          for (const { go } of writers) go();
          const results = await Promise.all(writers.map(({ result }) => result()));

          expect(results).toEqual(
            plans.map((plan) => ({ persisted: plan.map(() => true), errors: [] })),
          );
          expect(await json(globalFile)).toEqual({
            $schema: "./schema.json",
            compaction: {
              enabled: true,
              futureKey: "keep",
              contextWindow: 100_003,
              outputReserve: 8_003,
            },
            retry: { baseDelayMs: 500, maxRetries: 5, enabled: false },
            futureGroup: { nested: { list: [1, 2, 3] } },
            steeringMode: "all",
            cacheWarming: "streaming",
          });
          expect(await json(repoFile)).toEqual({
            $schema: "./repo.json",
            notices: { futureNotice: "keep", cacheWarming: true },
            followUpMode: "all",
            defaultThinkingLevel: "high",
            steeringMode: "one-at-a-time",
            defaultModel: "anthropic/model-b",
          });
          // No lock, guard or temporary file is left beside either file.
          expect(await readdir(home)).toEqual(["settings.json"]);
          expect(await readdir(repoFolder)).toEqual(["settings.json"]);
        });
      },
      launch.timeout,
    );
  }
});

describe("a Settings File lock that another process left", () => {
  test(
    "is taken over at once when its process has exited",
    async () => {
      await withLayout(async ({ home, repoRoot, globalFile }) => {
        await writeFile(globalFile, '{ "$schema": "./schema.json" }');
        await writeFile(`${globalFile}.lock`, lockRecord(await deadPid()));
        const manager = await SettingsManager.create({ home, repoRoot, env: {} });

        const started = Date.now();
        expect(await manager.set("steeringMode", "all", "global")).toEqual({ persisted: true });

        expect(Date.now() - started).toBeLessThan(SETTINGS_LOCK_WAIT_MS);
        expect(manager.drainErrors()).toEqual([]);
        expect(await json(globalFile)).toEqual({ $schema: "./schema.json", steeringMode: "all" });
        expect(await readdir(home)).toEqual(["settings.json"]);
      });
    },
    PROCESS_TEST_MS,
  );

  test(
    "is taken over when it is too old, even when it cannot be parsed",
    async () => {
      await withLayout(async ({ home, repoRoot, globalFile }) => {
        const lock = `${globalFile}.lock`;
        await writeFile(lock, "{ half a record");
        const aMinuteAgo = Date.now() / 1000 - 60;
        await utimes(lock, aMinuteAgo, aMinuteAgo);
        const manager = await SettingsManager.create({ home, repoRoot, env: {} });

        expect(await manager.set("followUpMode", "all", "global")).toEqual({ persisted: true });

        expect(manager.drainErrors()).toEqual([]);
        expect(await json(globalFile)).toEqual({ followUpMode: "all" });
        expect(await readdir(home)).toEqual(["settings.json"]);
      });
    },
    PROCESS_TEST_MS,
  );

  test(
    "holds a write back about a second while its process lives, and lets it through once it ends",
    async () => {
      await withLayout(async ({ home, repoRoot, globalFile }) => {
        const text = '{ "steeringMode": "one-at-a-time" }';
        await writeFile(globalFile, text);
        const holder = startIdleChild();
        try {
          const lock = `${globalFile}.lock`;
          const record = lockRecord(holder.pid);
          await writeFile(lock, record);
          const manager = await SettingsManager.create({ home, repoRoot, env: {} });

          const started = Date.now();
          expect(await manager.set("steeringMode", "all", "global")).toEqual({
            persisted: false,
          });

          expect(Date.now() - started).toBeGreaterThanOrEqual(SETTINGS_LOCK_WAIT_MS);
          expect(manager.drainErrors().map(({ message }) => message)).toEqual([
            "Could not save settings.json: it is locked by another process.",
          ]);
          // The failed write is undone, and the holder's lock and the file stay as they were.
          expect(manager.get("steeringMode")).toBe("one-at-a-time");
          expect(await readFile(globalFile, "utf8")).toBe(text);
          expect(await readFile(lock, "utf8")).toBe(record);

          await holder.end();
          expect(await manager.set("steeringMode", "all", "global")).toEqual({ persisted: true });
          expect(await json(globalFile)).toEqual({ steeringMode: "all" });
          expect(await readdir(home)).toEqual(["settings.json"]);
        } finally {
          await holder.end();
        }
      });
    },
    PROCESS_TEST_MS,
  );
});
