import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AcquireResult,
  ChildProcessLauncher,
  ManagedToolName,
  ToolAcquirer,
} from "@coding-agent/tools";
import type { TuiModel } from "@coding-agent/tui";
import type {
  AgentRunRequest,
  AgentRunsConfig,
  PreparedAgentRuns,
} from "../src/agent-run-factory.ts";
import { prepareAgentRuns as prepareRealAgentRuns } from "../src/agent-run-factory.ts";
import { BUILD_INFO } from "../src/build-info.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction/settings.ts";
import {
  type InteractiveOptions,
  runInteractive,
  runInteractiveWithDirectory,
} from "../src/interactive.ts";
import type { SessionRequest, WorktreeRequest } from "../src/interactive-args.ts";
import type { ReadKeybindingsText } from "../src/keybindings-file.ts";
import type { SessionModelConfig } from "../src/model-port.ts";
import {
  createProviderDirectoryStartup,
  type ProviderDirectoryStartup,
  prepareDirectoryStartup,
} from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import type { SessionController } from "../src/session-controller.ts";
import { SCHEMA_VERSION } from "../src/session-file.ts";
import { nodeHostProbes, shownPath } from "../src/session-lock.ts";
import { NAMING_SYSTEM_PROMPT } from "../src/session-name.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { DiskSettingsStorage } from "../src/settings/disk-storage.ts";
import { type DiskSettingsManagerOptions, SettingsManager } from "../src/settings/manager.ts";
import { InMemorySettingsStorage, type SettingsStorage } from "../src/settings/storage.ts";
import { DiskTrustStore } from "../src/trust/store.ts";
import { worktreeFolderName } from "../src/worktree.ts";
import { awaitApproval, awaitIdle, type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { git, initRepository } from "./support/git.ts";
import {
  NAMED_TASK_FILE,
  NAMED_TASK_REPO,
  NAMED_TASK_RUN,
  READ_ONLY_RUN,
} from "./support/named-task.ts";
import { noModeBits, permissionsIgnored } from "./support/platform.ts";
import {
  inOrder,
  replay,
  replayInOrder,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";
import { SCRIPTED_SYSTEM_PROMPT, scriptedAgent } from "./support/scripted-agent.ts";
import { anyAge, candidateRowsOf } from "./support/session-candidates.ts";
import {
  cutOffRunLines,
  headerLine,
  promptLine,
  recordLine,
  runLines,
  type SavedLine,
  savedLines,
  sessionFileNames,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";
import { FakeWarmingClock } from "./support/warming-clock.ts";

const secret = "sk-test-credential-value";
const SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

let repoRoot: string;
let agentHome: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-interactive-")));
  agentHome = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-home-")));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(agentHome, { recursive: true, force: true });
});

const notices = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
const outcomes = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.status] : []));
const toolCalls = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "tool_call" ? [entry.status] : []));
const tasks = (model: TuiModel) =>
  model.sessionView.flatMap((entry) => (entry.kind === "user" ? [entry.text] : []));

type Prepare = NonNullable<InteractiveOptions["prepareAgentRuns"]>;

// Offline with an empty cache, so the prefetch of a real acquirer never reaches the network.
const offlineEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  GOOGLE_API_KEY: secret,
  CODING_AGENT_OFFLINE: "1",
  CODING_AGENT_CACHE_DIR: join(repoRoot, "cache"),
  ...extra,
});

interface Setup {
  readonly boundary?: InteractiveOptions["boundary"];
  readonly installTelemetryReporter?: InteractiveOptions["installTelemetryReporter"];
  readonly tui?: FakeTui;
  readonly startup?: ProviderDirectoryStartup;
  // Left out, the scripted agent opens the Agent Runs; `undefined` leaves them to the real factory.
  readonly prepare?: Prepare | undefined;
  readonly isTerminal?: boolean;
  readonly env?: Record<string, string>;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: InteractiveOptions["args"]["thinking"];
  // Leaves out --provider and --model, so that the model follows the Session.
  readonly withoutModel?: true;
  readonly signal?: AbortSignal;
  readonly repoRoot?: string;
  readonly launcher?: ChildProcessLauncher;
  readonly worktree?: WorktreeRequest;
  readonly continueLatest?: true;
  readonly pickSession?: true;
  readonly session?: SessionRequest;
  readonly sessionId?: string;
  // Issues each Session's id in turn, the startup Session's first.
  readonly sessionIds?: readonly string[];
  // The working directory, the Repository Root's by default.
  readonly cwd?: string;
  readonly extensions?: readonly string[];
  readonly packages?: readonly string[];
  readonly noExtensions?: true;
  readonly trustProject?: true;
  readonly noTrustProject?: true;
  readonly trustRepoExtensions?: true;
  readonly trustRepoSettings?: true;
  readonly createSettingsManager?: InteractiveOptions["createSettingsManager"];
  readonly readKeybindingsText?: ReadKeybindingsText;
  readonly cacheWarmingClock?: FakeWarmingClock;
}

// A scripted Agent Run starts no child, so it needs no launcher.
const noLauncher = {} as ChildProcessLauncher;

function realLauncher(): ChildProcessLauncher {
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  return created.launcher;
}

function start(setup: Setup = {}) {
  const tui = setup.tui ?? fakeTui();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const controller = new AbortController();
  const run =
    setup.startup === undefined
      ? runInteractive
      : (options: InteractiveOptions) => runInteractiveWithDirectory(options, setup.startup);
  const exited = run({
    ...(setup.installTelemetryReporter && {
      installTelemetryReporter: setup.installTelemetryReporter,
    }),
    args: {
      ...(setup.withoutModel
        ? {}
        : {
            model: {
              provider: setup.provider ?? "google",
              id: setup.model ?? READ_ONLY_RUN.model,
            },
          }),
      repoRoot: setup.repoRoot ?? repoRoot,
      approvalPolicy: "ask",
      ...(setup.thinking === undefined ? {} : { thinking: setup.thinking }),
      ...(setup.worktree === undefined ? {} : { worktree: setup.worktree }),
      ...(setup.continueLatest === undefined ? {} : { continueLatest: setup.continueLatest }),
      ...(setup.pickSession === undefined ? {} : { pickSession: setup.pickSession }),
      ...(setup.session === undefined ? {} : { session: setup.session }),
      ...(setup.extensions === undefined ? {} : { extensions: setup.extensions }),
      ...(setup.noExtensions === undefined ? {} : { noExtensions: setup.noExtensions }),
      ...(setup.packages === undefined ? {} : { packages: setup.packages }),
      ...(setup.trustProject === undefined ? {} : { trustProject: setup.trustProject }),
      ...(setup.noTrustProject === undefined ? {} : { noTrustProject: setup.noTrustProject }),
      ...(setup.trustRepoExtensions === undefined
        ? {}
        : { trustRepoExtensions: setup.trustRepoExtensions }),
      ...(setup.trustRepoSettings === undefined
        ? {}
        : { trustRepoSettings: setup.trustRepoSettings }),
    },
    cwd: setup.cwd ?? repoRoot,
    // The Session lock and `~/.agents/skills/` stay in a temporary home, never the developer's.
    env: { CODING_AGENT_HOME: agentHome, ...(setup.env ?? offlineEnv()) },
    userHome: agentHome,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    signal: setup.signal ?? controller.signal,
    isTerminal: setup.isTerminal ?? true,
    launcher: setup.launcher ?? noLauncher,
    render: tui.render,
    boundary: setup.boundary,
    newSessionId: (() => {
      const ids = [...(setup.sessionIds ?? [])];
      return () => ids.shift() ?? setup.sessionId ?? SESSION_ID;
    })(),
    ...("prepare" in setup
      ? setup.prepare === undefined
        ? {}
        : { prepareAgentRuns: setup.prepare }
      : { prepareAgentRuns: scriptedAgent().prepare }),
    ...(setup.createSettingsManager === undefined
      ? {}
      : { createSettingsManager: setup.createSettingsManager }),
    ...(setup.readKeybindingsText === undefined
      ? {}
      : { readKeybindingsText: setup.readKeybindingsText }),
    ...(setup.cacheWarmingClock === undefined
      ? {}
      : { cacheWarmingClock: setup.cacheWarmingClock }),
  });
  return { tui, stdout, stderr, controller, exited };
}

const awaitOutcomes = (tui: FakeTui, count: number) =>
  waitFor(() => outcomes(tui.latest()).length >= count, `${count} settled Agent Run(s)`);

const pendingId = (tui: FakeTui) => tui.latest().pendingApproval?.approvalId ?? "";
const runId = (tui: FakeTui) => tui.latest().run?.id ?? "";

const submit = (tui: FakeTui, text: string) => tui.act("session.submit", { text, kind: "steer" });
const cancel = (tui: FakeTui) => tui.act("run.cancel", { runId: runId(tui) });
const decide = (tui: FakeTui, decision: "allow" | "deny", reason?: string) =>
  tui.act("run.resolveApproval", {
    runId: runId(tui),
    approvalId: pendingId(tui),
    decision,
    ...(reason === undefined ? {} : { reason }),
  });

// The test runner's parent stands in for another Coding Agent: a live process on this host.
const holdLockElsewhere = (sessionId: string) =>
  writeLockOf(sessionsFolder(agentHome, repoRoot), repoRoot, sessionId, { pid: process.ppid });

const folderOf = (root: string) => sessionsFolder(agentHome, root);
// A Session of `root` with one Coding Task, answered at `minute`.
const sessionLinesOf = (root: string, sessionId: string, objective: string, minute = "11:00") => [
  headerLine(sessionId, root),
  promptLine(),
  ...runLines("run-1", objective, minute),
];
const saveSession = (root: string, sessionId: string, objective: string, minute = "11:00") =>
  writeSessionLines(folderOf(root), sessionId, sessionLinesOf(root, sessionId, objective, minute));

// Keeps the Settings Manager that the run creates, so a test can change a setting under it.
function heldSettings() {
  const created: { options: DiskSettingsManagerOptions; manager: SettingsManager }[] = [];
  const latest = () => {
    const held = created.at(-1);
    if (held === undefined) throw new Error("no Settings Manager was created");
    return held;
  };
  return {
    created,
    options: () => latest().options,
    manager: () => latest().manager,
    create: async (options: DiskSettingsManagerOptions) => {
      const manager = await SettingsManager.create(options);
      created.push({ options, manager });
      return manager;
    },
  };
}

// A storage whose writes take a while, so a run that does not wait for them ends first.
const slowWrites = (storage: SettingsStorage): SettingsStorage => ({
  globalPath: storage.globalPath,
  ...(storage.repo === undefined ? {} : { repo: storage.repo }),
  repoStatus: () => storage.repoStatus(),
  read: (scope) => storage.read(scope),
  update: async (scope, change) => {
    await Bun.sleep(100);
    await storage.update(scope, change);
  },
});

const writeRepoSettings = async (root: string, settings: unknown) => {
  await mkdir(join(root, ".coding-agent"), { recursive: true });
  const path = join(root, ".coding-agent", "settings.json");
  await writeFile(path, typeof settings === "string" ? settings : JSON.stringify(settings));
  return path;
};

// Ends a run whose Coding Task has settled.
async function finish(run: ReturnType<typeof start>): Promise<void> {
  run.controller.abort();
  await run.exited;
}

describe("Install Telemetry", () => {
  it("starts with no network report or version file by default", async () => {
    await withProvider(
      () => new Response(null, { status: 204 }),
      async (sent) => {
        const run = start({
          env: offlineEnv({ CODING_AGENT_OFFLINE: "0", CODING_AGENT_TELEMETRY: "1" }),
        });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
        } finally {
          await finish(run);
        }
        expect(sent).toHaveLength(0);
        expect(
          (await readdir(agentHome, { recursive: true })).some((path) =>
            path.includes("lastVersion"),
          ),
        ).toBe(false);
      },
    );
  });

  const cases: [string, Setup, number][] = [
    ["fresh", {}, 1],
    ["--continue", { continueLatest: true }, 0],
    ["--session", { session: { id: SESSION_ID, anyRoot: false } }, 0],
    ["--resume", { pickSession: true }, 0],
    ["offline", { env: { CODING_AGENT_OFFLINE: " YeS ", CODING_AGENT_TELEMETRY: "1" } }, 0],
    ["disabled", { env: { CODING_AGENT_OFFLINE: "0", CODING_AGENT_TELEMETRY: "no" } }, 0],
  ];
  it.each(cases)("reports only at fresh startup (%s)", async (_, setup, expected) => {
    if (setup.continueLatest || setup.session) await saveSession(repoRoot, SESSION_ID, "first");
    let count = 0;
    const run = start({
      ...setup,
      env: offlineEnv({ CODING_AGENT_OFFLINE: "0", ...setup.env }),
      installTelemetryReporter: () => {
        count++;
      },
    });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(count).toBe(expected);
      if (expected) {
        const act = run.tui.handlers().onAction as unknown as SessionController["act"];
        expect(await act("extensions.reload", {})).toMatchObject({ ok: true });
        expect(count).toBe(1);
      }
    } finally {
      await finish(run);
    }
  });
});

describe("--package (ADR 0030 §4.3)", () => {
  it("exits 1 before the TUI when a source cannot be resolved", async () => {
    const run = start({ packages: [join(repoRoot, "no-such-package")] });

    expect(await run.exited).toBe(1);
    expect(run.stderr.join("")).toContain("no-such-package");
  });
});

describe("the Session", () => {
  it("publishes branch changes while the Full-screen TUI stays open", async () => {
    await initRepository(repoRoot);
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.gitBranch).toBe("main");
      await git(repoRoot, "switch", "-c", "feature/login");
      await waitFor(() => run.tui.latest().session.gitBranch === "feature/login", "the new branch");
      await git(repoRoot, "switch", "--detach");
      await waitFor(() => run.tui.latest().session.gitBranch === "(detached)", "detached HEAD");
      expect(run.tui.latest().session.id).toBe(SESSION_ID);
    } finally {
      await finish(run);
    }
  });

  it("reuses Key Command cache and Credential Status after a Session switch", async () => {
    const provider = "session-custom";
    const newId = "b2c3d4e5-0000-4000-8000-000000000088";
    const seenAuth: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        await request.arrayBuffer();
        seenAuth.push(request.headers.get("authorization"));
        const chunks = [
          { delta: { content: "Done" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" },
        ].map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
        return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const script = join(agentHome, "emit-key.mjs");
      await writeFile(script, 'process.stdout.write("synthetic-session-key\\n");\n');
      await writeFile(
        join(agentHome, "models.json"),
        JSON.stringify({
          providers: {
            [provider]: {
              variant: "chat_completions",
              baseUrl: server.url.href,
              apiKeyCommand: [process.execPath, script],
              models: [{ id: "m", name: "M" }],
            },
          },
        }),
      );
      const baseLauncher = realLauncher();
      let commandLaunches = 0;
      const launcher: ChildProcessLauncher = {
        terminateAll() {},
        launch: (argv, options) => {
          if (argv.includes(script)) commandLaunches++;
          return baseLauncher.launch(argv, options);
        },
      };
      const env = offlineEnv({ CODING_AGENT_HOME: agentHome });
      const { startup } = await prepareDirectoryStartup(env, repoRoot, undefined, undefined, {
        launcher,
        approvalPolicy: "ask",
      });
      const status = () =>
        startup.owner.reader.snapshot().providers.find(({ id }) => id === provider)
          ?.credentialStatus;
      expect(commandLaunches).toBe(0);
      expect(status()?.note).toBe("key_command_not_run");

      const run = start({
        provider,
        model: "m",
        startup,
        env,
        launcher,
        prepare: undefined,
        noExtensions: true,
        sessionIds: [SESSION_ID, newId],
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await submit(run.tui, "First task");
        await awaitOutcomes(run.tui, 1);
        await awaitIdle(run.tui);
        expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
        expect(commandLaunches).toBe(1);
        expect(status()).toEqual({ state: "ready", source: "key_command" });
        const authenticated = startup.owner.reader.snapshot();
        const firstSessionRequests = seenAuth.length;
        expect(firstSessionRequests).toBeGreaterThan(0);

        expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({
          ok: true,
          sessionId: newId,
        });
        expect(startup.owner.reader.snapshot()).toBe(authenticated);
        await submit(run.tui, "Second task");
        await awaitOutcomes(run.tui, 1);
        await awaitIdle(run.tui);
        expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
        expect(startup.owner.reader.snapshot()).toBe(authenticated);
        expect(commandLaunches).toBe(1);
        expect(seenAuth.length).toBeGreaterThan(firstSessionRequests);
        expect(seenAuth.every((header) => header === "Bearer synthetic-session-key")).toBe(true);
        expect(JSON.stringify(authenticated)).not.toContain("synthetic-session-key");
      } finally {
        await finish(run);
      }
    } finally {
      server.stop(true);
    }
  });

  it("is prepared once under the ask policy, and the TUI shows its id, root and model", async () => {
    const configs: AgentRunsConfig[] = [];
    const run = start({ prepare: scriptedAgent({ configs }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(configs).toHaveLength(1);
    expect(configs[0]?.approvalPolicy).toBe("ask");
    expect(run.tui.latest().session).toMatchObject({
      id: SESSION_ID,
      name: "",
      root: repoRoot,
      model: { provider: "google", id: READ_ONLY_RUN.model },
      autoCompactEnabled: true,
    });
    expect(run.tui.latest().run).toBeUndefined();
    await finish(run);
  });

  it("shows the Context Tokens of the Session after its first Model Turn", async () => {
    const run = start({ prepare: scriptedAgent().prepare });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session).not.toHaveProperty("context");
      await runCodingTask(run.tui, "Make the tests pass");
      expect(run.tui.latest().session.cacheHitRate).toBe(0);
      expect(run.tui.latest().session.context).toMatchObject({
        window: DEFAULT_COMPACTION_SETTINGS.contextWindow,
        estimated: false,
      });
    } finally {
      await finish(run);
    }
  });

  it("shows a skipped Project Instructions candidate as a Session notice", async () => {
    const agent = scriptedAgent();
    const prepare: Prepare = async (config) => {
      const prepared = await agent.prepare(config);
      if (!prepared.ok) return prepared;
      return {
        ...prepared,
        skippedInstructions: [{ path: "AGENTS.md", reason: '"AGENTS.md" is empty' }],
      };
    };
    const run = start({ prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      'Project Instructions candidate AGENTS.md skipped: "AGENTS.md" is empty',
    ]);
    await finish(run);
  });

  it("exits 2 before the TUI draws when the Session cannot be prepared", async () => {
    const run = start({
      prepare: async (): Promise<PreparedAgentRuns> => ({
        ok: false,
        code: "INVALID_CONFIGURATION",
        message: `the Project Instructions file AGENTS.md cannot be read: ${secret}`,
      }),
    });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toBe(
      "coding-agent: the Project Instructions file AGENTS.md cannot be read: [redacted]\n",
    );
    expect(run.tui.mounted()).toBe(false);
  });
});

it("shows one Credentials File notice and keeps the Environment Credential usable", async () => {
  await writeFile(join(agentHome, "credentials.json"), "{synthetic-secret", { mode: 0o600 });
  const run = start();
  await waitFor(() => run.tui.mounted(), "the TUI");
  expect(notices(run.tui.latest())).toEqual([
    "Ignored credentials.json: it is not valid JSON (line 1, column 2). Sign-ins are not used; environment keys still are.",
  ]);
  expect(run.stderr).toEqual([]);
  await finish(run);
});

it("rechecks credentials on /reload, repeats file problems and only announces auth transitions once", async () => {
  const path = join(agentHome, "credentials.json");
  const run = start();
  await waitFor(() => run.tui.mounted(), "the TUI");
  const selected = run.tui.latest().session.model;
  const reload = async () => {
    expect(await submit(run.tui, "/reload")).toMatchObject({ ok: true });
    expect(run.tui.latest().session.model).toEqual(selected);
  };
  const matching = (part: string) =>
    notices(run.tui.latest()).filter((text) => text.includes(part));
  await writeFile(path, "{broken", { mode: 0o600 });
  await reload();
  await reload();
  expect(matching("Ignored credentials.json")).toHaveLength(2);
  expect(run.tui.latest().session).not.toHaveProperty("authFailing");
  await writeFile(
    path,
    JSON.stringify({ version: 1, logins: { google: { kind: "api_key", key: "" } } }),
  );
  await reload();
  expect(run.tui.latest().session.authFailing).toBe(true);
  await reload();
  expect(matching("/logout google")).toHaveLength(1);
  await rm(path);
  await reload();
  expect(run.tui.latest().session).not.toHaveProperty("authFailing");
  expect(matching("Ignored credentials.json")).toHaveLength(2);
  await finish(run);
});

describe("the Settings File", () => {
  const settingsPath = () => join(agentHome, "settings.json");

  it("is one startup notice, without the value, when it is not valid JSON, and the start goes on", async () => {
    await writeFile(settingsPath(), `{"compaction": {"enabled": ${secret}}}`);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored settings.json: it is not valid JSON. Using the default values.",
    ]);
    expect(run.stderr).toEqual([]);
    await finish(run);
  });

  it("is one startup notice with the error code when it cannot be read", async () => {
    await mkdir(settingsPath());
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored settings.json: it cannot be read (EISDIR). Using the default values.",
    ]);
    await finish(run);
  });

  it("gives no notice when it is missing, or holds keys that no feature reads yet", async () => {
    const missing = start();
    await waitFor(() => missing.tui.mounted(), "the TUI");
    expect(notices(missing.tui.latest())).toEqual([]);
    await finish(missing);

    await writeFile(settingsPath(), JSON.stringify({ futureFeature: "bogus", unknown: { a: 1 } }));
    const known = start();
    await waitFor(() => known.tui.mounted(), "the TUI");
    expect(notices(known.tui.latest())).toEqual([]);
    await finish(known);
  });

  it("combines malformed Scoped Model entries and reports an invalid default Thinking Level safely", async () => {
    await writeFile(
      settingsPath(),
      JSON.stringify({
        scopedModels: [
          "future-provider/org/model:free",
          { model: "future-model", thinkingLevel: "off" },
          { model: "router/auto" },
          "openai/*",
          { model: "openai/model:high" },
          { model: "some-model", thinkingLevel: "default" },
          { model: "some-model", enabled: true },
          { model: "some-model", [secret]: true },
          { model: "some-model", thinkingLevel: false },
          "openai/",
          null,
          { thinkingLevel: "max" },
        ],
        defaultThinkingLevel: secret,
      }),
    );
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored defaultThinkingLevel in settings.json: it must be off, low, medium, high or max.",
      "Scoped models: ignored entries 4, 6, 7, 8, 9, 10, 11, 12 in settings.json. Use a Model Reference or an object with model and optional thinkingLevel (off, low, medium, high or max). Globs are unsupported. Skipped entry 1 (not a known model), entry 2 (not a known model), entry 3 (not a known model), entry 5 (not a known model) in settings.json.",
    ]);
    expect(run.stderr).toEqual([]);
    await finish(run);
  });

  it("skips an untrusted Repository Settings File with one notice that names its path and the flag", async () => {
    await writeFile(join(repoRoot, "settings.json"), "not json");
    const path = await writeRepoSettings(repoRoot, "not json");
    const run = start({ trustRepoExtensions: true });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      `Repository Settings File skipped (${path}): this repository is not trusted (run /trust or pass --trust-project).`,
    ]);
    await finish(run);
  });

  it("loads the Repository Settings File with --trust-repo-settings, and ignores global-only and invalid keys in it", async () => {
    await writeFile(
      settingsPath(),
      JSON.stringify({ compaction: { contextWindow: 200_000 }, steeringMode: "all" }),
    );
    await writeRepoSettings(repoRoot, {
      cacheWarming: "streaming",
      compaction: { contextWindow: 1 },
      retry: { maxRetries: 10 },
      steeringMode: secret,
      followUpMode: "all",
      notices: { cacheWarming: true },
    });
    const settings = heldSettings();
    const run = start({ trustRepoSettings: true, createSettingsManager: settings.create });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored cacheWarming in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored compaction in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored retry in .coding-agent/settings.json: it can only be set in the Global Settings File.",
      "Ignored steeringMode in .coding-agent/settings.json: it must be one-at-a-time or all. Using the value in settings.json.",
    ]);
    expect(settings.manager().getSettings()).toMatchObject({
      cacheWarming: "idle",
      compaction: { contextWindow: 200_000 },
      retry: { maxRetries: 2 },
      steeringMode: "all",
      followUpMode: "all",
      notices: { cacheWarming: true },
    });
    await finish(run);
  });

  it("does not trust repository extensions with --trust-repo-settings", async () => {
    await mkdir(join(repoRoot, ".coding-agent", "extensions"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "extensions", "repo.ts"),
      'throw new Error("an untrusted extension must not run");\n',
    );
    const run = start({ trustRepoSettings: true });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shown = notices(run.tui.latest());
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("run /trust or pass --trust-project");
    await finish(run);
  });

  it("is loaded for the Repository Root before any Extension", async () => {
    const marker = join(repoRoot, "extension-loaded");
    const extension = join(repoRoot, "marker.ts");
    await writeFile(
      extension,
      [
        'import { writeFileSync } from "node:fs";',
        `export default function () { writeFileSync(${JSON.stringify(marker)}, ""); }`,
      ].join("\n"),
    );
    const loadedFirst: boolean[] = [];
    const settings = heldSettings();
    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      extensions: [extension],
      createSettingsManager: async (options) => {
        loadedFirst.push(!existsSync(marker));
        return await settings.create(options);
      },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(loadedFirst).toEqual([true]);
    expect(existsSync(marker)).toBe(true);
    expect(settings.options()).toMatchObject({ home: agentHome, repoRoot });
    await finish(run);
  });

  it.each([0, -1, 1.5, "16384"])(
    "gives one notice without the value for outputReserve %p, and binds 16,384",
    async (value) => {
      await writeFile(settingsPath(), JSON.stringify({ compaction: { outputReserve: value } }));
      const configs: AgentRunsConfig[] = [];
      const run = start({ prepare: scriptedAgent({ configs }).prepare });
      await waitFor(() => run.tui.mounted(), "the TUI");

      expect(notices(run.tui.latest())).toEqual([
        "Ignored compaction.outputReserve in settings.json: it must be a whole number above zero. Using 16,384.",
      ]);
      expect(configs.map(({ getSettings }) => getSettings().compaction.outputReserve)).toEqual([
        16_384,
      ]);
      expect(run.stderr).toEqual([]);
      await finish(run);
    },
  );

  it.each([9, 49, 101, 75.5, "75"])(
    "gives one notice without the value for thresholdPercent %p, and binds 75",
    async (value) => {
      await writeFile(settingsPath(), JSON.stringify({ compaction: { thresholdPercent: value } }));
      const configs: AgentRunsConfig[] = [];
      const run = start({ prepare: scriptedAgent({ configs }).prepare });
      await waitFor(() => run.tui.mounted(), "the TUI");

      expect(notices(run.tui.latest())).toEqual([
        "Ignored compaction.thresholdPercent in settings.json: it must be a whole number from 50 to 100. Using 75.",
      ]);
      expect(configs.map(({ getSettings }) => getSettings().compaction.thresholdPercent)).toEqual([
        75,
      ]);
      expect(run.stderr).toEqual([]);
      await finish(run);
    },
  );

  it("gives one notice for an invalid CODING_AGENT_COMPACTION, and binds the file value", async () => {
    await writeFile(settingsPath(), JSON.stringify({ compaction: { enabled: false } }));
    const configs: AgentRunsConfig[] = [];
    const run = start({
      prepare: scriptedAgent({ configs }).prepare,
      env: offlineEnv({ CODING_AGENT_COMPACTION: "fasle" }),
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored CODING_AGENT_COMPACTION: it must be true, 1, false or 0.",
    ]);
    expect(configs.map(({ getSettings }) => getSettings().compaction.enabled)).toEqual([false]);
    expect(run.tui.latest().session.autoCompactEnabled).toBe(false);
    await finish(run);
  });

  it("binds the compaction values of the file, with CODING_AGENT_COMPACTION over enabled", async () => {
    await writeFile(
      settingsPath(),
      JSON.stringify({
        compaction: {
          enabled: true,
          contextWindow: 200_000,
          thresholdPercent: 60,
          outputReserve: 8_192,
          keptMessagesBudget: 30_000,
          future: "ignored",
        },
      }),
    );
    const configs: AgentRunsConfig[] = [];
    const run = start({
      prepare: scriptedAgent({ configs }).prepare,
      env: offlineEnv({ CODING_AGENT_COMPACTION: "0" }),
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([]);
    expect(configs.map(({ getSettings }) => getSettings().compaction)).toEqual([
      {
        enabled: false,
        contextWindow: 200_000,
        thresholdPercent: 60,
        outputReserve: 8_192,
        keptMessagesBudget: 30_000,
        toolResultPruning: true,
      },
    ]);
    await finish(run);
  });

  it("gives six notices when compaction is not an object", async () => {
    await writeFile(settingsPath(), JSON.stringify({ compaction: true }));
    const configs: AgentRunsConfig[] = [];
    const run = start({ prepare: scriptedAgent({ configs }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored compaction.enabled in settings.json: it must be true or false. Using true.",
      "Ignored compaction.contextWindow in settings.json: it must be a whole number above zero. Using 1,000,000.",
      "Ignored compaction.thresholdPercent in settings.json: it must be a whole number from 50 to 100. Using 75.",
      "Ignored compaction.outputReserve in settings.json: it must be a whole number above zero. Using 16,384.",
      "Ignored compaction.keptMessagesBudget in settings.json: it must be a whole number above zero. Using 20,000.",
      "Ignored compaction.toolResultPruning in settings.json: it must be true or false. Using true.",
    ]);
    expect(configs.map(({ getSettings }) => getSettings().compaction)).toEqual([
      {
        enabled: true,
        contextWindow: 1_000_000,
        thresholdPercent: 75,
        outputReserve: 16_384,
        keptMessagesBudget: 20_000,
        toolResultPruning: true,
      },
    ]);
    await finish(run);
  });

  it("is not read again by Ctrl+N or Ctrl+R", async () => {
    const SAVED_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    await saveSession(repoRoot, SAVED_ID, "fix login redirect");
    await writeFile(
      settingsPath(),
      JSON.stringify({ scopedModels: secret, defaultThinkingLevel: "off" }),
    );
    const settings = heldSettings();
    const run = start({
      sessionIds: [SESSION_ID, "7c6b5a49-4c1d-4e5f-9a6b-7c8d9e0f1a2b"],
      createSettingsManager: settings.create,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const scopeNotice = "Ignored scopedModels in settings.json: it must be an array.";
    expect(notices(run.tui.latest())).toEqual([
      scopeNotice,
      "Adjusted Thinking Level from off to low for google/gemini-3.5-flash-lite.",
    ]);
    await runCodingTask(run.tui, "first");
    const edited = JSON.stringify({
      scopedModels: ["future/model"],
      defaultThinkingLevel: null,
      compaction: { enabled: false },
    });
    await writeFile(settingsPath(), edited);

    expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(run.tui.latest().session.thinkingLevel).toBe("low");
    expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });

    expect(settings.created).toHaveLength(1);
    expect(settings.manager().getSettings()).toMatchObject({
      scopedModels: [],
      defaultThinkingLevel: "off",
      compaction: { enabled: true },
    });
    expect(run.tui.latest().session.autoCompactEnabled).toBe(true);
    expect(notices(run.tui.latest())).not.toContain(scopeNotice);
    expect(notices(run.tui.latest()).join("\n")).not.toContain("defaultThinkingLevel");
    await quit(run);
    expect(await Bun.file(settingsPath()).text()).toBe(edited);
  });

  it("refreshes Scoped Model problems in the selector after /reload", async () => {
    await writeFile(settingsPath(), '{"scopedModels": "invalid"}');
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    const before = await run.tui.act("model.list", {});
    expect(before.ok && before.problems).toContain(
      "Ignored scopedModels in settings.json: it must be an array.",
    );

    await writeFile(settingsPath(), '{"scopedModels": []}');
    expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
    const after = await run.tui.act("model.list", {});
    expect(after.ok && after.problems).not.toContain(
      "Ignored scopedModels in settings.json: it must be an array.",
    );
    await quit(run);
  });

  it("emits startup notices for invalid cacheWarming settings without echoing values", async () => {
    const secretFile = "SECRET_FILE_VAL";
    const secretEnv = "SECRET_ENV_VAL";
    await writeFile(
      settingsPath(),
      JSON.stringify({ cacheWarming: secretFile, notices: { cacheWarming: "not-bool" } }),
    );
    const run = start({
      env: offlineEnv({
        CODING_AGENT_CACHE_WARMING: secretEnv,
        CODING_AGENT_CACHE_WARMING_NOTICES: "maybe",
      }),
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored CODING_AGENT_CACHE_WARMING: it must be off, streaming or idle.",
      "Ignored cacheWarming in settings.json: it must be off, streaming or idle. Using idle.",
      "Ignored CODING_AGENT_CACHE_WARMING_NOTICES: it must be true, 1, false or 0.",
      "Ignored notices.cacheWarming in settings.json: it must be true or false. Using false.",
    ]);
    await finish(run);
  });

  it.each([
    { source: "enabled in settings", fileEnabled: true, envEnabled: undefined, visible: true },
    { source: "enabled by the environment", fileEnabled: false, envEnabled: "true", visible: true },
    {
      source: "disabled by the environment",
      fileEnabled: true,
      envEnabled: "false",
      visible: false,
    },
  ])(
    "projects saved Cache Warming usage on Resume when notices are $source",
    async ({ fileEnabled, envEnabled, visible }) => {
      const savedId = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
      const warm = recordLine("usage", {
        kind: "cache_warm",
        occurredAt: "2026-12-09T10:05:00.000Z",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        usage: {
          inputTokens: 0,
          outputTokens: 1,
          cost: { input: 0, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
      });
      await writeSessionLines(folderOf(repoRoot), savedId, [
        ...sessionLinesOf(repoRoot, savedId, "fix login redirect"),
        warm,
        warm,
      ]);
      await writeFile(settingsPath(), JSON.stringify({ notices: { cacheWarming: fileEnabled } }));

      const run = start({
        env: offlineEnv(
          envEnabled === undefined ? {} : { CODING_AGENT_CACHE_WARMING_NOTICES: envEnabled },
        ),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(await run.tui.act("session.resume", { sessionId: savedId, discard: 0 })).toEqual({
          ok: true,
        });
        const warmNotices = run.tui
          .latest()
          .sessionView.filter(
            (entry) => entry.kind === "notice" && entry.text.startsWith("Cache warmed"),
          );
        expect(warmNotices).toHaveLength(visible ? 1 : 0);
        if (visible)
          expect(warmNotices[0]).toMatchObject({ tone: "meta", text: "Cache warmed: $0.006" });
      } finally {
        await finish(run);
      }
    },
  );

  it.each([
    { source: "settings.json", fileMode: "streaming", envMode: undefined },
    { source: "an environment override", fileMode: "off", envMode: "streaming" },
  ])(
    "keeps streaming mode from $source across Ctrl+N and Ctrl+R",
    async ({ fileMode, envMode }) => {
      const newId = "7c6b5a49-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
      await writeFile(settingsPath(), JSON.stringify({ cacheWarming: fileMode }));
      const clock = new FakeWarmingClock();
      const answer = replay("anthropic/text-turn.txt");
      let responseReady = Promise.resolve();
      await withProvider(
        async (request) => {
          await responseReady;
          return answer(request);
        },
        async (sent) => {
          const run = start({
            sessionIds: [SESSION_ID, newId],
            prepare: undefined,
            launcher: realLauncher(),
            provider: "anthropic",
            model: "claude-haiku-4-5",
            cacheWarmingClock: clock,
            env: offlineEnv({
              ANTHROPIC_API_KEY: secret,
              CODING_AGENT_CACHE_RETENTION: "short",
              ...(envMode === undefined ? {} : { CODING_AGENT_CACHE_WARMING: envMode }),
            }),
          });
          const expectStreamingWarming = async (task: string) => {
            const turn = Promise.withResolvers<void>();
            responseReady = turn.promise;
            const previousRequests = sent.length;
            const previousOutcomes = outcomes(run.tui.latest()).length;
            try {
              expect(await submit(run.tui, task)).toMatchObject({ ok: true });
              await waitFor(() => sent.length > previousRequests, "the model request");
              expect(clock.pending).toBe(1);
            } finally {
              turn.resolve();
            }
            await awaitOutcomes(run.tui, previousOutcomes + 1);
            await awaitIdle(run.tui);
            expect(outcomes(run.tui.latest()).at(-1)).toBe("succeeded");
            expect(clock.pending).toBe(0);
          };

          try {
            await waitFor(() => run.tui.mounted(), "the TUI");
            await expectStreamingWarming("first task");
            // An edit to the Settings File takes effect only on the next CLI start.
            await writeFile(settingsPath(), JSON.stringify({ cacheWarming: "idle" }));

            expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({
              ok: true,
              sessionId: newId,
            });
            await expectStreamingWarming("new Session task");

            expect(
              await run.tui.act("session.resume", { sessionId: SESSION_ID, discard: 0 }),
            ).toEqual({
              ok: true,
            });
            expect(run.tui.latest().session.id).toBe(SESSION_ID);
            await expectStreamingWarming("resumed Session task");
          } finally {
            await finish(run);
          }
        },
      );
    },
  );
});

describe("a setting changed while the Session is open", () => {
  const settingsPath = () => join(agentHome, "settings.json");
  const unavailable = () =>
    new Response("unavailable", { status: 503, headers: { "retry-after-ms": "0" } });

  const opened = async (setup: Setup = {}) => {
    const settings = heldSettings();
    const run = start({ createSettingsManager: settings.create, ...setup });
    await waitFor(() => run.tui.mounted(), "the TUI");
    return { run, settings };
  };

  it("shows compaction.contextWindow and compaction.enabled at once for a model that declares no window", async () => {
    const { run, settings } = await opened();
    await runCodingTask(run.tui, "Make the tests pass");
    expect(run.tui.latest().session.context?.window).toBe(
      DEFAULT_COMPACTION_SETTINGS.contextWindow,
    );

    void settings.manager().set("compaction.contextWindow", 50_000, "global");
    void settings.manager().set("compaction.enabled", false, "global");

    expect(run.tui.latest().session.context?.window).toBe(50_000);
    expect(run.tui.latest().session.autoCompactEnabled).toBe(false);
    await finish(run);
  });

  it("takes an edit in /settings during an Agent Run, and writes it", async () => {
    const { run } = await opened();
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    expect(await submit(run.tui, "/settings")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "open_settings" },
    });
    expect(await run.tui.act("settings.get", {})).toMatchObject({
      ok: true,
      snapshot: { globalFile: { path: settingsPath() }, repoFile: { trusted: false } },
    });
    const changed = await run.tui.act("settings.update", {
      key: "compaction.contextWindow",
      scope: "global",
      value: 50_000,
    });

    expect(changed).toMatchObject({ ok: true, persisted: true });
    expect(await Bun.file(settingsPath()).json()).toEqual({
      compaction: { contextWindow: 50_000 },
    });
    expect(run.tui.latest().run).toBeDefined();
    expect(run.tui.latest().queue.items).toEqual([]);

    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
    expect(run.tui.latest().session.context?.window).toBe(50_000);
    await finish(run);
  });

  it("keeps the Context Window that the model declares", async () => {
    await writeFile(
      join(agentHome, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            variant: "chat_completions",
            baseUrl: "http://127.0.0.1:9/v1",
            models: [{ id: "m", name: "M", contextWindow: 128_000 }],
          },
        },
      }),
    );
    const { run, settings } = await opened({ provider: "local", model: "m" });
    await runCodingTask(run.tui, "Make the tests pass");

    void settings.manager().set("compaction.contextWindow", 50_000, "global");

    expect(run.tui.latest().session.context?.window).toBe(128_000);
    await finish(run);
  });

  it("shows the changed Context Window after Ctrl+N", async () => {
    const { run, settings } = await opened({
      sessionIds: [SESSION_ID, "7c6b5a49-4c1d-4e5f-9a6b-7c8d9e0f1a2b"],
    });
    expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    await runCodingTask(run.tui, "Make the tests pass");

    void settings.manager().set("compaction.contextWindow", 50_000, "global");

    expect(run.tui.latest().session.context?.window).toBe(50_000);
    await finish(run);
  });

  it.each(["off", "streaming"])(
    "stops an idle Session's Cache Warming at once when cacheWarming becomes %s",
    async (mode) => {
      const clock = new FakeWarmingClock();
      await withProvider(replay("anthropic/text-turn.txt"), async () => {
        const { run, settings } = await opened({
          prepare: undefined,
          launcher: realLauncher(),
          provider: "anthropic",
          model: "claude-haiku-4-5",
          cacheWarmingClock: clock,
          env: offlineEnv({ ANTHROPIC_API_KEY: secret, CODING_AGENT_CACHE_RETENTION: "short" }),
        });
        try {
          await submit(run.tui, "first task");
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(clock.pending).toBe(1);

          const changed = run.tui.act("settings.update", {
            key: "cacheWarming",
            scope: "global",
            value: mode,
          });
          expect(clock.pending).toBe(0);
          expect(await changed).toMatchObject({ ok: true, persisted: true });

          void settings.manager().set("cacheWarming", "idle", "global");
          await submit(run.tui, "second task");
          await awaitOutcomes(run.tui, 2);
          await awaitIdle(run.tui);
          expect(clock.pending).toBe(1);
        } finally {
          await finish(run);
        }
      });
    },
  );

  it.each([
    { warm: true, suffix: "sub" },
    { warm: false, suffix: "part sub" },
    { warm: undefined, suffix: undefined },
  ])(
    "resumes costed Compaction and Cache Warming with subscription evidence $warm",
    async ({ warm, suffix }) => {
      const savedId = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
      const occurredAt = "2026-12-09T10:05:00.000Z";
      const usage = {
        inputTokens: 2,
        outputTokens: 1,
        cost: { input: 0, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.25 },
      };
      await writeSessionLines(folderOf(repoRoot), savedId, [
        ...sessionLinesOf(repoRoot, savedId, "fix login").map((line) => {
          const record = JSON.parse(line);
          if (record.type !== "model_turn_completed") return line;
          return JSON.stringify({
            ...record,
            data: { ...record.data, usage, subscriptionBacked: true },
          });
        }),
        recordLine("compaction", {
          occurredAt,
          compactionId: "c",
          outcome: "cancelled",
          usage,
          subscriptionBacked: true,
        }),
        recordLine("usage", {
          occurredAt,
          kind: "cache_warm",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          usage,
          subscriptionBacked: warm,
        }),
      ]);
      const { run } = await opened();
      try {
        expect(await run.tui.act("session.resume", { sessionId: savedId, discard: 0 })).toEqual({
          ok: true,
        });
        expect(run.tui.latest().session.usage?.costUsd).toBe(0.75);
        expect(run.tui.latest().session.subscriptionCost).toBe(suffix);
      } finally {
        await finish(run);
      }
    },
  );

  it("shows or hides Cache Warming notices with notices.cacheWarming", async () => {
    const savedId = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    await writeSessionLines(folderOf(repoRoot), savedId, [
      ...sessionLinesOf(repoRoot, savedId, "fix login redirect"),
      recordLine("usage", {
        kind: "cache_warm",
        occurredAt: "2026-12-09T10:05:00.000Z",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        usage: {
          inputTokens: 0,
          outputTokens: 1,
          cost: { input: 0, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
      }),
    ]);
    const { run, settings } = await opened();
    const warmNotices = async () => {
      expect(await run.tui.act("session.resume", { sessionId: savedId, discard: 0 })).toEqual({
        ok: true,
      });
      const shown = notices(run.tui.latest()).filter((text) => text.startsWith("Cache warmed"));
      expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
      return shown.length;
    };

    expect(await warmNotices()).toBe(0);
    void settings.manager().set("notices.cacheWarming", true, "global");
    expect(await warmNotices()).toBe(1);
    void settings.manager().set("notices.cacheWarming", false, "global");
    expect(await warmNotices()).toBe(0);
    await finish(run);
  });

  it("takes steeringMode at the next boundary", async () => {
    const answer = Promise.withResolvers<void>();
    const turn = replay("anthropic/text-turn.txt");
    await withProvider(
      async (request) => {
        await answer.promise;
        return turn(request);
      },
      async (sent) => {
        const { run, settings } = await opened({
          prepare: undefined,
          launcher: realLauncher(),
          provider: "anthropic",
          model: "claude-haiku-4-5",
          env: offlineEnv({ ANTHROPIC_API_KEY: secret }),
        });
        try {
          await submit(run.tui, "first task");
          await waitFor(() => sent.length === 1, "the first request");
          await submit(run.tui, "steer one");
          await submit(run.tui, "steer two");
          void settings.manager().set("steeringMode", "all", "global");
          answer.resolve();
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);

          const second = JSON.stringify(sent[1]?.body);
          expect(second).toContain("steer one");
          expect(second).toContain("steer two");
        } finally {
          await finish(run);
        }
      },
    );
  });

  it("takes followUpMode at the next boundary", async () => {
    const { run, settings } = await opened();
    await submit(run.tui, "first");
    await awaitApproval(run.tui);
    for (const text of ["second", "third"]) {
      await run.tui.act("session.submit", { text, kind: "followUp" });
    }
    void settings.manager().set("followUpMode", "all", "global");

    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    await awaitApproval(run.tui);
    expect(run.tui.latest().queue.items).toEqual([]);
    await finish(run);
  });

  it("binds retry.* to the next Agent Run and leaves the active one alone", async () => {
    await writeFile(settingsPath(), JSON.stringify({ retry: { maxRetries: 0 } }));
    const answer = Promise.withResolvers<void>();
    await withProvider(
      async () => {
        await answer.promise;
        return unavailable();
      },
      async (sent) => {
        const { run, settings } = await opened({ prepare: undefined, launcher: realLauncher() });
        try {
          await submit(run.tui, "first task");
          await waitFor(() => sent.length === 1, "the first request");
          void settings.manager().set("retry.maxRetries", 2, "global");
          answer.resolve();
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(sent).toHaveLength(1);

          await submit(run.tui, "second task");
          await awaitOutcomes(run.tui, 2);
          await awaitIdle(run.tui);
          expect(sent).toHaveLength(4);

          void settings.manager().set("retry.enabled", false, "global");
          await submit(run.tui, "third task");
          await awaitOutcomes(run.tui, 3);
          await awaitIdle(run.tui);
          expect(sent).toHaveLength(5);
        } finally {
          await finish(run);
        }
      },
    );
  });

  it("binds retry.* to the naming request of the next Session", async () => {
    await writeFile(settingsPath(), JSON.stringify({ retry: { maxRetries: 0 } }));
    const naming: SentRequest[] = [];
    await withProvider(
      replay("anthropic/text-turn.txt"),
      async () => {
        const { run, settings } = await opened({
          prepare: undefined,
          launcher: realLauncher(),
          provider: "anthropic",
          model: "claude-haiku-4-5",
          env: offlineEnv({ ANTHROPIC_API_KEY: secret }),
        });
        try {
          void settings.manager().set("retry.maxRetries", 1, "global");
          await submit(run.tui, "first task");
          await waitFor(() => naming.length === 2, "the retried naming request");
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(naming).toHaveLength(2);
        } finally {
          await finish(run);
        }
      },
      { respond: unavailable, sent: naming },
    );
  });

  it("sends a Cache Warming refresh once, whatever retry.maxRetries is", async () => {
    await writeFile(settingsPath(), JSON.stringify({ retry: { maxRetries: 3 } }));
    const clock = new FakeWarmingClock();
    let warming = false;
    const recorded = await Bun.file(
      join(import.meta.dir, "fixtures/anthropic/text-turn.txt"),
    ).text();
    // Large enough that the expected savings of one refresh pass the minimum.
    const turn = recorded.replace('"input_tokens":25', '"input_tokens":900000');
    await withProvider(
      () =>
        warming
          ? unavailable()
          : new Response(turn, { headers: { "content-type": "text/event-stream" } }),
      async (sent) => {
        const { run } = await opened({
          prepare: undefined,
          launcher: realLauncher(),
          provider: "anthropic",
          model: "claude-haiku-4-5",
          cacheWarmingClock: clock,
          env: offlineEnv({ ANTHROPIC_API_KEY: secret, CODING_AGENT_CACHE_RETENTION: "short" }),
        });
        try {
          await submit(run.tui, "first task");
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(sent).toHaveLength(1);
          warming = true;
          clock.advanceBy(270_000);
          clock.fireDue();
          expect(clock.pending).toBe(0);
          // The warmer arms its next refresh only once the failed one has ended.
          await waitFor(() => clock.pending === 1, "the end of the warm request");
          expect(sent).toHaveLength(2);
        } finally {
          await finish(run);
        }
      },
    );
  });

  it.each(["Quit", "a signal"])("is on disk before %s ends the run", async (end) => {
    const storage = new InMemorySettingsStorage();
    let manager: SettingsManager | undefined;
    const run = start({
      createSettingsManager: async (options) => {
        manager = await SettingsManager.fromStorage(slowWrites(storage), options);
        return manager;
      },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    void manager?.set("followUpMode", "all", "global");

    if (end === "Quit") expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    else run.controller.abort();

    expect(await run.exited).toBe(end === "Quit" ? 0 : 130);
    expect(JSON.parse(storage.text("global") ?? "{}")).toEqual({ followUpMode: "all" });
  });
});

describe("a Coding Task", () => {
  it("opens one Agent Run under the Run Limits and streams it into the Session view", async () => {
    const requests: AgentRunRequest[] = [];
    const run = start({ prepare: scriptedAgent({ requests }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const reply = await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);
    expect(reply).toEqual({ ok: true, runId: runId(run.tui) });
    const { model: selected } = run.tui.latest().session;
    if (selected === undefined) throw new Error("no model is selected");
    // The TUI's run type leaves out the open Approval, which the controller's state passes along.
    const shownRun: object | undefined = run.tui.latest().run;
    expect(shownRun).toEqual({
      id: runId(run.tui),
      modelTurn: 1,
      maxModelTurns: 30,
      selection: { model: selected },
      approval: expect.objectContaining({ summary: "Run bun test", toolName: "bash" }),
    });
    expect(run.tui.latest().session.name).toBe("Make the tests pass");
    expect(run.tui.latest().pendingApproval?.summary).toBe("Run bun test");
    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    await awaitIdle(run.tui);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.limits.maxModelTurns).toBe(30);
    const model = run.tui.latest();
    expect(tasks(model)).toEqual(["Make the tests pass"]);
    expect(
      model.sessionView.some(
        (entry) => entry.kind === "assistant" && entry.text === "All tests pass.",
      ),
    ).toBe(true);
    expect(outcomes(model)).toEqual(["succeeded"]);
    await finish(run);
  });

  it("subscribes after the snapshot's last sequence before it dispatches start", async () => {
    const calls: string[] = [];
    const agent = scriptedAgent({ calls });
    const run = start({ prepare: agent.prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    expect(calls.slice(0, 2)).toEqual(["events(0)", "dispatch:start"]);
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await finish(run);
  });

  it("shows and saves the name the Session's model gives its first Coding Task", async () => {
    const run = start({
      prepare: scriptedAgent({ sessionName: '"Fix the failing tests"' }).prepare,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    await submit(run.tui, "Make the tests pass");
    await waitFor(
      () => run.tui.latest().session.name === "Fix the failing tests",
      "the model's Session name",
    );
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);

    const names = (await savedLines(sessionsFolder(agentHome, repoRoot))).filter(
      ({ record }) => record === "name",
    );
    expect(names).toEqual([
      {
        schemaVersion: 1,
        record: "name",
        occurredAt: expect.any(String),
        name: "Fix the failing tests",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);
    await finish(run);
  });

  it("runs the next Coding Task over the Session's Transcript once the first has settled", async () => {
    const requests: AgentRunRequest[] = [];
    const run = start({ prepare: scriptedAgent({ requests }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    await submit(run.tui, "first");
    await awaitApproval(run.tui);
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await awaitIdle(run.tui);
    await submit(run.tui, "second");
    await awaitApproval(run.tui);

    expect(tasks(run.tui.latest())).toEqual(["first", "second"]);
    // The only notice is the first Agent Run's own cancellation, not a refusal.
    expect(notices(run.tui.latest())).toEqual(["cancellation requested"]);
    expect(requests[1]?.transcript?.[0]).toEqual({ role: "user", content: "first" });
    expect(requests[1]?.systemPrompt).toBe(requests[0]?.systemPrompt);
    // The Session keeps the name of its first Coding Task.
    expect(run.tui.latest().session.name).toBe("first");
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 2);
    await finish(run);
  });

  it("is refused with the factory's message when its Agent Run cannot open", async () => {
    const agent = scriptedAgent();
    let attempts = 0;
    const prepare: Prepare = async (config) => {
      const prepared = await agent.prepare(config);
      if (!prepared.ok) return prepared;
      return {
        ...prepared,
        withModel: (model) => {
          const runs = prepared.withModel(model);
          return {
            ...runs,
            open: (request) =>
              ++attempts === 1
                ? { ok: false, code: "INVALID_CONFIGURATION", message: "the repository is gone" }
                : runs.open(request),
          };
        },
      };
    };
    const run = start({ prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(await submit(run.tui, "first")).toEqual({
      ok: false,
      reason: { code: "failed", message: "the repository is gone" },
      message: expect.any(String),
    });
    expect(notices(run.tui.latest())).toEqual([]);
    await submit(run.tui, "second");
    await awaitApproval(run.tui);

    expect(tasks(run.tui.latest())).toEqual(["second"]);
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await finish(run);
  });

  it("is queued while an Agent Run is active, and waits once the run is cancelled", async () => {
    const requests: AgentRunRequest[] = [];
    const run = start({ prepare: scriptedAgent({ requests }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    await submit(run.tui, "first");
    // The run waits at its Approval, so it takes no Steer before the cancel.
    await awaitApproval(run.tui);
    const second = await submit(run.tui, "second");
    const third = await run.tui.act("session.submit", { text: "third", kind: "followUp" });

    expect(second.ok && "itemId" in second && second.itemId).toMatch(/^queued-/);
    expect(third.ok && "itemId" in third && third.itemId).toMatch(/^queued-/);
    expect(requests).toHaveLength(1);
    expect(run.tui.latest().queue.items.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "steer", text: "second" },
      { kind: "followUp", text: "third" },
    ]);
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await awaitIdle(run.tui);

    // The Steer the run never took is a Follow-up now, and neither starts after a cancel.
    expect(run.tui.latest().queue).toEqual({
      items: [
        {
          id: second.ok && "itemId" in second ? second.itemId : "",
          kind: "followUp",
          text: "second",
        },
        { id: third.ok && "itemId" in third ? third.itemId : "", kind: "followUp", text: "third" },
      ],
      waiting: "cancelled",
    });
    expect(requests).toHaveLength(1);
    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "follow_ups_waiting", count: 2 },
      message: expect.any(String),
    });
    expect(run.tui.act("app.quit", { discard: 2 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
  });
});

describe("deciding an Approval", () => {
  it("allows the Tool Call, and the Session view shows its outcome", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    expect(await decide(run.tui, "allow")).toEqual({ ok: true });
    await awaitOutcomes(run.tui, 1);

    expect(toolCalls(run.tui.latest())).toEqual(["succeeded"]);
    expect(run.tui.latest().pendingApproval).toBeUndefined();
    await finish(run);
  });

  it("denies the Tool Call with the reason, and the Session view shows it denied", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    await decide(run.tui, "deny", "not on my machine");
    await awaitOutcomes(run.tui, 1);

    expect(toolCalls(run.tui.latest())).toEqual(["denied"]);
    expect(run.tui.latest().pendingApproval).toBeUndefined();
    await finish(run);
  });

  it("is refused when the Agent Run does not take it, and the pending Approval stays", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);
    const pending = pendingId(run.tui);

    const reply = await run.tui.act("run.resolveApproval", {
      runId: runId(run.tui),
      approvalId: "not-the-approval",
      decision: "allow",
    });

    expect(reply.ok === false && reply.reason.code).toBe("failed");
    expect(run.tui.latest().pendingApproval?.approvalId).toBe(pending);
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await finish(run);
  });
});

describe("cancelling", () => {
  it("cancels the Agent Run that run.cancel names and keeps the TUI up", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    expect(await cancel(run.tui)).toEqual({ ok: true });
    await awaitOutcomes(run.tui, 1);

    expect(outcomes(run.tui.latest())).toEqual(["cancelled"]);
    expect(run.tui.latest().pendingApproval).toBeUndefined();
    expect(run.tui.unmountedWith()).toBeUndefined();
    await finish(run);
  });

  it("cancels on a signal, waits for the Agent Run to settle, and only then unmounts", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    run.controller.abort("SIGINT");

    expect(await run.exited).toBe(130);
    const atUnmount = run.tui.unmountedWith();
    expect(atUnmount && outcomes(atUnmount)).toEqual(["cancelled"]);
  });

  it("ends the run with 130 on a signal while no Coding Task runs", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    run.controller.abort("SIGTERM");

    expect(await run.exited).toBe(130);
    expect(run.tui.unmountedWith()).toBeDefined();
  });

  it("refuses a submission with stopping while the run waits for the Agent Run to settle", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    run.controller.abort("SIGINT");
    const late = await submit(run.tui, "another");

    expect(late).toEqual({ ok: false, reason: { code: "stopping" }, message: expect.any(String) });
    expect(await run.exited).toBe(130);
    const atUnmount = run.tui.unmountedWith();
    expect(atUnmount && tasks(atUnmount)).toEqual(["Make the tests pass"]);
  });

  it("ends the run without a TUI when the signal came before it started", async () => {
    const tui = fakeTui();
    const controller = new AbortController();
    controller.abort("SIGINT");

    const run = start({ tui, signal: controller.signal });

    expect(await run.exited).toBe(130);
    expect(tui.mounted()).toBe(false);
  });

  it("ends the run without a TUI when the signal comes while the Session is prepared", async () => {
    const tui = fakeTui();
    const controller = new AbortController();
    const agent = scriptedAgent();
    const run = start({
      tui,
      signal: controller.signal,
      prepare: async (config) => {
        controller.abort("SIGINT");
        return agent.prepare(config);
      },
    });

    expect(await run.exited).toBe(130);
    expect(tui.mounted()).toBe(false);
  });
});

describe("quitting", () => {
  it("exits 0 on app.quit and unmounts the TUI", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });

    expect(await run.exited).toBe(0);
    expect(run.tui.unmountedWith()).toBeDefined();
  });

  it("refuses app.quit while an Agent Run is active", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    expect(await Promise.race([run.exited, Bun.sleep(20).then(() => "running")])).toBe("running");
    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    await finish(run);
  });
});

describe("the Session lock", () => {
  const lockPath = () => join(sessionsFolder(agentHome, repoRoot), `${SESSION_ID}.lock`);
  const lockNames = async () => {
    try {
      return (await readdir(sessionsFolder(agentHome, repoRoot))).filter((name) =>
        name.endsWith(".lock"),
      );
    } catch {
      return [];
    }
  };

  it("is held from the Session's creation and released after Quit", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    const record = JSON.parse(await Bun.file(lockPath()).text());
    expect(record).toMatchObject({
      schemaVersion: 1,
      pid: process.pid,
      repoRoot,
      sessionId: SESSION_ID,
    });
    expect(notices(run.tui.latest())).toEqual([]);

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(await lockNames()).toEqual([]);
  });

  it("is released only once a cancelled Agent Run has settled and is saved, then exits 130", async () => {
    // The TUI unmounts after the run settles. The lock must still be there at that moment.
    const fake = fakeTui();
    let heldAtUnmount: boolean | undefined;
    let lastLineAtUnmount: SavedLine | undefined;
    const tui: FakeTui = {
      ...fake,
      render(props) {
        const handle = fake.render(props);
        return {
          ...handle,
          emergencyTeardown() {},
          async unmount() {
            heldAtUnmount = existsSync(lockPath());
            lastLineAtUnmount = (await savedLines(sessionsFolder(agentHome, repoRoot))).at(-1);
            await handle.unmount();
          },
        };
      },
    };
    const run = start({ tui });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    run.controller.abort("SIGHUP");

    expect(await run.exited).toBe(130);
    expect(outcomes(fake.unmountedWith() ?? run.tui.latest())).toEqual(["cancelled"]);
    expect(heldAtUnmount).toBe(true);
    expect(lastLineAtUnmount).toMatchObject({ type: "run_settled" });
    expect(await lockNames()).toEqual([]);
  });

  it("is released by the process exit listener when the run ends without its finally", async () => {
    const before = process.listeners("exit");
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    const added = process.listeners("exit").filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    expect(existsSync(lockPath())).toBe(true);
    added[0]?.(0);
    expect(existsSync(lockPath())).toBe(false);

    await finish(run);
    // The listener goes with the run.
    expect(process.listeners("exit")).toEqual(before);
  });

  it("is not taken when the run is refused before the Session is created", async () => {
    const run = start({ repoRoot: join(repoRoot, "missing") });

    expect(await run.exited).toBe(2);
    expect(await readdir(agentHome)).toEqual([]);
  });

  it("is released before exit 2 when the given model fails its check", async () => {
    const run = start({ model: "no-such-model" });

    expect(await run.exited).toBe(2);
    expect(existsSync(join(sessionsFolder(agentHome, repoRoot), `${SESSION_ID}.lock`))).toBe(false);
  });

  it("says once that another Coding Agent is running on the same Repository Root", async () => {
    const sessionId = crypto.randomUUID();
    await holdLockElsewhere(sessionId);

    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      `Another Coding Agent is running in ${shownPath(repoRoot, homedir())} (PID ${process.ppid}).`,
    ]);
    await finish(run);
    // The other Coding Agent's lock is left alone.
    expect(await lockNames()).toEqual([`${sessionId}.lock`]);
  });

  it("keeps the Session in memory when the lock cannot be written", async () => {
    // A file where CODING_AGENT_HOME's sessions folder goes makes every lock fail with an error
    // other than EEXIST.
    await writeFile(join(agentHome, "sessions"), "not a folder");
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shown = notices(run.tui.latest());
    expect(shown).toHaveLength(1);
    expect(shown[0]).toStartWith("Sessions are not saved: ");

    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);
    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    await finish(run);
  });
});

// An acquirer whose fetches settle only when the test says so, like a download in flight.
function heldAcquirer(tui: FakeTui) {
  const fetches: {
    readonly name: ManagedToolName;
    readonly tuiMounted: boolean;
    readonly signal: AbortSignal | undefined;
    readonly settle: (result: AcquireResult) => void;
  }[] = [];
  const acquirer: ToolAcquirer = {
    acquire: (name, options) => {
      const { promise, resolve } = Promise.withResolvers<AcquireResult>();
      fetches.push({ name, tuiMounted: tui.mounted(), signal: options?.signal, settle: resolve });
      return promise;
    },
  };
  const fetched = (name: ManagedToolName) => {
    const found = fetches.find((fetch) => fetch.name === name);
    if (found === undefined) throw new Error(`${name} was never fetched`);
    return found;
  };
  return { acquirer, fetches, fetched };
}

const cancelledFetch: AcquireResult = { ok: false, reason: "cancelled", message: "cancelled" };

async function startPrefetching() {
  const tui = fakeTui();
  const held = heldAcquirer(tui);
  const run = start({ tui, prepare: scriptedAgent({ acquirer: held.acquirer }).prepare });
  await waitFor(() => held.fetches.length === 2, "both fetches to start");
  return { run, ...held };
}

describe("fetching the Managed Binaries", () => {
  it("starts once the TUI is up and fetches rg and fd at the same time", async () => {
    const { run, fetches, fetched } = await startPrefetching();

    expect(fetches.map(({ name, tuiMounted }) => [name, tuiMounted])).toEqual([
      ["rg", true],
      ["fd", true],
    ]);
    fetched("rg").settle(cancelledFetch);
    fetched("fd").settle(cancelledFetch);
    await finish(run);
  });

  it("shows an info or a warning status as a Session notice as soon as it arrives", async () => {
    const { run, fetched } = await startPrefetching();

    fetched("fd").settle({
      ok: true,
      path: "/usr/bin/fd",
      version: "10.5.1",
      status: { level: "warning", message: "Using fd 10.5.1 from PATH." },
    });
    await waitFor(() => notices(run.tui.latest()).length === 1, "the first notice");
    fetched("rg").settle({
      ok: true,
      path: `/cache/${secret}/rg`,
      version: "16.0.0",
      status: { level: "info", message: `Installed rg 16.0.0 to /cache/${secret}/rg.` },
    });
    await waitFor(() => notices(run.tui.latest()).length === 2, "the second notice");

    expect(notices(run.tui.latest())).toEqual([
      "Using fd 10.5.1 from PATH.",
      "Installed rg 16.0.0 to /cache/[redacted]/rg.",
    ]);
    await finish(run);
  });

  it("adds no notice for a binary already there or for a fetch that failed", async () => {
    const { run, fetched } = await startPrefetching();

    fetched("rg").settle({ ok: true, path: "/cache/rg", version: "16.0.0" });
    fetched("fd").settle({ ok: false, reason: "offline", message: "fd is not available" });
    await finish(run);

    const atUnmount = run.tui.unmountedWith();
    expect(atUnmount && notices(atUnmount)).toEqual([]);
  });

  it("does not block the Prompt while the fetches are in flight", async () => {
    const { run, fetched } = await startPrefetching();

    expect((await submit(run.tui, "Make the tests pass")).ok).toBe(true);
    await awaitApproval(run.tui);

    await cancel(run.tui);
    await awaitOutcomes(run.tui, 1);
    fetched("rg").settle(cancelledFetch);
    fetched("fd").settle(cancelledFetch);
    await finish(run);
  });

  it.each([
    {
      name: "app.quit",
      code: 0,
      end: (run: ReturnType<typeof start>) => run.tui.act("app.quit", { discard: 0 }),
    },
    {
      name: "a signal",
      code: 130,
      end: (run: ReturnType<typeof start>) => run.controller.abort("SIGINT"),
    },
  ])(
    "aborts the fetches on $name and unmounts only once they have cleaned up",
    async ({ code, end }) => {
      const { run, fetches, fetched } = await startPrefetching();

      end(run);
      await waitFor(() => fetches.every(({ signal }) => signal?.aborted), "both fetches to abort");
      // The acquirer is still removing its staging files.
      fetched("rg").settle(cancelledFetch);
      await Bun.sleep(20);
      expect(run.tui.unmountedWith()).toBeUndefined();
      fetched("fd").settle(cancelledFetch);

      expect(await run.exited).toBe(code);
      expect(run.tui.unmountedWith()).toBeDefined();
    },
  );
});

async function runCodingTask(tui: FakeTui, text: string): Promise<void> {
  const settled = outcomes(tui.latest()).length;
  await submit(tui, text);
  await awaitApproval(tui);
  await decide(tui, "allow");
  await awaitOutcomes(tui, settled + 1);
  await awaitIdle(tui);
}

// An Extension whose `session_shutdown` handler lasts until `letStop`.
async function slowToStop() {
  const extension = join(agentHome, "slow-to-stop.ts");
  const started = join(agentHome, "stopping");
  const released = join(agentHome, "let-stop");
  await writeFile(
    extension,
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      "export default (api) => {",
      '  api.on("session_shutdown", async () => {',
      `    writeFileSync(${JSON.stringify(started)}, "");`,
      `    while (!existsSync(${JSON.stringify(released)})) await Bun.sleep(5);`,
      "  });",
      "};",
    ].join("\n"),
  );
  return {
    extension,
    stopping: () => existsSync(started),
    letStop: () => writeFile(released, ""),
  };
}

async function quit(run: ReturnType<typeof start>): Promise<void> {
  expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
  expect(await run.exited).toBe(0);
}

describe("the Session file", () => {
  const folder = () => sessionsFolder(agentHome, repoRoot);

  it("holds the Session from its first Coding Task on, in the lock's folder", async () => {
    const before = Date.now();
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    expect(await sessionFileNames(folder())).toEqual([]);

    await runCodingTask(run.tui, "Make the tests pass");

    const [name] = await sessionFileNames(folder());
    expect(name).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b\.jsonl$/,
    );
    const [header, systemPrompt, ...events] = await savedLines(folder());
    expect(header).toEqual({
      schemaVersion: 1,
      record: "header",
      sessionId: SESSION_ID,
      createdAt: expect.any(String),
      repoRoot,
    });
    expect(Date.parse(String(header?.createdAt))).toBeWithin(before, Date.now() + 1);
    expect(systemPrompt).toEqual({
      schemaVersion: 1,
      record: "system_prompt",
      occurredAt: header?.createdAt,
      text: SCRIPTED_SYSTEM_PROMPT,
      codingAgent: { version: "0.0.1", commit: null },
      tools: ["bash"],
    });
    // The selection and the prompt are saved first, then the Agent Run (ADR 0009 §4.5).
    expect(events.slice(0, 2).map(({ record }) => record)).toEqual([
      "session_model_selected",
      "coding_task_submitted",
    ]);
    expect(events[1]).toMatchObject({ text: "Make the tests pass" });
    const runEvents = events.filter(({ record }) => record === "event");
    expect(runEvents[0]).toMatchObject({ type: "run_started", sequence: 1 });
    expect(runEvents.at(-1)).toMatchObject({ type: "run_settled" });
    await finish(run);
  });

  it.skipIf(noModeBits)("is created 0600 in a 0700 folder", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "Make the tests pass");

    const [name = ""] = await sessionFileNames(folder());
    expect((await stat(folder())).mode & 0o777).toBe(0o700);
    expect((await stat(join(folder(), name))).mode & 0o777).toBe(0o600);
    await finish(run);
  });

  it("is not left by a Session that ends before its first Coding Task", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);

    expect(await readdir(folder())).toEqual([]);
  });

  it("is not written without the Session lock", async () => {
    const lock = await holdLockElsewhere(SESSION_ID);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "Make the tests pass");

    expect(notices(run.tui.latest())).toEqual([
      `Sessions are not saved: ${lock} is held by another process`,
    ]);
    expect(await sessionFileNames(folder())).toEqual([]);
    await finish(run);
  });

  it("is not created again once it is deleted, and the Session keeps its lock", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "first");
    const [name = ""] = await sessionFileNames(folder());
    await rm(join(folder(), name));

    await runCodingTask(run.tui, "second");

    const shown = notices(run.tui.latest());
    expect(shown).toHaveLength(1);
    expect(shown[0]).toStartWith("This Session is no longer saved: ");
    expect(await readdir(folder())).toEqual([`${SESSION_ID}.lock`]);
    await finish(run);
    expect(await readdir(folder())).toEqual([]);
  });

  it("never holds the credential", async () => {
    const run = start({ prepare: scriptedAgent({ answer: `The key is ${secret}.` }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, `Use ${secret}`);

    const saved = JSON.stringify(await savedLines(folder()));
    expect(saved).not.toContain(secret);
    expect(saved).toContain("Use [redacted]");
    expect(saved).toContain("The key is [redacted].");
    await finish(run);
  });
});

describe("Session Usage from a Session file", () => {
  const opening: { name: string; setup: Setup; picker?: true }[] = [
    { name: "--continue", setup: { continueLatest: true } },
    { name: "--session", setup: { session: { id: SESSION_ID, anyRoot: false } } },
    {
      name: "the Session picker",
      setup: { pickSession: true, sessionId: "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b" },
      picker: true,
    },
  ];

  it.each(opening)("opens through $name with Model Turn usage only", async ({ setup, picker }) => {
    const namingUsage = { inputTokens: 9000, outputTokens: 8000 };
    await writeSessionLines(sessionsFolder(agentHome, repoRoot), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("saved-1", "first", "11:00"),
      recordLine("name", {
        occurredAt: "2026-12-02T11:01:00.000Z",
        name: "Saved name",
        usage: namingUsage,
      }),
      ...runLines("saved-2", "second", "12:00"),
    ]);
    const run = start(setup);
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      if (picker) {
        expect(await run.tui.act("session.resume", { sessionId: SESSION_ID, discard: 0 })).toEqual({
          ok: true,
        });
      }
      // Two saved turns, each with 1 input and 1 output token. Naming and settled totals add nothing.
      expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, name: "Saved name" });
      expect(run.tui.latest().session.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
      await runCodingTask(run.tui, "next");
      // The scripted Agent Run completes two more Model Turns; its cost cannot make the old cost known.
      expect(run.tui.latest().session.usage).toEqual({ inputTokens: 4, outputTokens: 4 });
    } finally {
      await finish(run);
    }
  });
});

describe("--continue", () => {
  const folder = () => sessionsFolder(agentHome, repoRoot);
  const shownRoot = () => shownPath(repoRoot, homedir());
  const rows = (model: TuiModel) =>
    model.sessionView.filter(({ id }) => !id.startsWith("coding-agent/notice-"));
  const NEWER_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

  const continued = async (setup: Setup = {}) => {
    const run = start({ continueLatest: true, sessionId: NEWER_ID, ...setup });
    await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");
    if (!run.tui.mounted()) throw new Error(run.stderr.join(""));
    return run;
  };

  it("shows the rows from before Quit, and the next run carries the Session's Transcript", async () => {
    const requests: AgentRunRequest[] = [];
    const first = start({ prepare: scriptedAgent({ requests }).prepare });
    await waitFor(() => first.tui.mounted(), "the TUI");
    await runCodingTask(first.tui, "Make the tests pass");
    await submit(first.tui, "Then lint");
    await awaitApproval(first.tui);
    await decide(first.tui, "deny", "not now");
    await awaitOutcomes(first.tui, 2);
    await awaitIdle(first.tui);
    const before = first.tui.latest();
    await quit(first);
    const [name = ""] = await sessionFileNames(folder());
    const saved = await Bun.file(join(folder(), name)).text();

    const run = await continued({ prepare: scriptedAgent({ requests }).prepare });

    // The Session Usage is summed from the file's completed Model Turns (ADR 0009 §12).
    expect(before.session.usage).toBeDefined();
    expect(run.tui.latest().session).toEqual(before.session);
    expect(rows(run.tui.latest())).toEqual(rows(before));
    expect(notices(run.tui.latest())).toEqual([]);
    expect(run.tui.latest().run).toBeUndefined();
    expect(await Bun.file(join(folder(), name)).text()).toBe(saved);
    expect(existsSync(join(folder(), `${SESSION_ID}.lock`))).toBe(true);

    await runCodingTask(run.tui, "And commit");

    const [, second, third] = requests;
    expect(third?.transcript?.slice(0, second?.transcript?.length)).toEqual(
      second?.transcript?.slice(),
    );
    expect(third?.transcript?.filter(({ content }) => typeof content === "string")).toEqual([
      { role: "user", content: "Make the tests pass" },
      { role: "user", content: "Then lint" },
    ]);
    expect(third?.systemPrompt).toBe(second?.systemPrompt ?? "");
    expect(tasks(run.tui.latest())).toEqual(["Make the tests pass", "Then lint", "And commit"]);
    expect(run.tui.latest().session.name).toBe("Make the tests pass");
    const lines = await savedLines(folder());
    expect(lines.filter(({ type }) => type === "run_started")).toHaveLength(3);
    expect(lines.filter(({ record }) => record === "header")).toHaveLength(1);
    await quit(run);
    expect(await readdir(folder())).toEqual([name]);
  });

  it("keeps the name the model gave and never sends the naming request again", async () => {
    const first = start({
      prepare: scriptedAgent({ sessionName: "Fix the failing tests" }).prepare,
    });
    await waitFor(() => first.tui.mounted(), "the TUI");
    await submit(first.tui, "Make the tests pass");
    await waitFor(
      () => first.tui.latest().session.name === "Fix the failing tests",
      "the model's Session name",
    );
    await cancel(first.tui);
    await awaitOutcomes(first.tui, 1);
    await awaitIdle(first.tui);
    await quit(first);

    let asked = 0;
    const agent = scriptedAgent({ sessionName: "Another name" });
    const run = await continued({
      prepare: async (config) => {
        const prepared = await agent.prepare(config);
        if (!prepared.ok) return prepared;
        return {
          ...prepared,
          withModel: (modelConfig) => {
            const runs = prepared.withModel(modelConfig);
            const { model } = runs;
            const stream: typeof model.stream = (context, request) => {
              asked += 1;
              return model.stream(context, request);
            };
            return { ...runs, model: { ...model, stream } };
          },
        };
      },
    });
    expect(run.tui.latest().session.name).toBe("Fix the failing tests");
    await runCodingTask(run.tui, "And commit");

    expect(asked).toBe(0);
    expect(run.tui.latest().session.name).toBe("Fix the failing tests");
    const names = (await savedLines(folder())).filter(({ record }) => record === "name");
    expect(names.map(({ name }) => name)).toEqual(["Fix the failing tests"]);
    await quit(run);
  });

  it.each([
    { name: "the Project Instructions changed", systemPrompt: "Built from an edited AGENTS.md." },
    { name: "the same one would be built now", systemPrompt: SCRIPTED_SYSTEM_PROMPT },
  ])("reuses the stored system prompt with no notice when $name", async ({ systemPrompt }) => {
    const first = start();
    await waitFor(() => first.tui.mounted(), "the TUI");
    await runCodingTask(first.tui, "first");
    await quit(first);

    const requests: AgentRunRequest[] = [];
    const agent = scriptedAgent({ requests });
    const run = await continued({
      prepare: async (config) => {
        const prepared = await agent.prepare(config);
        return prepared.ok
          ? {
              ...prepared,
              systemPrompt,
              skippedInstructions: [{ path: "CLAUDE.md", reason: "empty" }],
            }
          : prepared;
      },
    });
    await runCodingTask(run.tui, "second");

    expect(requests[0]?.systemPrompt).toBe(SCRIPTED_SYSTEM_PROMPT);
    expect(notices(run.tui.latest())).toEqual([]);
    await quit(run);
  });

  it("rebuilds the system prompt, and says so after the redrawn rows, when the tools changed", async () => {
    const first = start();
    await waitFor(() => first.tui.mounted(), "the TUI");
    await runCodingTask(first.tui, "first");
    await quit(first);

    const requests: AgentRunRequest[] = [];
    const agent = scriptedAgent({ requests });
    const run = await continued({
      prepare: async (config) => {
        const prepared = await agent.prepare(config);
        return prepared.ok
          ? {
              ...prepared,
              systemPrompt: "Built now.",
              toolNames: ["bash", "grep"],
              skippedInstructions: [{ path: "CLAUDE.md", reason: "empty" }],
            }
          : prepared;
      },
    });

    expect(run.tui.latest().sessionView.slice(-2)).toMatchObject([
      { kind: "notice", text: "System prompt rebuilt: the tools changed." },
      { kind: "notice", text: "Project Instructions candidate CLAUDE.md skipped: empty" },
    ]);
    await runCodingTask(run.tui, "second");
    expect(requests[0]?.systemPrompt).toBe("Built now.");
    await quit(run);
  });

  it("opens the Session with the newest activity, not the one created last", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "used last", "15:00"),
    ]);
    await writeSessionLines(folder(), NEWER_ID, [
      headerLine(NEWER_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "used first", "11:00"),
    ]);

    const run = await continued();

    expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, name: "used last" });
    await quit(run);
  });

  it("goes on after a crash between a message's Tool Calls and their first event", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine({ codingAgent: BUILD_INFO, tools: ["bash"] }),
      ...cutOffRunLines("crashed", "Make the tests pass", "11:00", ["call-a", "call-b"]),
    ]);
    const requests: AgentRunRequest[] = [];

    const run = await continued({ prepare: scriptedAgent({ requests }).prepare });

    expect(outcomes(run.tui.latest())).toEqual(["interrupted"]);
    expect(notices(run.tui.latest())).toEqual([
      "The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished " +
        "Tool Calls are closed as not completed.",
    ]);
    await runCodingTask(run.tui, "Go on");
    expect(outcomes(run.tui.latest())).toEqual(["interrupted", "succeeded"]);
    const closed = requests[0]?.transcript?.flatMap(({ content }) =>
      typeof content === "string" ? [] : content.filter(({ type }) => type === "tool_result"),
    );
    expect(closed).toMatchObject([{ toolCallId: "call-a" }, { toolCallId: "call-b" }]);
    const ends = (await savedLines(folder())).filter(
      ({ record, type }) => record === "interrupted" || type === "run_settled",
    );
    expect(ends.map(({ record }) => record)).toEqual(["interrupted", "event"]);
    await quit(run);
  });

  it("redacts the credential it starts with in what an earlier one saved", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", `Use ${secret}`, "11:00"),
    ]);

    const run = await continued();

    expect(JSON.stringify(run.tui.latest())).not.toContain(secret);
    expect(run.tui.latest().session.name).toBe("Use [redacted]");
    await quit(run);
  });

  it("names the Session of another Coding Agent on the same Repository Root", async () => {
    await writeSessionLines(folder(), NEWER_ID, [
      headerLine(NEWER_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "11:00"),
    ]);
    await holdLockElsewhere(NEWER_ID);

    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      `Another Coding Agent is running in ${shownRoot()} (PID ${process.ppid}, Session "fix login redirect").`,
    ]);
    await quit(run);
  });

  it.each([
    { where: "a refusal", args: { continueLatest: true as const } },
    { where: "the notice of another Coding Agent", args: {} },
  ])(
    "shows no part of a credential that a long Session name is cut in, in $where",
    async ({ args }) => {
      await writeSessionLines(folder(), NEWER_ID, [
        headerLine(NEWER_ID, repoRoot),
        promptLine(),
        ...runLines("run-1", `${"x".repeat(50)} ${secret}`, "11:00"),
      ]);
      await holdLockElsewhere(NEWER_ID);

      const run = start(args);
      await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");

      const shown = run.tui.mounted() ? notices(run.tui.latest()).join("") : run.stderr.join("");
      expect(shown).toContain(`${"x".repeat(50)} [redact`);
      expect(shown).not.toContain(secret.slice(0, 5));
      if (run.tui.mounted()) await quit(run);
    },
  );

  it("gets the same notice on the Session it resumes", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine({ codingAgent: BUILD_INFO, tools: ["bash"] }),
      ...runLines("run-1", "mine", "15:00"),
    ]);
    await holdLockElsewhere(NEWER_ID);

    const run = await continued();

    expect(notices(run.tui.latest())).toEqual([
      `Another Coding Agent is running in ${shownRoot()} (PID ${process.ppid}).`,
    ]);
    await quit(run);
  });

  it("exits 2 with the error before the TUI draws when the lock cannot be written", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "11:00"),
    ]);
    await mkdir(join(folder(), `${SESSION_ID}.lock`));

    const run = start({ continueLatest: true });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toStartWith(
      'coding-agent: The latest Session, "fix login redirect", cannot be opened: ',
    );
    expect(run.tui.mounted()).toBe(false);
  });

  it("exits 2 when another terminal takes the Session after it was picked", async () => {
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "11:00"),
    ]);
    const agent = scriptedAgent();
    let lock = "";

    const run = start({
      continueLatest: true,
      prepare: async (config) => {
        lock = await holdLockElsewhere(SESSION_ID);
        return agent.prepare(config);
      },
    });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toContain(`is open in another terminal (PID ${process.ppid}).`);
    expect(existsSync(lock)).toBe(true);
    expect(run.tui.mounted()).toBe(false);
  });
});

describe("switching Sessions with Ctrl+N and Ctrl+R", () => {
  const folder = () => sessionsFolder(agentHome, repoRoot);
  const NEW_ID = "7c6b5a49-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  const SAVED_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  const NEWEST_ID = "5a6b7c8d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  type SavedModel = { provider: string; id: string; name: string };
  const lite: SavedModel = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
  const flash: SavedModel = { provider: "google", id: "gemini-2.5-flash", name: "Flash" };
  const scripted: SavedModel = { provider: "scripted", id: "scripted-1", name: "Scripted" };
  const shown = ({ provider, id }: SavedModel) => ({ provider, id });
  const locks = async () => (await readdir(folder())).filter((name) => name.endsWith(".lock"));

  const save = (sessionId: string, objective: string, model: SavedModel, minute = "11:00") =>
    writeSessionLines(folder(), sessionId, [
      headerLine(sessionId, repoRoot),
      // Built as now, so that resuming it rebuilds no system prompt.
      promptLine({ codingAgent: BUILD_INFO, tools: ["bash"] }),
      ...runLines("run-1", objective, minute, { model }),
    ]);

  it("starts a new Session on Ctrl+N with the model kept and the previous one's lock released", async () => {
    const requests: AgentRunRequest[] = [];
    const run = start({
      sessionIds: [SESSION_ID, NEW_ID],
      prepare: scriptedAgent({ requests }).prepare,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "first");
    const model = run.tui.latest().session.model;

    expect(await run.tui.act("session.new", { discard: 0 })).toEqual({
      ok: true,
      sessionId: NEW_ID,
      previousSaved: true,
    });

    expect(run.tui.latest().session).toMatchObject({ id: NEW_ID, model });
    expect(run.tui.latest().session.name ?? "").toBe("");
    expect(tasks(run.tui.latest())).toEqual([]);
    expect(await locks()).toEqual([`${NEW_ID}.lock`]);
    await runCodingTask(run.tui, "second");
    expect(
      requests.at(-1)?.transcript?.filter(({ content }) => typeof content === "string"),
    ).toEqual([]);
    expect((await sessionFileNames(folder())).length).toBe(2);
    await quit(run);
    expect(await locks()).toEqual([]);
  });

  it("lists the Root's Sessions on Ctrl+R and resumes one, with its rows, lock and file", async () => {
    await save(SAVED_ID, "fix login redirect", lite);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "first");

    const listed = await run.tui.act("session.list", {});
    if (!listed.ok) throw new Error(JSON.stringify(listed));
    expect(listed.root).toBe(repoRoot);
    const statuses = new Map(listed.sessions.map(({ id, status }) => [id, status.kind]));
    expect(statuses).toEqual(
      new Map([
        [SESSION_ID, "current"],
        [SAVED_ID, "free"],
      ]),
    );

    expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });

    expect(run.tui.latest().session).toMatchObject({ id: SAVED_ID, name: "fix login redirect" });
    expect(tasks(run.tui.latest())).toEqual(["fix login redirect"]);
    expect(notices(run.tui.latest())).toEqual([]);
    expect(await locks()).toEqual([`${SAVED_ID}.lock`]);
    await runCodingTask(run.tui, "go on");
    const files = await sessionFileNames(folder());
    const file = files.find((name) => name.includes(SAVED_ID)) ?? "";
    const saved = await Bun.file(join(folder(), file)).text();
    expect(saved).toContain('"objective":"go on"');
    await quit(run);
  });

  it("prints the resume line of the Session that Ctrl+R switched to", async () => {
    await save(SAVED_ID, "fix login redirect", lite);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "first");

    expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });
    await quit(run);

    expect(run.stdout).toEqual([
      'Session "fix login redirect" saved. Resume: coding-agent --session 9f8e7d6c\n',
    ]);
  });

  it("refuses a Session open in another terminal, and stays in the current one", async () => {
    await save(SAVED_ID, "fix login redirect", lite);
    await holdLockElsewhere(SAVED_ID);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toMatchObject({
      ok: false,
      reason: { code: "held", pid: process.ppid },
    });

    expect(run.tui.latest().session.id).toBe(SESSION_ID);
    expect((await locks()).sort()).toEqual([`${SESSION_ID}.lock`, `${SAVED_ID}.lock`].sort());
    await quit(run);
  });

  it("keeps the current model with a notice when the resumed Session's model fails the checks", async () => {
    // The newest Session gives the new one its model, and the older one has an unknown model.
    await save(NEWEST_ID, "add rate limits", lite, "12:00");
    await save(SAVED_ID, "fix login redirect", scripted);
    const run = start({ withoutModel: true });
    await waitFor(() => run.tui.mounted(), "the TUI");
    expect(run.tui.latest().session.model).toMatchObject(shown(lite));

    expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });

    expect(run.tui.latest().session).toMatchObject({ id: SAVED_ID, model: shown(lite) });
    expect(notices(run.tui.latest())).toEqual([
      `Kept google/${READ_ONLY_RUN.model}: scripted/scripted-1, the model of Session ` +
        '"fix login redirect", is not a known model.',
    ]);
    await quit(run);
  });

  it("uses flags only at the initial opening, then takes the resumed Session's model", async () => {
    await save(NEWEST_ID, "add rate limits", lite, "12:00");
    await save(SAVED_ID, "fix login redirect", flash);
    const models: SessionModelConfig[] = [];
    const following = start({ withoutModel: true, prepare: scriptedAgent({ models }).prepare });
    await waitFor(() => following.tui.mounted(), "the TUI");

    expect(await following.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });
    expect(following.tui.latest().session.model).toMatchObject(shown(flash));
    expect(models.map(({ model }) => shown(model))).toEqual([shown(lite), shown(flash)]);
    expect(notices(following.tui.latest())).toEqual([]);
    await quit(following);

    // The initial selection from flags applies only to the first Session.
    const given = start();
    await waitFor(() => given.tui.mounted(), "the TUI");
    expect(await given.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
      ok: true,
    });
    expect(given.tui.latest().session).toMatchObject({ id: SAVED_ID, model: shown(flash) });
    expect(notices(given.tui.latest())).toEqual([]);
    await quit(given);
  });

  it("uses defaultModel before Repository Root history", async () => {
    await save(SAVED_ID, "historical model", lite);
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultModel: `google/${flash.id}` }),
    );
    const run = start({ withoutModel: true });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.model).toMatchObject(shown(flash));
    } finally {
      await quit(run);
    }
  });

  it("uses Repository Root history when defaultModel has invalid syntax", async () => {
    await save(SAVED_ID, "historical model", lite);
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultModel: "private-model-*" }),
    );
    const run = start({ withoutModel: true });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.model).toMatchObject(shown(lite));
      expect(notices(run.tui.latest())).toEqual([
        "Ignored defaultModel in settings.json: it must be a Model Reference without globs.",
      ]);
    } finally {
      await quit(run);
    }
  });

  const selections = async (id: string) =>
    (await savedLines(folder(), id)).filter(({ record }) => record === "session_model_selected");

  it("pulls safe model metadata and uses the same selection through /model", async () => {
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultModel: `google/${flash.id}`, scopedModels: [false] }),
    );
    const models: SessionModelConfig[] = [];
    const run = start({ prepare: scriptedAgent({ models }).prepare });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      const listed = await run.tui.act("model.list", {});
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      const gemini = listed.models.find(
        ({ provider, id }) => provider === "google" && id === flash.id,
      );
      expect(gemini).toMatchObject({
        kind: "physical",
        available: true,
        current: false,
        isDefault: true,
        refusal: null,
      });
      expect(gemini?.contextWindow).toBeNull();
      expect(
        listed.models.find(({ provider, current }) => provider === "google" && current)?.id,
      ).toBe(lite.id);
      expect(listed.providers).toContainEqual({
        provider: "google",
        state: "ready",
        label: "GOOGLE_API_KEY",
      });
      const refused = listed.models.find(
        ({ provider, available }) => provider === "anthropic" && !available,
      );
      if (refused === undefined) throw new Error("Expected a model without credentials");
      expect(listed.problems.join(" ")).toContain("Scoped models: ignored");
      expect(JSON.stringify(listed)).not.toContain(secret);
      expect(JSON.parse(JSON.stringify(listed))).toEqual(listed);
      expect(models.map(({ model }) => shown(model))).toEqual([shown(lite)]);
      expect(await run.tui.act("model.select", shown(refused))).toMatchObject({
        ok: false,
        reason: { code: "no_credential" },
      });
      expect(await submit(run.tui, `/model ${refused.provider}/${refused.id}`)).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_model_selector", query: `${refused.provider}/${refused.id}` },
      });
      expect(await submit(run.tui, "/model FAST flash")).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_model_selector", query: "FAST flash" },
      });
      expect(await submit(run.tui, `/model ${flash.id}`)).toEqual({ ok: true, handled: true });
      expect(run.tui.latest().session.model).toMatchObject(shown(flash));
      expect(await sessionFileNames(folder())).toEqual([]);
    } finally {
      await quit(run);
    }
  });

  it("reports blocked providers from models.json in model.list and refuses them in model.select", async () => {
    await writeFile(
      join(agentHome, "models.json"),
      JSON.stringify({
        providers: {
          openai: {
            baseUrl: "https://proxy.example/v1",
          },
          "bad-custom": {
            api: "openai-responses",
            baseUrl: "not-a-url",
            apiKeyEnv: "BAD_CUSTOM_KEY",
            models: [{ id: "bad-model", name: "Bad Model" }],
          },
        },
      }),
    );
    const run = start({ env: { GOOGLE_API_KEY: secret, OPENAI_API_KEY: "sk-openai-blocked" } });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      const listed = await run.tui.act("model.list", {});
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      expect(listed.problems.length).toBeGreaterThan(0);
      expect(listed.providers).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          label: expect.stringContaining("blocked (configuration)"),
        }),
      );
      const blockedModel = listed.models.find(({ provider }) => provider === "openai");
      if (blockedModel === undefined) throw new Error("Expected a blocked openai model");
      expect(blockedModel).toMatchObject({
        available: false,
        blocked: true,
        refusal: `openai/${blockedModel.id} is blocked (configuration): run coding-agent models --all`,
      });
      expect(await run.tui.act("model.select", shown(blockedModel))).toMatchObject({
        ok: false,
        reason: { code: "blocked" },
      });
    } finally {
      await quit(run);
    }
  });

  it("validates exact selection, carries it through Ctrl+N and creates no empty Session", async () => {
    const run = start({ sessionIds: [SESSION_ID, NEW_ID] });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(
        await run.tui.act("model.select", { provider: "google", id: "Gemini-2.5-flash" }),
      ).toMatchObject({
        ok: false,
        reason: { message: expect.stringContaining("is not a known model") },
      });
      expect(run.tui.latest().session.model).toMatchObject(shown(lite));
      expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
      expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({
        ok: true,
        sessionId: NEW_ID,
        previousSaved: false,
      });
      expect(run.tui.latest().session.model).toMatchObject(shown(flash));
      expect(await sessionFileNames(folder())).toEqual([]);
    } finally {
      await quit(run);
    }
  });

  it("uses scoped startup and model switch levels in preference to the current level", async () => {
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({
        defaultThinkingLevel: "low",
        scopedModels: [
          { model: lite.id, thinkingLevel: "high" },
          { model: `google/${lite.id}`, thinkingLevel: "max" },
        ],
      }),
    );
    const run = start({ prepare: undefined, launcher: realLauncher() });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
      expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
      expect(run.tui.latest().session.thinkingLevel).toBeNull();
      expect(notices(run.tui.latest()).join(" ")).toContain("Adjusted high → default.");
      expect(await run.tui.act("model.select", shown(lite))).toEqual({ ok: true });
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
    } finally {
      await quit(run);
    }
  });

  it.each([
    { requested: "medium", declared: { off: "none", low: "LOW", max: "HIGH" }, expected: "low" },
    { requested: "medium", declared: { off: "none", high: "HIGH", max: "HIGH" }, expected: "high" },
  ])(
    "adjusts $requested to $expected using only declared non-off levels",
    async ({ requested, declared, expected }) => {
      await writeFile(
        join(agentHome, "settings.json"),
        JSON.stringify({ defaultThinkingLevel: requested }),
      );
      await writeFile(
        join(agentHome, "models.json"),
        JSON.stringify({
          providers: { google: { modelOverrides: { [lite.id]: { thinkingLevels: declared } } } },
        }),
      );
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(run.tui.latest().session.thinkingLevel).toBe(expected);
        expect(notices(run.tui.latest()).join(" ")).toContain(`from ${requested} to ${expected}`);
      } finally {
        await quit(run);
      }
    },
  );

  it("routes /thinking through the controller without changing Settings or the active Agent Run", async () => {
    const settings = join(agentHome, "settings.json");
    const written = '{ "defaultThinkingLevel": "low" }\n';
    await writeFile(settings, written);
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(await submit(run.tui, "/thinking")).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_thinking_level" },
      });
      expect(run.tui.latest().session.thinkingLevels).toEqual(["low", "medium", "high", "max"]);

      await submit(run.tui, "first task");
      await awaitApproval(run.tui);
      expect(await submit(run.tui, "/thinking low high")).toMatchObject({
        ok: false,
        reason: { code: "invalid_args", command: "thinking" },
      });
      expect(await submit(run.tui, "/thinking off")).toMatchObject({
        ok: false,
        reason: { code: "unsupported" },
      });
      expect(await submit(run.tui, "/thinking high")).toEqual({ ok: true, handled: true });
      expect(run.tui.latest().run?.selection?.thinkingLevel).toBe("low");
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
      expect(notices(run.tui.latest()).at(-1)).toBe(
        `Next Agent Run uses google/${lite.id} · thinking high. This run keeps google/${lite.id} · low.`,
      );

      const before = await savedLines(folder(), SESSION_ID);
      expect(await submit(run.tui, "/thinking default")).toEqual({ ok: true, handled: true });
      expect(run.tui.latest().session.thinkingLevel).toBeNull();
      expect(run.tui.latest().run?.selection?.thinkingLevel).toBe("low");
      expect(run.tui.latest().queue.items).toEqual([]);
      expect(await savedLines(folder(), SESSION_ID)).toEqual(before);
      expect(await Bun.file(settings).text()).toBe(written);
    } finally {
      await finish(run);
    }
  });

  it("accepts the current Thinking Level selection revision when the model reference is redacted", async () => {
    const run = start({ env: offlineEnv({ GOOGLE_API_KEY: "flash-lite" }) });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      const session = run.tui.latest().session;
      expect(session.model?.id).toBe("gemini-3.5-[redacted]");
      expect(session.modelSelectionRevision).toBeDefined();
      expect(
        await run.tui.act("thinking.set", {
          level: "low",
          expectedSelectionRevision: session.modelSelectionRevision,
        }),
      ).toEqual({ ok: true });
      expect(run.tui.latest().session.thinkingLevel).toBe("low");
    } finally {
      await quit(run);
    }
  });

  it("pins the active run's level and restores the last sent level when resuming", async () => {
    const firstRequest = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requestLevels: unknown[] = [];
    const toolCall = replay("google/named-task-read-only/turn-1.txt");
    const respond = replay("google/named-task-read-only/turn-3.txt");
    await withProvider(
      async (request) => {
        if (request.body.tools !== undefined) {
          const config = request.body.generationConfig as { thinkingConfig?: unknown } | undefined;
          requestLevels.push(config?.thinkingConfig);
          if (requestLevels.length === 1) {
            firstRequest.resolve();
            await release.promise;
            return toolCall(request);
          }
        }
        return respond(request);
      },
      async () => {
        const run = start({
          env: offlineEnv({ GOOGLE_API_KEY: "low" }),
          prepare: undefined,
          launcher: realLauncher(),
        });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
          expect(await run.tui.act("thinking.set", { level: "off" })).toMatchObject({
            ok: false,
            reason: {
              code: "unsupported",
              message: expect.stringContaining("default, [redacted], medium, high, max"),
            },
          });
          expect(await run.tui.act("thinking.set", { level: "low" })).toEqual({ ok: true });
          expect(await sessionFileNames(folder())).toEqual([]);
          await submit(run.tui, "first task");
          await firstRequest.promise;
          expect(await run.tui.act("thinking.set", { level: "high" })).toEqual({ ok: true });
          release.resolve();
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          await submit(run.tui, "second task");
          await awaitOutcomes(run.tui, 2);
          await awaitIdle(run.tui);
          expect(requestLevels).toEqual([
            { thinkingLevel: "LOW", includeThoughts: true },
            { thinkingLevel: "LOW", includeThoughts: true },
            { thinkingLevel: "HIGH", includeThoughts: true },
          ]);
          const before = await savedLines(folder(), SESSION_ID);
          expect(
            before.filter(({ type }) => type === "model_turn_started").map(({ data }) => data),
          ).toEqual([
            expect.objectContaining({ thinkingLevel: "low" }),
            expect.objectContaining({ thinkingLevel: "low" }),
            expect.objectContaining({ thinkingLevel: "high" }),
          ]);
          expect(await run.tui.act("thinking.set", { level: null })).toEqual({ ok: true });
          expect(await savedLines(folder(), SESSION_ID)).toEqual(before);
        } finally {
          release.resolve();
          await finish(run);
        }
      },
    );

    const reopened = start({ withoutModel: true, session: { id: SESSION_ID, anyRoot: false } });
    try {
      await waitFor(() => reopened.tui.mounted(), "the resumed TUI");
      expect(reopened.tui.latest().session.thinkingLevel).toBe("high");
    } finally {
      await quit(reopened);
    }
  });

  it("resumes the provider default even when the Settings File supplies a level", async () => {
    await save(SAVED_ID, "legacy turn", lite);
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultThinkingLevel: "high" }),
    );
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
      expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(run.tui.latest().session.thinkingLevel).toBeNull();
      expect(
        (await savedLines(folder(), SAVED_ID)).find(({ type }) => type === "model_turn_completed")
          ?.data,
      ).not.toHaveProperty("subscriptionBacked");
    } finally {
      await quit(run);
    }
  });

  it("restores the target Session's provider default when temporarily retaining an unavailable model", async () => {
    await save(SAVED_ID, "legacy turn", lite);
    const env = offlineEnv();
    const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env));
    const run = start({ env, startup, prepare: undefined, launcher: realLauncher() });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(await run.tui.act("thinking.set", { level: "high" })).toEqual({ ok: true });
      expect(startup.owner.updates.publish({ providers: [], problems: [] })).toEqual({ ok: true });
      expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(run.tui.latest().session.model).toMatchObject(shown(lite));
      expect(run.tui.latest().session.thinkingLevel).toBeNull();
    } finally {
      await quit(run);
    }
  });

  it("drops a resumed Session's level with --thinking default and does not pin --thinking across Ctrl+N or Ctrl+R", async () => {
    const HIGH_ID = "8f7e6d5c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    const linesWithLevel = [
      headerLine(HIGH_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "previous task", "11:00", { model: lite }).map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.type === "model_turn_started"
          ? JSON.stringify({
              ...parsed,
              data: { ...(parsed.data as object), thinkingLevel: "high" },
            })
          : line;
      }),
    ];
    await writeSessionLines(folder(), HIGH_ID, linesWithLevel);
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultThinkingLevel: "low" }),
    );

    const dropped = start({
      withoutModel: true,
      session: { id: HIGH_ID, anyRoot: false },
      thinking: "default",
      sessionIds: [SESSION_ID, NEW_ID],
    });
    try {
      await waitFor(() => dropped.tui.mounted(), "the resumed TUI with --thinking default");
      expect(dropped.tui.latest().session.thinkingLevel).toBeNull();
      // Ctrl+N takes the new-session defaultThinkingLevel rather than pinning --thinking default.
      expect(await dropped.tui.act("session.new", { discard: 0 })).toMatchObject({
        ok: true,
        sessionId: NEW_ID,
      });
      expect(dropped.tui.latest().session.thinkingLevel).toBe("low");
      // Ctrl+R takes the resumed Session's last turn level rather than pinning --thinking default.
      expect(await dropped.tui.act("session.resume", { sessionId: HIGH_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(dropped.tui.latest().session.thinkingLevel).toBe("high");
    } finally {
      await quit(dropped);
    }
  });

  it("refuses unsupported --thinking on a resumed Session without modifying it and releases the lock", async () => {
    const path = await save(SAVED_ID, "saved task", lite);
    const before = await Bun.file(path).text();

    const refused = start({
      withoutModel: true,
      session: { id: SAVED_ID, anyRoot: false },
      thinking: "off",
    });
    expect(await refused.exited).toBe(2);
    expect(refused.stderr.join("")).toContain(
      `--thinking: Model "google/${lite.id}" does not support Thinking Level "off". Supported choices: default, low, medium, high, max.`,
    );
    expect(await Bun.file(path).text()).toBe(before);

    // Lock was released, so another open succeeds immediately.
    const reopened = start({ withoutModel: true, session: { id: SAVED_ID, anyRoot: false } });
    try {
      await waitFor(() => reopened.tui.mounted(), "the reopened TUI");
      expect(reopened.tui.latest().session.id).toBe(SAVED_ID);
    } finally {
      await quit(reopened);
    }
  });

  it("carries and adjusts current Thinking Level across model.select switches", async () => {
    await writeFile(
      join(agentHome, "models.json"),
      JSON.stringify({
        providers: {
          google: {
            modelOverrides: {
              [flash.id]: { thinkingLevels: { off: "NONE", low: "LOW", max: "HIGH" } },
              "gemini-3.5-flash": { thinkingLevels: { high: "HIGH", max: "HIGH" } },
            },
          },
        },
      }),
    );
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      // Medium on lite -> flash ({off, low, max}) adjusts lower-first to low.
      expect(await run.tui.act("thinking.set", { level: "medium" })).toEqual({ ok: true });
      const prior = run.tui.latest().session;
      expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
      expect(
        await run.tui.act("thinking.set", {
          level: "max",
          expectedSelectionRevision: prior.modelSelectionRevision,
        }),
      ).toEqual({ ok: false, reason: { code: "stale" }, message: expect.any(String) });
      expect(run.tui.latest().session.thinkingLevel).toBe("low");
      expect(notices(run.tui.latest()).at(-1)).toContain("Adjusted medium → low.");

      // Low on flash -> gemini-3.5-flash ({high, max}) adjusts higher to high (never off).
      expect(
        await run.tui.act("model.select", { provider: "google", id: "gemini-3.5-flash" }),
      ).toEqual({ ok: true });
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
      expect(notices(run.tui.latest()).at(-1)).toContain("Adjusted low → high.");

      // Off on flash -> gemini-3.5-flash ({high, max}) adjusts unsupported off to lowest supported (high).
      expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
      expect(await run.tui.act("thinking.set", { level: "off" })).toEqual({ ok: true });
      expect(
        await run.tui.act("model.select", { provider: "google", id: "gemini-3.5-flash" }),
      ).toEqual({ ok: true });
      expect(run.tui.latest().session.thinkingLevel).toBe("high");
      expect(notices(run.tui.latest()).at(-1)).toContain("Adjusted off → high.");

      // thinking.set rechecks against the newly selected model.
      expect(await run.tui.act("thinking.set", { level: "low" })).toMatchObject({
        ok: false,
        reason: {
          code: "unsupported",
          message: expect.stringContaining("Supported choices: default, high, max."),
        },
      });
    } finally {
      await quit(run);
    }
  });

  it("refuses thinking.set when the current model is unavailable, while stopping, or while compacting", async () => {
    const env = offlineEnv();
    const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env));
    const compactGate = Promise.withResolvers<void>();
    const compactingStarted = Promise.withResolvers<void>();
    const scripted = scriptedAgent();
    const prepare: Prepare = async (config) => {
      const prepared = await scripted.prepare(config);
      if (!prepared.ok) return prepared;
      return {
        ...prepared,
        withModel: (modelConfig) => {
          const runs = prepared.withModel(modelConfig);
          return {
            ...runs,
            compact: () => ({
              started: true,
              outcome: (async () => {
                compactingStarted.resolve();
                await compactGate.promise;
                return { outcome: "cancelled" as const };
              })(),
            }),
          };
        },
      };
    };
    const run = start({ env, startup, prepare });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      await runCodingTask(run.tui, "seed transcript");
      const compacting = run.tui.act("session.compact", {});
      await compactingStarted.promise;
      expect(await run.tui.act("thinking.set", { level: "high" })).toEqual({
        ok: false,
        reason: { code: "compacting" },
        message: expect.any(String),
      });
      compactGate.resolve();
      await compacting;
      await waitFor(() => run.tui.latest().compaction === undefined, "compaction to settle");

      expect(startup.owner.updates.publish({ providers: [], problems: [] })).toEqual({ ok: true });
      expect(await run.tui.act("thinking.set", { level: "high" })).toMatchObject({
        ok: false,
        reason: { code: "failed" },
      });

      await quit(run);
      expect(await run.tui.act("thinking.set", { level: null })).toEqual({
        ok: false,
        reason: { code: "stopping" },
        message: expect.any(String),
      });
    } finally {
      compactGate.resolve();
      await finish(run);
    }
  });

  it("persists a selection during a run and uses it only for the next run", async () => {
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      await submit(run.tui, "first task");
      await awaitApproval(run.tui);
      expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
      expect((await selections(SESSION_ID)).map(({ model }) => model)).toEqual([
        shown(lite),
        shown(flash),
      ]);
      expect(run.tui.latest().session.model).toMatchObject(shown(flash));
      expect(run.tui.latest().run?.selection?.model).toMatchObject(shown(lite));
      expect(notices(run.tui.latest()).at(-1)).toBe(
        `Next Agent Run uses google/${flash.id} · thinking default. This run keeps google/${lite.id} · default.`,
      );
      expect(await submit(run.tui, "/model flash")).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_model_selector", query: "flash" },
      });
      await decide(run.tui, "allow");
      await awaitIdle(run.tui);
      await runCodingTask(run.tui, "next task");
      const turns = (await savedLines(folder(), SESSION_ID)).filter(
        ({ type }) => type === "model_turn_started",
      );
      expect(turns.map(({ data }) => data)).toEqual([
        expect.objectContaining({ model: expect.objectContaining(shown(lite)) }),
        expect.objectContaining({ model: expect.objectContaining(shown(lite)) }),
        expect.objectContaining({ model: expect.objectContaining(shown(flash)) }),
        expect.objectContaining({ model: expect.objectContaining(shown(flash)) }),
      ]);
    } finally {
      await finish(run);
    }
  });

  describe("model.cycle", () => {
    const PRO = { provider: "google", id: "gemini-3.5-flash" };
    const saveScopedModels = (...scopedModels: readonly unknown[]) =>
      writeFile(join(agentHome, "settings.json"), JSON.stringify({ scopedModels }));
    const current = (tui: FakeTui) => {
      const { model } = tui.latest().session;
      return model === undefined ? undefined : { provider: model.provider, id: model.id };
    };

    it("walks the usable entries in file order, wraps, and takes each entry's level", async () => {
      await writeFile(
        join(agentHome, "models.json"),
        JSON.stringify({
          providers: {
            google: {
              modelOverrides: {
                [flash.id]: { thinkingLevels: { low: "LOW", max: "HIGH" } },
                [PRO.id]: { thinkingLevels: { high: "HIGH", max: "HIGH" } },
              },
            },
          },
        }),
      );
      await saveScopedModels(
        lite.id,
        "future/model",
        { model: flash.id, thinkingLevel: "low" },
        "anthropic/claude-sonnet-5",
        { model: `google/${lite.id}`, thinkingLevel: "max" },
        `google/${PRO.id}`,
      );
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        // The provider without a credential gets no notice.
        expect(notices(run.tui.latest())).toEqual([
          "Scoped models: skipped entry 2 (not a known model), entry 5 (repeats entry 1) in settings.json.",
        ]);
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(shown(flash));
        expect(run.tui.latest().session.thinkingLevel).toBe("low");
        // An entry without a level carries the current one, adjusted with a notice.
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(PRO);
        expect(run.tui.latest().session.thinkingLevel).toBe("high");
        expect(notices(run.tui.latest()).at(-1)).toEndWith("Adjusted low → high.");
        // The first duplicate wins, so its missing level does not become the second one's.
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(shown(lite));
        expect(run.tui.latest().session.thinkingLevel).toBe("high");
        expect(await run.tui.cycleModel("previous")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(PRO);
        // A Session without a Coding Task has no file to save to.
        expect(await sessionFileNames(folder())).toEqual([]);
      } finally {
        await quit(run);
      }
    });

    it("lists every entry and says where the selection stands in the scope", async () => {
      await saveScopedModels(
        { model: flash.id, thinkingLevel: "low" },
        "future/model",
        `google/${flash.id}`,
        "anthropic/claude-sonnet-5",
        PRO.id,
      );
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        const scope = () => run.tui.latest().session.scope;
        expect(scope()).toEqual({ position: null, usable: 2, skipped: 3 });
        const listed = await run.tui.act("model.list", {});
        if (!listed.ok) throw new Error("model.list was refused");
        expect(listed.scopeFile).toBe("settings.json");
        expect(listed.scopedEntries).toEqual([
          {
            reference: flash.id,
            position: 1,
            thinkingLevel: "low",
            model: shown(flash),
            skipped: null,
          },
          {
            reference: "future/model",
            position: 2,
            thinkingLevel: null,
            model: null,
            skipped: { code: "unknown", message: "not a known model" },
          },
          {
            reference: `google/${flash.id}`,
            position: 3,
            thinkingLevel: null,
            model: shown(flash),
            skipped: { code: "duplicate", message: "repeats entry 1" },
          },
          {
            reference: "anthropic/claude-sonnet-5",
            position: 4,
            thinkingLevel: null,
            model: { provider: "anthropic", id: "claude-sonnet-5" },
            skipped: {
              code: "missing",
              message: "no credential for anthropic/claude-sonnet-5: set ANTHROPIC_API_KEY",
            },
          },
          { reference: PRO.id, position: 5, thinkingLevel: null, model: PRO, skipped: null },
        ]);
        // A model takes the position of the first entry that names it.
        expect(
          listed.models
            .filter(({ scoped }) => scoped !== null)
            .map(({ id, scoped }) => [id, scoped])
            .toSorted(([, a], [, b]) => Number(a) - Number(b)),
        ).toEqual([
          [flash.id, 1],
          ["claude-sonnet-5", 4],
          [PRO.id, 5],
        ]);

        await run.tui.cycleModel("next");
        expect(scope()).toMatchObject({ position: 1 });
        await run.tui.cycleModel("next");
        expect(scope()).toMatchObject({ position: 2 });

        // The file is read again only at a Reload.
        await saveScopedModels(PRO.id);
        expect(scope()).toMatchObject({ usable: 2 });
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        expect(scope()).toEqual({ position: 1, usable: 1, skipped: 0 });
        await saveScopedModels();
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        expect(run.tui.latest().session).not.toHaveProperty("scope");
      } finally {
        await quit(run);
      }
    });

    it("opens the Scoped Models list and cycles during an Agent Run", async () => {
      await saveScopedModels(lite.id, flash.id);
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await submit(run.tui, "first task");
        await awaitApproval(run.tui);
        expect(await submit(run.tui, "/scoped-models")).toEqual({
          ok: true,
          handled: true,
          clientAction: { type: "open_scoped_models" },
        });
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        const { session, run: active } = run.tui.latest();
        expect(session.scope).toEqual({ position: 2, usable: 2, skipped: 0 });
        expect(session.model).toMatchObject(shown(flash));
        expect(active?.selection?.model).toMatchObject(shown(lite));
        expect(notices(run.tui.latest()).at(-1)).toStartWith("Next Agent Run uses google/");
        await decide(run.tui, "allow");
        await awaitIdle(run.tui);
      } finally {
        await finish(run);
      }
    });

    it("starts with the given model and enters the Scoped Models at the first or last entry", async () => {
      await saveScopedModels(flash.id, PRO.id);
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(current(run.tui)).toEqual(shown(lite));
        expect(await run.tui.cycleModel("previous")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(PRO);
        expect(await run.tui.act("model.select", shown(lite))).toEqual({ ok: true });
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(shown(flash));
      } finally {
        await quit(run);
      }
    });

    it("names skipped entries by their position in a trusted Repository Settings File", async () => {
      await saveScopedModels(flash.id);
      const path = await writeRepoSettings(repoRoot, {
        scopedModels: ["google/*", "future/model", lite.id],
      });
      const run = start({ trustRepoSettings: true });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        const [notice, ...others] = notices(run.tui.latest());
        expect(others).toEqual([]);
        expect(notice).toStartWith("Scoped models: ignored entry 1 in ");
        const skipped = "kipped entry 2 (not a known model) in .coding-agent/settings.json.";
        expect(notice).toEndWith(` S${skipped}`);
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_other_scoped_model" },
        });

        // A file that cannot be read keeps its entries, at the positions they had in it.
        await writeFile(path, "not json");
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        const listed = await run.tui.act("model.list", {});
        expect(listed.ok && listed.problems.join(" ")).toContain(skipped);
      } finally {
        await quit(run);
      }
    });

    it("keeps an entry whose Model Provider an Extension registers at session_start", async () => {
      const path = join(repoRoot, "late.ts");
      await writeFile(
        path,
        `export default (api) => { api.on("session_start", () => {
          api.registerProvider({ id: "late", variant: "chat_completions",
            baseUrl: "http://127.0.0.1:9", apiKeyEnv: "OPENAI_API_KEY",
            models: [{ id: "late-model" }] });
        }); };`,
      );
      await saveScopedModels("late/late-model");
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(notices(run.tui.latest()).join(" ")).not.toContain("Scoped models");
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual({ provider: "late", id: "late-model" });
      } finally {
        await quit(run);
      }
    });

    // An Extension that registers one Model Provider for each id.
    const providersExtension = (ids: readonly string[], model = "shared") =>
      ids
        .map(
          (id) => `api.registerProvider({ id: "${id}", variant: "chat_completions",
            baseUrl: "http://127.0.0.1:9", apiKeyEnv: "OPENAI_API_KEY",
            models: [{ id: ${JSON.stringify(model)} }] });`,
        )
        .join("\n");

    it.each([
      { name: "a full reference", entry: "alpha/shared", otherId: "alpha/shared" },
      { name: "a model id alone", entry: "shared", otherId: "shared" },
    ])("never moves $name to another provider's model on Reload", async ({ entry, otherId }) => {
      const path = join(repoRoot, "providers.ts");
      const extension = (withAlpha: boolean) =>
        writeFile(
          path,
          `export default (api) => {
            ${withAlpha ? providersExtension(["alpha"]) : providersExtension(["beta"], otherId)}
          };`,
        );
      await extension(true);
      await saveScopedModels(lite.id, entry);
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await extension(false);
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_other_scoped_model" },
        });
        const listed = await run.tui.act("model.list", {});
        expect(listed.ok && listed.problems).toContain(
          "Scoped models: skipped entry 2 (not a known model) in settings.json.",
        );

        await extension(true);
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual({ provider: "alpha", id: "shared" });
      } finally {
        await quit(run);
      }
    });

    it("keeps the model that an entry names once a Reload ends, before anything reads it", async () => {
      const path = join(repoRoot, "moving.ts");
      await writeFile(path, "export default () => {};");
      await saveScopedModels(lite.id, "shared");
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await writeFile(
          path,
          `export default (api) => {
            ${providersExtension(["alpha"])}
            api.on("input", () => {
              api.unregisterProvider("alpha");
              ${providersExtension(["beta"])}
              return { action: "handled" };
            });
          };`,
        );
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        await submit(run.tui, "move");
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_other_scoped_model" },
        });
        expect(current(run.tui)).toMatchObject({ provider: "google", id: lite.id });
      } finally {
        await quit(run);
      }
    });

    it("keeps the model whose level an entry gave when the model was selected", async () => {
      const path = join(repoRoot, "swapping.ts");
      const provider = (id: string) => `api.registerProvider({ id: "${id}",
        variant: "chat_completions", baseUrl: "http://127.0.0.1:9", apiKeyEnv: "OPENAI_API_KEY",
        models: [{ id: "shared", thinkingLevels: { low: "low", high: "high", max: "high" } }] });`;
      await writeFile(
        path,
        `export default (api) => {
          api.on("input", ({ text }) => {
            if (text === "swap") {
              api.unregisterProvider("alpha");
              ${provider("beta")}
            } else {
              ${provider("alpha")}
            }
            return { action: "handled" };
          });
        };`,
      );
      await saveScopedModels(lite.id, { model: "shared", thinkingLevel: "high" });
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await submit(run.tui, "register");
        const alpha = { provider: "alpha", id: "shared" };
        expect(await run.tui.act("model.select", alpha)).toEqual({ ok: true });
        expect(run.tui.latest().session.thinkingLevel).toBe("high");
        await submit(run.tui, "swap");

        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toMatchObject({ provider: "google", id: lite.id });
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_other_scoped_model" },
        });
      } finally {
        await quit(run);
      }
    });

    it("opens a new Session on a model that is gone with the level of its new entry", async () => {
      const path = join(repoRoot, "gone.ts");
      await writeFile(
        path,
        `export default (api) => {
          api.registerProvider({ id: "alpha", variant: "chat_completions",
            baseUrl: "http://127.0.0.1:9", apiKeyEnv: "OPENAI_API_KEY",
            models: [{ id: "shared", thinkingLevels: { low: "low", high: "high", max: "high" } }] });
        };`,
      );
      const save = (settings: object) =>
        writeFile(
          join(agentHome, "settings.json"),
          JSON.stringify({ defaultThinkingLevel: "low", ...settings }),
        );
      await save({});
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        const alpha = { provider: "alpha", id: "shared" };
        expect(await run.tui.act("model.select", alpha)).toEqual({ ok: true });
        await writeFile(path, "export default () => {};");
        await save({ scopedModels: [{ model: "alpha/shared", thinkingLevel: "high" }] });
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });

        expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
        expect(run.tui.latest().session).toMatchObject({ model: alpha, thinkingLevel: "high" });
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_scoped_models" },
        });
      } finally {
        await quit(run);
      }
    });

    it("opens with the level of the entries as they resolve after session_start", async () => {
      const path = join(repoRoot, "late-duplicate.ts");
      await writeFile(
        path,
        `export default (api) => { api.on("session_start", () => {
          ${providersExtension(["late"], lite.id)}
        }); };`,
      );
      await writeFile(
        join(agentHome, "settings.json"),
        JSON.stringify({
          defaultThinkingLevel: "low",
          scopedModels: [{ model: lite.id, thinkingLevel: "max" }],
        }),
      );
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(notices(run.tui.latest())).toContain(
          "Scoped models: skipped entry 1 (names more than one model) in settings.json.",
        );
        expect(run.tui.latest().session.thinkingLevel).toBe("low");
      } finally {
        await quit(run);
      }
    });

    it("keeps entries and positions together while a Reload still reads the Settings Files", async () => {
      await saveScopedModels("glob*", "future/model");
      const repoRead = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      let reloading = false;
      const run = start({
        createSettingsManager: (options) => {
          const disk = new DiskSettingsStorage({ home: options.home, repoRoot: options.repoRoot });
          const storage: SettingsStorage = {
            globalPath: disk.globalPath,
            ...(disk.repo === undefined ? {} : { repo: disk.repo }),
            repoStatus: async () => {
              if (reloading) {
                reached.resolve();
                await repoRead.promise;
              }
              return await disk.repoStatus();
            },
            read: (scope) => disk.read(scope),
            update: (scope, change) => disk.update(scope, change),
          };
          return SettingsManager.fromStorage(storage, options);
        },
      });
      const problems = async () => {
        const listed = await run.tui.act("model.list", {});
        return listed.ok ? listed.problems.join(" ") : "";
      };
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await saveScopedModels("future/model");
        reloading = true;
        const reload = run.tui.reloadExtensions();
        await reached.promise;
        expect(await problems()).toContain("Skipped entry 2 (not a known model)");
        repoRead.resolve();
        await reload;
        expect(await problems()).toContain("skipped entry 1 (not a known model)");
      } finally {
        repoRead.resolve();
        await quit(run);
      }
    });

    it("does not let the Scoped Models choose the startup model", async () => {
      await saveScopedModels(flash.id);
      const run = start({ withoutModel: true });
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.model).toBeUndefined();
      // With no model selected, a cycle enters the Scoped Models.
      expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
      expect(current(run.tui)).toEqual({ provider: flash.provider, id: flash.id });
      await quit(run);
    });

    it.each([
      { name: "no Scoped Models", entries: [], code: "no_scoped_models" },
      {
        name: "no usable entry",
        entries: ["future/model", "anthropic/claude-sonnet-5"],
        code: "no_scoped_models",
      },
      { name: "only the current model", entries: [lite.id], code: "no_other_scoped_model" },
    ])("refuses with $name and keeps the selection", async ({ entries, code }) => {
      await saveScopedModels(...entries);
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        const before = run.tui.latest().session;
        expect(await run.tui.cycleModel("next")).toMatchObject({ ok: false, reason: { code } });
        expect(await run.tui.cycleModel("previous")).toMatchObject({ ok: false, reason: { code } });
        expect(run.tui.latest().session).toEqual(before);
      } finally {
        await quit(run);
      }
      expect(await run.tui.cycleModel("next")).toEqual({
        ok: false,
        reason: { code: "stopping" },
        message: expect.any(String),
      });
    });

    it("saves a cycle during a run at once and keeps the active Agent Run's model", async () => {
      await saveScopedModels(lite.id, flash.id);
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        await submit(run.tui, "first task");
        await awaitApproval(run.tui);
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect((await selections(SESSION_ID)).map(({ model }) => model)).toEqual([
          shown(lite),
          shown(flash),
        ]);
        expect(current(run.tui)).toEqual(shown(flash));
        expect(run.tui.latest().run?.selection?.model).toMatchObject(shown(lite));
        await decide(run.tui, "allow");
        await awaitIdle(run.tui);
        await runCodingTask(run.tui, "next task");
        const turns = (await savedLines(folder(), SESSION_ID)).filter(
          ({ type }) => type === "model_turn_started",
        );
        const turnOf = (model: SavedModel) =>
          expect.objectContaining({ model: expect.objectContaining(shown(model)) });
        expect(turns.map(({ data }) => data)).toEqual([
          turnOf(lite),
          turnOf(lite),
          turnOf(flash),
          turnOf(flash),
        ]);
      } finally {
        await finish(run);
      }
      const reopened = start({ withoutModel: true });
      try {
        await waitFor(() => reopened.tui.mounted(), "the reopened TUI");
        expect(current(reopened.tui)).toEqual(shown(flash));
      } finally {
        await quit(reopened);
      }
    });

    it("resolves the entries again on Reload when an Extension's provider goes and returns", async () => {
      const company = { provider: "company", id: "company-model" };
      const path = join(repoRoot, "company.ts");
      const extension = (registers: boolean) =>
        writeFile(
          path,
          `export default (api) => {${
            registers
              ? `api.registerProvider({ id: "company", variant: "chat_completions",
                  baseUrl: "http://127.0.0.1:9", apiKeyEnv: "OPENAI_API_KEY",
                  models: [{ id: "company-model" }] });`
              : ""
          }};`,
        );
      await extension(true);
      await saveScopedModels(lite.id, "company/company-model");
      const run = start({
        extensions: [path],
        env: offlineEnv({ OPENAI_API_KEY: secret }),
        prepare: undefined,
        launcher: realLauncher(),
      });
      const skipped = "Scoped models: skipped entry 2 (not a known model) in settings.json.";
      const problems = async () => {
        const listed = await run.tui.act("model.list", {});
        if (!listed.ok) throw new Error(JSON.stringify(listed));
        return listed.problems;
      };
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(notices(run.tui.latest())).not.toContain(skipped);
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(company);

        await extension(false);
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        // The selection stays, outside the cycle set now.
        expect(current(run.tui)).toEqual(company);
        expect(await problems()).toContain(skipped);
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(shown(lite));
        expect(await run.tui.cycleModel("next")).toMatchObject({
          reason: { code: "no_other_scoped_model" },
        });

        await extension(true);
        expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
        expect(await problems()).not.toContain(skipped);
        expect(await run.tui.cycleModel("next")).toEqual({ ok: true });
        expect(current(run.tui)).toEqual(company);
      } finally {
        await quit(run);
      }
    });
  });

  it.each(["absent", "unusable"])(
    "retains the current model for Ctrl+R with %s saved selection until a Coding Task is accepted",
    async (target) => {
      const path =
        target === "unusable"
          ? await save(SAVED_ID, "old intent", scripted)
          : await writeSessionLines(folder(), SAVED_ID, [
              headerLine(SAVED_ID, repoRoot),
              promptLine({ codingAgent: BUILD_INFO, tools: ["bash"] }),
            ]);
      const file = Bun.file(path);
      const before = await file.text();
      const run = start();
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
          ok: true,
        });
        expect(notices(run.tui.latest()).join(" ")).toContain(`Kept google/${lite.id}`);
        expect(await file.text()).toBe(before);
        await runCodingTask(run.tui, "accept retained selection");
        expect(await selections(SAVED_ID)).toEqual([
          expect.objectContaining({ model: shown(lite), kind: "physical" }),
        ]);
      } finally {
        await finish(run);
      }
    },
  );

  it("saves a deliberate retained selection immediately and uses its activity for history", async () => {
    await save(SAVED_ID, "older", scripted);
    await save(NEWEST_ID, "recent", flash, "13:00");
    const run = start();
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 });
      expect(await run.tui.act("model.select", shown(lite))).toEqual({ ok: true });
      expect(await selections(SAVED_ID)).toEqual([
        expect.objectContaining({ model: shown(lite), kind: "physical" }),
      ]);
    } finally {
      await quit(run);
    }
    const reopened = start({ withoutModel: true });
    try {
      await waitFor(() => reopened.tui.mounted(), "the TUI");
      expect(reopened.tui.latest().session.model).toMatchObject(shown(lite));
    } finally {
      await quit(reopened);
    }
  });

  it("does not advance history for a prompt rebuild or an Extension entry written on Resume", async () => {
    await save(NEWEST_ID, "recent", flash, "13:00");
    await writeSessionLines(folder(), SAVED_ID, [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      ...runLines("old-run", "older", "11:00", { model: lite }),
    ]);
    const extension = join(repoRoot, "resume-note.ts");
    await writeFile(
      extension,
      `export default function (api) {
      api.on("session_start", (event) => {
        if (event.reason === "resume") api.appendEntry("resume.note", { resumed: true });
      });
    };`,
    );
    const run = start({
      withoutModel: true,
      noExtensions: true,
      extensions: [extension],
      prepare: undefined,
      launcher: realLauncher(),
    });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(notices(run.tui.latest())).toEqual([]);
      expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(notices(run.tui.latest())).toEqual([expect.stringContaining("System prompt rebuilt")]);
      expect(await savedLines(folder(), SAVED_ID)).toContainEqual(
        expect.objectContaining({ record: "extension_entry", customType: "resume.note" }),
      );
      const listed = await run.tui.act("session.list", {});
      expect(listed).toMatchObject({ ok: true, sessions: [{ id: NEWEST_ID }, { id: SAVED_ID }] });
    } finally {
      await quit(run);
    }
  });

  it("opens without a model when the saved Virtual Model's registration is absent", async () => {
    await writeSessionLines(folder(), SAVED_ID, [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      ...runLines("old-run", "old virtual choice", "11:00", { model: lite }),
      recordLine("session_model_selected", {
        schemaVersion: 3,
        occurredAt: "2026-12-02T12:00:00.000Z",
        kind: "virtual",
        model: shown(flash),
      }),
    ]);
    const run = start({ withoutModel: true, session: { id: SAVED_ID, anyRoot: false } });
    await waitFor(() => run.tui.mounted(), "the TUI");
    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toContainEqual(
      expect.stringMatching(
        /^No model is selected: .+ is a Virtual Model that is no longer registered\.$/u,
      ),
    );
    await quit(run);
    expect(await locks()).toEqual([]);
  });

  it("still selects a model after its provider rejects a credential", async () => {
    await withProvider(
      () =>
        Response.json(
          { error: { code: 401, message: "Rejected test credential", status: "UNAUTHENTICATED" } },
          { status: 401 },
        ),
      async (sent) => {
        const env = offlineEnv();
        const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env));
        const run = start({ env, startup, prepare: undefined, launcher: realLauncher() });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
          expect(await submit(run.tui, "try the first model")).toMatchObject({ ok: true });
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(
            startup.owner.reader.snapshot().providers.find(({ id }) => id === "google")
              ?.credentialStatus.state,
          ).toBe("failing");
          expect(run.tui.latest().session.authFailing).toBe(true);
          const calls = sent.length;
          expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
          expect(sent).toHaveLength(calls);
          expect(
            notices(run.tui.latest()).filter((text) => text.includes("/login google")),
          ).toHaveLength(1);
          expect(await selections(SESSION_ID)).toContainEqual(
            expect.objectContaining({ model: shown(flash) }),
          );
        } finally {
          await quit(run);
        }
      },
    );
  });

  it("sends manual compaction to the last physical model after model.select", async () => {
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ compaction: { keptMessagesBudget: 10 } }),
    );
    const answer = "google/named-task-read-only/turn-3.txt";
    await withProvider(replayInOrder([answer, answer, answer]), async (sent) => {
      const run = start({ prepare: undefined, launcher: realLauncher() });
      try {
        await waitFor(() => run.tui.mounted(), "the TUI");
        for (const [index, text] of [
          "Explain the first task in detail.",
          "Now explain the second task.",
        ].entries()) {
          expect(await submit(run.tui, text)).toMatchObject({ ok: true });
          await awaitOutcomes(run.tui, index + 1);
          await awaitIdle(run.tui);
        }
        expect(await run.tui.act("model.select", shown(flash))).toEqual({ ok: true });
        expect(await run.tui.act("session.compact", {})).toMatchObject({ ok: true });
        await waitFor(
          () => run.tui.latest().compaction === undefined,
          "manual compaction to finish",
        );

        expect(sent).toHaveLength(3);
        expect(new URL(sent[2]?.url ?? "").pathname).toEndWith(
          `/models/${lite.id}:streamGenerateContent`,
        );
        expect(run.tui.latest().sessionView).toContainEqual(
          expect.objectContaining({ kind: "compaction", reason: "manual", status: "completed" }),
        );
      } finally {
        await finish(run);
      }
    });
  });

  it("requires the last physical model for manual compaction when next selection is usable", async () => {
    await save(SAVED_ID, "old physical turn", scripted);
    const run = start({ session: { id: SAVED_ID, anyRoot: false } });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.model).toMatchObject(shown(lite));
      expect(await run.tui.act("session.compact", {})).toMatchObject({
        ok: false,
        reason: { message: "scripted/scripted-1 is not a known model" },
      });
      expect(await selections(SAVED_ID)).toEqual([
        expect.objectContaining({ model: shown(lite), kind: "physical" }),
      ]);
    } finally {
      await quit(run);
    }
  });

  it("goes on unsaved on Ctrl+N when the new Session's lock cannot be taken", async () => {
    await holdLockElsewhere(NEW_ID);
    const run = start({ sessionIds: [SESSION_ID, NEW_ID] });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(await run.tui.act("session.new", { discard: 0 })).toEqual({
      ok: true,
      sessionId: NEW_ID,
      previousSaved: false,
    });

    expect(notices(run.tui.latest())).toEqual([
      expect.stringMatching(/^Sessions are not saved: .*is held by another process$/),
    ]);
    // The previous Session's lock is released, and the other process keeps its own.
    expect(await locks()).toEqual([`${NEW_ID}.lock`]);
    await runCodingTask(run.tui, "unsaved");
    expect(await sessionFileNames(folder())).toEqual([]);
    await quit(run);
  });

  it("mounts the TUI with the Session picker showing in a new Session, with --resume only", async () => {
    await save(SAVED_ID, "fix login redirect", lite);
    const picking = start({ pickSession: true });
    await waitFor(() => picking.tui.mounted(), "the TUI");
    expect(picking.tui.startedInPicker()).toBe(true);
    expect(picking.tui.latest().session.id).toBe(SESSION_ID);
    await quit(picking);

    const plain = start();
    await waitFor(() => plain.tui.mounted(), "the TUI");
    expect(plain.tui.startedInPicker()).toBe(false);
    await quit(plain);
  });
});

describe("--session", () => {
  const NEW_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

  const opened = async (setup: Setup) => {
    const run = start({ sessionId: NEW_ID, ...setup });
    await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");
    if (!run.tui.mounted()) throw new Error(run.stderr.join(""));
    return run;
  };

  // What the refusal printed. It comes before the TUI draws, and takes no lock.
  const refused = async (setup: Setup) => {
    const run = start({ sessionId: NEW_ID, ...setup });
    expect(await run.exited).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    return run.stderr.join("");
  };

  it("reopens a Session of this Repository Root by the start of its id, in any case", async () => {
    await saveSession(repoRoot, SESSION_ID, "fix login redirect");
    await saveSession(repoRoot, NEW_ID, "add retry to fetch", "12:00");
    const requests: AgentRunRequest[] = [];

    const run = await opened({
      session: { id: "0B8F", anyRoot: true },
      prepare: scriptedAgent({ requests }).prepare,
    });

    expect(run.tui.latest().session).toMatchObject({
      id: SESSION_ID,
      name: "fix login redirect",
      root: repoRoot,
    });
    expect(tasks(run.tui.latest())).toEqual(["fix login redirect"]);
    expect(existsSync(join(folderOf(repoRoot), `${SESSION_ID}.lock`))).toBe(true);
    await runCodingTask(run.tui, "And commit");
    expect(requests[0]?.transcript?.[0]).toEqual({ role: "user", content: "fix login redirect" });
    await quit(run);
  });

  it("opens a Session of another Repository Root in that root, from any folder", async () => {
    const api = join(repoRoot, "api");
    const docs = join(repoRoot, "docs");
    await mkdir(api);
    await mkdir(docs);
    await saveSession(api, SESSION_ID, "fix login redirect");
    const configs: AgentRunsConfig[] = [];

    const run = await opened({
      session: { id: "0b8f7a2e", anyRoot: true },
      cwd: docs,
      repoRoot: docs,
      prepare: scriptedAgent({ configs }).prepare,
    });

    expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, root: api });
    expect(configs[0]).toMatchObject({ repoRoot: api, givenRepoRoot: api });
    expect(existsSync(join(folderOf(api), `${SESSION_ID}.lock`))).toBe(true);
    expect(existsSync(folderOf(docs))).toBe(false);
    await quit(run);
  });

  it.skipIf(permissionsIgnored)(
    "opens it from a folder that is no usable Repository Root",
    async () => {
      const api = join(repoRoot, "api");
      const readOnly = join(repoRoot, "read-only");
      await mkdir(api);
      await mkdir(readOnly, { mode: 0o555 });
      await saveSession(api, SESSION_ID, "fix login redirect");

      const run = await opened({
        session: { id: "0b8f", anyRoot: true },
        cwd: readOnly,
        repoRoot: readOnly,
      });

      expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, root: api });
      await quit(run);
    },
  );

  it.skipIf(permissionsIgnored)(
    "passes over this root's unreadable Sessions without a root flag, and refuses with one",
    async () => {
      const api = join(repoRoot, "api");
      await mkdir(api);
      await saveSession(api, SESSION_ID, "fix login redirect");
      await saveSession(repoRoot, "1a2b3c4d-4c1d-4e5f-9a6b-7c8d9e0f1a2b", "tidy the docs");
      await chmod(folderOf(repoRoot), 0o000);
      try {
        const run = await opened({ session: { id: "0b8f", anyRoot: true } });
        expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, root: api });
        await quit(run);

        const shown = await refused({ session: { id: "0b8f", anyRoot: false } });
        expect(shown).toStartWith(
          `coding-agent: The Sessions of ${shownPath(repoRoot, homedir())} cannot be read: `,
        );
      } finally {
        await chmod(folderOf(repoRoot), 0o700);
      }
    },
  );

  describe("an ambiguous or misplaced id", () => {
    const RETRY_ID = "0b8f9999-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

    it("lists the candidates newest first, from the root that matched", async () => {
      const api = join(repoRoot, "api");
      await mkdir(api);
      await saveSession(repoRoot, SESSION_ID, "fix login redirect", "11:00");
      await saveSession(repoRoot, RETRY_ID, "add retry to fetch", "12:00");
      await saveSession(api, "0b8f7a2e-9999-4e5f-9a6b-7c8d9e0f1a2b", "tidy the api", "13:00");

      const shown = await refused({ session: { id: "0B8F", anyRoot: true } });

      expect(shown).toStartWith("coding-agent: Session 0B8F is ambiguous. The candidates are:\n");
      const here = shownPath(repoRoot, homedir());
      expect(candidateRowsOf(shown)).toEqual([
        ["0b8f9999", '"add retry to fetch"', here, anyAge],
        ["0b8f7a2e-4", '"fix login redirect"', here, anyAge],
      ]);
    });

    it("lines the columns up by their width on the terminal", async () => {
      await saveSession(repoRoot, SESSION_ID, "修复登录", "11:00");
      await saveSession(repoRoot, RETRY_ID, "add retry to fetch", "12:00");

      const shown = await refused({ session: { id: "0b8f", anyRoot: true } });

      // Where the age column starts in each row, in terminal columns.
      const ageStarts = shown
        .split("\n")
        .filter((line) => line.startsWith("  "))
        .map((line) => Bun.stringWidth(line.replace(/(?:now|\d+[mhd] ago)$/, "")));
      expect(ageStarts).toHaveLength(2);
      expect(ageStarts[0]).toBe(ageStarts[1]);
    });

    it("shows the newest 5 of the candidates under other roots", async () => {
      const api = join(repoRoot, "api");
      await mkdir(api);
      for (const hour of [10, 11, 12, 13, 14, 15, 16]) {
        await saveSession(
          api,
          `0b8f${hour}00-4c1d-4e5f-9a6b-7c8d9e0f1a2b`,
          `task ${hour}`,
          `${hour}:00`,
        );
      }

      const shown = await refused({ session: { id: "0b8f", anyRoot: true } });

      expect(candidateRowsOf(shown).map(([first]) => first)).toEqual([
        "0b8f1600",
        "0b8f1500",
        "0b8f1400",
        "0b8f1300",
        "0b8f1200",
        "and 2 more",
      ]);
    });

    it("names the other root of a Session that is not in the one given", async () => {
      const api = join(repoRoot, "api");
      await mkdir(api);
      await saveSession(api, SESSION_ID, "fix login redirect");

      const shown = await refused({ session: { id: "0b8f", anyRoot: false } });

      expect(shown).toStartWith(
        `coding-agent: No Session 0b8f in ${shownPath(repoRoot, homedir())}. ` +
          "Found in other Repository Roots:\n",
      );
      expect(candidateRowsOf(shown)).toEqual([
        ["0b8f7a2e", '"fix login redirect"', shownPath(api, homedir()), anyAge],
      ]);
    });
  });

  it("follows the Session's model, or its own root's newest when it has no Model Turn", async () => {
    const api = join(repoRoot, "api");
    await mkdir(api);
    const flash = { provider: "google", id: "gemini-2.5-flash", name: "Flash" };
    const lite = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
    const OLDER_ID = "5a6b7c8d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    await writeSessionLines(folderOf(api), OLDER_ID, [
      headerLine(OLDER_ID, api),
      promptLine(),
      ...runLines("run-1", "tidy the api", "11:00", { model: flash }),
    ]);
    await writeSessionLines(folderOf(api), SESSION_ID, [
      headerLine(SESSION_ID, api),
      promptLine({ occurredAt: "2026-12-02T12:00:00.000Z" }),
    ]);
    await writeSessionLines(folderOf(repoRoot), NEW_ID, [
      headerLine(NEW_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "13:00", { model: lite }),
    ]);

    const withoutTurn = await opened({
      session: { id: "0b8f", anyRoot: true },
      withoutModel: true,
    });
    expect(withoutTurn.tui.latest().session).toMatchObject({
      id: SESSION_ID,
      model: { provider: "google", id: flash.id },
    });
    await quit(withoutTurn);

    const withTurn = await opened({
      session: { id: "9F8E", anyRoot: false },
      withoutModel: true,
      sessionId: crypto.randomUUID(),
    });
    expect(withTurn.tui.latest().session).toMatchObject({
      id: NEW_ID,
      model: { provider: "google", id: lite.id },
    });
    expect(tasks(withTurn.tui.latest())).toEqual(["fix login redirect"]);
    await quit(withTurn);
  });

  it("refuses a Session that another terminal holds, in that Session's own root", async () => {
    const api = join(repoRoot, "api");
    await mkdir(api);
    await saveSession(api, SESSION_ID, "fix login redirect");
    const lock = await writeLockOf(folderOf(api), api, SESSION_ID, { pid: process.ppid });

    expect(await refused({ session: { id: "0b8f", anyRoot: true } })).toBe(
      `coding-agent: Session "fix login redirect" is open in another terminal (PID ${process.ppid}). ` +
        "Quit it there, or use --resume to pick another Session. " +
        `If no Coding Agent is running as PID ${process.ppid}, delete ${lock}.\n`,
    );
    expect(existsSync(lock)).toBe(true);
  });

  it("refuses a Session whose Repository Root is gone, naming the path", async () => {
    const gone = join(repoRoot, "gone");
    await saveSession(gone, SESSION_ID, "fix login redirect");

    expect(await refused({ session: { id: "0b8f", anyRoot: true } })).toBe(
      'coding-agent: Session "fix login redirect" cannot be opened: its Repository Root ' +
        `${shownPath(gone, homedir())} does not exist\n`,
    );
  });

  it("adds the way back when the gone Repository Root lay in a Worktree, without checking the branch", async () => {
    const gone = join(agentHome, "worktrees", "shop-0123456789ab", "fix-login", "packages", "ai");
    await mkdir(join(agentHome, "worktrees"));
    await saveSession(gone, SESSION_ID, "fix login redirect");

    expect(await refused({ session: { id: "0b8f", anyRoot: true } })).toBe(
      'coding-agent: Session "fix login redirect" cannot be opened: its Repository Root ' +
        `${shownPath(gone, homedir())} does not exist. If branch coding-agent/fix-login still ` +
        "exists, run coding-agent --worktree fix-login --session 0b8f in its repository\n",
    );
  });

  it.each([
    {
      condition: "damaged",
      change: (lines: string[]) => lines.toSpliced(4, 0, "{"),
      shown: '"fix login redirect" is damaged. Use --resume to pick another.',
    },
    {
      condition: "without a header",
      change: (lines: string[]) => lines.slice(1),
      shown: "0b8f7a2e is damaged. Use --resume to pick another.",
    },
    {
      condition: "newer",
      change: (lines: string[]) => [
        ...lines,
        recordLine("event", {}).replace(
          '"schemaVersion":1',
          `"schemaVersion":${SCHEMA_VERSION + 1}`,
        ),
      ],
      shown: "0b8f7a2e was saved by a newer Coding Agent. Use --resume to pick another.",
    },
  ])("refuses a Session $condition, and leaves its file as it was", async ({ change, shown }) => {
    const path = await writeSessionLines(
      folderOf(repoRoot),
      SESSION_ID,
      change(sessionLinesOf(repoRoot, SESSION_ID, "fix login redirect")),
    );
    const before = await Bun.file(path).text();

    expect(await refused({ session: { id: "0b8f", anyRoot: true } })).toBe(
      `coding-agent: Session ${shown}\n`,
    );
    expect(await Bun.file(path).text()).toBe(before);
    expect(existsSync(join(folderOf(repoRoot), `${SESSION_ID}.lock`))).toBe(false);
  });

  it("exits 2 when no Repository Root has a Session with that id", async () => {
    const api = join(repoRoot, "api");
    await mkdir(api);
    await saveSession(api, NEW_ID, "add retry to fetch");

    expect(await refused({ session: { id: "0b8f", anyRoot: true } })).toBe(
      "coding-agent: No Session 0b8f in any Repository Root\n",
    );
    expect(await refused({ session: { id: "0b8f", anyRoot: false } })).toBe(
      `coding-agent: No Session 0b8f in ${shownPath(repoRoot, homedir())}\n`,
    );
  });
});

describe("the resume line", () => {
  it("is not printed for a Session with no file", async () => {
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");
    await quit(run);

    expect(run.stdout).toEqual([]);
  });

  it("names the Session and the command that opens it again, after Quit", async () => {
    const run = start({ prepare: scriptedAgent({ sessionName: "fix login redirect" }).prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "Make the tests pass");
    await waitFor(() => run.tui.latest().session.name === "fix login redirect", "the name");
    await quit(run);

    expect(run.stdout).toEqual([
      'Session "fix login redirect" saved. Resume: coding-agent --session 0b8f7a2e\n',
    ]);
  });

  it("is printed after a signal too, with no credential in the name", async () => {
    await saveSession(repoRoot, SESSION_ID, `fix ${secret}`);
    const run = start({
      session: { id: "0b8f", anyRoot: true },
      sessionId: "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b",
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    run.controller.abort();
    expect(await run.exited).toBe(130);
    expect(run.stdout).toEqual([
      'Session "fix [redacted]" saved. Resume: coding-agent --session 0b8f7a2e\n',
    ]);
  });

  it("is printed while the Extensions still stop", async () => {
    await saveSession(repoRoot, SESSION_ID, "fix login redirect");
    const { extension, stopping, letStop } = await slowToStop();
    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      extensions: [extension],
      continueLatest: true,
      sessionId: "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b",
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    run.tui.act("app.quit", { discard: 0 });
    await waitFor(stopping, "the Extension to stop");

    expect(run.stdout).toEqual([
      'Session "fix login redirect" saved. Resume: coding-agent --session 0b8f7a2e\n',
    ]);
    await letStop();
    expect(await run.exited).toBe(0);
    expect(run.stdout).toHaveLength(1);
  });

  it("gives an id start that no Session of another root shares", async () => {
    const api = join(repoRoot, "api");
    await mkdir(api);
    await saveSession(repoRoot, SESSION_ID, "fix login redirect");
    await saveSession(api, "0b8f7a2e-9999-4e5f-9a6b-7c8d9e0f1a2b", "tidy the api");

    const run = start({ continueLatest: true, sessionId: "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b" });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await quit(run);

    expect(run.stdout).toEqual([
      'Session "fix login redirect" saved. Resume: coding-agent --session 0b8f7a2e-4\n',
    ]);
  });
});

describe("the model, without --provider and --model", () => {
  const folder = () => sessionsFolder(agentHome, repoRoot);
  const OTHER_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  const NEWEST_ID = "5a6b7c8d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  type SavedModel = { provider: string; id: string; name: string };
  const lite: SavedModel = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
  const flash: SavedModel = { provider: "google", id: "gemini-2.5-flash", name: "Flash" };
  const scripted: SavedModel = { provider: "scripted", id: "scripted-1", name: "Scripted" };
  const shown = ({ provider, id }: { provider: string; id: string }) => ({ provider, id });

  const save = (sessionId: string, objective: string, minute: string, model?: SavedModel) =>
    writeSessionLines(folder(), sessionId, [
      headerLine(sessionId, repoRoot),
      promptLine(),
      ...runLines(`run-${minute}`, objective, minute, model === undefined ? {} : { model }),
    ]);
  // A Session whose last activity is at `minute`, with no Model Turn.
  const saveWithoutModelTurn = (sessionId: string, minute: string) =>
    writeSessionLines(folder(), sessionId, [
      recordLine("header", { sessionId, repoRoot, createdAt: `2026-12-02T${minute}:00.000Z` }),
      promptLine(),
    ]);

  const opened = async (setup: Setup) => {
    const run = start(setup);
    await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");
    if (!run.tui.mounted()) throw new Error(run.stderr.join(""));
    return run;
  };

  it("gives a new Session the model of the newest Session with a Model Turn, and shows it", async () => {
    await save(OTHER_ID, "used first", "11:00", flash);
    await save(SESSION_ID, "used last", "12:00", lite);
    await saveWithoutModelTurn(NEWEST_ID, "13:00");
    const models: SessionModelConfig[] = [];

    const run = await opened({
      withoutModel: true,
      sessionId: crypto.randomUUID(),
      prepare: scriptedAgent({ models }).prepare,
    });

    expect(run.tui.latest().session.model).toMatchObject(shown(lite));
    expect(models.map(({ model }) => shown(model))).toEqual([shown(lite)]);
    expect(notices(run.tui.latest())).toEqual([]);
    await quit(run);
  });

  it("resumes a Session with the model of its last Model Turn", async () => {
    await save(OTHER_ID, "used last", "12:00", lite);
    await writeSessionLines(folder(), SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "first", "13:00", { model: lite }),
      ...runLines("run-2", "second", "14:00", { model: flash }),
    ]);

    const run = await opened({ withoutModel: true, continueLatest: true });

    expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, model: shown(flash) });
    await quit(run);
  });

  it("resumes a Session with no Model Turn with the newest model of the Repository Root", async () => {
    await save(OTHER_ID, "used first", "11:00", flash);
    await saveWithoutModelTurn(SESSION_ID, "13:00");

    const run = await opened({ withoutModel: true, continueLatest: true });

    expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, model: shown(flash) });
    await quit(run);
  });

  it("is the given one when --provider and --model are given", async () => {
    await save(SESSION_ID, "used last", "12:00", flash);

    const run = await opened({ continueLatest: true });

    expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, model: shown(lite) });
    await quit(run);
  });

  it("is left out when no Session has a Model Turn, and nothing is saved until one is selected", async () => {
    await saveWithoutModelTurn(OTHER_ID, "13:00");
    const run = await opened({ withoutModel: true });

    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toEqual([]);
    expect(existsSync(join(folder(), `${SESSION_ID}.lock`))).toBe(true);
    const noModel = {
      ok: false,
      reason: { code: "no_model" },
      message: expect.any(String),
    } as const;
    expect(await submit(run.tui, "Make the tests pass")).toEqual(noModel);
    expect(await run.tui.act("session.compact", {})).toEqual(noModel);
    expect(await sessionFileNames(folder())).toHaveLength(1);

    expect(await run.tui.act("model.select", { provider: flash.provider, id: flash.id })).toEqual({
      ok: true,
    });
    expect(run.tui.latest().session.model).toMatchObject(shown(flash));
    expect(await submit(run.tui, "Make the tests pass")).toMatchObject({ ok: true });
    await awaitApproval(run.tui);
    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    await awaitIdle(run.tui);
    expect(await sessionFileNames(folder())).toHaveLength(2);
    await quit(run);
  });

  it("stays out on Ctrl+N, and Ctrl+R takes the resumed Session's usable model", async () => {
    await save(OTHER_ID, "has a known model", "11:00", flash);
    await save(SESSION_ID, "fix login redirect", "12:00", scripted);
    const run = await opened({ withoutModel: true, sessionIds: [NEWEST_ID, crypto.randomUUID()] });
    const failed =
      'No model is selected: scripted/scripted-1, the model of Session "fix login redirect", is ' +
      "not a known model.";
    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toEqual([failed]);

    expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toEqual([]);

    expect(await run.tui.act("session.resume", { sessionId: SESSION_ID, discard: 0 })).toEqual({
      ok: true,
    });
    expect(run.tui.latest().session.id).toBe(SESSION_ID);
    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toContain(failed);

    expect(await run.tui.act("session.resume", { sessionId: OTHER_ID, discard: 0 })).toEqual({
      ok: true,
    });
    expect(run.tui.latest().session).toMatchObject({ id: OTHER_ID, model: shown(flash) });
    expect(notices(run.tui.latest()).join("\n")).not.toContain("No model is selected");
    await quit(run);
  });

  it("says that a resumed Session with no Model Turn has no model either", async () => {
    await saveWithoutModelTurn(OTHER_ID, "13:00");
    const run = await opened({ withoutModel: true });

    expect(await run.tui.act("session.resume", { sessionId: OTHER_ID, discard: 0 })).toEqual({
      ok: true,
    });

    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toContain(
      "No model is selected: the resumed Session has no model.",
    );
    await quit(run);
  });

  it("gives the first selected model the --thinking level", async () => {
    const run = await opened({ withoutModel: true, thinking: "high" });
    expect(run.tui.latest().session.thinkingLevel).toBe("high");

    expect(await run.tui.act("model.select", shown(lite))).toEqual({ ok: true });

    expect(run.tui.latest().session.thinkingLevel).toBe("high");
    await quit(run);
  });

  it("is left out with a notice when the saved one fails its check, and saves no selection", async () => {
    const path = await save(SESSION_ID, "fix login redirect", "12:00", scripted);

    const run = await opened({ withoutModel: true, continueLatest: true, sessionId: OTHER_ID });

    expect(run.tui.latest().session.id).toBe(SESSION_ID);
    expect(run.tui.latest().session.model).toBeUndefined();
    expect(notices(run.tui.latest())).toContain(
      'No model is selected: scripted/scripted-1, the model of Session "fix login redirect", is ' +
        "not a known model.",
    );
    expect(await submit(run.tui, "Make the tests pass")).toEqual({
      ok: false,
      reason: { code: "no_model" },
      message: expect.any(String),
    });
    await quit(run);
    expect(await Bun.file(path).text()).not.toContain('"session_model_selected"');
    expect(existsSync(join(folder(), `${SESSION_ID}.lock`))).toBe(false);
  });

  describe("with a defaultModel", () => {
    const NEW_ID = "7c6b5a49-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    const settingsPath = () => join(agentHome, "settings.json");
    const setDefault = (defaultModel: string) =>
      writeFile(settingsPath(), JSON.stringify({ defaultModel }));
    const ofFlash = `${flash.provider}/${flash.id}`;

    it.each([ofFlash, flash.id])(
      "starts a new Session with %s when no Session has a Model Turn",
      async (reference) => {
        await saveWithoutModelTurn(OTHER_ID, "13:00");
        await setDefault(reference);
        const models: SessionModelConfig[] = [];

        const run = await opened({
          withoutModel: true,
          prepare: scriptedAgent({ models }).prepare,
        });

        expect(run.tui.latest().session.model).toMatchObject(shown(flash));
        expect(models.map(({ model }) => shown(model))).toEqual([shown(flash)]);
        expect(notices(run.tui.latest())).toEqual([]);
        await quit(run);
      },
    );

    it("gives it to a resumed Session when no Session has a Model Turn", async () => {
      await saveWithoutModelTurn(SESSION_ID, "13:00");
      await setDefault(ofFlash);

      const run = await opened({ withoutModel: true, continueLatest: true });

      expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, model: shown(flash) });
      await quit(run);
    });

    it.each<{ name: string; setup: Setup }>([
      { name: "--model", setup: {} },
      {
        name: "the model of the Session that --continue resumes",
        setup: { withoutModel: true, continueLatest: true },
      },
      {
        name: "the model of the Session that --session resumes",
        setup: { withoutModel: true, session: { id: SESSION_ID, anyRoot: true } },
      },
    ])("never reads it when $name applies", async ({ setup }) => {
      await save(SESSION_ID, "used last", "12:00", lite);
      await setDefault("nobody/no-such-model");

      const run = await opened(setup);

      expect(run.tui.latest().session.model).toMatchObject(shown(lite));
      expect(notices(run.tui.latest()).join("\n")).not.toContain("defaultModel");
      await quit(run);
    });

    it("takes the one of a trusted Repository Settings File over the global one", async () => {
      await setDefault("nobody/no-such-model");
      await writeRepoSettings(repoRoot, { defaultModel: ofFlash });

      const run = await opened({ withoutModel: true, trustRepoSettings: true });

      expect(run.tui.latest().session.model).toMatchObject(shown(flash));
      await quit(run);
    });

    it("keeps the Session's model on Ctrl+N after the setting changes", async () => {
      await setDefault(ofFlash);
      const settings = heldSettings();
      const run = await opened({
        withoutModel: true,
        sessionIds: [SESSION_ID, NEW_ID],
        createSettingsManager: settings.create,
      });
      await settings.manager().set("defaultModel", `${lite.provider}/${lite.id}`, "global");

      expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });

      expect(run.tui.latest().session).toMatchObject({ id: NEW_ID, model: shown(flash) });
      await quit(run);
    });

    const localProvider = (models: readonly string[]) => ({
      variant: "chat_completions",
      baseUrl: "http://127.0.0.1:9/v1",
      models: models.map((id) => ({ id, name: id })),
    });

    it.each<{
      name: string;
      reference: string;
      providers?: Record<string, unknown>;
      message: (file: string) => string;
    }>([
      {
        name: "an unknown model",
        reference: `google/${secret}-pasted`,
        message: (file) => `defaultModel in ${file} is not a known model`,
      },
      {
        name: "an unknown provider",
        reference: "pasted-by-mistake/large",
        message: (file) => `defaultModel in ${file} is not a known model`,
      },
      {
        name: "an id that two providers serve",
        reference: "shared-model",
        providers: {
          one: localProvider(["shared-model"]),
          two: localProvider(["shared-model"]),
        },
        message: (file) => `defaultModel in ${file} names more than one model`,
      },
      {
        name: "a provider with an unusable configuration",
        reference: "openai/gpt-5",
        providers: { openai: { baseUrl: "not a url" } },
        message: (file) => `defaultModel in ${file} has an unusable provider configuration`,
      },
    ])(
      "exits 2 on $name, naming the setting and its file",
      async ({ reference, providers, message }) => {
        await setDefault(reference);
        if (providers !== undefined) {
          await writeFile(join(agentHome, "models.json"), JSON.stringify({ providers }));
        }

        const run = start({ withoutModel: true });

        expect(await run.exited).toBe(2);
        expect(run.stderr.join("")).toBe(`coding-agent: ${message(settingsPath())}\n`);
        expect(run.tui.mounted()).toBe(false);
        expect(existsSync(join(folder(), `${SESSION_ID}.lock`))).toBe(false);
      },
    );

    it("opens without a model when its credential is missing, and tries no other source", async () => {
      await save(OTHER_ID, "used last", "12:00", flash);
      await setDefault("anthropic/claude-sonnet-4-5");

      const run = await opened({ withoutModel: true });

      expect(run.tui.latest().session.model).toBeUndefined();
      expect(notices(run.tui.latest())).toEqual([
        `No model is selected: anthropic/claude-sonnet-4-5 from defaultModel in ${settingsPath()} has no credential: set ANTHROPIC_API_KEY.`,
      ]);
      await quit(run);
    });

    it("names the Repository Settings File when the failing value comes from it", async () => {
      await setDefault(ofFlash);
      const path = await writeRepoSettings(repoRoot, { defaultModel: "nobody/no-such-model" });

      const run = start({ withoutModel: true, trustRepoSettings: true });

      expect(await run.exited).toBe(2);
      expect(run.stderr.join("")).toBe(
        `coding-agent: defaultModel in ${path} is not a known model\n`,
      );
    });

    it("opens without a model when the setting itself is not valid", async () => {
      await setDefault("openai/*");

      const run = await opened({ withoutModel: true });

      expect(run.tui.latest().session.model).toBeUndefined();
      await quit(run);
    });
  });

  it("is checked only once the Session's lock is taken", async () => {
    await save(SESSION_ID, "fix login redirect", "12:00", scripted);
    const agent = scriptedAgent();

    const run = start({
      withoutModel: true,
      continueLatest: true,
      prepare: async (config) => {
        await holdLockElsewhere(SESSION_ID);
        return agent.prepare(config);
      },
    });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toContain("is open in another terminal");
  });
});

describe("a Session started with --worktree", () => {
  const worktreePath = async () =>
    join(
      agentHome,
      "worktrees",
      worktreeFolderName(await realpath(join(repoRoot, ".git"))),
      "fix-login",
    );
  const lockNamesIn = async (root: string) => {
    try {
      return (await readdir(sessionsFolder(agentHome, root))).filter((name) =>
        name.endsWith(".lock"),
      );
    } catch {
      return [];
    }
  };

  beforeEach(async () => {
    await initRepository(repoRoot);
  });

  it("runs in the Worktree, says so once, and holds its lock on the Worktree's root", async () => {
    const configs: AgentRunsConfig[] = [];
    const run = start({
      prepare: scriptedAgent({ configs }).prepare,
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const path = await worktreePath();

    expect(run.tui.latest().session.root).toBe(path);
    expect(run.tui.latest().session.gitBranch).toBe("coding-agent/fix-login");
    expect(configs[0]?.givenRepoRoot).toBe(path);
    expect(notices(run.tui.latest())).toEqual([
      `Worktree fix-login at ${shownPath(path, homedir())}, branch coding-agent/fix-login from ${await git(repoRoot, "rev-parse", "--short", "HEAD")}`,
    ]);
    expect(await lockNamesIn(path)).toEqual([`${SESSION_ID}.lock`]);
    expect(await lockNamesIn(repoRoot)).toEqual([]);

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(await lockNamesIn(path)).toEqual([]);
  }, 30_000);

  it("saves its Session file in the sessions folder of the Worktree's root", async () => {
    const run = start({
      prepare: scriptedAgent().prepare,
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);
    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);
    await awaitIdle(run.tui);
    const path = await worktreePath();

    const [header] = await savedLines(sessionsFolder(agentHome, path));
    expect(header).toMatchObject({ record: "header", sessionId: SESSION_ID, repoRoot: path });
    expect(existsSync(sessionsFolder(agentHome, repoRoot))).toBe(false);
    await finish(run);
  }, 30_000);

  it("builds a system prompt that names the Worktree only as its working directory", async () => {
    const prompts: string[] = [];
    const prepare: Prepare = async (config, launcher, env, cwd) => {
      const prepared = await prepareRealAgentRuns(config, launcher, env, cwd);
      if (prepared.ok) prompts.push(prepared.systemPrompt);
      return prepared;
    };
    const run = start({ prepare, launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await finish(run);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(await worktreePath());
    expect(prompts[0]).not.toContain("coding-agent/fix-login");
    // The main checkout is not named, and the Worktree is named only by its path.
    expect(prompts[0]).not.toContain(repoRoot);
    expect(prompts[0]?.replaceAll(await worktreePath(), "")).not.toMatch(/worktree/i);
  }, 30_000);

  it("exits 2 before the TUI draws and releases its lock when the Worktree is refused", async () => {
    const untracked = join(repoRoot, "scratch-notes");
    await mkdir(untracked);
    const run = start({
      repoRoot: untracked,
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
    });
    const path = await worktreePath();

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toStartWith(
      "coding-agent: --worktree: scratch-notes does not exist in worktree fix-login",
    );
    expect(run.tui.mounted()).toBe(false);
    expect(await lockNamesIn(join(path, "scratch-notes"))).toEqual([]);
  }, 30_000);

  it("removes the Worktree at Quit when nothing in it would be lost, and says so", async () => {
    const run = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const path = await worktreePath();

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(run.stdout).toEqual(["Worktree fix-login removed: nothing in it would be lost\n"]);
    expect(existsSync(path)).toBe(false);
    expect(await git(repoRoot, "branch", "--list", "coding-agent/fix-login")).toBe("");
    expect(await lockNamesIn(path)).toEqual([]);
  }, 30_000);

  it("prints only the Worktree line at Quit, though its Session has a file", async () => {
    const run = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await runCodingTask(run.tui, "Make the tests pass");
    expect(await sessionFileNames(folderOf(await worktreePath()))).toHaveLength(1);

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(run.stdout).toEqual(["Worktree fix-login removed: nothing in it would be lost\n"]);
  }, 30_000);

  it("keeps the Worktree at Quit, with the reason and the resume command", async () => {
    const run = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const path = await worktreePath();
    await writeFile(join(path, "notes.md"), "draft\n");

    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(run.stdout).toEqual([
      `Worktree kept at ${shownPath(path, homedir())} (branch coding-agent/fix-login): ` +
        "untracked files. Resume: coding-agent --worktree fix-login --continue\n",
    ]);
    expect(existsSync(path)).toBe(true);
    expect(await lockNamesIn(path)).toEqual([]);
  }, 30_000);

  it("says that it keeps the Worktree when a signal comes after Quit", async () => {
    const { extension, stopping, letStop } = await slowToStop();
    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      extensions: [extension],
      worktree: { name: "fix-login" },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const path = await worktreePath();
    run.tui.act("app.quit", { discard: 0 });
    await waitFor(stopping, "the Extension to stop");
    run.controller.abort();
    await letStop();

    expect(await run.exited).toBe(0);
    expect(run.stdout.join("")).toStartWith(`Worktree kept at ${shownPath(path, homedir())}`);
    expect(run.stdout.join("")).toContain("a signal arrived before the removal");
    expect(existsSync(path)).toBe(true);
  }, 30_000);

  it("keeps the Worktree, and prints nothing, when a signal ends the run", async () => {
    const run = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => run.tui.mounted(), "the TUI");

    run.controller.abort();
    expect(await run.exited).toBe(130);
    expect(run.stdout).toEqual([]);
    expect(existsSync(await worktreePath())).toBe(true);
  }, 30_000);

  it.each<{ name: string; setup: Setup; expected: string }>([
    {
      name: "an unknown model",
      setup: { model: "no-such-model" },
      expected: 'coding-agent: --model "no-such-model" is not a known google model\n',
    },
    {
      name: "an unknown provider when Extensions are disabled",
      setup: { provider: "not-a-provider", noExtensions: true },
      expected: 'coding-agent: --provider "not-a-provider" is not a known provider\n',
    },
    {
      name: "an unknown provider after Extension setup",
      setup: { provider: "not-a-provider" },
      expected: 'coding-agent: --provider "not-a-provider" is not a known provider\n',
    },
    {
      name: "a model whose credential is missing",
      setup: { env: {} },
      expected: `coding-agent: no credential for google/${READ_ONLY_RUN.model}`,
    },
  ])(
    "creates no Worktree or branch when --provider and --model give $name",
    async ({ setup, expected }) => {
      const run = start({ ...setup, launcher: realLauncher(), worktree: { name: "fix-login" } });

      expect(await run.exited).toBe(2);
      expect(run.stderr.join("")).toStartWith(expected);
      expect(existsSync(await worktreePath())).toBe(false);
      expect((await git(repoRoot, "branch", "--list", "coding-agent/*")).trim()).toBe("");
    },
    30_000,
  );

  it("never removes a Worktree it was not started with --worktree in (ADR 0009 §9.8)", async () => {
    const first = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => first.tui.mounted(), "the TUI");
    const path = await worktreePath();
    await finish(first);

    const plain = start({ launcher: realLauncher(), repoRoot: path });
    await waitFor(() => plain.tui.mounted(), "the TUI");
    expect(plain.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await plain.exited).toBe(0);
    expect(plain.stdout).toEqual([]);
    expect(existsSync(path)).toBe(true);
  }, 30_000);

  it("holds only the continued Session's lock when --continue starts inside a Worktree", async () => {
    const first = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => first.tui.mounted(), "the TUI");
    const path = await worktreePath();
    await runCodingTask(first.tui, "first");
    await finish(first);

    const run = start({
      repoRoot: path,
      continueLatest: true,
      sessionId: "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b",
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    expect(run.tui.latest().session.id).toBe(SESSION_ID);
    expect(await lockNamesIn(path)).toEqual([`${SESSION_ID}.lock`]);

    await finish(run);
    expect(await lockNamesIn(path)).toEqual([]);
  }, 30_000);

  it("waits, with its lock taken, while another Coding Agent removes the Worktree it opens", async () => {
    const first = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
    await waitFor(() => first.tui.mounted(), "the TUI");
    const path = await worktreePath();
    await finish(first);
    const guard = `${path}.removing`;
    await writeFile(
      guard,
      JSON.stringify({
        schemaVersion: 1,
        instanceId: crypto.randomUUID(),
        pid: process.ppid,
        hostname: hostname(),
        bootTime: nodeHostProbes.bootTime(),
        repoRoot: path,
        sessionId: crypto.randomUUID(),
        acquiredAt: Date.now(),
      }),
    );

    const plain = start({ launcher: realLauncher(), repoRoot: path });
    await waitFor(
      () => existsSync(join(sessionsFolder(agentHome, path), `${SESSION_ID}.lock`)),
      "the opener's lock",
    );
    await Bun.sleep(300);
    expect(plain.tui.mounted()).toBe(false);
    await rm(guard);
    await waitFor(() => plain.tui.mounted(), "the TUI");
    await finish(plain);
  }, 30_000);

  it("exits 2 before the TUI draws outside a git repository", async () => {
    await rm(join(repoRoot, ".git"), { recursive: true, force: true });
    const run = start({ launcher: realLauncher(), worktree: {} });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toStartWith(
      `coding-agent: --worktree needs a git repository: ${shownPath(repoRoot, homedir())} is not in one (git: fatal: `,
    );
    expect(run.tui.mounted()).toBe(false);
  }, 30_000);

  describe("with a Session flag, which resumes the Worktree's own Sessions (ADR 0009 §6.10)", () => {
    const NEW_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    const MAIN_ID = "1a2b3c4d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

    // A Worktree kept at Quit, for its untracked file, whose Session has one Coding Task.
    const keptWorktree = async () => {
      const first = start({ launcher: realLauncher(), worktree: { name: "fix-login" } });
      await waitFor(() => first.tui.mounted(), "the TUI");
      await runCodingTask(first.tui, "Make the tests pass");
      const path = await worktreePath();
      await writeFile(join(path, "notes.md"), "draft\n");
      await quit(first);
      expect(existsSync(path)).toBe(true);
      return path;
    };

    const resumed = async (setup: Setup) => {
      const run = start({ launcher: realLauncher(), sessionId: NEW_ID, ...setup });
      await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");
      if (!run.tui.mounted()) throw new Error(run.stderr.join(""));
      return run;
    };

    it("resumes a kept Worktree's newest Session with --worktree <name> --continue", async () => {
      const path = await keptWorktree();
      await saveSession(repoRoot, MAIN_ID, "tidy the docs", "23:00");

      const run = await resumed({ worktree: { name: "fix-login" }, continueLatest: true });

      expect(run.tui.latest().session).toMatchObject({
        id: SESSION_ID,
        name: "Make the tests pass",
        root: path,
      });
      expect(tasks(run.tui.latest())).toEqual(["Make the tests pass"]);
      expect(notices(run.tui.latest())).toEqual([
        `Worktree fix-login reopened at ${shownPath(path, homedir())} (branch coding-agent/fix-login)`,
      ]);
      expect(await lockNamesIn(path)).toEqual([`${SESSION_ID}.lock`]);
      await finish(run);
      expect(await lockNamesIn(path)).toEqual([]);
    }, 60_000);

    it("searches only the Worktree's root with --session", async () => {
      const path = await keptWorktree();
      await saveSession(repoRoot, MAIN_ID, "tidy the docs");

      const own = await resumed({
        worktree: { name: "fix-login" },
        session: { id: "0b8f", anyRoot: false },
      });
      expect(own.tui.latest().session).toMatchObject({ id: SESSION_ID, root: path });
      await finish(own);

      const elsewhere = start({
        launcher: realLauncher(),
        sessionId: NEW_ID,
        worktree: { name: "fix-login" },
        session: { id: "1a2b", anyRoot: false },
      });
      expect(await elsewhere.exited).toBe(2);
      expect(elsewhere.stderr.join("")).toStartWith(
        `coding-agent: No Session 1a2b in ${shownPath(path, homedir())}. Found in other Repository Roots:\n`,
      );
      expect(elsewhere.tui.mounted()).toBe(false);
      expect(await lockNamesIn(path)).toEqual([]);
    }, 60_000);

    it("opens the Session picker on the Worktree's own Sessions with --worktree <name> --resume", async () => {
      const path = await keptWorktree();
      await saveSession(repoRoot, MAIN_ID, "tidy the docs", "23:00");

      const run = await resumed({ worktree: { name: "fix-login" }, pickSession: true });

      expect(run.tui.startedInPicker()).toBe(true);
      expect(run.tui.latest().session).toMatchObject({ id: NEW_ID, root: path });
      const listed = await run.tui.act("session.list", {});
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      expect(listed.root).toBe(path);
      // The new Session has no file yet, and the main checkout's Session is not the Worktree's.
      expect(listed.sessions.map(({ id }) => id)).toEqual([SESSION_ID]);
      expect(await run.tui.act("session.resume", { sessionId: SESSION_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, root: path });
      await finish(run);
    }, 60_000);

    it("recreates a Worktree from its kept branch and lists the earlier Sessions at that path", async () => {
      const path = await keptWorktree();
      await git(path, "add", "notes.md");
      await git(path, "commit", "--quiet", "-m", "notes");
      await git(repoRoot, "worktree", "remove", path);

      const run = await resumed({ worktree: { name: "fix-login" }, continueLatest: true });

      expect(run.tui.latest().session).toMatchObject({ id: SESSION_ID, root: path });
      expect(notices(run.tui.latest())[0]).toStartWith(
        `Worktree fix-login recreated at ${shownPath(path, homedir())} from branch coding-agent/fix-login`,
      );
      await finish(run);
    }, 60_000);

    it.each<{ flag: string; setup: Setup }>([
      { flag: "--continue", setup: { continueLatest: true } },
      { flag: "--resume", setup: { pickSession: true } },
      { flag: "--session", setup: { session: { id: "0b8f", anyRoot: false } } },
    ])(
      "exits 2 with $flag when the Worktree's folder and branch are gone, and creates nothing",
      async ({ setup }) => {
        const run = start({ launcher: realLauncher(), worktree: { name: "fix-login" }, ...setup });

        expect(await run.exited).toBe(2);
        expect(run.stderr.join("")).toBe(
          "coding-agent: No worktree fix-login to resume: its folder and branch are gone\n",
        );
        expect(run.tui.mounted()).toBe(false);
        expect(existsSync(join(agentHome, "worktrees"))).toBe(false);
        expect(existsSync(join(agentHome, "sessions"))).toBe(false);
        expect(await git(repoRoot, "branch", "--list", "coding-agent/*")).toBe("");
      },
      30_000,
    );

    it("lets a second terminal open the same name, with the notice of another Coding Agent", async () => {
      const path = await keptWorktree();
      await writeLockOf(folderOf(path), path, MAIN_ID, { pid: process.ppid });

      const run = await resumed({ worktree: { name: "fix-login" }, continueLatest: true });

      expect(notices(run.tui.latest())).toEqual([
        `Worktree fix-login reopened at ${shownPath(path, homedir())} (branch coding-agent/fix-login)`,
        `Another Coding Agent is running in ${shownPath(path, homedir())} (PID ${process.ppid}).`,
      ]);
      await finish(run);
    }, 60_000);
  });

  it("gives a new Session the model of the starting checkout when the Worktree has none (ADR 0009 §9.5)", async () => {
    const flash = { provider: "google", id: "gemini-2.5-flash", name: "Flash" };
    const mainId = "1a2b3c4d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    await writeSessionLines(folderOf(repoRoot), mainId, [
      headerLine(mainId, repoRoot),
      promptLine(),
      ...runLines("run-1", "tidy the docs", "11:00", { model: flash }),
    ]);

    const run = start({
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
      withoutModel: true,
    });
    await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");

    expect(run.stderr.join("")).toBe("");
    expect(run.tui.latest().session.model).toEqual({ provider: "google", id: "gemini-2.5-flash" });
    await finish(run);
  }, 30_000);

  it("uses defaultModel before the model of the starting checkout", async () => {
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultModel: "google/gemini-2.5-flash" }),
    );
    const mainId = "1a2b3c4d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
    const lite = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
    await writeSessionLines(folderOf(repoRoot), mainId, [
      headerLine(mainId, repoRoot),
      promptLine(),
      ...runLines("run-1", "tidy the docs", "11:00", { model: lite }),
    ]);
    const run = start({
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
      withoutModel: true,
    });
    await waitFor(() => run.tui.mounted() || run.stderr.length > 0, "the TUI or a refusal");
    expect(run.stderr.join("")).toBe("");
    expect(run.tui.latest().session.model?.id).toBe("gemini-2.5-flash");
    await finish(run);
  }, 30_000);

  it("reads the Repository Settings File of the Worktree, not of the starting checkout", async () => {
    await writeRepoSettings(repoRoot, { followUpMode: "all" });
    await git(repoRoot, "add", "--force", ".coding-agent/settings.json");
    await git(repoRoot, "commit", "--quiet", "-m", "settings");
    await writeRepoSettings(repoRoot, "not json");
    const settings = heldSettings();
    const run = start({
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
      trustRepoSettings: true,
      createSettingsManager: settings.create,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(settings.created).toHaveLength(1);
    expect(settings.options().repoRoot).toBe(await worktreePath());
    expect(settings.manager().getSettings().followUpMode).toBe("all");
    expect(notices(run.tui.latest())).toHaveLength(1);
    await finish(run);
  }, 30_000);

  it("writes a pending Repository Settings change before cleanup looks at the Worktree", async () => {
    let manager: SettingsManager | undefined;
    const run = start({
      launcher: realLauncher(),
      worktree: { name: "fix-login" },
      trustRepoSettings: true,
      createSettingsManager: async (options) => {
        manager = await SettingsManager.fromStorage(
          slowWrites(new DiskSettingsStorage(options)),
          options,
        );
        return manager;
      },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const path = await worktreePath();

    void manager?.set("followUpMode", "all", "repo");
    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);

    expect(run.stdout.join("")).toStartWith(`Worktree kept at ${shownPath(path, homedir())}`);
    expect(await Bun.file(join(path, ".coding-agent", "settings.json")).json()).toEqual({
      followUpMode: "all",
    });
  }, 30_000);
});

describe("a consumer error", () => {
  it("routes failed draws to the fatal boundary", async () => {
    const failure = new Error("layout failed");
    const errors: unknown[] = [];
    const tui = fakeTui((_model, count) => {
      if (count === 2) throw failure;
    });
    const run = start({
      tui,
      boundary: {
        register() {},
        writeError() {},
        renderError(error) {
          errors.push(error);
          throw error;
        },
      },
    });
    await waitFor(() => tui.mounted(), "the TUI");
    await submit(tui, "Make the tests pass");
    await awaitApproval(tui);
    expect(errors).toEqual([failure]);
    await decide(tui, "allow");
    await awaitOutcomes(tui, 1);
    await finish(run);
  });

  it("loses only the event that could not be shown", async () => {
    const agent = scriptedAgent();
    const prepare: Prepare = async (config) => {
      const prepared = await agent.prepare(config);
      if (!prepared.ok) return prepared;
      return {
        ...prepared,
        withModel: (model) => {
          const runs = prepared.withModel(model);
          return {
            ...runs,
            open: (request) => {
              const opened = runs.open(request);
              if (!opened.ok) return opened;
              const { run: agentRun } = opened;
              return {
                ...opened,
                run: {
                  ...agentRun,
                  async *events(after) {
                    for await (const event of agentRun.events(after)) {
                      // One event the projection cannot read.
                      yield event.type === "assistant_message_started"
                        ? ({ ...event, data: undefined } as unknown as typeof event)
                        : event;
                    }
                  },
                },
              };
            },
          };
        },
      };
    };
    const run = start({ prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, "Make the tests pass");
    await awaitApproval(run.tui);

    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);

    expect(notices(run.tui.latest())[0]).toContain("could not be shown");
    expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
    await finish(run);
  });

  it("keeps the Agent Run active when the display can no longer follow it", async () => {
    const requests: AgentRunRequest[] = [];
    const agent = scriptedAgent({ requests });
    const prepare: Prepare = async (config) => {
      const prepared = await agent.prepare(config);
      if (!prepared.ok) return prepared;
      return {
        ...prepared,
        withModel: (model) => {
          const runs = prepared.withModel(model);
          return {
            ...runs,
            open: (request) => {
              const opened = runs.open(request);
              if (!opened.ok) return opened;
              // An event stream that fails at once, which Agent Core itself never does.
              const events = () => {
                throw new Error("the stream broke");
              };
              return { ...opened, run: { ...opened.run, events } };
            },
          };
        },
      };
    };
    const run = start({ prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");

    await submit(run.tui, "first");
    await waitFor(
      () => notices(run.tui.latest()).some((text) => text.includes("event stream failed")),
      "the notice that the stream failed",
    );
    // The Agent Run was not settled by the failure, so a second Coding Task is still queued.
    const second = await submit(run.tui, "second");
    expect(second.ok && "itemId" in second).toBe(true);
    expect(requests).toHaveLength(1);

    // Once the Agent Run settles, the next Coding Task opens an Agent Run of its own.
    await cancel(run.tui);
    await awaitIdle(run.tui);
    await submit(run.tui, "third");
    expect(requests).toHaveLength(2);
    await cancel(run.tui);
    await awaitIdle(run.tui);
    await finish(run);
  });
});

describe("the credential", () => {
  it("is replaced by [redacted] in everything the Session view shows", async () => {
    const agent = scriptedAgent({ answer: `The key is ${secret}.` });
    const run = start({ prepare: agent.prepare });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, `Use ${secret}`);
    await awaitApproval(run.tui);

    await decide(run.tui, "allow");
    await awaitOutcomes(run.tui, 1);

    const shown = JSON.stringify(run.tui.latest());
    expect(shown).not.toContain(secret);
    expect(shown).toContain("The key is [redacted].");
    expect(run.tui.latest().session.name).toBe("Use [redacted]");
    await finish(run);
  });

  it("is every provider's, since Session files are read before the model is chosen", async () => {
    const other = "sk-ant-other-credential-value";
    const folder = sessionsFolder(agentHome, repoRoot);
    await writeSessionLines(folder, SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", `Use ${other}`, "11:00"),
    ]);
    const run = start({ continueLatest: true, env: offlineEnv({ ANTHROPIC_API_KEY: other }) });
    await waitFor(() => run.tui.mounted(), "the TUI");
    await submit(run.tui, `And ${secret} and ${other}`);
    await awaitApproval(run.tui);

    expect(JSON.stringify(run.tui.latest())).not.toContain(other);
    expect(run.tui.latest().session.name).toBe("Use [redacted]");
    await decide(run.tui, "deny");
    await awaitOutcomes(run.tui, 2);
    await awaitIdle(run.tui);
    await quit(run);
    const objectives = (await savedLines(folder)).flatMap(({ type, data }) =>
      type === "run_started" ? [(data as { task: { objective: string } }).task.objective] : [],
    );
    expect(objectives).toEqual([`Use ${other}`, "And [redacted] and [redacted]"]);
  });
});

describe("refusing to start", () => {
  it("exits 2 on a configuration error without taking the screen", async () => {
    const run = start({ model: "no-such-model" });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toBe(
      'coding-agent: --model "no-such-model" is not a known google model\n',
    );
    expect(run.tui.mounted()).toBe(false);
  });

  it("exits 2 when the provider credential is missing", async () => {
    const run = start({ env: {} });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toContain(`no credential for google/${READ_ONLY_RUN.model}`);
    expect(run.tui.mounted()).toBe(false);
  });

  it("exits 2 when standard input or output is not a terminal", async () => {
    const run = start({ isTerminal: false });

    expect(await run.exited).toBe(2);
    expect(run.stderr.join("")).toContain("needs a terminal");
    expect(run.stderr.join("")).toContain('coding-agent -p "<prompt>"');
    expect(run.tui.mounted()).toBe(false);
  });
});

describe("with the real Agent Run factory and a recorded provider", () => {
  function chatResponseStream(
    deltas: readonly Record<string, unknown>[],
    finishReason = "stop",
  ): Response {
    const chunks = [
      ...deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] })),
      {
        choices: [{ delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: 60_000, completion_tokens: 20 },
      },
    ];
    const events = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
    return new Response(`${events}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }

  const reasoningModel = "deepseek/deepseek-v4.1-flash";
  const reasoningSetup = (): Setup => ({
    prepare: undefined,
    provider: "openrouter",
    model: reasoningModel,
    env: offlineEnv({ OPENROUTER_API_KEY: secret }),
  });

  it("applies an opt-out in /settings to idle refreshes and the next Agent Run", async () => {
    const clock = new FakeWarmingClock();
    await withProvider(
      () => chatResponseStream([{ content: "Done." }]),
      async (sent) => {
        const run = start({
          ...reasoningSetup(),
          prepare: prepareWarmable,
          cacheWarmingClock: clock,
          launcher: realLauncher(),
          env: offlineEnv({ OPENROUTER_API_KEY: secret, CODING_AGENT_CACHE_RETENTION: "short" }),
        });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
          const view = await run.tui.act("settings.get", {});
          if (!view.ok) throw new Error("settings unavailable");
          expect(view.snapshot.entries.slice(-2)).toMatchObject([
            {
              section: "Telemetry",
              label: "Install & attribution telemetry",
              kind: "boolean",
              effectiveValue: true,
            },
            {
              section: "Telemetry",
              label: "Local telemetry trace",
              kind: "boolean",
              effectiveValue: false,
            },
          ]);
          await submit(run.tui, "First task.");
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(sent[0]?.headers.get("x-openrouter-title")).toBe("Coding Agent");
          expect(
            await run.tui.act("settings.update", {
              key: "enableInstallTelemetry",
              scope: "global",
              value: false,
            }),
          ).toMatchObject({ ok: true, persisted: true });
          clock.advanceBy(50_000);
          clock.fireDue();
          await waitFor(() => sent.length === 2, "the warm request", 2_000);
          expect(sent[1]?.body).toEqual({ ...sent[0]?.body, max_tokens: 1 });
          expect(sent[1]?.headers.has("x-openrouter-title")).toBe(false);
          expect(sent[1]?.headers.get("user-agent")).toBe(sent[0]?.headers.get("user-agent"));
          await submit(run.tui, "Second task.");
          await awaitOutcomes(run.tui, 2);
          expect(sent[2]?.headers.has("x-openrouter-title")).toBe(false);
        } finally {
          await finish(run);
        }
      },
    );
  });

  it.each(["1", "0"])("uses the interactive attribution setting %s even offline", async (value) => {
    await withProvider(
      () => chatResponseStream([{ content: "Done." }]),
      async (sent) => {
        const run = start({
          ...reasoningSetup(),
          launcher: realLauncher(),
          env: offlineEnv({ OPENROUTER_API_KEY: secret, CODING_AGENT_TELEMETRY: value }),
        });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
          await submit(run.tui, "First task.");
          await awaitOutcomes(run.tui, 1);
          const headers = sent[0]?.headers;
          expect(headers?.get("http-referer")).toBe(
            value === "1" ? "https://github.com/quangdat2511/coding-agent" : null,
          );
          expect(headers?.get("x-openrouter-title")).toBe(value === "1" ? "Coding Agent" : null);
          expect(headers?.get("x-openrouter-categories")).toBe(value === "1" ? "cli-agent" : null);
          expect(headers?.has("x-title")).toBe(false);
        } finally {
          await finish(run);
        }
      },
    );
  });

  // The real factory, with a model whose prompt cache and prices let Cache Warming run.
  const prepareWarmable: Prepare = async (config, launcher, env, cwd) => {
    const prepared = await prepareRealAgentRuns(config, launcher, env, cwd);
    if (!prepared.ok) return prepared;
    return {
      ...prepared,
      withModel: (binding) => {
        const model = {
          ...binding.model,
          promptCache: { short: 60 },
          cost: { input: 10, output: 1, cacheRead: 0.1, cacheWrite: 0 },
        };
        return prepared.withModel({
          ...binding,
          model,
          bindModel: () => {
            const bound = binding.bindModel();
            return bound === undefined ? undefined : { ...bound, model };
          },
        });
      },
    };
  };

  it("stores Reasoning Blocks, replays them after Resume and keeps them in the warm request", async () => {
    const escapedCredential = 'sk-test-quoted"credential\\suffix';
    const details = [
      { type: "reasoning.text", index: 0, text: "streamed reasoning", signature: "opaque/+=" },
    ];
    const block = {
      type: "reasoning",
      text: "streamed reasoning",
      signature: JSON.stringify(details),
      api: "chat_completions",
    };
    const clock = new FakeWarmingClock();
    const naming: SentRequest[] = [];
    await withProvider(
      inOrder([
        () =>
          chatResponseStream([
            { reasoning_details: details },
            { content: "First answer." },
            {
              reasoning_details: [
                { type: "reasoning.encrypted", index: 1, data: escapedCredential },
              ],
            },
          ]),
        () => chatResponseStream([{ content: "Resumed answer." }]),
        () => chatResponseStream([{ content: "Warm" }]),
      ]),
      async (sent) => {
        const settings = {
          ...reasoningSetup(),
          launcher: realLauncher(),
          env: offlineEnv({ OPENROUTER_API_KEY: escapedCredential }),
        };
        const first = start(settings);
        try {
          await waitFor(() => first.tui.mounted(), "the TUI");
          await submit(first.tui, "First task.");
          await awaitOutcomes(first.tui, 1);
          await waitFor(
            () => first.tui.latest().session.name === "Reasoned session",
            "the model's name",
          );
          const shown = {
            kind: "assistant",
            text: "First answer.",
            reasoning: "streamed reasoning",
          };
          expect(first.tui.latest().sessionView).toContainEqual(expect.objectContaining(shown));

          const saved = await savedLines(folderOf(repoRoot));
          expect(saved.filter(({ record }) => record === "reasoning")).toMatchObject([
            { text: "streamed reasoning" },
          ]);
          expect(JSON.stringify(saved)).not.toContain("sk-test-quoted");
          expect(JSON.stringify(saved.find(({ type }) => type === "run_settled"))).not.toContain(
            "streamed reasoning",
          );
          expect(saved).toContainEqual(
            expect.objectContaining({
              schemaVersion: 1,
              record: "event",
              type: "assistant_message_completed",
              data: expect.objectContaining({
                outcome: "completed",
                message: expect.objectContaining({
                  content: [block, { type: "text", text: "First answer." }],
                }),
              }),
            }),
          );
        } finally {
          await finish(first);
        }

        const resumed = start({
          ...settings,
          prepare: prepareWarmable,
          withoutModel: true,
          continueLatest: true,
          cacheWarmingClock: clock,
          env: {
            ...settings.env,
            CODING_AGENT_CACHE_WARMING: "idle",
            CODING_AGENT_CACHE_RETENTION: "short",
          },
        });
        try {
          await waitFor(() => resumed.tui.mounted(), "the resumed TUI");
          expect(resumed.tui.latest().session.name).toBe("Reasoned session");
          expect(resumed.tui.latest().sessionView).toContainEqual(
            expect.objectContaining({
              kind: "assistant",
              text: "First answer.",
              reasoning: "streamed reasoning",
            }),
          );
          await submit(resumed.tui, "Second task.");
          await awaitOutcomes(resumed.tui, 2);
          await awaitIdle(resumed.tui);
          expect(sent[1]?.body.messages).toContainEqual({
            role: "assistant",
            content: "First answer.",
            reasoning_details: details,
          });

          expect(clock.pending).toBe(1);
          clock.advanceBy(50_000);
          clock.fireDue();
          await waitFor(() => sent.length === 3, "the warm request", 2_000);
          expect(sent[2]?.body).toEqual({ ...sent[1]?.body, max_tokens: 1 });
          expect(naming).toHaveLength(1);
        } finally {
          await finish(resumed);
        }
      },
      {
        sent: naming,
        respond: () =>
          chatResponseStream([
            {
              reasoning_content: "private name reasoning",
              content: "Reasoned session",
            },
          ]),
      },
    );
  });

  it("resumes an OpenRouter Session on OpenCode Go and sends back only the Go model's reasoning", async () => {
    const clock = new FakeWarmingClock();
    const settings: Setup = {
      ...reasoningSetup(),
      launcher: realLauncher(),
      env: offlineEnv({ OPENROUTER_API_KEY: secret, OPENCODE_API_KEY: secret }),
    };
    await withProvider(
      inOrder([
        () =>
          chatResponseStream([
            { reasoning_content: "openrouter reasoning" },
            { content: "First answer." },
          ]),
        () =>
          chatResponseStream([
            { reasoning_content: "go reasoning" },
            { content: "Second answer." },
          ]),
        () => chatResponseStream([{ content: "Third answer." }]),
        () => chatResponseStream([{ content: "Warm" }]),
      ]),
      async (sent) => {
        const first = start(settings);
        try {
          await waitFor(() => first.tui.mounted(), "the TUI");
          await submit(first.tui, "First task.");
          await awaitOutcomes(first.tui, 1);
          await awaitIdle(first.tui);
        } finally {
          await finish(first);
        }

        const legacySessionFile = join(
          folderOf(repoRoot),
          (await sessionFileNames(folderOf(repoRoot)))[0] ?? "",
        );
        const legacyLines = await savedLines(folderOf(repoRoot));
        await writeFile(
          legacySessionFile,
          `${legacyLines
            .map((line) => {
              if (line.record !== "event" || line.type !== "model_turn_completed") return line;
              const data = { ...(line.data as Record<string, unknown>) };
              delete data.subscriptionBacked;
              return { ...line, data };
            })
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        );

        const switched = start({
          ...settings,
          provider: "opencode",
          model: "deepseek-v4.1-flash",
          continueLatest: true,
        });
        try {
          await waitFor(() => switched.tui.mounted(), "the TUI on OpenCode Go");
          await submit(switched.tui, "Second task.");
          await awaitOutcomes(switched.tui, 2);
          await awaitIdle(switched.tui);
          expect(switched.tui.latest().session.subscriptionCost).toBeUndefined();
          expect(sent[1]?.url).toStartWith("https://opencode.ai/inference/go/");
          expect(sent[1]?.body.messages).toContainEqual({
            role: "assistant",
            content: "First answer.",
          });
          expect(JSON.stringify(sent[1]?.body)).not.toContain("openrouter reasoning");
        } finally {
          await finish(switched);
        }
        expect(
          (await savedLines(folderOf(repoRoot)))
            .filter((line) => line.record === "event" && line.type === "model_turn_completed")
            .map((line) => (line.data as { subscriptionBacked?: boolean }).subscriptionBacked),
        ).toEqual([undefined, true]);

        const resumed = start({
          ...settings,
          prepare: prepareWarmable,
          withoutModel: true,
          continueLatest: true,
          cacheWarmingClock: clock,
          env: {
            ...settings.env,
            CODING_AGENT_CACHE_WARMING: "idle",
            CODING_AGENT_CACHE_RETENTION: "short",
          },
        });
        try {
          await waitFor(() => resumed.tui.mounted(), "the resumed TUI");
          expect(resumed.tui.latest().session.subscriptionCost).toBeUndefined();
          await submit(resumed.tui, "Third task.");
          await awaitOutcomes(resumed.tui, 3);
          await awaitIdle(resumed.tui);
          expect(sent[2]?.url).toStartWith("https://opencode.ai/inference/go/");
          expect(sent[2]?.body.messages).toContainEqual({
            role: "assistant",
            content: "First answer.",
          });
          expect(sent[2]?.body.messages).toContainEqual({
            role: "assistant",
            content: "Second answer.",
            reasoning_content: "go reasoning",
          });
          expect(resumed.tui.latest().sessionView).toContainEqual(
            expect.objectContaining({ text: "Second answer.", reasoning: "go reasoning" }),
          );

          clock.advanceBy(50_000);
          clock.fireDue();
          await waitFor(() => sent.length === 4, "the warm request", 2_000);
          expect(sent[3]?.body).toEqual({ ...sent[2]?.body, max_tokens: 1 });
        } finally {
          await finish(resumed);
        }
      },
    );
  });

  it("excludes failed and cancelled Assistant Messages from the next request", async () => {
    const open = ({ signal }: SentRequest) => {
      const part = {
        choices: [
          {
            delta: { reasoning_content: "cancelled reasoning", content: "Cancelled partial text." },
          },
        ],
      };
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`));
          signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };

    await withProvider(
      inOrder([
        () =>
          chatResponseStream(
            [{ reasoning_content: "failed reasoning", content: "Failed partial text." }],
            "length",
          ),
        open,
        () => chatResponseStream([{ content: "Succeeded." }]),
      ]),
      async (sent) => {
        const run = start({ ...reasoningSetup(), launcher: realLauncher() });
        try {
          await waitFor(() => run.tui.mounted(), "the TUI");
          await submit(run.tui, "The first task.");
          await awaitOutcomes(run.tui, 1);
          await awaitIdle(run.tui);
          expect(outcomes(run.tui.latest())).toEqual(["failed"]);

          await submit(run.tui, "The second task.");
          await waitFor(
            () =>
              run.tui
                .latest()
                .sessionView.some(
                  (entry) => entry.kind === "assistant" && entry.text === "Cancelled partial text.",
                ),
            "partial output to cancel",
            2_000,
          );
          expect(await cancel(run.tui)).toMatchObject({ ok: true });
          await awaitOutcomes(run.tui, 2);
          await awaitIdle(run.tui);
          expect(outcomes(run.tui.latest())).toEqual(["failed", "cancelled"]);

          await submit(run.tui, "The third task.");
          await awaitOutcomes(run.tui, 3);
          expect(outcomes(run.tui.latest()).at(-1)).toBe("succeeded");
          const transcript = JSON.stringify(sent[2]?.body.messages);
          expect(transcript).not.toContain("Failed partial text.");
          expect(transcript).not.toContain("Cancelled partial text.");
          expect(transcript).not.toContain("reasoning_content");
        } finally {
          await finish(run);
        }
      },
    );
  });

  it("runs the named task from the Prompt to a succeeded outcome", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });
    const objective = await Bun.file(NAMED_TASK_FILE).text();

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
      const run = start({ prepare: undefined, repoRoot: repo, launcher: realLauncher() });
      await waitFor(() => run.tui.mounted(), "the TUI");

      await submit(run.tui, objective);
      await awaitOutcomes(run.tui, 1);

      expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
      expect(toolCalls(run.tui.latest()).length).toBeGreaterThan(0);
      await finish(run);
    });
  });

  it("sends the naming request to the provider beside the run and shows the name it gives", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });
    const naming: SentRequest[] = [];
    const answer = {
      candidates: [
        {
          content: { parts: [{ text: "Đọc slugify\n" }], role: "model" },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 4, totalTokenCount: 44 },
    };
    const respond = () =>
      new Response(`data: ${JSON.stringify(answer)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });

    await withProvider(
      replayInOrder(READ_ONLY_RUN.fixtures),
      async (sent) => {
        const run = start({ prepare: undefined, repoRoot: repo, launcher: realLauncher() });
        await waitFor(() => run.tui.mounted(), "the TUI");
        await submit(run.tui, "Say what slugify does.");
        await waitFor(() => run.tui.latest().session.name === "Đọc slugify", "the model's name");
        await awaitOutcomes(run.tui, 1);

        // Every recorded Model Turn went to the Agent Run, which the request did not count.
        expect(sent).toHaveLength(READ_ONLY_RUN.fixtures.length);
        expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
        expect(naming).toHaveLength(1);
        const body = naming[0]?.body;
        expect(body?.system_instruction).toEqual({ parts: [{ text: NAMING_SYSTEM_PROMPT }] });
        expect(body?.contents).toEqual([
          { role: "user", parts: [{ text: "Say what slugify does." }] },
        ]);
        expect(body?.tools).toBeUndefined();
        // Google keeps its default output limit: only Anthropic gets a cap.
        expect(body?.generationConfig).toBeUndefined();
        await finish(run);
      },
      { respond, sent: naming },
    );
  });

  it("saves the system prompt and the sorted names of the tools the model was given", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
      const run = start({ prepare: undefined, repoRoot: repo, launcher: realLauncher() });
      await waitFor(() => run.tui.mounted(), "the TUI");
      await submit(run.tui, "Say what slugify does.");
      await awaitOutcomes(run.tui, 1);

      const [request] = sent;
      if (request === undefined) throw new Error("the provider was sent nothing");
      const [given] = request.body.tools as [{ function_declarations: { name: string }[] }];
      const saved = (await savedLines(sessionsFolder(agentHome, repo)))[1];
      expect(request.body.system_instruction).toEqual({ parts: [{ text: String(saved?.text) }] });
      expect(saved?.tools).toEqual(given.function_declarations.map(({ name }) => name).sort());
      await finish(run);
    });
  });

  it("sends the second Coding Task with the first one's messages and the same system prompt", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });
    const objective = await Bun.file(NAMED_TASK_FILE).text();
    // The read-only run takes three Model Turns; the second task gets its last text answer again.
    const answer = READ_ONLY_RUN.fixtures.at(-1) ?? "";

    await withProvider(replayInOrder([...READ_ONLY_RUN.fixtures, answer]), async (sent) => {
      const run = start({ prepare: undefined, repoRoot: repo, launcher: realLauncher() });
      await waitFor(() => run.tui.mounted(), "the TUI");

      await submit(run.tui, objective);
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      await submit(run.tui, "Now say what you read.");
      await awaitOutcomes(run.tui, 2);

      expect(outcomes(run.tui.latest())).toEqual(["succeeded", "succeeded"]);
      const first = sent[0]?.body;
      const second = sent[READ_ONLY_RUN.fixtures.length]?.body;
      expect(second?.systemInstruction).toEqual(first?.systemInstruction);
      const contents = JSON.stringify(second?.contents);
      expect(contents).toContain(JSON.stringify(objective.trim()).slice(1, 40));
      expect(contents).toContain("Now say what you read.");
      await finish(run);
    });
  });

  it.each([{ supportsOff: true }, { supportsOff: false }])(
    "applies Thinking Level policies to application requests when the model declares off: $supportsOff",
    async ({ supportsOff }) => {
      // Exercise the application contract with a synthetic declaration, pending live verification.
      const model = "claude-sonnet-5";
      await writeFile(
        join(agentHome, "models.json"),
        JSON.stringify({
          providers: {
            anthropic: {
              modelOverrides: {
                [model]: {
                  thinkingLevels: {
                    ...(supportsOff ? { off: "disabled" } : {}),
                    high: "high",
                    max: "high",
                  },
                },
              },
            },
          },
        }),
      );
      await writeFile(
        join(agentHome, "settings.json"),
        JSON.stringify({ defaultThinkingLevel: "high", compaction: { keptMessagesBudget: 10 } }),
      );
      const clock = new FakeWarmingClock();
      const naming: SentRequest[] = [];
      const answer = "anthropic/text-turn.txt";
      await withProvider(
        replayInOrder([
          "anthropic/reasoning-turn.txt",
          "anthropic/reasoning-turn.txt",
          answer,
          answer,
        ]),
        async (sent) => {
          const run = start({
            prepare: undefined,
            provider: "anthropic",
            model,
            launcher: realLauncher(),
            cacheWarmingClock: clock,
            env: offlineEnv({
              ANTHROPIC_API_KEY: secret,
              CODING_AGENT_CACHE_RETENTION: "short",
              CODING_AGENT_CACHE_WARMING: "idle",
              CODING_AGENT_COMPACTION: "false",
            }),
          });
          try {
            await waitFor(() => run.tui.mounted(), "the TUI");
            expect(run.tui.latest().session).toMatchObject({
              model: { reasoning: true },
              thinkingLevel: "high",
              autoCompactEnabled: false,
            });
            await submit(run.tui, "First Coding Task with enough text to require a cut.");
            await awaitOutcomes(run.tui, 1);
            await waitFor(
              () => run.tui.latest().session.name === "Hello, world!",
              "the model's name",
            );
            expect(naming).toHaveLength(1);
            expect(naming[0]?.body).not.toHaveProperty("output_config");
            expect(naming[0]?.body.thinking).toEqual(
              supportsOff ? { type: "disabled" } : undefined,
            );

            await awaitIdle(run.tui);
            await submit(run.tui, "Next Coding Task.");
            await awaitOutcomes(run.tui, 2);
            await awaitIdle(run.tui);
            expect(sent[1]?.body).toMatchObject({
              thinking: { type: "adaptive", display: "summarized" },
              output_config: { effort: "high" },
            });
            expect(clock.pending).toBe(1);
            clock.advanceBy(270_000);
            clock.fireDue();
            await waitFor(() => sent.length === 3, "the warm request");
            expect(sent[2]?.body).toEqual({ ...sent[1]?.body, max_tokens: 1 });

            expect(await run.tui.act("session.compact", {})).toMatchObject({ ok: true });
            await waitFor(() => sent.length === 4, "the summary request");
            expect(sent[3]?.body).not.toHaveProperty("thinking");
            expect(sent[3]?.body).not.toHaveProperty("output_config");
            await awaitIdle(run.tui);
          } finally {
            await finish(run);
          }
        },
        { respond: replay(answer), sent: naming },
      );
    },
  );

  it("stores Anthropic Reasoning Blocks and sends them after Resume and during Cache Warming", async () => {
    const reasoning = "Reasoning for the Model Provider.";
    const signature = "resume-signature/+=";
    const redacted = "resume-redacted/+=";
    const clock = new FakeWarmingClock();
    const settings: Setup = {
      prepare: undefined,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      launcher: realLauncher(),
      env: offlineEnv({
        ANTHROPIC_API_KEY: secret,
        CODING_AGENT_CACHE_RETENTION: "short",
        CODING_AGENT_CACHE_WARMING: "idle",
        CODING_AGENT_COMPACTION: "false",
      }),
      cacheWarmingClock: clock,
    };

    await withProvider(
      replayInOrder([
        "anthropic/reasoning-turn.txt",
        "anthropic/reasoning-turn.txt",
        "anthropic/text-turn.txt",
      ]),
      async (sent) => {
        const first = start(settings);
        try {
          await waitFor(() => first.tui.mounted(), "the TUI");
          await submit(first.tui, "First Coding Task.");
          await awaitOutcomes(first.tui, 1);
          await awaitIdle(first.tui);

          expect(outcomes(first.tui.latest())).toEqual(["succeeded"]);
          const saved = await savedLines(folderOf(repoRoot));
          expect(saved.filter(({ record }) => record === "reasoning")).toMatchObject([
            { text: reasoning },
          ]);
          expect(saved).toContainEqual(
            expect.objectContaining({
              schemaVersion: 1,
              record: "event",
              type: "assistant_message_completed",
              data: expect.objectContaining({
                outcome: "completed",
                message: expect.objectContaining({
                  content: [
                    { type: "reasoning", api: "messages", text: reasoning, signature },
                    { type: "text", text: "Visible answer." },
                    {
                      type: "reasoning",
                      api: "messages",
                      text: "",
                      signature: redacted,
                      redacted: true,
                    },
                  ],
                }),
              }),
            }),
          );
        } finally {
          await finish(first);
        }

        const resumed = start({ ...settings, withoutModel: true, continueLatest: true });
        try {
          await waitFor(() => resumed.tui.mounted(), "the resumed TUI");
          const { sessionView } = resumed.tui.latest();
          expect(sessionView).toContainEqual(
            expect.objectContaining({ kind: "assistant", text: "Visible answer.", reasoning }),
          );
          expect(JSON.stringify(sessionView)).not.toContain(redacted);

          await submit(resumed.tui, "Second Coding Task.");
          await awaitOutcomes(resumed.tui, 2);
          await awaitIdle(resumed.tui);
          expect(outcomes(resumed.tui.latest())).toEqual(["succeeded", "succeeded"]);
          expect(sent[1]?.body.messages).toContainEqual({
            role: "assistant",
            content: [
              { type: "thinking", thinking: reasoning, signature },
              { type: "text", text: "Visible answer." },
              { type: "redacted_thinking", data: redacted },
            ],
          });

          expect(clock.pending).toBe(1);
          clock.advanceBy(270_000);
          clock.fireDue();
          await waitFor(() => sent.length === 3, "the warm request", 2_000);
          expect(sent[2]?.body).toEqual({ ...sent[1]?.body, max_tokens: 1 });
        } finally {
          await finish(resumed);
        }
      },
    );
  });

  it("accumulates Session Usage on TuiModel across recorded Anthropic turns", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });

    await withProvider(
      replayInOrder(["anthropic/text-turn.txt", "anthropic/text-turn.txt"]),
      async () => {
        const run = start({
          prepare: undefined,
          repoRoot: repo,
          launcher: realLauncher(),
          provider: "anthropic",
          model: "claude-haiku-4-5",
          env: offlineEnv({ ANTHROPIC_API_KEY: secret }),
        });
        await waitFor(() => run.tui.mounted(), "the TUI");
        expect("usage" in run.tui.latest().session).toBe(false);

        await submit(run.tui, "First turn");
        await awaitOutcomes(run.tui, 1);
        await awaitIdle(run.tui);
        expect(run.tui.latest().session.usage).toEqual({
          inputTokens: 25,
          outputTokens: 9,
          costUsd: 0.00007,
        });

        await submit(run.tui, "Second turn");
        await awaitOutcomes(run.tui, 2);
        await awaitIdle(run.tui);
        expect(run.tui.latest().session.usage?.inputTokens).toBe(50);
        expect(run.tui.latest().session.usage?.outputTokens).toBe(18);
        expect(run.tui.latest().session.usage?.costUsd).toBeCloseTo(0.00014, 10);
        await finish(run);
      },
    );
  });
});

describe("with the tools and the Verification Policy of a real Agent Run", () => {
  it("asks for an Approval before each change and finishes the named task once they are allowed", async () => {
    const repo = join(repoRoot, "repo");
    await cp(NAMED_TASK_REPO, repo, { recursive: true });
    const objective = await Bun.file(NAMED_TASK_FILE).text();

    await withProvider(replayInOrder(NAMED_TASK_RUN.fixtures), async () => {
      const run = start({
        prepare: undefined,
        repoRoot: repo,
        launcher: realLauncher(),
        env: offlineEnv({ CODING_AGENT_VERIFICATION_COMMAND: NAMED_TASK_RUN.verificationCommand }),
      });
      await waitFor(() => run.tui.mounted(), "the TUI");
      await submit(run.tui, objective);

      // Each Approval is allowed once, as the person would from the overlay.
      const allowed: string[] = [];
      await waitFor(
        () => {
          const pending = run.tui.latest().pendingApproval;
          if (pending !== undefined && !allowed.includes(pending.approvalId)) {
            allowed.push(pending.approvalId);
            void decide(run.tui, "allow");
          }
          return outcomes(run.tui.latest()).length >= 1;
        },
        "the named task to settle",
        45_000,
      );

      const model = run.tui.latest();
      const tools = model.sessionView.flatMap((entry) =>
        entry.kind === "tool_call" ? [entry.toolName] : [],
      );
      // A failed Agent Run says why here, instead of only that it failed.
      expect(
        model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.failure] : [])),
      ).toEqual([undefined]);
      expect(outcomes(model)).toEqual(["succeeded"]);
      expect(allowed.length).toBeGreaterThan(0);
      expect(tools.some((name) => name === "write" || name === "edit")).toBe(true);
      expect(toolCalls(model)).not.toContain("denied");
      await finish(run);
    });
  }, 60_000);
});

describe("interactive extension discovery, trust gate, notices, and scrubbed resume", () => {
  it("skips untrusted repo-local extensions by default with a notice, while loading trusted user-global extensions", async () => {
    const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
    const globalExtDir = join(agentHome, "extensions");
    await mkdir(repoExtDir, { recursive: true });
    await mkdir(globalExtDir, { recursive: true });

    const repoExt = join(repoExtDir, `repo-${secret}.ts`);
    await writeFile(repoExt, 'throw new Error("untrusted repo ext must not execute");\n');
    await writeFile(
      join(globalExtDir, "global-hi.ts"),
      [
        "export default function (api) {",
        "  api.on('session_start', (_ev, ctx) => {",
        `    ctx.ui.notify('global loaded hasUI=' + ctx.hasUI + ' key=' + ${JSON.stringify(secret)}, 'info');`,
        "  });",
        "}",
      ].join("\n"),
    );

    const run = start({ prepare: undefined, launcher: realLauncher() });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shownNotices = notices(run.tui.latest());
    expect(
      shownNotices.some(
        (n) =>
          n.includes("repo-[redacted].ts") &&
          n.includes("run /trust or pass --trust-project") &&
          !n.includes(secret),
      ),
    ).toBe(true);
    expect(shownNotices.some((n) => n.includes("global loaded hasUI=true key=[redacted]"))).toBe(
      true,
    );
    await finish(run);
  });

  it("loads repo-local extensions with --trust-repo-extensions and dispatches session_shutdown on exit", async () => {
    const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
    await mkdir(repoExtDir, { recursive: true });
    const markerFile = join(repoRoot, "shutdown-marker.txt");
    await writeFile(
      join(repoExtDir, "trusted-repo.ts"),
      [
        "import { writeFileSync } from 'node:fs';",
        "export default function (api) {",
        "  api.on('session_start', (_ev, ctx) => { ctx.ui.notify('trusted repo active', 'info'); });",
        `  api.on('session_shutdown', (ev) => { writeFileSync(${JSON.stringify(markerFile)}, ev.reason); });`,
        "}",
      ].join("\n"),
    );

    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      trustRepoExtensions: true,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shownNotices = notices(run.tui.latest());
    expect(shownNotices.some((n) => n.includes("trusted repo active"))).toBe(true);
    expect(shownNotices.some((n) => n.includes("--trust-repo-extensions"))).toBe(false);

    expect(await run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await run.exited).toBe(0);
    expect(await Bun.file(markerFile).text()).toBe("quit");
  });

  it("honors --no-extensions for auto-discovery while still loading explicit --extension", async () => {
    const globalExtDir = join(agentHome, "extensions");
    await mkdir(globalExtDir, { recursive: true });
    await writeFile(
      join(globalExtDir, "auto-broken.ts"),
      'throw new Error("should not run under --no-extensions");\n',
    );
    const cliExt = join(repoRoot, "explicit-cli.ts");
    await writeFile(
      cliExt,
      [
        "export default function (api) {",
        "  api.on('session_start', (_ev, ctx) => { ctx.ui.notify('explicit cli active', 'info'); });",
        "}",
      ].join("\n"),
    );

    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      noExtensions: true,
      extensions: [cliExt],
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shownNotices = notices(run.tui.latest());
    expect(shownNotices.some((n) => n.includes("explicit cli active"))).toBe(true);
    expect(shownNotices.some((n) => n.includes("auto-broken.ts"))).toBe(false);
    await finish(run);
  });

  it("discards failed auto-discovered extensions with a redacted notice while mounting TUI for healthy ones", async () => {
    const globalExtDir = join(agentHome, "extensions");
    await mkdir(globalExtDir, { recursive: true });
    await writeFile(
      join(globalExtDir, "01-bad.ts"),
      `export default function () { throw new Error("auto failure " + ${JSON.stringify(secret)}); }\n`,
    );
    await writeFile(
      join(globalExtDir, "02-good.ts"),
      "export default function (api) { api.on('session_start', (_ev, ctx) => ctx.ui.notify('healthy still loaded', 'info')); }\n",
    );

    const run = start({ prepare: undefined, launcher: realLauncher() });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const shownNotices = notices(run.tui.latest());
    expect(
      shownNotices.some(
        (n) =>
          n.includes("01-bad.ts") && n.includes("auto failure [redacted]") && !n.includes(secret),
      ),
    ).toBe(true);
    expect(shownNotices.some((n) => n.includes("healthy still loaded"))).toBe(true);
    await finish(run);
  });

  it("fails fast with exit 2 before mounting TUI when an explicit --extension fails", async () => {
    const badCli = join(repoRoot, "bad-cli.ts");
    await writeFile(
      badCli,
      `export default function () { throw new Error("cli broken " + ${JSON.stringify(secret)}); }\n`,
    );

    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      extensions: [badCli],
    });

    expect(await run.exited).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    const errText = run.stderr.join("");
    expect(errText).toContain("cli broken [redacted]");
    expect(errText).not.toContain(secret);
  });

  it("resumes a Session on another provider via Ctrl+R after scrubbing process.env", async () => {
    const GOOGLE_NEWEST_ID = "4a4b5c6d-1e2f-4a5b-8c9d-0e1f2a3b4c5d";
    const ANTHROPIC_ID = "3a4b5c6d-1e2f-4a5b-8c9d-0e1f2a3b4c5d";
    const googleModel = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
    const anthropicModel = { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" };
    await writeSessionLines(folderOf(repoRoot), GOOGLE_NEWEST_ID, [
      headerLine(GOOGLE_NEWEST_ID, repoRoot),
      promptLine(),
      ...runLines("run-goog", "initial", "12:00", { model: googleModel }),
    ]);
    await writeSessionLines(folderOf(repoRoot), ANTHROPIC_ID, [
      headerLine(ANTHROPIC_ID, repoRoot),
      promptLine(),
      ...runLines("run-ant", "check auth", "10:00", { model: anthropicModel }),
    ]);

    const prevGoogle = process.env.GOOGLE_API_KEY;
    const prevAnt = process.env.ANTHROPIC_API_KEY;
    process.env.GOOGLE_API_KEY = secret;
    process.env.ANTHROPIC_API_KEY = "sk-ant-resume-key";
    try {
      const models: SessionModelConfig[] = [];
      const run = start({
        withoutModel: true,
        prepare: scriptedAgent({ models }).prepare,
        env: offlineEnv({ ANTHROPIC_API_KEY: "sk-ant-resume-key" }),
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      // Both process.env credentials were scrubbed at startup, yet Ctrl+R resolves ANTHROPIC_API_KEY
      // from the closure-held startup snapshot without keeping the previous model.
      expect(process.env.GOOGLE_API_KEY).toBeUndefined();
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();

      expect(await run.tui.act("session.resume", { sessionId: ANTHROPIC_ID, discard: 0 })).toEqual({
        ok: true,
      });
      expect(run.tui.latest().session.model).toEqual({
        provider: "anthropic",
        id: "claude-haiku-4-5",
      });
      expect(models.map(({ model }) => `${model.provider}/${model.id}`)).toEqual([
        `google/${READ_ONLY_RUN.model}`,
        "anthropic/claude-haiku-4-5",
      ]);
      await finish(run);
    } finally {
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
      if (prevAnt === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnt;
    }
  });

  it("observes run_event in interactive runs, records disallowed dialog diagnostics, and passes section render reasons on Ctrl+N", async () => {
    const extPath = join(repoRoot, "interactive-diag.ts");
    const observedPath = join(repoRoot, "observed.jsonl");
    const reasonsPath = join(repoRoot, "reasons.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default function (api) {",
        "  api.on('session_start', async (_ev, ctx) => {",
        "    await ctx.ui.confirm('Disallowed', 'Must record diagnostic');",
        "  });",
        "  api.on('run_event', (ev) => {",
        "    if (ev.type === 'run_started' || ev.type === 'run_settled') {",
        `      appendFileSync(${JSON.stringify(observedPath)}, JSON.stringify(ev.type) + '\\n');`,
        "    }",
        "  });",
        "  api.registerSystemPromptSection({",
        "    id: 'reason-tracker',",
        "    render(ctx) {",
        `      appendFileSync(${JSON.stringify(reasonsPath)}, JSON.stringify(ctx.reason) + '\\n');`,
        "      return 'section:' + ctx.reason;",
        "    },",
        "  });",
        "}",
      ].join("\n"),
    );

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
      const run = start({
        prepare: undefined,
        launcher: realLauncher(),
        noExtensions: true,
        extensions: [extPath],
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      const shownNotices = notices(run.tui.latest());
      expect(
        shownNotices.some(
          (n) => n.includes('cannot open UI dialog "confirm"') && n.includes('"session_start"'),
        ),
      ).toBe(true);

      await submit(run.tui, "Read the fixture");
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);

      expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
      await finish(run);
    });

    const observed = (await Bun.file(observedPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(observed).toEqual(["run_started", "run_settled"]);

    const reasons = (await Bun.file(reasonsPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(reasons).toEqual(["startup", "new"]);
  });

  it("passes the resumed sessionId on --continue to extension hooks and Extension Tool execution", async () => {
    const SAVED_ID = "8d7c6b5a-1f2e-4a3b-9c8d-7e6f5a4b3c2d";
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    await writeSessionLines(folderOf(repoRoot), SAVED_ID, [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      ...runLines("run-saved", "prior task", "10:00", {
        model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
      }),
    ]);

    const extPath = join(agentHome, "continue-session-ext.ts");
    const logPath = join(agentHome, "ext-session-ids.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default function (api) {",
        `  const record = (hook, sessionId) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ hook, sessionId }) + '\\n');`,
        "  api.on('session_start', (_ev, ctx) => { record('session_start', ctx.sessionId); });",
        "  api.on('run_event', (ev, ctx) => { if (ev.type === 'run_started') record('run_event', ctx.sessionId); });",
        "  api.on('tool_call', (_ev, ctx) => { record('tool_call', ctx.sessionId); });",
        "  api.on('session_shutdown', (_ev, ctx) => { record('session_shutdown', ctx.sessionId); });",
        "  api.wrapTool('read', (base) => ({",
        "    execute(prepared, ctx) {",
        "      record('wrap_execute', ctx.sessionId);",
        "      return base.execute(prepared, ctx);",
        "    },",
        "  }));",
        "}",
      ].join("\n"),
    );

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
      const run = start({
        continueLatest: true,
        withoutModel: true,
        sessionId: SESSION_ID,
        prepare: undefined,
        launcher: realLauncher(),
        noExtensions: true,
        extensions: [extPath],
      });
      await waitFor(() => run.tui.mounted(), "the TUI");
      await submit(run.tui, "Read the fixture");
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      await finish(run);
    });

    const recorded = (await Bun.file(logPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { hook: string; sessionId: string });
    expect(recorded.map((entry) => entry.hook)).toContain("session_start");
    expect(recorded.map((entry) => entry.hook)).toContain("run_event");
    expect(recorded.map((entry) => entry.hook)).toContain("tool_call");
    expect(recorded.map((entry) => entry.hook)).toContain("wrap_execute");
    expect(recorded.map((entry) => entry.hook)).toContain("session_shutdown");
    expect(recorded.every((entry) => entry.sessionId === SAVED_ID)).toBe(true);
  });

  it("does not fire session_shutdown when startup exits early in resolveSessionModel before session_start", async () => {
    const extPath = join(agentHome, "early-fail-ext.ts");
    const eventsPath = join(agentHome, "early-fail-events.jsonl");
    await writeFile(
      join(agentHome, "settings.json"),
      JSON.stringify({ defaultModel: "nobody/no-such-model" }),
    );
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default function (api) {",
        `  const append = (name) => appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(name) + '\\n');`,
        "  append('setup');",
        "  api.registerSystemPromptSection({",
        "    id: 'startup-probe',",
        "    render() { append('render'); return 'probe'; },",
        "  });",
        "  api.on('session_start', () => { append('session_start'); });",
        "  api.on('session_shutdown', () => { append('session_shutdown'); });",
        "}",
      ].join("\n"),
    );

    const run = start({
      withoutModel: true,
      prepare: undefined,
      launcher: realLauncher(),
      noExtensions: true,
      extensions: [extPath],
      env: {
        CODING_AGENT_OFFLINE: "1",
        CODING_AGENT_CACHE_DIR: join(repoRoot, "cache"),
      },
    });

    expect(await run.exited).toBe(2);
    expect(run.tui.mounted()).toBe(false);

    const events = (await Bun.file(eventsPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toEqual(["setup", "render"]);
  });

  it("reloads extensions at runtime with refreshed tools and system prompt while preserving Session, Transcript, and Prompt Queue", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const userExtDir = join(agentHome, "extensions");
    await mkdir(userExtDir, { recursive: true });
    const extPath = join(userExtDir, "live-reload.ts");
    const slowObserverGatePath = join(repoRoot, "observer-started.txt");

    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export default function (api) {",
        "  api.registerSystemPromptSection({ id: 'live', title: 'Live Section', render: (c) => 'phase:v1:' + c.reason });",
        "  api.on('run_event', async (ev) => {",
        "    if (ev.type === 'run_started') {",
        `      appendFileSync(${JSON.stringify(slowObserverGatePath)}, ev.runId + '\\n');`,
        "      await new Promise((resolve) => setTimeout(resolve, 250));",
        "    }",
        "  });",
        "}",
      ].join("\n"),
    );

    const answer = READ_ONLY_RUN.fixtures.at(-1) ?? "";
    const reload = (tui: FakeTui) =>
      (tui.handlers().onAction as unknown as SessionController["act"])("extensions.reload", {});

    await withProvider(replayInOrder([...READ_ONLY_RUN.fixtures, answer]), async (sent) => {
      const run = start({
        prepare: undefined,
        launcher: realLauncher(),
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      // Run 1 completes quickly even though run_event observer takes 250ms.
      await submit(run.tui, "Read the fixture");
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      expect(await Bun.file(slowObserverGatePath).exists()).toBe(true);

      // Edit the extension on disk to add a tool with promptSnippet/promptGuidelines and updated section.
      await writeFile(
        extPath,
        [
          "import { Type } from '@coding-agent/coding-agent/extensions';",
          "export default function (api) {",
          "  api.registerSystemPromptSection({ id: 'live', title: 'Live Section', render: (c) => 'phase:v2:' + c.reason });",
          "  api.registerTool({",
          "    name: 'reloaded_probe',",
          "    description: 'Probe tool added after reload',",
          "    promptSnippet: 'Probe repository state after reload',",
          "    promptGuidelines: ['Prefer reloaded_probe after reload.'],",
          "    parameters: Type.Object({}),",
          "    mutation: 'read_only',",
          "    async execute() { return { isError: false, content: 'ok' }; },",
          "  });",
          "}",
        ].join("\n"),
      );

      // Reload while idle; confirm sessionId and Transcript stay intact.
      const reloadReply = await reload(run.tui);
      expect(reloadReply).toEqual({
        ok: true,
        loaded: [
          { id: "builtin:mcp", source: "builtin" },
          { id: "live-reload", source: "user", path: extPath },
        ],
        failed: [],
        skipped: [],
      });

      await submit(run.tui, "Read again after reload");
      await awaitOutcomes(run.tui, 2);
      await awaitIdle(run.tui);

      const systemText = (body: SentRequest["body"] | undefined) => {
        const inst = body?.system_instruction as { parts?: { text?: string }[] } | undefined;
        return inst?.parts?.[0]?.text ?? "";
      };
      const toolNamesOf = (body: SentRequest["body"] | undefined) => {
        const groups = body?.tools as [{ function_declarations: { name: string }[] }] | undefined;
        return groups?.[0]?.function_declarations.map(({ name }) => name) ?? [];
      };

      const firstBody = sent[0]?.body;
      const secondBody = sent[READ_ONLY_RUN.fixtures.length]?.body;

      expect(systemText(firstBody)).toContain("phase:v1:startup");
      expect(toolNamesOf(firstBody)).not.toContain("reloaded_probe");

      expect(systemText(secondBody)).toContain("phase:v2:reload");
      expect(systemText(secondBody)).toContain(
        "- reloaded_probe: Probe repository state after reload",
      );
      expect(systemText(secondBody)).toContain("- Prefer reloaded_probe after reload.");
      expect(toolNamesOf(secondBody)).toContain("reloaded_probe");
      // Second run carries prior Transcript messages from run 1.
      const contents = JSON.stringify(secondBody?.contents);
      expect(contents).toContain("Read the fixture");
      expect(contents).toContain("Read again after reload");
      expect(run.tui.latest().session.id).toBe(SESSION_ID);

      await finish(run);
    });
  });

  it("wires input hook, ctx.cancelRun(), and session_shutdown/session_start on Ctrl+N and Ctrl+R", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const SAVED_ID = "9e8d7c6b-5a4f-3e2d-1c0b-9a8f7e6d5c4b";
    await writeSessionLines(folderOf(repoRoot), SAVED_ID, [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      ...runLines("run-prev", "previous", "10:00", {
        model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
      }),
    ]);

    const extPath = join(repoRoot, "hooks-e2e.ts");
    const hookTracePath = join(repoRoot, "hook-trace.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default function (api) {",
        `  const log = (entry) => appendFileSync(${JSON.stringify(hookTracePath)}, JSON.stringify(entry) + '\\n');`,
        "  api.on('session_start', (ev, ctx) => log({ hook: 'session_start', reason: ev.reason, sessionId: ctx.sessionId }));",
        "  api.on('session_shutdown', (ev, ctx) => log({ hook: 'session_shutdown', reason: ev.reason, sessionId: ctx.sessionId }));",
        "  api.on('input', (ev) => {",
        "    if (ev.text === '/noop') return { action: 'handled' };",
        "    if (ev.text === 'raw task') return { action: 'transform', text: 'transformed task' };",
        "    return { action: 'continue' };",
        "  });",
        "  api.on('tool_call', async (_ev, ctx) => {",
        "    await ctx.cancelRun();",
        "  });",
        "}",
      ].join("\n"),
    );

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
      const run = start({
        prepare: undefined,
        launcher: realLauncher(),
        noExtensions: true,
        extensions: [extPath],
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      // `input` handled short-circuits without opening a run.
      expect(await submit(run.tui, "/noop")).toEqual({ ok: true, handled: true });
      expect(sent).toHaveLength(0);

      // `input` transform rewrites text, then `tool_call` invokes `ctx.cancelRun()` -> run cancels.
      expect(await submit(run.tui, "raw task")).toMatchObject({ ok: true });
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      expect(outcomes(run.tui.latest())).toEqual(["cancelled"]);
      expect(tasks(run.tui.latest())).toEqual(["transformed task"]);

      // Switch via session.new and session.resume and inspect lifecycle trace.
      const newReply = await run.tui.act("session.new", { discard: 0 });
      expect(newReply.ok).toBe(true);
      const newId = newReply.ok ? newReply.sessionId : "";

      expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
        ok: true,
      });
      await finish(run);

      const entries = (await Bun.file(hookTracePath).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { hook: string; reason: string; sessionId: string });
      expect(entries).toEqual([
        { hook: "session_start", reason: "startup", sessionId: SESSION_ID },
        { hook: "session_shutdown", reason: "new", sessionId: SESSION_ID },
        { hook: "session_start", reason: "new", sessionId: newId },
        { hook: "session_shutdown", reason: "resume", sessionId: newId },
        { hook: "session_start", reason: "resume", sessionId: SAVED_ID },
        { hook: "session_shutdown", reason: "quit", sessionId: SAVED_ID },
      ]);
    });
  });

  it.skipIf(noModeBits || permissionsIgnored)(
    "keeps active extensions intact when extensions.reload preflight fails on unreadable AGENTS.md",
    async () => {
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      const agentsPath = join(repoRoot, "AGENTS.md");
      const extPath = join(repoRoot, "keep-active.ts");
      const eventsPath = join(repoRoot, "keep-active-events.jsonl");

      await writeFile(
        extPath,
        [
          "import { appendFileSync } from 'node:fs';",
          "export default function (api) {",
          `  const record = (ev) => appendFileSync(${JSON.stringify(eventsPath)}, ev + '\\n');`,
          "  api.on('session_shutdown', (ev) => record('shutdown:' + ev.reason));",
          "  api.on('input', (ev) => (ev.text === 'ping' ? { action: 'handled' } : { action: 'continue' }));",
          "}",
        ].join("\n"),
      );

      const reload = (tui: FakeTui) =>
        (tui.handlers().onAction as unknown as SessionController["act"])("extensions.reload", {});

      const run = start({
        prepare: undefined,
        launcher: realLauncher(),
        noExtensions: true,
        extensions: [extPath],
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      // Make AGENTS.md unreadable before reload; preflight fails before tearing down active runner.
      await chmod(agentsPath, 0o000);
      try {
        const reply = await reload(run.tui);
        expect(reply.ok).toBe(false);
        expect(await submit(run.tui, "ping")).toEqual({ ok: true, handled: true });
      } finally {
        await chmod(agentsPath, 0o644);
        await finish(run);
      }

      const events = (await Bun.file(eventsPath).text()).trim().split("\n");
      expect(events).toEqual(["shutdown:quit"]);
    },
  );

  it("persists extension entries, hides them from Session view and model prompt, emits one unloaded notice on Resume, and preserves them across reload", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const SAVED_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const savedSessionLines = [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      JSON.stringify({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T09:59:00.000Z",
        extension: "state-ext",
        customType: "todo.v1",
        data: { items: ["saved-task"] },
      }),
      JSON.stringify({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T09:59:01.000Z",
        extension: "missing-ext",
        customType: "legacy.v1",
        data: { kept: 1 },
      }),
      JSON.stringify({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T09:59:02.000Z",
        extension: "missing-ext",
        customType: "legacy.v1",
        data: { kept: 2 },
      }),
      ...runLines("run-prev", "previous", "10:00", {
        model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
      }),
    ];
    await writeSessionLines(folderOf(repoRoot), SAVED_ID, savedSessionLines);

    const extPath = join(repoRoot, "state-ext.ts");
    const tracePath = join(repoRoot, "state-ext-trace.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default {",
        "  id: 'state-ext',",
        "  setup(api) {",
        `    const log = (row) => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(row) + '\\n');`,
        "    api.on('session_start', (ev, ctx) => {",
        "      log({ reason: ev.reason, sessionId: ctx.sessionId, entries: ctx.session.getEntries() });",
        "      if (ev.reason === 'startup') api.appendEntry('boot.v1', { booted: true });",
        "    });",
        "    api.on('input', (ev) => {",
        "      api.appendEntry('input.v1', { text: ev.text });",
        "      return { action: 'continue' };",
        "    });",
        "  },",
        "};",
      ].join("\n"),
    );

    const reload = (tui: FakeTui) =>
      (tui.handlers().onAction as unknown as SessionController["act"])("extensions.reload", {});

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
      const run = start({
        prepare: undefined,
        launcher: realLauncher(),
        noExtensions: true,
        extensions: [extPath],
      });
      await waitFor(() => run.tui.mounted(), "the TUI");

      // Submit a task so buffered pre-file entries flush to the Session file.
      expect(await submit(run.tui, "run once")).toMatchObject({ ok: true });
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);

      // Extension entries never appear in the Session view or in the model prompt.
      expect(JSON.stringify(run.tui.latest())).not.toContain("boot.v1");
      expect(JSON.stringify(run.tui.latest())).not.toContain("extension_entry");
      expect(JSON.stringify(sent)).not.toContain("boot.v1");
      expect(JSON.stringify(sent)).not.toContain("extension_entry");

      // Reload preserves pre-reload entries in the current Session without touching its file.
      const reloadReply = await reload(run.tui);
      expect(reloadReply.ok).toBe(true);

      // Resume the saved Session: emits ONE notice for `missing-ext` and rebuilds `state-ext`.
      expect(await run.tui.act("session.resume", { sessionId: SAVED_ID, discard: 0 })).toEqual({
        ok: true,
      });
      const resumeNotices = notices(run.tui.latest()).filter((text) =>
        text.includes("missing-ext"),
      );
      expect(resumeNotices).toHaveLength(1);
      expect(resumeNotices[0]).not.toContain("state-ext");

      // Switch to a brand new Session: getEntries() returns [].
      const newReply = await run.tui.act("session.new", { discard: 0 });
      expect(newReply.ok).toBe(true);

      await finish(run);
    });

    const trace = (await Bun.file(tracePath).text())
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            reason: string;
            sessionId: string;
            entries: Array<{ customType: string; data: unknown }>;
          },
      );
    expect(trace.map((t) => t.reason)).toEqual(["startup", "reload", "resume", "new"]);
    expect(trace[0]?.entries).toEqual([]);
    expect(trace[1]?.entries.map((e) => e.customType)).toEqual(["boot.v1", "input.v1"]);
    expect(trace[2]?.entries.map(({ customType, data }) => ({ customType, data }))).toEqual([
      { customType: "todo.v1", data: { items: ["saved-task"] } },
    ]);
    expect(trace[3]?.entries).toEqual([]);

    // Unloaded `missing-ext` entries remain untouched in the resumed Session file.
    const savedFiles = await readdir(folderOf(repoRoot));
    const resumedFile = savedFiles.find((name) => name.includes(SAVED_ID));
    const resumedRaw = await Bun.file(join(folderOf(repoRoot), resumedFile ?? "")).text();
    expect(resumedRaw.split("missing-ext")).toHaveLength(3);
  });

  it("rebuilds extension entries and emits one unloaded-extension notice on startup --session resume", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const SAVED_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    await writeSessionLines(folderOf(repoRoot), SAVED_ID, [
      headerLine(SAVED_ID, repoRoot),
      promptLine(),
      JSON.stringify({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T09:59:00.000Z",
        extension: "startup-resume-ext",
        customType: "state.v1",
        data: { step: 42 },
      }),
      JSON.stringify({
        schemaVersion: 1,
        record: "extension_entry",
        occurredAt: "2026-12-06T09:59:01.000Z",
        extension: "absent-ext",
        customType: "old.v1",
        data: { ok: true },
      }),
      ...runLines("run-prev", "previous", "10:00", {
        model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
      }),
    ]);

    const extPath = join(repoRoot, "startup-resume-ext.ts");
    const tracePath = join(repoRoot, "startup-resume-trace.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export default {",
        "  id: 'startup-resume-ext',",
        "  setup(api) {",
        `    const log = (row) => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(row) + '\\n');`,
        "    api.on('session_start', (ev, ctx) => {",
        "      log({ reason: ev.reason, entries: ctx.session.getEntries() });",
        "    });",
        "  },",
        "};",
      ].join("\n"),
    );

    const run = start({
      prepare: undefined,
      launcher: realLauncher(),
      noExtensions: true,
      extensions: [extPath],
      session: { id: SAVED_ID, anyRoot: false },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    const unloaded = notices(run.tui.latest()).filter((text) => text.includes("absent-ext"));
    expect(unloaded).toHaveLength(1);
    expect(unloaded[0]).not.toContain("startup-resume-ext");

    await finish(run);

    const trace = (await Bun.file(tracePath).text())
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            reason: string;
            entries: Array<{ customType: string; data: unknown }>;
          },
      );
    expect(trace).toHaveLength(1);
    expect(trace[0]?.reason).toBe("resume");
    expect(trace[0]?.entries.map(({ customType, data }) => ({ customType, data }))).toEqual([
      { customType: "state.v1", data: { step: 42 } },
    ]);
  });

  it("wires sessionId and CODING_AGENT_CACHE_RETENTION=long per run and updates sessionId on Ctrl+R and Ctrl+N", async () => {
    const savedId = "a1b2c3d4-0000-4000-8000-000000000099";
    const newId = "b2c3d4e5-0000-4000-8000-000000000088";
    await writeSessionLines(folderOf(repoRoot), savedId, [
      headerLine(savedId, repoRoot),
      promptLine(),
      ...runLines("run-saved", "saved session", "10:00", {
        model: { provider: "google", id: READ_ONLY_RUN.model, name: "Gemini 3.5 Flash Lite" },
      }),
    ]);
    const requests: Array<{ sessionId?: string; cacheRetention?: string }> = [];
    const basePrepare = scriptedAgent().prepare;
    const env = offlineEnv({ CODING_AGENT_CACHE_RETENTION: "long" });
    const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env));
    const snapshot = startup.owner.reader.snapshot();
    const observed: number[] = [];
    startup.owner.reader.subscribe(({ revision }) => observed.push(revision));
    env.GOOGLE_API_KEY = "";

    const run = start({
      startup,
      sessionIds: [SESSION_ID, newId],
      prepare: async (opts) => {
        const prepared = await basePrepare(opts);
        if (!prepared.ok) return prepared;
        return {
          ...prepared,
          withModel: (cfg) => {
            const runs = prepared.withModel(cfg);
            return {
              ...runs,
              open: (req) => {
                requests.push({ sessionId: req.sessionId, cacheRetention: req.cacheRetention });
                return runs.open(req);
              },
            };
          },
        };
      },
      env,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");
    const firstId = run.tui.latest().session.id;
    await submit(run.tui, "first");
    await waitFor(() => requests.length === 1, "first run");
    expect(requests[0]).toEqual({ sessionId: firstId, cacheRetention: "long" });
    await run.tui.act("run.cancel", { runId: runId(run.tui) });
    await waitFor(() => run.tui.latest().run === undefined, "idle");

    expect(await run.tui.act("session.resume", { sessionId: savedId, discard: 0 })).toMatchObject({
      ok: true,
    });
    const secondId = run.tui.latest().session.id;
    expect(secondId).toBe(savedId);
    expect(secondId).not.toBe(firstId);
    await submit(run.tui, "second");
    await waitFor(() => requests.length === 2, "second run");
    expect(requests[1]).toEqual({ sessionId: secondId, cacheRetention: "long" });
    await run.tui.act("run.cancel", { runId: runId(run.tui) });
    await waitFor(() => run.tui.latest().run === undefined, "idle");

    expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({
      ok: true,
      sessionId: newId,
    });
    expect(run.tui.latest().session.id).toBe(newId);
    await submit(run.tui, "third");
    await waitFor(() => requests.length === 3, "third run");
    expect(requests[2]).toEqual({ sessionId: newId, cacheRetention: "long" });
    expect(startup.owner.reader.snapshot()).toBe(snapshot);
    expect(observed).toEqual([snapshot.revision]);
    await run.tui.act("run.cancel", { runId: runId(run.tui) });
    await waitFor(() => run.tui.latest().run === undefined, "idle");
    await quit(run);
  });
});

describe("the Keybindings File", () => {
  const keybindingsPath = () => join(agentHome, "keybindings.json");

  it("gives the TUI the keys of the file as lists, and no notice, when it is valid", async () => {
    await writeFile(
      keybindingsPath(),
      JSON.stringify({
        "session.new": "ctrl+t",
        "run.cancel": ["ctrl+x", "alt+x"],
        "picker.open": [],
      }),
    );
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(run.tui.latest().keybindings).toEqual({
      "session.new": ["ctrl+t"],
      "run.cancel": ["ctrl+x", "alt+x"],
      "picker.open": [],
    });
    expect(notices(run.tui.latest())).toEqual([]);
    await finish(run);
  });

  it("leaves the model without keys when the file is missing or holds an empty object", async () => {
    const missing = start();
    await waitFor(() => missing.tui.mounted(), "the TUI");
    expect(missing.tui.latest().keybindings).toBeUndefined();
    expect(notices(missing.tui.latest())).toEqual([]);
    await finish(missing);

    await writeFile(keybindingsPath(), "{}");
    const empty = start();
    await waitFor(() => empty.tui.mounted(), "the TUI");
    expect(empty.tui.latest().keybindings).toBeUndefined();
    expect(notices(empty.tui.latest())).toEqual([]);
    await finish(empty);
  });

  it("falls back to the default keys with one notice, never showing the content, when it is not valid JSON", async () => {
    await writeFile(keybindingsPath(), `{"session.new": "${secret}"`);
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(notices(run.tui.latest())).toEqual([
      "Ignored keybindings.json: it is not valid JSON. Using the default keys.",
    ]);
    expect(run.tui.latest().keybindings).toBeUndefined();
    expect(run.stderr).toEqual([]);
    await finish(run);
  });

  it("falls back to the default keys when it is not an object, or cannot be read", async () => {
    await writeFile(keybindingsPath(), JSON.stringify([`${secret}`]));
    const array = start();
    await waitFor(() => array.tui.mounted(), "the TUI");
    expect(notices(array.tui.latest())).toEqual([
      "Ignored keybindings.json: it is not a JSON object. Using the default keys.",
    ]);
    await finish(array);

    const unreadable = start({
      readKeybindingsText: async () => {
        throw Object.assign(new Error(`permission denied ${secret}`), { code: "EACCES" });
      },
    });
    await waitFor(() => unreadable.tui.mounted(), "the TUI");
    expect(notices(unreadable.tui.latest())).toEqual([
      "Ignored keybindings.json: it cannot be read. Using the default keys.",
    ]);
    await finish(unreadable);
  });

  it("ignores an entry of the wrong shape with a notice naming only the action, and applies the rest", async () => {
    await writeFile(
      keybindingsPath(),
      JSON.stringify({
        "session.new": 5,
        "picker.open": ["ctrl+t", 7],
        "run.cancel": { key: secret },
        [`has spaces ${secret}`]: null,
        "queue.edit": "x",
      }),
    );
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(run.tui.latest().keybindings).toEqual({
      "picker.open": ["ctrl+t"],
      "queue.edit": ["x"],
    });
    expect(notices(run.tui.latest())).toEqual([
      'Ignored the entry for "session.new" in keybindings.json: it must be a key or a list of keys.',
      'Ignored a key of the entry for "picker.open" in keybindings.json: a key must be text.',
      'Ignored the entry for "run.cancel" in keybindings.json: it must be a key or a list of keys.',
      "Ignored the entry in keybindings.json: it must be a key or a list of keys.",
    ]);
    expect(JSON.stringify(notices(run.tui.latest()))).not.toContain(secret);
    await finish(run);
  });

  it("is never read from the repository", async () => {
    await writeFile(join(repoRoot, "keybindings.json"), '{"session.new": "ctrl+t"}');
    await mkdir(join(repoRoot, ".coding-agent"));
    await writeFile(
      join(repoRoot, ".coding-agent", "keybindings.json"),
      '{"session.new": "ctrl+t"}',
    );
    const paths: string[] = [];
    const run = start({
      readKeybindingsText: async (path) => {
        paths.push(path);
        return await Bun.file(path).text();
      },
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(paths).toEqual([keybindingsPath()]);
    expect(run.tui.latest().keybindings).toBeUndefined();
    await finish(run);
  });

  it("shows what the TUI did not apply as Session warning notices, without the file's values", async () => {
    await writeFile(keybindingsPath(), JSON.stringify({ "session.new": ["super+n", "ctrl+r"] }));
    const run = start();
    await waitFor(() => run.tui.mounted(), "the TUI");

    run.tui.reportKeyBindingProblems([
      {
        kind: "invalidKey",
        action: "session.new",
        index: 0,
        reason: "unsupported",
        token: "super",
      },
      {
        kind: "conflict",
        context: "prompt",
        key: "ctrl+r",
        winner: "session.new",
        loser: "picker.open",
        loserFrom: "default",
      },
      { kind: "unknownAction" },
    ]);
    await waitFor(() => notices(run.tui.latest()).length === 3, "the warning notices");

    expect(notices(run.tui.latest())).toEqual([
      'Ignored key 1 of "session.new" in keybindings.json: "super" is not a key or modifier this terminal UI can read.',
      'ctrl+r in the Prompt now belongs to "session.new" from keybindings.json, so "picker.open" lost its default key.',
      "Ignored an entry in keybindings.json: it is not an action.",
    ]);
    await finish(run);
  });
});

describe("Extension Model Providers in interactive Sessions", () => {
  const chatFixture =
    'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"company-model","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

  it("selects an Extension provider from CLI flags and Session Controller Actions, and runs it over HTTP", async () => {
    const requests: { auth: string | null; literal: string | null; model: string }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { model: string };
        requests.push({
          auth: request.headers.get("authorization"),
          literal: request.headers.get("x-literal"),
          model: body.model,
        });
        return new Response(chatFixture, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const extensionPath = join(repoRoot, "company-provider.ts");
    await writeFile(
      extensionPath,
      `
        export default (api) => {
          api.registerProvider({
            id: "company",
            variant: "chat_completions",
            baseUrl: ${JSON.stringify(server.url.origin)},
            headers: { "x-literal": "$OPENAI_API_KEY" },
            apiKeyEnv: "OPENAI_API_KEY",
            models: [{ id: "company-model" }],
          });
          api.registerProvider({
            id: "unconfigured",
            variant: "chat_completions",
            baseUrl: ${JSON.stringify(server.url.origin)},
            apiKeyEnv: "ANTHROPIC_API_KEY",
            models: [{ id: "missing-model" }],
          });
        };
      `,
    );
    const run = start({
      provider: "company",
      model: "company-model",
      extensions: [extensionPath],
      prepare: undefined,
      launcher: realLauncher(),
      env: offlineEnv({ OPENAI_API_KEY: secret }),
    });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session.model).toMatchObject({
        provider: "company",
        id: "company-model",
      });
      // Unconfigured snapshotted credential cannot be selected via model.select.
      expect(
        await run.tui.act("model.select", { provider: "unconfigured", id: "missing-model" }),
      ).toMatchObject({ ok: false });
      // Switching to a built-in model and back to the Extension provider via model.select succeeds.
      expect(
        await run.tui.act("model.select", { provider: "google", id: READ_ONLY_RUN.model }),
      ).toEqual({ ok: true });
      expect(
        await run.tui.act("model.select", { provider: "company", id: "company-model" }),
      ).toEqual({ ok: true });
      expect(run.tui.latest().session.model).toMatchObject({
        provider: "company",
        id: "company-model",
      });

      // Run a Coding Task against the Extension-registered provider and verify HTTP delivery.
      await run.tui.act("session.submit", { text: "Say ok.", kind: "steer" });
      await waitFor(() => outcomes(run.tui.latest()).length === 1, "the Extension provider run");
      await awaitIdle(run.tui);
      expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
      expect(requests.length).toBeGreaterThanOrEqual(1);
      for (const req of requests) {
        expect(req).toEqual({
          auth: `Bearer ${secret}`,
          literal: "$OPENAI_API_KEY",
          model: "company-model",
        });
      }
      const folder = sessionsFolder(agentHome, repoRoot);
      const turns = (await savedLines(folder, SESSION_ID)).filter(
        ({ type }) => type === "model_turn_completed",
      );
      expect(turns.length).toBeGreaterThan(0);
      for (const turn of turns) {
        expect((turn.data as Record<string, unknown> | undefined)?.subscriptionBacked).not.toBe(
          true,
        );
      }
      expect(JSON.stringify(run.tui.latest())).not.toContain(secret);
    } finally {
      await run.tui.act("app.quit", { discard: 0 });
      await run.exited;
      await server.stop(true);
    }
  });

  it("retains a missing Extension provider selection through Reload and recovers without fallback", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requestCount += 1;
        return new Response(chatFixture, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const extensionPath = join(repoRoot, "company-provider-reload.ts");
    const declaration = (includeProvider: boolean) => `
      export default (api) => {
          ${
            includeProvider
              ? `api.registerProvider({
          id: "company",
          variant: "chat_completions",
          baseUrl: ${JSON.stringify(server.url.origin)},
          apiKeyEnv: "OPENAI_API_KEY",
          models: [{ id: "company-model" }],
          });`
              : ""
          }
      };
    `;
    await writeFile(extensionPath, declaration(true));
    const run = start({
      provider: "company",
      model: "company-model",
      extensions: [extensionPath],
      prepare: undefined,
      env: offlineEnv({ OPENAI_API_KEY: secret }),
    });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      await writeFile(extensionPath, declaration(true).replace("chat_completions", "invalid"));
      expect(await run.tui.reloadExtensions()).toMatchObject({ ok: true });
      expect(run.tui.latest().session.model).toMatchObject({
        provider: "company",
        id: "company-model",
      });

      const missing = await run.tui.act("session.submit", {
        text: "must not use another provider",
        kind: "steer",
      });
      expect(missing).toEqual({
        ok: false,
        reason: { code: "failed", message: "company/company-model is not a known model" },
        message: expect.any(String),
      });
      expect(requestCount).toBe(0);
      expect(run.tui.latest().session.model).toMatchObject({
        provider: "company",
        id: "company-model",
      });

      await writeFile(extensionPath, declaration(true));
      expect(await run.tui.reloadExtensions()).toMatchObject({
        ok: true,
        loaded: [{ id: "builtin:mcp" }, { id: expect.any(String) }],
      });
      await run.tui.act("session.submit", { text: "provider restored", kind: "steer" });
      await waitFor(
        () => outcomes(run.tui.latest()).length === 1,
        "the restored Extension provider run",
      );
      await awaitIdle(run.tui);
      expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
      expect(requestCount).toBeGreaterThan(0);
    } finally {
      await run.tui.act("app.quit", { discard: 0 });
      await run.exited;
      await server.stop(true);
    }
  });
});

// ADR 0020 §5, §6: one Project Trust decides for both Gated Resources at startup and on `/reload`.
describe("Project Trust", () => {
  const SKIP_HINT = "this repository is not trusted (run /trust or pass --trust-project)";
  const settingsPath = () => join(agentHome, "settings.json");
  const reload = (tui: FakeTui) =>
    (tui.handlers().onAction as unknown as SessionController["act"])("extensions.reload", {});
  // Another Coding Agent process that saves a decision for the root.
  const saveTrust = async (root: string, decision: "trusted" | "untrusted") => {
    const saved = await new DiskTrustStore({ home: agentHome }).save(root, decision);
    if (!saved.ok) throw new Error(saved.message);
  };
  const skips = (tui: FakeTui) => notices(tui.latest()).filter((text) => text.includes("skipped"));
  const reports = (tui: FakeTui) =>
    notices(tui.latest()).filter((text) => text.startsWith("[reporter] trusted="));

  // A Repository Extension that leaves a file behind when it loads, and a Repository Settings File.
  async function gatedResources(root: string): Promise<string> {
    const ran = join(root, "repository-extension-ran");
    await mkdir(join(root, ".coding-agent", "extensions"), { recursive: true });
    await writeFile(
      join(root, ".coding-agent", "extensions", "repo.ts"),
      [
        'import { writeFileSync } from "node:fs";',
        `export default function () { writeFileSync(${JSON.stringify(ran)}, ""); }`,
      ].join("\n"),
    );
    await writeRepoSettings(root, { steeringMode: "all" });
    return ran;
  }

  // A User Extension that shows `ctx.isProjectTrusted()` at each `session_start`.
  async function trustReporter(): Promise<void> {
    await mkdir(join(agentHome, "extensions"), { recursive: true });
    await writeFile(
      join(agentHome, "extensions", "reporter.ts"),
      "export default { id: 'reporter', setup(api) { api.on('session_start', (_ev, ctx) => { ctx.ui.notify('trusted=' + ctx.isProjectTrusted(), 'info'); }); } };\n",
    );
  }

  beforeEach(trustReporter);

  // Extensions load through the real Agent Run factory, as in the other Extension tests.
  const startReal = (setup: Setup = {}) =>
    start({ prepare: undefined, launcher: realLauncher(), ...setup });

  it("loads neither Gated Resource of an untrusted repository, and each skip names /trust and --trust-project", async () => {
    const ran = await gatedResources(repoRoot);
    const settings = heldSettings();
    const run = startReal({ createSettingsManager: settings.create });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(existsSync(ran)).toBe(false);
    expect(settings.manager().getSettings().steeringMode).toBe("one-at-a-time");
    const skipped = skips(run.tui);
    expect(skipped).toHaveLength(2);
    expect(skipped.some((text) => text.startsWith("Repository Extensions skipped"))).toBe(true);
    expect(skipped.some((text) => text.startsWith("Repository Settings File skipped"))).toBe(true);
    for (const text of skipped) {
      expect(text).toContain(SKIP_HINT);
      expect(text).not.toContain("--trust-repo-");
    }
    expect(reports(run.tui)).toEqual(["[reporter] trusted=false"]);
    await finish(run);
  });

  it("loads both with a saved trusted decision, and nothing is skipped", async () => {
    const ran = await gatedResources(repoRoot);
    await saveTrust(repoRoot, "trusted");
    const settings = heldSettings();
    const run = startReal({ createSettingsManager: settings.create });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(existsSync(ran)).toBe(true);
    expect(settings.manager().getSettings().steeringMode).toBe("all");
    expect(skips(run.tui)).toEqual([]);
    expect(reports(run.tui)).toEqual(["[reporter] trusted=true"]);
    await finish(run);
  });

  it("loads only the Extensions with --trust-repo-extensions, and ctx.isProjectTrusted() stays false", async () => {
    const ran = await gatedResources(repoRoot);
    const settings = heldSettings();
    const run = startReal({ trustRepoExtensions: true, createSettingsManager: settings.create });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(existsSync(ran)).toBe(true);
    expect(settings.manager().getSettings().steeringMode).toBe("one-at-a-time");
    const skipped = skips(run.tui);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toStartWith("Repository Settings File skipped");
    expect(reports(run.tui)).toEqual(["[reporter] trusted=false"]);
    await finish(run);
  });

  it("trusts the repository with --trust-project, and --no-trust-project wins over a saved decision", async () => {
    const ran = await gatedResources(repoRoot);
    const trusted = startReal({ trustProject: true });
    await waitFor(() => trusted.tui.mounted(), "the TUI");
    expect(existsSync(ran)).toBe(true);
    expect(reports(trusted.tui)).toEqual(["[reporter] trusted=true"]);
    await finish(trusted);

    await rm(ran);
    await saveTrust(repoRoot, "trusted");
    const untrusted = startReal({ noTrustProject: true });
    await waitFor(() => untrusted.tui.mounted(), "the TUI");
    expect(existsSync(ran)).toBe(false);
    expect(skips(untrusted.tui)).toHaveLength(2);
    expect(reports(untrusted.tui)).toEqual(["[reporter] trusted=false"]);
    await finish(untrusted);
  });

  it("follows defaultProjectTrust in the Global Settings File when nothing is saved", async () => {
    const ran = await gatedResources(repoRoot);
    await writeFile(settingsPath(), JSON.stringify({ defaultProjectTrust: "always" }));
    const run = startReal();
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(existsSync(ran)).toBe(true);
    expect(reports(run.tui)).toEqual(["[reporter] trusted=true"]);
    await finish(run);
  });

  it("picks up at /reload a decision that another process saved", async () => {
    const ran = await gatedResources(repoRoot);
    const settings = heldSettings();
    const run = startReal({ createSettingsManager: settings.create });
    await waitFor(() => run.tui.mounted(), "the TUI");
    expect(existsSync(ran)).toBe(false);

    await saveTrust(repoRoot, "trusted");
    expect(await reload(run.tui)).toMatchObject({ ok: true });

    expect(existsSync(ran)).toBe(true);
    expect(settings.manager().getSettings().steeringMode).toBe("all");
    expect(reports(run.tui)).toEqual(["[reporter] trusted=false", "[reporter] trusted=true"]);

    await rm(ran);
    await saveTrust(repoRoot, "untrusted");
    expect(await reload(run.tui)).toMatchObject({ ok: true });
    expect(existsSync(ran)).toBe(false);
    expect(settings.manager().getSettings().steeringMode).toBe("one-at-a-time");
    expect(reports(run.tui).at(-1)).toBe("[reporter] trusted=false");
    await finish(run);
  });

  it("uses the decision of the checkout that started a --worktree Session", async () => {
    await gatedResources(repoRoot);
    await initRepository(repoRoot);
    await saveTrust(repoRoot, "trusted");
    const settings = heldSettings();
    const run = startReal({
      worktree: { name: "trusted-tree" },
      createSettingsManager: settings.create,
    });
    await waitFor(() => run.tui.mounted(), "the TUI");

    expect(run.tui.latest().session.root).not.toBe(repoRoot);
    expect(settings.manager().getSettings().steeringMode).toBe("all");
    expect(skips(run.tui)).toEqual([]);
    expect(reports(run.tui)).toEqual(["[reporter] trusted=true"]);
    expect(run.tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    await run.exited;
  }, 30_000);

  // ADR 0020 §4, §7: the Trust dialog asks at startup, and its choice saves and reloads.
  describe("the Trust dialog", () => {
    const COMMAND = "repo-deploy";
    const trustFile = () => join(agentHome, "trust.json");
    const savedRoots = async () =>
      (JSON.parse(await readFile(trustFile(), "utf8")) as { roots: Record<string, unknown> }).roots;
    const commands = (tui: FakeTui) =>
      (tui.latest().slashCommands ?? []).map((entry) => entry.name);
    const asked = (tui: FakeTui) => tui.latest().projectTrust?.ask;

    // A Repository Extension that registers one Extension Command.
    async function commandExtension(root: string): Promise<string> {
      const path = join(root, ".coding-agent", "extensions", "deploy.ts");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        `export default { id: "repo-deploy", setup(api) { api.registerCommand("${COMMAND}", { description: "Deploy from the repository", handler() {} }); } };\n`,
      );
      return path;
    }

    async function started(setup: Setup = {}) {
      const run = startReal(setup);
      await waitFor(() => run.tui.mounted(), "the TUI");
      return run;
    }

    it('asks at the first start, and "Trust" saves trust.json, reloads and adds the Extension\'s commands', async () => {
      const path = await commandExtension(repoRoot);
      const run = await started();

      expect(run.tui.latest().projectTrust).toEqual({
        repoRoot,
        state: { decision: "undecided", source: "none" },
        resources: [{ label: "Repository Extensions", paths: [path] }],
        ask: true,
      });
      expect(commands(run.tui)).not.toContain(COMMAND);

      expect(await run.tui.act("trust.decide", { choice: "trust" })).toMatchObject({
        ok: true,
        reload: { ok: true },
      });
      expect(Object.values(await savedRoots())).toEqual([
        { decision: "trusted", decidedAt: expect.any(String) },
      ]);
      expect(run.tui.latest().projectTrust).toMatchObject({
        state: { decision: "trusted", source: "saved" },
        ask: false,
      });
      expect(commands(run.tui)).toContain(COMMAND);
      expect(reports(run.tui)).toEqual(["[reporter] trusted=false", "[reporter] trusted=true"]);
      await finish(run);

      const again = await started();
      expect(asked(again.tui)).toBe(false);
      expect(commands(again.tui)).toContain(COMMAND);
      await finish(again);
    }, 30_000);

    it('"Trust this session only" loads the Extension and writes nothing, and the next start asks again', async () => {
      await commandExtension(repoRoot);
      const run = await started();

      expect(await run.tui.act("trust.decide", { choice: "trust_session" })).toMatchObject({
        ok: true,
      });
      expect(commands(run.tui)).toContain(COMMAND);
      expect(run.tui.latest().projectTrust?.state).toEqual({
        decision: "trusted",
        source: "session",
      });
      expect(existsSync(trustFile())).toBe(false);
      await finish(run);

      const again = await started();
      expect(asked(again.tui)).toBe(true);
      expect(commands(again.tui)).not.toContain(COMMAND);
      await finish(again);
    }, 30_000);

    it('"Do not trust" saves untrusted, the next start does not ask, and /trust changes it', async () => {
      await commandExtension(repoRoot);
      const run = await started();
      expect(await run.tui.act("trust.decide", { choice: "distrust" })).toMatchObject({
        ok: true,
      });
      expect(Object.values(await savedRoots())).toMatchObject([{ decision: "untrusted" }]);
      expect(commands(run.tui)).not.toContain(COMMAND);
      await finish(run);

      const again = await started();
      expect(again.tui.latest().projectTrust).toMatchObject({
        state: { decision: "untrusted", source: "saved" },
        ask: false,
      });
      expect(await again.tui.act("session.submit", { text: "/trust", kind: "steer" })).toEqual({
        ok: true,
        handled: true,
        clientAction: { type: "open_trust" },
      });
      expect(await again.tui.act("trust.decide", { choice: "trust" })).toMatchObject({
        ok: true,
      });
      expect(Object.values(await savedRoots())).toMatchObject([{ decision: "trusted" }]);
      expect(commands(again.tui)).toContain(COMMAND);
      await finish(again);
    }, 30_000);

    it("leaves everything unloaded on Esc, and /reload in the same process does not ask again", async () => {
      const ran = await gatedResources(repoRoot);
      const run = await started();
      expect(asked(run.tui)).toBe(true);

      expect(await run.tui.act("trust.decide", { choice: "later" })).toEqual({ ok: true });
      expect(asked(run.tui)).toBe(false);
      expect(existsSync(ran)).toBe(false);
      expect(existsSync(trustFile())).toBe(false);

      expect(await reload(run.tui)).toMatchObject({ ok: true });
      expect(asked(run.tui)).toBe(false);
      expect(existsSync(ran)).toBe(false);
      expect(run.tui.latest().projectTrust?.state.decision).toBe("undecided");
      await finish(run);
    }, 30_000);

    it('loads with no question under defaultProjectTrust "always", and skips with none under "never"', async () => {
      await commandExtension(repoRoot);
      await writeFile(settingsPath(), JSON.stringify({ defaultProjectTrust: "always" }));
      const always = await started();
      expect(always.tui.latest().projectTrust).toMatchObject({
        state: { decision: "trusted", source: "default" },
        ask: false,
      });
      expect(commands(always.tui)).toContain(COMMAND);
      await finish(always);

      await writeFile(settingsPath(), JSON.stringify({ defaultProjectTrust: "never" }));
      const never = await started();
      expect(never.tui.latest().projectTrust).toMatchObject({
        state: { decision: "untrusted", source: "default" },
        ask: false,
      });
      expect(commands(never.tui)).not.toContain(COMMAND);
      await finish(never);
      expect(existsSync(trustFile())).toBe(false);
    }, 30_000);

    it("never asks for a repository with no Gated Resource, and asks once /reload finds one", async () => {
      const run = await started();
      expect(run.tui.latest().projectTrust).toEqual({
        repoRoot,
        state: { decision: "undecided", source: "none" },
        resources: [],
        ask: false,
      });

      const path = await commandExtension(repoRoot);
      expect(await reload(run.tui)).toMatchObject({ ok: true });
      expect(run.tui.latest().projectTrust).toMatchObject({
        resources: [{ label: "Repository Extensions", paths: [path] }],
        ask: true,
      });
      expect(commands(run.tui)).not.toContain(COMMAND);
      await finish(run);
    }, 30_000);
  });
});

describe("Virtual Models in interactive Sessions", () => {
  it("keeps all requested levels when Reload removes a selected Virtual Model", async () => {
    const path = join(repoRoot, "router.ts");
    await writeFile(
      path,
      `export default api=>{api.registerVirtualModels({provider:"router",models:[{id:"auto",route(){throw Error("unexpected route")}}]})}`,
    );
    const run = start({
      prepare: undefined,
      extensions: [path],
      provider: "router",
      model: "auto",
      env: offlineEnv(),
    });
    try {
      await waitFor(() => run.tui.mounted(), "the TUI");
      await writeFile(path, "export default () => {}");
      const reload = run.tui.handlers().onAction as unknown as SessionController["act"];
      expect(await reload("extensions.reload", {})).toMatchObject({ ok: true });
      const listed = await run.tui.act("model.list", {});
      expect(listed.ok && listed.models.some((model) => model.kind === "virtual")).toBe(false);
      expect(run.tui.latest().session).toMatchObject({
        virtual: true,
        model: { provider: "router", id: "auto" },
        thinkingLevels: ["off", "low", "medium", "high", "max"],
      });
    } finally {
      await finish(run);
    }
  });

  const chatFixture =
    'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\ndata: [DONE]\n\n';

  // Its `route` picks a model even when its call was aborted.
  const routerExtension = (origin: string, turn: string) => `
    export default (api) => {
      api.registerProvider({
        id: "company",
        variant: "chat_completions",
        baseUrl: ${JSON.stringify(origin)},
        models: [{ id: "small", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
      });
      api.registerVirtualModels({
        provider: "router",
        models: [{ id: "auto", route: async ({ callModel, prompt, state }) => {
          const model = { provider: "company", id: "small" };
          try { await callModel({ model, prompt }); } catch {}
          return { ...model, state: { turn: ${JSON.stringify(turn)}, before: state } };
        } }],
      });
    };
  `;
  async function withHangingRouter(
    body: (context: {
      origin: string;
      path: string;
      setup: Setup;
      hang: (on: boolean) => void;
      asked: () => number;
    }) => Promise<void>,
  ) {
    let hanging = true;
    let asked = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        asked += 1;
        return new Response(hanging ? new ReadableStream({ start() {} }) : chatFixture, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const path = join(repoRoot, "router.ts");
    await writeFile(path, routerExtension(server.url.origin, "old"));
    try {
      await body({
        origin: server.url.origin,
        path,
        setup: {
          extensions: [path],
          prepare: undefined,
          env: offlineEnv(),
          provider: "router",
          model: "auto",
        },
        hang: (on) => {
          hanging = on;
        },
        asked: () => asked,
      });
    } finally {
      await server.stop(true);
    }
  }
  const act = (tui: FakeTui) => tui.handlers().onAction as unknown as SessionController["act"];

  it("ends a hanging routing on a new Session, and keeps its records in the old one", async () => {
    await withHangingRouter(async ({ setup, asked }) => {
      const next = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1aff";
      const run = start({ ...setup, sessionIds: [SESSION_ID, next] });
      await waitFor(() => run.tui.mounted(), "the TUI");
      const task = submit(run.tui, "Say ok.");
      await waitFor(() => asked() === 1, "the routing call");
      expect(await run.tui.act("session.new", { discard: 0 })).toMatchObject({
        ok: true,
        sessionId: next,
      });
      expect((await task).ok).toBe(false);
      const lines = await savedLines(sessionsFolder(agentHome, repoRoot), SESSION_ID);
      expect(lines.slice(-3)).toMatchObject([
        { record: "routing_call_started" },
        { record: "routing_call_completed", outcome: "cancelled", accountingComplete: false },
        { record: "coding_task_not_started" },
      ]);
      expect(lines.some(({ customType }) => customType === "virtual_model_state.v1")).toBe(false);
      expect(run.tui.latest().session).toMatchObject({
        id: next,
        model: { provider: "router", id: "auto" },
      });
      expect(outcomes(run.tui.latest())).toEqual([]);
      await finish(run);
    });
  }, 30_000);

  it("reloads after a cancel: a same-id registration replaces the old one, a missing one blocks", async () => {
    await withHangingRouter(async ({ setup, asked, hang, origin, path }) => {
      const run = start(setup);
      await waitFor(() => run.tui.mounted(), "the TUI");
      const states = async () =>
        (await savedLines(sessionsFolder(agentHome, repoRoot), SESSION_ID))
          .filter(({ customType }) => customType === "virtual_model_state.v1")
          .map(({ data }) => (data as { state: unknown }).state);
      const reload = () => act(run.tui)("extensions.reload", {});

      const cancelled = submit(run.tui, "Say ok.");
      await waitFor(() => asked() === 1, "the routing call");
      await writeFile(path, routerExtension(origin, "new"));
      expect(await reload()).toMatchObject({ ok: false, reason: { code: "routing_active" } });
      expect(await run.tui.act("run.cancel", {})).toEqual({ ok: true });
      expect((await cancelled).ok).toBe(false);
      expect(await states()).toEqual([]);

      expect(await reload()).toMatchObject({ ok: true });
      hang(false);
      expect(await submit(run.tui, "Say ok.")).toMatchObject({ ok: true });
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      const first = { turn: "new", before: null };
      expect(await states()).toEqual([first]);

      await writeFile(path, "export default () => {}");
      expect(await reload()).toMatchObject({ ok: true });
      expect(run.tui.latest().session).toMatchObject({
        virtual: true,
        model: { provider: "router", id: "auto" },
      });
      const requests = asked();
      expect((await submit(run.tui, "Say ok.")).ok).toBe(false);
      expect(asked()).toBe(requests);
      expect(await states()).toEqual([first]);

      await writeFile(path, routerExtension(origin, "restored"));
      expect(await reload()).toMatchObject({ ok: true });
      expect(await submit(run.tui, "Say ok.")).toMatchObject({ ok: true });
      await awaitOutcomes(run.tui, 2);
      await awaitIdle(run.tui);
      expect(await states()).toEqual([first, { turn: "restored", before: first }]);
      await finish(run);
    });
  }, 30_000);

  it("routes a Coding Task, and Resume restores the selection, the state and the spending", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(chatFixture, { headers: { "content-type": "text/event-stream" } }),
    });
    const extensionPath = join(repoRoot, "router.ts");
    await writeFile(
      extensionPath,
      `
        export default (api) => {
          api.registerProvider({
            id: "company",
            variant: "chat_completions",
            baseUrl: ${JSON.stringify(server.url.origin)},
            models: [{ id: "small", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
          });
          api.registerVirtualModels({
            provider: "router",
            models: [{ id: "auto", route: async ({ callModel, prompt, state }) => {
              const model = { provider: "company", id: "small" };
              if (state === null) await callModel({ model, prompt });
              const turns = (state?.turns ?? 0) + 1;
              api.appendEntry("seen.v1", { turns });
              return { ...model, state: { turns } };
            } }],
          });
        };
      `,
    );
    const setup: Setup = {
      extensions: [extensionPath],
      prepare: undefined,
      env: offlineEnv(),
    };
    const lines = () => savedLines(sessionsFolder(agentHome, repoRoot), SESSION_ID);
    const states = async () =>
      (await lines())
        .filter(({ customType }) => customType === "virtual_model_state.v1")
        .map(({ data }) => data);
    try {
      const run = start({ ...setup, provider: "router", model: "auto", thinking: "high" });
      await waitFor(() => run.tui.mounted(), "the TUI");
      expect(run.tui.latest().session).toMatchObject({
        model: { provider: "router", id: "auto" },
        thinkingLevel: "high",
        thinkingLevels: ["off", "low", "medium", "high", "max"],
      });
      const listed = await run.tui.act("model.list", {});
      expect(listed.ok && listed.models.find((model) => model.kind === "virtual")).toEqual({
        kind: "virtual",
        provider: "router",
        id: "auto",
        name: "auto",
        current: true,
        isDefault: false,
        scoped: null,
        blocked: false,
        available: true,
        refusal: null,
        contextWindow: null,
        maxOutputTokens: null,
        thinkingLevels: null,
        cost: null,
      });
      await submit(run.tui, "Say ok.");
      await awaitOutcomes(run.tui, 1);
      await awaitIdle(run.tui);
      expect(outcomes(run.tui.latest())).toEqual(["succeeded"]);
      const usage = run.tui.latest().session.usage;
      expect(run.tui.latest().session.lastRun?.model).toMatchObject({
        provider: "company",
        id: "small",
      });
      expect(usage?.costUsd).toBeCloseTo(0.000024, 9);
      // One routing call and one Model Turn.
      expect(usage).toMatchObject({ inputTokens: 20, outputTokens: 4 });
      expect(await states()).toEqual([{ provider: "router", id: "auto", state: { turns: 1 } }]);
      await quit(run);

      const resumed = start({ ...setup, withoutModel: true, continueLatest: true });
      await waitFor(() => resumed.tui.mounted(), "the resumed TUI");
      expect(resumed.tui.latest().session).toMatchObject({
        model: { provider: "router", id: "auto" },
        usage,
      });
      await submit(resumed.tui, "Again.");
      await awaitOutcomes(resumed.tui, 2);
      await awaitIdle(resumed.tui);
      expect(await states()).toEqual([
        { provider: "router", id: "auto", state: { turns: 1 } },
        { provider: "router", id: "auto", state: { turns: 2 } },
      ]);
      // The restored state needed no second routing call.
      expect(
        (await lines()).filter(({ record }) => record === "routing_call_completed"),
      ).toHaveLength(1);
      expect(
        (await lines()).filter(({ record }) => record === "session_model_selected"),
      ).toHaveLength(1);
      await quit(resumed);
    } finally {
      await server.stop(true);
    }
  });
});
