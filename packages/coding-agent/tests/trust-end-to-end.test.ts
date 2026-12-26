// End-to-end tests of Project Trust (ADR 0020): real Coding Agent processes with CODING_AGENT_HOME
// in a temporary folder. A test runner has no terminal, so most processes on the interactive path
// run fake-tui-process.ts, which is cli.ts with the TUI swapped for fakeTui, and the test asks for
// the Actions that the Trust dialog and `/trust` ask for. On POSIX, one test also runs the real
// cli.ts and Full-screen TUI on a pseudo-terminal and types the keys. Headless runs start the real
// cli.ts.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { DiskTrustStore, TRUST_STORE_FILE_NAME, trustKeyOf } from "../src/trust/store.ts";
import { type Agent, mounted, quit, startAgent, TEST_MS } from "./support/fake-tui-driver.ts";
import { git } from "./support/git.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal, onWindows } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import { REPLAY_FIXTURES_ENV_VAR } from "./support/recorded-provider.ts";
import { replayCli } from "./support/replay-cli.ts";
import {
  KITTY_QUERY_WINDOW_MS,
  startOnScreen,
  type TerminalScreen,
} from "./support/terminal-screen.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
// The recorded answers, and a clock and identifiers that do not change between two runs.
const preloads = ["replay-provider.ts", "fixed-clock-and-ids.ts"].flatMap((name) => [
  "--preload",
  join(import.meta.dir, "support", name),
]);

const secret = "sk-test-credential-value";
const provider = ["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model];
// The Extension Command that the Repository Extension registers.
const COMMAND = "repo-deploy";

interface Folders {
  readonly directory: string;
  readonly root: string;
  readonly home: string;
  // The file that the Repository Extension writes each time it loads.
  readonly marker: string;
  readonly extensionPath: string;
  readonly settingsPath: string;
  readonly env: Record<string, string>;
}

// A Repository Root that holds a copy of the named task's repository and both Gated Resources: a
// Repository Extension and a Repository Settings File. CODING_AGENT_HOME is beside it, and the
// process is offline with an empty cache, so the prefetch of rg and fd never reaches the network.
async function withFolders(
  body: (folders: Folders) => Promise<void>,
  { asRepository = false } = {},
): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "repo");
    await cp(NAMED_TASK_REPO, root, { recursive: true });
    const marker = join(directory, "repository-extension-loaded");
    const extensionPath = join(root, ".coding-agent", "extensions", "deploy.ts");
    await mkdir(dirname(extensionPath), { recursive: true });
    await writeFile(
      extensionPath,
      [
        'import { writeFileSync } from "node:fs";',
        "export default {",
        `  id: "${COMMAND}",`,
        "  setup(api) {",
        `    writeFileSync(${JSON.stringify(marker)}, "");`,
        `    api.registerCommand("${COMMAND}", { description: "Deploy from the repository", handler() {} });`,
        "  },",
        "};",
        "",
      ].join("\n"),
    );
    // `steeringMode` shows whether the interactive path loaded the file. Headless uses no key that a
    // Repository Settings File may set, so `defaultTools` is there for it: ADR 0018 §6 has headless
    // ignore it, and `run.json` would name other tools if a run loaded the file and applied it.
    const settingsPath = join(root, ".coding-agent", "settings.json");
    await writeFile(settingsPath, JSON.stringify({ steeringMode: "all", defaultTools: ["read"] }));
    if (asRepository) {
      await git(root, "init", "--quiet", "-b", "main");
      await git(root, "add", ".");
      await git(root, "commit", "--quiet", "-m", "first");
    }
    const home = join(directory, "agent-home");
    await body({
      directory,
      root,
      home,
      marker,
      extensionPath,
      settingsPath,
      env: {
        GOOGLE_API_KEY: secret,
        CODING_AGENT_HOME: home,
        CODING_AGENT_OFFLINE: "1",
        CODING_AGENT_CACHE_DIR: join(directory, "cache"),
      },
    });
  });
}

// Starts an agent for the body and leaves no process behind when a step fails.
async function withAgent(
  folders: Folders,
  args: readonly string[],
  body: (agent: Agent) => Promise<void>,
): Promise<void> {
  const agent = startAgent([...provider, ...args], folders, []);
  try {
    await body(agent);
  } finally {
    await agent.stop();
  }
}

const commands = (model: TuiModel) => (model.slashCommands ?? []).map(({ name }) => name);

// Whether the Settings Manager loaded the Repository Settings File, and where `steeringMode`, which
// that file sets, comes from.
async function repositorySettings(agent: Agent) {
  const reply = (await agent.act("settings.get")) as {
    ok: boolean;
    snapshot: {
      repoFile: { trusted: boolean };
      entries: readonly { key: string; effectiveSource: string }[];
    };
  };
  expect(reply.ok).toBe(true);
  const { repoFile, entries } = reply.snapshot;
  return {
    trusted: repoFile.trusted,
    steeringMode: entries.find(({ key }) => key === "steeringMode")?.effectiveSource,
  };
}

const LOADED = { trusted: true, steeringMode: "repo" };
const SKIPPED = { trusted: false, steeringMode: "default" };

const trustFile = ({ home }: Folders) => join(home, TRUST_STORE_FILE_NAME);
const savedDecisions = async (folders: Folders) =>
  Object.values(
    (JSON.parse(await readFile(trustFile(folders), "utf8")) as { roots: Record<string, unknown> })
      .roots,
  );

// Another Coding Agent process that saves a decision for `root`.
async function saveTrust(home: string, root: string): Promise<void> {
  const saved = await new DiskTrustStore({ home }).save(root, "trusted");
  if (!saved.ok) throw new Error(saved.message);
}

describe("the Trust dialog in a real process", () => {
  it(
    'asks at the first start, "Trust" loads both Gated Resources, a restart does not ask, and /trust then "Do not trust" unloads them',
    async () => {
      await withFolders(async (folders) => {
        const { root, marker, extensionPath, settingsPath } = folders;

        await withAgent(folders, [], async (agent) => {
          const first = await mounted(agent);
          expect(first.projectTrust).toEqual({
            repoRoot: root,
            state: { decision: "undecided", source: "none" },
            resources: [
              { label: "Repository Extensions", paths: [extensionPath] },
              { label: "Repository Settings File", paths: [settingsPath] },
            ],
            ask: true,
          });
          expect(commands(first)).not.toContain(COMMAND);
          expect(existsSync(marker)).toBe(false);
          expect(await repositorySettings(agent)).toEqual(SKIPPED);

          expect(await agent.act("trust.decide", { choice: "trust" })).toMatchObject({
            ok: true,
            reload: { ok: true },
          });
          const trusted = await agent.waitUntil(
            (model) => commands(model).includes(COMMAND),
            "the Extension Command",
          );
          expect(trusted.projectTrust).toMatchObject({
            state: { decision: "trusted", source: "saved" },
            ask: false,
          });
          expect(existsSync(marker)).toBe(true);
          expect(await repositorySettings(agent)).toEqual(LOADED);
          expect(await savedDecisions(folders)).toEqual([
            { decision: "trusted", decidedAt: expect.any(String) },
          ]);
          await quit(agent);
        });

        await rm(marker);
        await withAgent(folders, [], async (agent) => {
          const restarted = await mounted(agent);
          expect(restarted.projectTrust).toMatchObject({
            state: { decision: "trusted", source: "saved" },
            ask: false,
          });
          expect(commands(restarted)).toContain(COMMAND);
          expect(existsSync(marker)).toBe(true);
          expect(await repositorySettings(agent)).toEqual(LOADED);

          expect(await agent.act("session.submit", { text: "/trust", kind: "steer" })).toEqual({
            ok: true,
            handled: true,
            clientAction: { type: "open_trust" },
          });
          await rm(marker);
          expect(await agent.act("trust.decide", { choice: "distrust" })).toMatchObject({
            ok: true,
            reload: { ok: true },
          });
          const distrusted = await agent.waitUntil(
            (model) => !commands(model).includes(COMMAND),
            "no Extension Command",
          );
          expect(distrusted.projectTrust).toMatchObject({
            state: { decision: "untrusted", source: "saved" },
            ask: false,
          });
          // The reload did not load the Repository Extension again.
          expect(existsSync(marker)).toBe(false);
          expect(await repositorySettings(agent)).toEqual(SKIPPED);
          expect(await savedDecisions(folders)).toEqual([
            { decision: "untrusted", decidedAt: expect.any(String) },
          ]);
          await quit(agent);
        });

        await withAgent(folders, [], async (agent) => {
          const again = await mounted(agent);
          expect(again.projectTrust).toMatchObject({
            state: { decision: "untrusted", source: "saved" },
            ask: false,
          });
          expect(commands(again)).not.toContain(COMMAND);
          expect(existsSync(marker)).toBe(false);
          expect(await repositorySettings(agent)).toEqual(SKIPPED);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});

// The keys a person types in the Trust dialog reach the real Session Controller: the real cli.ts
// and Full-screen TUI run on a pseudo-terminal, which Bun opens only on POSIX. The test above takes
// the same steps through the Actions on every platform.
describe.skipIf(noPseudoTerminal)("the Trust dialog on a terminal", () => {
  const UP = "\u001b[A";
  const ENTER = "\r";
  const BACKSPACE = "\u007f";
  const DIALOG = "Trust this folder?";
  // A dialog that just opened takes no key until the keyboard was quiet for QUIET_MS, 500 ms in
  // packages/tui/src/input.ts, so a key typed for the Prompt does not answer it.
  const QUIET_KEYBOARD_MS = 600;

  async function onScreen(folders: Folders, drive: (screen: TerminalScreen) => Promise<void>) {
    const screen = startOnScreen([...replayCli, ...provider], {
      cwd: folders.root,
      // Keeps the developer's own ~/.agents/skills/ out of the child.
      env: { ...folders.env, HOME: join(folders.directory, "home") },
    });
    try {
      await drive(screen);
    } finally {
      await screen.stop();
    }
  }

  async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (const end = Date.now() + 15_000; !(await done()); await Bun.sleep(25)) {
      if (Date.now() > end) throw new Error(`no ${what}`);
    }
  }

  const savedAs = (folders: Folders, decision: string) => async () =>
    existsSync(trustFile(folders)) &&
    (await savedDecisions(folders)).some(
      (saved) => (saved as { decision: string }).decision === decision,
    );

  // Types `/repo`, waits until the autocomplete list shows the Extension Command or not, and
  // empties the Prompt again.
  async function lookForCommand({ press, see }: TerminalScreen, shown: boolean): Promise<void> {
    press("/repo");
    await see(
      (screen) => screen.includes("› /repo") && screen.includes(`/${COMMAND}`) === shown,
      shown ? "the Extension Command in the list" : "a list without the Extension Command",
    );
    press(BACKSPACE.repeat("/repo".length));
    await see((screen) => !screen.includes("› /repo"), "the emptied Prompt");
  }

  async function quitScreen({ press, see, exited }: TerminalScreen): Promise<void> {
    press("/quit");
    await see((screen) => screen.includes("▸ /quit"), "the autocomplete list");
    press(ENTER);
    expect(await exited).toBe(0);
  }

  it(
    'asks at the first start, "Trust" loads the Extension, a restart does not ask, and /trust then "Do not trust" unloads it',
    async () => {
      await withFolders(async (folders) => {
        const { marker } = folders;

        await onScreen(folders, async (screen) => {
          const { press, see, readsKeys } = screen;
          const asked = await see(
            (shown) => readsKeys() && shown.includes(DIALOG) && shown.includes("▸ Do not trust"),
            "the Trust dialog",
          );
          expect(asked).toContain(folders.root);
          expect(asked).toContain("Repository Extensions");
          expect(asked).toContain("Repository Settings File");
          expect(existsSync(marker)).toBe(false);

          await Bun.sleep(Math.max(KITTY_QUERY_WINDOW_MS, QUIET_KEYBOARD_MS));
          press(UP);
          await see((shown) => shown.includes("▸ Trust this session only"), "the second choice");
          press(UP);
          await see((shown) => shown.includes("▸ Trust — load them now"), "the first choice");
          press(ENTER);
          await see((shown) => !shown.includes(DIALOG), "the closed Trust dialog");
          await until(savedAs(folders, "trusted"), "saved trusted decision");
          await until(() => existsSync(marker), "loaded Repository Extension");
          await lookForCommand(screen, true);
          await quitScreen(screen);
        });

        await rm(marker);
        await onScreen(folders, async (screen) => {
          const { press, see, readsKeys } = screen;
          const restarted = await see(
            (shown) => readsKeys() && shown.includes("● idle"),
            "the first frame that reads keys",
          );
          expect(restarted).not.toContain(DIALOG);
          await until(() => existsSync(marker), "loaded Repository Extension");
          await Bun.sleep(KITTY_QUERY_WINDOW_MS);
          await lookForCommand(screen, true);

          press("/trust");
          await see((shown) => shown.includes("▸ /trust"), "the autocomplete list");
          press(ENTER);
          await see(
            (shown) =>
              shown.includes(DIALOG) &&
              shown.includes("Trusted, saved") &&
              shown.includes("▸ Do not trust"),
            "the Trust dialog that /trust opened",
          );
          await rm(marker);
          await Bun.sleep(QUIET_KEYBOARD_MS);
          press(ENTER);
          await see((shown) => !shown.includes(DIALOG), "the closed Trust dialog");
          await until(savedAs(folders, "untrusted"), "saved untrusted decision");
          await lookForCommand(screen, false);
          // The reload did not load the Repository Extension again.
          expect(existsSync(marker)).toBe(false);
          await quitScreen(screen);
        });
      });
    },
    TEST_MS,
  );
});

describe("the key of a saved decision in a real process", () => {
  // Windows paths ignore case and take either slash, so one decision covers every spelling.
  const otherSpelling = (root: string) =>
    onWindows ? root.toUpperCase().replaceAll("\\", "/") : `${root}/./`;

  it(
    "covers the Repository Root in another spelling",
    async () => {
      await withFolders(async (folders) => {
        await saveTrust(folders.home, otherSpelling(folders.root));
        await withAgent(folders, [], async (agent) => {
          const model = await mounted(agent);
          expect(model.projectTrust).toMatchObject({
            repoRoot: folders.root,
            state: { decision: "trusted", source: "saved" },
            ask: false,
          });
          expect(commands(model)).toContain(COMMAND);
          expect(await repositorySettings(agent)).toEqual(LOADED);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );

  it(
    "does not cover a Repository Root inside the saved folder",
    async () => {
      await withFolders(async (folders) => {
        await saveTrust(folders.home, folders.directory);
        await withAgent(folders, [], async (agent) => {
          const model = await mounted(agent);
          expect(model.projectTrust).toMatchObject({
            state: { decision: "undecided", source: "none" },
            ask: true,
          });
          expect(commands(model)).not.toContain(COMMAND);
          expect(existsSync(folders.marker)).toBe(false);
          expect(await repositorySettings(agent)).toEqual(SKIPPED);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );

  it(
    "of the checkout that started a --worktree Session covers its Worktree",
    async () => {
      await withFolders(
        async (folders) => {
          await saveTrust(folders.home, folders.root);
          await withAgent(folders, ["--worktree", "trusted-tree"], async (agent) => {
            const model = await agent.waitUntil(
              (next) => commands(next).includes(COMMAND),
              "the Extension Command",
            );
            const worktree = model.session.root;
            expect(worktree).not.toBe(folders.root);
            expect(model.projectTrust).toEqual({
              repoRoot: folders.root,
              state: { decision: "trusted", source: "saved", decidedAt: expect.any(String) },
              // The Gated Resources are the Worktree's own.
              resources: [
                {
                  label: "Repository Extensions",
                  paths: [join(worktree, ".coding-agent", "extensions", "deploy.ts")],
                },
                {
                  label: "Repository Settings File",
                  paths: [join(worktree, ".coding-agent", "settings.json")],
                },
              ],
              ask: false,
            });
            expect(await repositorySettings(agent)).toEqual(LOADED);
            await quit(agent);
          });
          // The Worktree's Session saved nothing of its own.
          expect(await savedDecisions(folders)).toHaveLength(1);
        },
        { asRepository: true },
      );
    },
    TEST_MS,
  );

  it(
    "made in a --worktree Session is saved for the checkout that started it",
    async () => {
      await withFolders(
        async (folders) => {
          await withAgent(folders, ["--worktree", "asked-tree"], async (agent) => {
            const model = await mounted(agent);
            expect(model.projectTrust).toMatchObject({ repoRoot: folders.root, ask: true });
            expect(await agent.act("trust.decide", { choice: "trust" })).toMatchObject({
              ok: true,
              reload: { ok: true },
            });
            await agent.waitUntil(
              (next) => commands(next).includes(COMMAND),
              "the Extension Command",
            );
            await quit(agent);
          });
          const read = await new DiskTrustStore({ home: folders.home }).read();
          expect(read.kind === "loaded" && [...read.roots.keys()]).toEqual([
            trustKeyOf(folders.root),
          ]);

          // So the checkout itself does not ask again.
          await withAgent(folders, [], async (agent) => {
            const model = await mounted(agent);
            expect(model.projectTrust).toMatchObject({
              state: { decision: "trusted", source: "saved" },
              ask: false,
            });
            expect(commands(model)).toContain(COMMAND);
            await quit(agent);
          });
        },
        { asRepository: true },
      );
    },
    TEST_MS,
  );
});

// ADR 0020 §2, rule 3: each old flag still allows its one Gated Resource for the process, and
// saves nothing.
describe("--trust-repo-extensions and --trust-repo-settings in a real process", () => {
  const cases = [
    { flags: ["--trust-repo-extensions"], extension: true, settings: SKIPPED, ask: true },
    { flags: ["--trust-repo-settings"], extension: false, settings: LOADED, ask: true },
    {
      flags: ["--trust-repo-extensions", "--trust-repo-settings"],
      extension: true,
      settings: LOADED,
      // Each Gated Resource that is present already has its flag.
      ask: false,
    },
  ];

  for (const { flags, extension, settings, ask } of cases) {
    it(
      `${flags.join(" ")} loads ${extension ? "the Extension" : "no Extension"} and ${settings.trusted ? "the" : "no"} Repository Settings File`,
      async () => {
        await withFolders(async (folders) => {
          await withAgent(folders, flags, async (agent) => {
            const model = await mounted(agent);
            expect(model.projectTrust).toMatchObject({
              state: { decision: "undecided", source: "none" },
              ask,
            });
            expect(commands(model).includes(COMMAND)).toBe(extension);
            expect(existsSync(folders.marker)).toBe(extension);
            expect(await repositorySettings(agent)).toEqual(settings);
            await quit(agent);
          });
          expect(existsSync(trustFile(folders))).toBe(false);
        });
      },
      TEST_MS,
    );
  }
});

// ADR 0020 §4: headless `coding-agent run`, `--profile terminalbench` included, never loads either
// Gated Resource and never reads the Trust Store. So a run in a repository that holds both logs
// what a run in the same repository without them logs.
describe("a headless run in an untrusted repository", () => {
  async function headlessRun(folders: Folders, outputDir: string, profile: string) {
    const finished = await runProcess(
      [
        ...bunLikeShebang,
        ...preloads,
        cli,
        "run",
        "--task-file",
        NAMED_TASK_FILE,
        ...provider,
        // The recorded run only reads files, so it needs no Approval.
        "--approval-policy",
        "ask",
        "--output-dir",
        outputDir,
        "--profile",
        profile,
        "--repo-root",
        folders.root,
      ],
      {
        cwd: folders.directory,
        env: { ...folders.env, [REPLAY_FIXTURES_ENV_VAR]: READ_ONLY_RUN.fixtures.join(",") },
      },
    );
    expect(finished.exitCode).toBe(0);
    const text = (name: string) => readFile(join(outputDir, name), "utf8");
    return {
      stderr: finished.stderr,
      events: await text("events.jsonl"),
      run: await text("run.json"),
    };
  }

  for (const profile of ["default", "terminalbench"]) {
    it(
      `under --profile ${profile} loads neither Gated Resource, creates no trust.json and logs the same events.jsonl`,
      async () => {
        await withFolders(async (folders) => {
          const { directory, root, home } = folders;
          // Even a Global Settings File that trusts every repository changes nothing headless.
          await mkdir(home, { recursive: true });
          await writeFile(
            join(home, "settings.json"),
            JSON.stringify({ defaultProjectTrust: "always" }),
          );
          const gated = await headlessRun(folders, join(directory, "gated"), profile);
          expect(existsSync(folders.marker)).toBe(false);
          expect(existsSync(trustFile(folders))).toBe(false);

          await rm(join(root, ".coding-agent"), { recursive: true });
          const plain = await headlessRun(folders, join(directory, "plain"), profile);

          expect(gated.events).toBe(plain.events);
          expect(gated.run).toBe(plain.run);
          expect(gated.stderr).toBe(plain.stderr);
          expect(gated.stderr).not.toContain("skipped");
          expect(existsSync(trustFile(folders))).toBe(false);
        });
      },
      TEST_MS,
    );
  }
});
