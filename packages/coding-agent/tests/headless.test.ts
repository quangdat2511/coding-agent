import { describe, expect, it, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { createCustomProvider } from "@coding-agent/ai";
import { InMemoryTelemetryContext } from "@coding-agent/ai/telemetry";
import { assertRecordedSpansMatchSchemas } from "@coding-agent/ai/telemetry/testing";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { openRun } from "../src/agent-run-factory.ts";
import { BUILD_INFO } from "../src/build-info.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { AUTOMATIC_COMPACTION_STOPPED_NOTICE } from "../src/compaction/compactor.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";
import { SUMMARY_SYSTEM_PROMPT } from "../src/compaction/summary-request.ts";
import type { ProviderId } from "../src/flags.ts";
import {
  type HeadlessOptions,
  type HeadlessResult,
  runHeadless,
  runHeadlessWithDirectory,
} from "../src/headless.ts";
import {
  createProviderDirectoryStartup,
  type ProviderDirectoryStartup,
} from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import { CODING_AGENT_TELEMETRY_SCHEMAS } from "../src/telemetry-schema.ts";
import { loggedEvents, verificationsOf } from "./support/event-log.ts";
import {
  NAMED_TASK_FILE,
  NAMED_TASK_REPO,
  READ_ONLY_RUN,
  READ_ONLY_RUN_USAGE_LINE,
  ZERO_USAGE_PRICED_LINE,
  ZERO_USAGE_UNPRICED_LINE,
} from "./support/named-task.ts";
import { noFullDevice } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import {
  hang,
  hangQuiescingAfter,
  inOrder,
  type Respond,
  replay,
  replayInOrder,
  replayRejection,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";

const secret = "sk-test-credential-value";

const readOnlyRun = READ_ONLY_RUN.fixtures;

const children = createConfiguredChildLauncher();
if (!children.ok) throw new Error(children.message);
const { launcher } = children;

const deep = { recursive: true } as const;

interface Run {
  readonly result: HeadlessResult;
  readonly stdout: string;
  readonly stderr: string;
  readonly sent: readonly SentRequest[];
  readonly repoRoot: string;
  readonly outputDir: string;
}

interface Scenario {
  readonly telemetry?: HeadlessOptions["telemetry"];
  // The provider and model the run is asked for; Google's recorded named task by default.
  readonly target?: { readonly provider: string; readonly model: string };
  readonly env?: Record<string, string>;
  readonly prepare?: (repoRoot: string, outputDir: string, directory: string) => Promise<unknown>;
  readonly stdout?: (text: string) => void;
  readonly signal?: AbortSignal;
  readonly onRequest?: (outputDir: string, sent: readonly SentRequest[]) => void | Promise<void>;
  readonly launcher?: ChildProcessLauncher;
  readonly thinking?: HeadlessOptions["args"]["thinking"];
  readonly profile?: "default" | "terminalbench";
  readonly extensions?: readonly string[];
  readonly noExtensions?: boolean;
  readonly openRun?: typeof openRun;
  readonly startup?: ProviderDirectoryStartup;
}

async function runNamedTask(
  respond: Respond,
  inspect: (run: Run) => void | Promise<void>,
  scenario: Scenario = {},
): Promise<void> {
  const { target = READ_ONLY_RUN, env = {}, prepare, stdout, signal, onRequest } = scenario;
  await withTemporaryDirectory(async (directory) => {
    const repoRoot = join(await realpath(directory), "repo");
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const outputDir = join(directory, "out");
    await prepare?.(repoRoot, outputDir, directory);
    const output = { stdout: "", stderr: "" };
    const requests: SentRequest[] = [];
    const observed: Respond = async (request) => {
      requests.push(request);
      await onRequest?.(outputDir, requests);
      return respond(request);
    };
    await withProvider(observed, async (sent) => {
      const run =
        scenario.startup === undefined
          ? runHeadless
          : (options: HeadlessOptions) => runHeadlessWithDirectory(options, scenario.startup);
      const result = await run({
        telemetry: scenario.telemetry,
        args: {
          taskFile: NAMED_TASK_FILE,
          provider: target.provider,
          model: target.model,
          ...(scenario.thinking === undefined ? {} : { thinking: scenario.thinking }),
          approvalPolicy: "auto-approve",
          outputDir,
          profile: scenario.profile ?? "default",
          repoRoot,
          ...(scenario.extensions !== undefined ? { extensions: scenario.extensions } : {}),
          ...(scenario.noExtensions !== undefined ? { noExtensions: scenario.noExtensions } : {}),
        },
        cwd: directory,
        // The Settings File comes from a temporary CODING_AGENT_HOME, never the developer's.
        env: { GOOGLE_API_KEY: secret, CODING_AGENT_HOME: "agent-home", ...env },
        signal: signal ?? new AbortController().signal,
        stdout:
          stdout ??
          ((text) => {
            output.stdout += text;
          }),
        stderr: (text) => {
          output.stderr += text;
        },
        launcher: scenario.launcher ?? launcher,
        ...(scenario.openRun === undefined ? {} : { openRun: scenario.openRun }),
      });
      await inspect({ result, ...output, sent, repoRoot, outputDir });
    });
  });
}

it("uses the startup credential and leaves Thinking Level to Google by default", async () => {
  const env = { GOOGLE_API_KEY: "captured-synthetic-key" };
  const credentials = captureCredentialSnapshot(env);
  const startup = createProviderDirectoryStartup(credentials);
  const directory = startup.owner;
  const revisions: number[] = [];
  directory.reader.subscribe(({ revision }) => revisions.push(revision));
  env.GOOGLE_API_KEY = "different-synthetic-key";

  await runNamedTask(
    replayInOrder(readOnlyRun),
    ({ result, sent }) => {
      expect(result.exitCode).toBe(0);
      expect(sent).toHaveLength(readOnlyRun.length);
      for (const { body, headers } of sent) {
        expect(headers.get("x-goog-api-key")).toBe("captured-synthetic-key");
        expect(body.generationConfig).not.toHaveProperty("thinkingConfig");
      }
      expect(revisions).toEqual([directory.reader.snapshot().revision]);
      expect(JSON.stringify(directory.reader.snapshot())).not.toContain("captured-synthetic-key");
    },
    { env, startup },
  );
});

it.each([
  {
    name: "Anthropic messages (max)",
    provider: "anthropic" as const,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    model: "claude-opus-4-6",
    thinkingLevels: { off: "disabled", high: "high", max: "high" },
    thinking: "max" as const,
    expectedBody: { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
    absentKeys: [] as readonly string[],
  },
  {
    name: "Anthropic messages (off)",
    provider: "anthropic" as const,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    model: "claude-opus-4-6",
    thinkingLevels: { off: "disabled", high: "high", max: "high" },
    thinking: "off" as const,
    expectedBody: { thinking: { type: "disabled" } },
    absentKeys: ["output_config"] as readonly string[],
  },
  {
    name: "Anthropic messages (default omission)",
    provider: "anthropic" as const,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    model: "claude-opus-4-6",
    thinkingLevels: { off: "disabled", high: "high", max: "high" },
    thinking: "default" as const,
    expectedBody: {},
    absentKeys: ["thinking", "output_config"] as readonly string[],
  },
  {
    name: "OpenAI chat_completions (max)",
    provider: "openai" as const,
    apiKeyEnv: "OPENAI_API_KEY",
    model: "gpt-4.1",
    thinkingLevels: { off: "none", high: "high", max: "high" },
    thinking: "max" as const,
    expectedBody: { reasoning_effort: "high" },
    absentKeys: [] as readonly string[],
  },
  {
    name: "OpenAI chat_completions (default omission)",
    provider: "openai" as const,
    apiKeyEnv: "OPENAI_API_KEY",
    model: "gpt-4.1",
    thinkingLevels: { off: "none", high: "high", max: "high" },
    thinking: "default" as const,
    expectedBody: {},
    absentKeys: ["reasoning_effort"] as readonly string[],
  },
  {
    name: "OpenRouter reasoning.effort (max)",
    provider: "openrouter" as const,
    apiKeyEnv: "OPENROUTER_API_KEY",
    model: "aion-labs/aion-2.0",
    thinkingLevels: { off: "none", high: "high", max: "high" },
    thinking: "max" as const,
    expectedBody: { reasoning: { effort: "high" } },
    absentKeys: [] as readonly string[],
  },
  {
    name: "OpenRouter reasoning.effort (default omission)",
    provider: "openrouter" as const,
    apiKeyEnv: "OPENROUTER_API_KEY",
    model: "aion-labs/aion-2.0",
    thinkingLevels: { off: "none", high: "high", max: "high" },
    thinking: "default" as const,
    expectedBody: {},
    absentKeys: ["reasoning"] as readonly string[],
  },
  {
    name: "xAI reasoning_effort (max)",
    provider: "xai" as const,
    apiKeyEnv: "XAI_API_KEY",
    model: "grok-4.3",
    thinkingLevels: { off: "none", high: "high", max: "high" },
    thinking: "max" as const,
    expectedBody: { reasoning_effort: "high" },
    absentKeys: [] as readonly string[],
  },
  {
    name: "Google generateContent (max)",
    provider: "google" as const,
    apiKeyEnv: "GOOGLE_API_KEY",
    model: "gemini-3.5-flash-lite",
    thinkingLevels: undefined,
    thinking: "max" as const,
    expectedBody: { generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } },
    absentKeys: [] as readonly string[],
  },
  {
    name: "Google generateContent (default omission)",
    provider: "google" as const,
    apiKeyEnv: "GOOGLE_API_KEY",
    model: "gemini-3.5-flash-lite",
    thinkingLevels: undefined,
    thinking: "default" as const,
    expectedBody: {},
    absentKeys: [] as readonly string[],
  },
])("binds a headless Thinking Level through $name", async (sample) => {
  const { provider, model, apiKeyEnv, thinkingLevels, thinking } = sample;
  const env = { [apiKeyEnv]: secret };
  // A fake HTTP rejection gives every adapter a terminal response after sending its request.
  await runNamedTask(
    () =>
      Response.json(
        { error: { message: "fixture refused", type: "invalid_request_error" } },
        { status: 400 },
      ),
    async ({ result, sent, outputDir }) => {
      expect(result.exitCode).toBe(1);
      expect(sent).toHaveLength(1);
      const body = sent[0]?.body;
      expect(body).toMatchObject(sample.expectedBody);
      for (const key of sample.absentKeys) {
        expect(body).not.toHaveProperty(key);
      }
      if (provider === "google" && thinking === "default") {
        expect(body?.generationConfig).not.toHaveProperty("thinkingConfig");
      }
      const expectedLevel = thinking === "default" ? null : thinking;
      expect(await Bun.file(join(outputDir, "run.json")).json()).toMatchObject({
        thinkingLevel: expectedLevel,
      });
      const events = await loggedEvents(outputDir);
      const started = events.find(({ type }) => type === "model_turn_started")?.data;
      if (expectedLevel === null) expect(started).not.toHaveProperty("thinkingLevel");
      else expect(started?.thinkingLevel).toBe(expectedLevel);
      expect(
        events.find(({ type }) => type === "model_turn_completed")?.data.subscriptionBacked,
      ).toBe(false);
    },
    {
      target: { provider, model },
      env,
      thinking,
      ...(thinkingLevels === undefined
        ? {}
        : {
            prepare: async (_repoRoot, _outputDir, directory) => {
              const home = join(directory, "agent-home");
              await mkdir(home, { recursive: true });
              await writeFile(
                join(home, "models.json"),
                JSON.stringify({
                  providers: {
                    [provider]: { modelOverrides: { [model]: { thinkingLevels } } },
                  },
                }),
              );
            },
          }),
    },
  );
});

it("refuses explicit Thinking Levels on OpenCode Go before a run and ignores interactive settings in headless run", async () => {
  const env = { OPENCODE_API_KEY: secret, GOOGLE_API_KEY: secret };
  const writeSettings = async (_repoRoot: string, _outputDir: string, directory: string) => {
    const home = join(directory, "agent-home");
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({
        defaultThinkingLevel: "high",
        scopedModels: [{ model: `google/${READ_ONLY_RUN.model}`, thinkingLevel: "low" }],
      }),
    );
  };

  await runNamedTask(
    () => {
      throw new Error("expected refusal before opening an Agent Run");
    },
    ({ result, stderr, sent }) => {
      expect(result.exitCode).toBe(2);
      expect(sent).toHaveLength(0);
      expect(stderr).toContain(
        'Model "opencode/deepseek-v4.1-flash" does not support Thinking Level "high". Supported choices: default.',
      );
    },
    {
      target: { provider: "opencode", model: "deepseek-v4.1-flash" },
      env,
      thinking: "high",
      prepare: writeSettings,
    },
  );

  await runNamedTask(
    replayInOrder(readOnlyRun),
    async ({ result, sent, outputDir }) => {
      expect(result.exitCode).toBe(0);
      for (const { body } of sent) {
        expect(body.generationConfig).not.toHaveProperty("thinkingConfig");
      }
      expect(await Bun.file(join(outputDir, "run.json")).json()).toMatchObject({
        thinkingLevel: null,
      });
      const events = await loggedEvents(outputDir);
      for (const started of events.filter(({ type }) => type === "model_turn_started")) {
        expect(started.data).not.toHaveProperty("thinkingLevel");
      }
    },
    { env, prepare: writeSettings },
  );
});

it("refuses levels declared with values their adapter cannot send before opening a run", async () => {
  const cases: readonly {
    provider: ProviderId;
    model: string;
    env: Record<string, string>;
    thinking: "off" | "high";
    thinkingLevels: Record<string, string>;
    supported: string;
  }[] = [
    {
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      env: { OPENCODE_API_KEY: secret },
      thinking: "high",
      thinkingLevels: { high: "high", max: "max" },
      supported: "default",
    },
    {
      provider: "anthropic",
      model: "claude-opus-4-5",
      env: { ANTHROPIC_API_KEY: secret },
      thinking: "off",
      thinkingLevels: { off: "none", high: "high", max: "max" },
      supported: "default, high, max",
    },
  ];

  for (const sample of cases) {
    await runNamedTask(
      () => {
        throw new Error("expected refusal before opening an Agent Run");
      },
      ({ result, stderr, sent }) => {
        if (result.exitCode !== 2) throw new Error(`${sample.provider}: ${stderr}`);
        expect(result.exitCode).toBe(2);
        expect(sent).toHaveLength(0);
        expect(stderr).toContain(
          `Model "${sample.provider}/${sample.model}" does not support Thinking Level "${sample.thinking}". Supported choices: ${sample.supported}.`,
        );
      },
      {
        target: { provider: sample.provider, model: sample.model },
        env: sample.env,
        thinking: sample.thinking,
        prepare: async (_repoRoot, _outputDir, directory) => {
          const home = join(directory, "agent-home");
          await mkdir(home, { recursive: true });
          await writeFile(
            join(home, "models.json"),
            JSON.stringify({
              providers: {
                [sample.provider]: {
                  modelOverrides: { [sample.model]: { thinkingLevels: sample.thinkingLevels } },
                },
              },
            }),
          );
        },
      },
    );
  }

  await runNamedTask(
    () => {
      throw new Error("expected refusal before opening an Agent Run");
    },
    ({ result, stderr, sent }) => {
      if (result.exitCode !== 2) throw new Error(stderr);
      expect(result.exitCode).toBe(2);
      expect(sent).toHaveLength(0);
      expect(stderr).toContain(
        'Model "acme/acme-1" does not support Thinking Level "off". Supported choices: default, high, max.',
      );
    },
    {
      target: { provider: "acme", model: "acme-1" },
      env: { ACME_API_KEY: secret },
      thinking: "off",
      prepare: async (_repoRoot, _outputDir, directory) => {
        const home = join(directory, "agent-home");
        await mkdir(home, { recursive: true });
        await writeFile(
          join(home, "models.json"),
          JSON.stringify({
            providers: {
              acme: {
                variant: "messages",
                baseUrl: "https://custom.example/v1",
                apiKeyEnv: "ACME_API_KEY",
                models: [
                  {
                    id: "acme-1",
                    thinkingLevels: { off: "none", high: "high", max: "high" },
                  },
                ],
              },
            },
          }),
        );
      },
    },
  );
});

it("records the subscription classification from the bound login", async () => {
  const token = "synthetic-subscription-access";
  const startup = createProviderDirectoryStartup(captureCredentialSnapshot({}), {
    loginPort: {
      resolve: (id) =>
        id === "google"
          ? {
              source: { name: "Synthetic login", resolve: async () => token },
              status: { state: "ready", source: "login" },
              subscriptionBacked: true,
            }
          : undefined,
    },
  });
  await runNamedTask(
    replayInOrder(readOnlyRun),
    async ({ result, outputDir, sent }) => {
      expect(result.exitCode).toBe(0);
      expect(sent[0]?.headers.get("x-goog-api-key")).toBe(token);
      const completed = (await loggedEvents(outputDir)).filter(
        ({ type }) => type === "model_turn_completed",
      );
      expect(completed.map(({ data }) => data.subscriptionBacked)).toEqual([true, true, true]);
    },
    { startup },
  );
});

async function writtenText(outputDir: string): Promise<string> {
  const names = ["run.json", "events.jsonl", "result.json"];
  const texts = await Promise.all(names.map((name) => Bun.file(join(outputDir, name)).text()));
  return texts.join("");
}

function toolResponses(request: SentRequest | undefined): unknown[] {
  const body = request?.body as
    | { contents: { parts: { functionResponse?: { response: unknown } }[] }[] }
    | undefined;
  return (body?.contents ?? []).flatMap(({ parts }) =>
    parts.flatMap(({ functionResponse }) => (functionResponse ? [functionResponse.response] : [])),
  );
}

const googleTurn =
  (part: object, usage?: { readonly input: number; readonly output: number }): Respond =>
  () =>
    new Response(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [part], role: "model" }, finishReason: "STOP" }],
        ...(usage === undefined
          ? {}
          : {
              usageMetadata: {
                promptTokenCount: usage.input,
                candidatesTokenCount: usage.output,
              },
            }),
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );

// Writes the Settings File of the run's CODING_AGENT_HOME with `write`, and keeps its path.
const withSettings = (write: (path: string) => Promise<unknown>) => {
  const settings = { path: "" };
  const prepare = async (_repoRoot: string, _outputDir: string, directory: string) => {
    await mkdir(join(directory, "agent-home"), deep);
    settings.path = join(directory, "agent-home", "settings.json");
    await write(settings.path);
  };
  return { settings, prepare };
};

describe("a headless run and the Managed Binaries", () => {
  // An rg and an fd on PATH are probed as soon as anything acquires them, so a prefetch shows.
  it("acquires neither rg nor fd when no Tool Call needs them", async () => {
    await withTemporaryDirectory(async (bin) => {
      for (const name of ["rg", "fd", "rg.exe", "fd.exe"]) {
        await Bun.write(join(bin, name), "");
        await chmod(join(bin, name), 0o755);
      }
      const launched: string[] = [];
      const recording: ChildProcessLauncher = {
        terminateAll() {},
        launch: (command, options) => {
          launched.push(basename(command[0] ?? ""));
          return launcher.launch(command, options);
        },
      };

      await runNamedTask(
        replayInOrder(readOnlyRun),
        ({ result }) => {
          expect(result.exitCode).toBe(0);
          expect(launched.filter((name) => /^(rg|fd)(\.exe)?$/.test(name))).toEqual([]);
        },
        {
          launcher: recording,
          env: {
            PATH: [bin, process.env.PATH ?? ""].join(delimiter),
            CODING_AGENT_OFFLINE: "1",
            CODING_AGENT_CACHE_DIR: join(bin, "cache"),
          },
        },
      );
    });
  });
});

// ADR 0005 §7: a MODEL_FAILURE whose details record an HTTP 401, 403, 429 or 5xx from the provider
// makes the trial rerun-eligible, so the status must reach the run files (CDA-83).
describe("a headless run that OpenCode Go refuses with an HTTP status", () => {
  const target = { provider: "opencode", model: "deepseek-v4.1-flash" } as const;

  // The SDK retries 429 and 5xx up to the transport retry bound (2), and never retries a 401.
  it.each([
    { status: 429, attempts: 3 },
    { status: 503, attempts: 3 },
    { status: 401, attempts: 1 },
  ])(
    "records $status in MODEL_FAILURE details in result.json and events.jsonl",
    async ({ status, attempts }) => {
      await runNamedTask(
        replayRejection(`opencode/http-${status}.synthetic.json`, status),
        async ({ result, sent, outputDir }) => {
          expect(result.exitCode).toBe(1);
          expect(sent).toHaveLength(attempts);

          const failure = {
            code: "MODEL_FAILURE",
            details: { phase: "request", reason: "error", httpStatus: status },
          };
          const written = await Bun.file(join(outputDir, "result.json")).json();
          expect(written).toMatchObject({ exitCode: 1, result: { outcome: "failed", failure } });
          expect((await loggedEvents(outputDir)).at(-1)).toMatchObject({
            type: "run_settled",
            data: { result: { outcome: "failed", failure } },
          });
        },
        { target, env: { OPENCODE_API_KEY: secret } },
      );
    },
  );
});

describe("a headless run that OpenCode Go refuses for a model it does not serve", () => {
  // The body is recorded from Go (2026-11-17). Go answered HTTP 400, which ADR 0005 §7 does not
  // list, so the trial is not rerun-eligible and counts as an agent outcome.
  it("records the recorded 400 in result.json, outside the rerun statuses", async () => {
    await runNamedTask(
      replayRejection("opencode/http-400-unknown-model.json", 400),
      async ({ result, sent, outputDir }) => {
        expect(result.exitCode).toBe(1);
        expect(sent).toHaveLength(1);

        const written = await Bun.file(join(outputDir, "result.json")).json();
        expect(written.result.failure).toMatchObject({
          code: "MODEL_FAILURE",
          details: { phase: "request", reason: "error", httpStatus: 400 },
        });
        expect(written.result.failure.message).toContain("isn't included in OpenCode Go");
      },
      {
        target: { provider: "opencode", model: "deepseek-v4.1-flash" },
        env: { OPENCODE_API_KEY: secret },
      },
    );
  });
});

describe("a headless run of the named task on OpenCode Go", () => {
  const target = { provider: "opencode", model: "deepseek-v4.1-flash" } as const;
  const turns = [1, 2].map((turn) => `opencode/named-task-read-only/turn-${turn}.txt`);

  it("settles succeeded, sends to the Go gateway, and keeps one session header for both turns", async () => {
    await runNamedTask(
      replayInOrder(turns),
      async ({ result, sent, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result?.outcome).toBe("succeeded");

        const completed = (await loggedEvents(outputDir)).filter(
          ({ type }) => type === "model_turn_completed",
        );
        expect(completed.map(({ data }) => data.subscriptionBacked)).toEqual([true, true]);
        expect(sent).toHaveLength(2);
        for (const request of sent) {
          expect(request.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
          expect(request.headers.get("user-agent")).toBe(`coding-agent/${BUILD_INFO.version}`);
          expect(request.headers.get("authorization")).toBe(`Bearer ${secret}`);
          expect(request.body).not.toHaveProperty("thinking");
          expect(request.body).not.toHaveProperty("reasoning_effort");
        }
        const session = sent[0]?.headers.get("x-opencode-session");
        expect(session).toBeTruthy();
        expect(sent[1]?.headers.get("x-opencode-session")).toBe(session);
      },
      { target, env: { OPENCODE_API_KEY: secret } },
    );
  });

  it("sends the first turn's reasoning back with its Tool Result and logs the Reasoning Block", async () => {
    const reasoning = "The task names one file. ";
    // The recorded first turn has no reasoning, so one chunk of it goes before the recording.
    const reasonedTurn: Respond = async (request) => {
      const recorded = await (await replay(turns[0] as string)(request)).text();
      const chunk = {
        choices: [{ index: 0, finish_reason: null, delta: { reasoning_content: reasoning } }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n${recorded}`, {
        headers: { "content-type": "text/event-stream" },
      });
    };

    await runNamedTask(
      inOrder([reasonedTurn, replay(turns[1] as string)]),
      async ({ result, sent, stdout, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(JSON.stringify(sent[0]?.body)).not.toContain("reasoning_content");

        const messages = sent[1]?.body.messages as { role: string }[];
        expect(messages.at(-2)).toMatchObject({
          role: "assistant",
          content: "I'll read the file first.",
          reasoning_content: reasoning,
          tool_calls: [{ id: "call_named_read_1", function: { name: "read" } }],
        });
        expect(messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_named_read_1" });

        expect(stdout).not.toContain(reasoning);
        const [first] = (await loggedEvents(outputDir)).filter(
          ({ type }) => type === "assistant_message_completed",
        );
        expect(first?.data).toMatchObject({
          message: {
            content: [
              { type: "reasoning", text: reasoning, api: "chat_completions" },
              { type: "text", text: "I'll read the file first." },
              { type: "tool_call", toolCallId: "call_named_read_1" },
            ],
          },
        });
      },
      { target, env: { OPENCODE_API_KEY: secret } },
    );
  });

  it("records provider opencode, the model id and pricing in run.json and the Go provider total in result.json", async () => {
    await runNamedTask(
      replayInOrder(turns),
      async ({ outputDir, stderr }) => {
        const written = await Bun.file(join(outputDir, "run.json")).json();
        expect(written).toMatchObject({
          provider: "opencode",
          model: "deepseek-v4.1-flash",
          sampling: { maxOutputTokens: null, temperature: null },
        });
        expect(written.pricing).toEqual({
          input: 0.3,
          output: 1.2,
          cacheRead: 0.006,
          cacheWrite: 0,
        });

        const resultJson = await Bun.file(join(outputDir, "result.json")).json();
        expect(resultJson.costUsd).toBe(0);
        expect(stderr).toContain("$0.00");
      },
      { target, env: { OPENCODE_API_KEY: secret } },
    );
  });

  it("uses the evaluation Model's catalog Context Window before the configured fallback", async () => {
    const { prepare } = withSettings((path) =>
      Bun.write(path, JSON.stringify({ compaction: { contextWindow: 200_000 } })),
    );

    await runNamedTask(
      replayInOrder(turns),
      async ({ outputDir, result }) => {
        expect(result.exitCode).toBe(0);
        const written = await Bun.file(join(outputDir, "run.json")).json();
        expect(written.compaction).toMatchObject({
          contextWindow: 1_000_000,
          outputReserve: 16_384,
        });
      },
      { target, prepare, env: { OPENCODE_API_KEY: secret } },
    );
  });

  it("sums provider and Model Cost per turn when only the first turn has a provider total", async () => {
    const secondWithoutCost: Respond = async (request) => {
      const response = await replay(turns[1] ?? "")(request);
      const body = (await response.text()).replace(/"cost":0,/g, "");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    await runNamedTask(
      inOrder([replay(turns[0] ?? ""), secondWithoutCost]),
      async ({ outputDir }) => {
        const result = await Bun.file(join(outputDir, "result.json")).json();
        // Second turn: 240 uncached input, 320 cache reads and 20 output tokens.
        expect(result.costUsd).toBeCloseTo(0.00009792, 12);
      },
      { target, env: { OPENCODE_API_KEY: secret } },
    );
  });
});

describe("headless Pro provider totals without Model Cost", () => {
  for (const providerTotal of [0, 0.025]) {
    it(`records provider total ${providerTotal} on Pro`, async () => {
      const respond: Respond = async (request) => {
        const response = await replay("opencode/named-task-read-only/turn-2.txt")(request);
        const body = (await response.text())
          .replace('"cost":0', `"cost":${providerTotal}`)
          .replaceAll("deepseek-v4.1-flash", "deepseek-v4-pro");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      };
      await runNamedTask(
        respond,
        async ({ outputDir, stderr, result }) => {
          expect(result.exitCode).toBe(0);
          const written = await Bun.file(join(outputDir, "result.json")).json();
          expect(written.costUsd).toBe(providerTotal);
          expect(stderr).toContain(providerTotal === 0 ? "$0.00" : "$0.025");
          const run = await Bun.file(join(outputDir, "run.json")).json();
          expect("pricing" in run).toBe(false);
        },
        {
          target: { provider: "opencode", model: "deepseek-v4-pro" },
          env: { OPENCODE_API_KEY: secret },
        },
      );
    });
  }

  it("keeps cost unknown when a later Pro turn uses tokens without cost", async () => {
    await runNamedTask(
      replayInOrder([
        "opencode/named-task-read-only/turn-1.txt",
        "opencode/named-task-read-only/turn-2-unpriced.synthetic.txt",
      ]),
      async ({ outputDir, stderr, result }) => {
        expect(result.exitCode).toBe(0);
        const written = await Bun.file(join(outputDir, "result.json")).json();
        expect("costUsd" in written).toBe(false);
        expect(stderr).not.toContain("$");
      },
      {
        target: { provider: "opencode", model: "deepseek-v4-pro" },
        env: { OPENCODE_API_KEY: secret },
      },
    );
  });
});

interface AnthropicUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}

// One Anthropic text turn that answers "Done." and reports the given usage.
const anthropicTurn =
  ({ output_tokens, ...start }: AnthropicUsage): Respond =>
  () =>
    new Response(
      [
        {
          type: "message_start",
          message: {
            id: "msg_0",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-haiku-4-5",
            stop_reason: null,
            stop_sequence: null,
            usage: { ...start, output_tokens: 1 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens },
        },
        { type: "message_stop" },
      ]
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );

describe("a headless run of the named task on Anthropic", () => {
  const target = { provider: "anthropic", model: "claude-haiku-4-5" } as const;

  // 25 input and 9 output tokens cost $0.00007, which is under the smallest shown amount.
  const textTurnUsage = "coding-agent: usage: ↑25 ↓9 <$0.0001\n";

  it("prints the usage line with the cost after the outcome", async () => {
    await runNamedTask(
      replay("anthropic/text-turn.txt"),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toBe(`coding-agent: succeeded; workspace changed: no\n${textTurnUsage}`);
      },
      { target, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it("shows cache reads as R and cache writes as W when the Usage Totals report them", async () => {
    await runNamedTask(
      anthropicTurn({
        input_tokens: 12_300,
        output_tokens: 4_100,
        cache_read_input_tokens: 8_000,
        cache_creation_input_tokens: 1_200,
      }),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        // $0.0123 input + $0.0205 output + $0.0008 cache read + $0.0015 cache write = $0.0351
        // 12,300 is at or above 9,950, so it rounds to whole thousands.
        expect(stderr).toEndWith("coding-agent: usage: ↑12k ↓4.1k R8.0k W1.2k $0.035\n");
      },
      { target, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it("leaves out R and W when the Usage Totals report no cache reads or writes", async () => {
    await runNamedTask(
      anthropicTurn({
        input_tokens: 25,
        output_tokens: 9,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }),
      ({ stderr }) => {
        expect(stderr).toEndWith(textTurnUsage);
      },
      { target, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it("redacts the usage line like every other diagnostic", async () => {
    // A credential that happens to occur in the line shows that it goes through the redactor.
    await runNamedTask(
      replay("anthropic/text-turn.txt"),
      ({ stderr }) => {
        expect(stderr).toEndWith("coding-agent: [redacted]: ↑25 ↓9 <$0.0001\n");
      },
      { target, env: { ANTHROPIC_API_KEY: "usage" } },
    );
  });

  it("records pricing in run.json and costUsd in result.json", async () => {
    await runNamedTask(
      replay("anthropic/text-turn.txt"),
      async ({ result, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result?.outcome).toBe("succeeded");

        const runJson = await Bun.file(join(outputDir, "run.json")).json();
        expect(runJson.pricing).toEqual({
          input: 1,
          output: 5,
          cacheRead: 0.1,
          cacheWrite: 1.25,
        });

        const resultJson = await Bun.file(join(outputDir, "result.json")).json();
        // 25 input tokens * $1.00/Mtok + 9 output tokens * $5.00/Mtok = $0.00007
        expect(resultJson.costUsd).toBe(0.00007);
      },
      { target, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it.skipIf(noFullDevice)(
    "still records costUsd in result.json when events.jsonl fails during the run",
    async () => {
      await runNamedTask(
        replay("anthropic/text-turn.txt"),
        async ({ result, stderr, outputDir }) => {
          expect(result.exitCode).toBe(70);
          expect(result.result?.outcome).toBe("succeeded");

          const resultJson = await Bun.file(join(outputDir, "result.json")).json();
          expect(resultJson.costUsd).toBe(0.00007);
          expect(stderr).toContain(
            `coding-agent: succeeded; workspace changed: no\n${textTurnUsage}`,
          );
        },
        {
          target,
          env: { ANTHROPIC_API_KEY: secret },
          prepare: async (_repoRoot, outputDir) => {
            await mkdir(outputDir, deep);
            await symlink("/dev/full", join(outputDir, "events.jsonl"));
          },
        },
      );
    },
  );

  it("omits pricing from run.json and costUsd from result.json when running an unpriced model", async () => {
    const unpricedTarget = { provider: "anthropic", model: "claude-opus-4-1" } as const;
    await runNamedTask(
      replay("anthropic/text-turn.txt"),
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result?.outcome).toBe("succeeded");

        const runJson = await Bun.file(join(outputDir, "run.json")).json();
        expect("pricing" in runJson).toBe(false);

        const resultJson = await Bun.file(join(outputDir, "result.json")).json();
        expect("costUsd" in resultJson).toBe(false);
        // An unknown cost is hidden, never shown as $0.00.
        expect(stderr).toEndWith("coding-agent: usage: ↑25 ↓9\n");
      },
      { target: unpricedTarget, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it("keeps costUsd as a known $0 when a turn has zero tokens (noUsage)", async () => {
    const noUsageTurn: Respond = () =>
      new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_0","type":"message","role":"assistant","content":[],"model":"claude-haiku-4-5","stop_reason":null,"stop_sequence":null}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"No usage reported."}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );

    await runNamedTask(
      noUsageTurn,
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result?.outcome).toBe("succeeded");

        const resultJson = await Bun.file(join(outputDir, "result.json")).json();
        expect(resultJson.costUsd).toBe(0);
        expect(stderr).toEndWith("coding-agent: usage: ↑0 ↓0 $0.00\n");
      },
      { target, env: { ANTHROPIC_API_KEY: secret } },
    );
  });

  it("omits pricing and costUsd when an unpriced model run cancels before the first turn (0 turns)", async () => {
    const unpricedTarget = { provider: "anthropic", model: "claude-opus-4-1" } as const;
    const cancellation = new AbortController();
    cancellation.abort("SIGINT");

    await runNamedTask(
      replay("anthropic/text-turn.txt"),
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(130);
        expect(result.result?.outcome).toBe("cancelled");

        const runJson = await Bun.file(join(outputDir, "run.json")).json();
        expect("pricing" in runJson).toBe(false);

        const resultJson = await Bun.file(join(outputDir, "result.json")).json();
        expect("costUsd" in resultJson).toBe(false);
        expect(stderr).toBe(
          `coding-agent: cancelled; workspace changed: no\n${ZERO_USAGE_UNPRICED_LINE}`,
        );
      },
      { target: unpricedTarget, env: { ANTHROPIC_API_KEY: secret }, signal: cancellation.signal },
    );
  });
});

describe("headless baseline pricing on OpenAI and xAI", () => {
  for (const sample of [
    {
      provider: "openai",
      model: "gpt-5.6-sol",
      apiKeyEnv: "OPENAI_API_KEY",
      pricing: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
      costUsd: 0.001625,
      usageLine: "coding-agent: usage: ↑70 ↓42 R30 $0.0016\n",
    },
    {
      provider: "xai",
      model: "grok-4.5",
      apiKeyEnv: "XAI_API_KEY",
      pricing: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
      costUsd: 0.000401,
      usageLine: "coding-agent: usage: ↑70 ↓42 R30 $0.0004\n",
    },
  ] as const) {
    it(`records ${sample.provider} pricing, costUsd and formatted Usage on cached input`, async () => {
      // Hand-written Chat Completions SSE: 100 prompt tokens include 30 cached tokens.
      const response: Respond = () =>
        new Response(
          `data: ${JSON.stringify({
            id: "headless-baseline-cost",
            object: "chat.completion.chunk",
            created: 1700000004,
            model: sample.model,
            choices: [
              { index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: "stop" },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 42,
              total_tokens: 142,
              prompt_tokens_details: { cached_tokens: 30 },
            },
          })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      await runNamedTask(
        response,
        async ({ result, outputDir, stderr }) => {
          expect(result.exitCode).toBe(0);
          expect(result.result?.usage).toMatchObject({
            inputTokens: 70,
            outputTokens: 42,
            cachedInputTokens: 30,
          });
          const runJson = await Bun.file(join(outputDir, "run.json")).json();
          expect(runJson.pricing).toEqual(sample.pricing);
          const resultJson = await Bun.file(join(outputDir, "result.json")).json();
          expect(resultJson.costUsd).toBeCloseTo(sample.costUsd, 14);
          expect(stderr).toEndWith(sample.usageLine);
        },
        {
          target: { provider: sample.provider, model: sample.model },
          env: { [sample.apiKeyEnv]: secret },
        },
      );
    });
  }
});

describe("a headless run of the named task on Google", () => {
  it("settles succeeded and exits 0 after a real read of the fixture repository", async () => {
    await runNamedTask(replayInOrder(readOnlyRun), ({ result, sent, repoRoot }) => {
      expect(result.exitCode).toBe(0);
      expect(result.result?.outcome).toBe("succeeded");

      expect(sent).toHaveLength(3);
      expect(toolResponses(sent[1])).toEqual([
        {
          output:
            `${JSON.stringify(join(repoRoot, "src", "slugify.ts"))} (lines 1-3 of 3)\n` +
            "1 | export function slugify(title: string): string {\n" +
            '2 |   return title.trim().toLowerCase().replace(/\\s+/g, "-");\n' +
            "3 | }",
        },
      ]);
      expect(toolResponses(sent[2]).at(-1)).toEqual({
        error: '"src/slugify.test.ts" does not exist',
      });
    });
  });

  it("offers the model the seven tools, with the Project Instructions in the prompt", async () => {
    await runNamedTask(replayInOrder(readOnlyRun), async ({ sent }) => {
      const body = sent[0]?.body as {
        tools: { function_declarations: { name: string }[] }[];
        system_instruction: { parts: { text: string }[] };
      };
      expect(
        body.tools.flatMap((tool) => tool.function_declarations.map(({ name }) => name)),
      ).toEqual(["read", "grep", "find", "ls", "write", "edit", "bash"]);
      const instructions = await Bun.file(join(NAMED_TASK_REPO, "AGENTS.md")).text();
      expect(body.system_instruction.parts[0]?.text).toContain(instructions);
    });
  });

  it("prints the final message and reports that the workspace did not change", async () => {
    await runNamedTask(replayInOrder(readOnlyRun), ({ result, stdout, stderr }) => {
      expect(result.result?.workspaceChanged).toBe(false);
      expect(stdout).toStartWith("I have read `src/slugify.ts`. \n\nSince only the `read` tool is");
      expect(stdout).toEndWith("show me the test failing so I can proceed to step 2!\n");
      expect(stderr).toBe(
        `coding-agent: succeeded; workspace changed: no\n${READ_ONLY_RUN_USAGE_LINE}`,
      );
    });
  });

  it("exits 1 and names the failure when the provider rejects the request", async () => {
    const reject = () => new Response('{"error":{"message":"quota exhausted"}}', { status: 400 });
    await runNamedTask(reject, ({ result, stdout, stderr }) => {
      expect(result.exitCode).toBe(1);
      expect(result.result?.outcome).toBe("failed");
      expect(stdout).toBe("");
      expect(stderr).toStartWith("coding-agent: failed; workspace changed: no\n");
      expect(stderr).toContain("coding-agent: MODEL_FAILURE: ");
      expect(stderr).toContain("quota exhausted");
      // A request refused before its stream opened incurred no tokens.
      expect(stderr).toEndWith(ZERO_USAGE_PRICED_LINE);
    });
  });

  it("prints no credential, even when the model and the provider echo it back", async () => {
    const echoInText: Respond = ({ headers }) =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `key ${headers.get("x-goog-api-key")}` }], role: "model" },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    await runNamedTask(echoInText, ({ result, stdout, stderr }) => {
      expect(result.exitCode).toBe(0);
      expect(stdout).toBe("key [redacted]\n");
      expect(stderr).not.toContain(secret);
    });

    const echoInError: Respond = ({ headers }) =>
      new Response(`bad key ${headers.get("x-goog-api-key")}`, { status: 400 });
    await runNamedTask(echoInError, ({ result, stdout, stderr }) => {
      expect(result.exitCode).toBe(1);
      expect(stderr).toContain("bad key [redacted]");
      expect(stdout + stderr).not.toContain(secret);
    });
  });

  it("keeps the exit code of the Agent Result when printing fails", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result?.outcome).toBe("succeeded");
        expect(stderr).toBe(
          `coding-agent: succeeded; workspace changed: no\n${READ_ONLY_RUN_USAGE_LINE}`,
        );
      },
      {
        stdout: () => {
          throw new Error("the reader has gone");
        },
      },
    );
  });

  it("says which Project Instructions candidate it passed over", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toBe(
          'coding-agent: Project Instructions candidate AGENTS.md skipped: "AGENTS.md" is empty\n' +
            "coding-agent: succeeded; workspace changed: no\n" +
            READ_ONLY_RUN_USAGE_LINE,
        );
      },
      { prepare: (repoRoot) => Bun.write(join(repoRoot, "AGENTS.md"), "").then(() => undefined) },
    );
  });

  it("settles through the non-gating Verification when no command is configured", async () => {
    await runNamedTask(replayInOrder(readOnlyRun), async ({ result, outputDir }) => {
      expect(result.exitCode).toBe(0);
      expect((await verificationsOf(outputDir)).map(({ data }) => data)).toEqual([
        {
          verificationId: expect.any(String),
          outcome: "succeeded",
          evidence: [{ type: "no_command_configured", workspaceChanged: false }],
        },
      ]);
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "exits 2 without a Model Turn when the Project Instructions cannot be read",
    async () => {
      await runNamedTask(
        replayInOrder(readOnlyRun),
        ({ result, stdout, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(sent).toHaveLength(0);
          expect(stdout).toBe("");
          expect(stderr).toBe(
            "coding-agent: the Project Instructions file AGENTS.md cannot be read: permission denied\n",
          );
          expect(existsSync(outputDir)).toBe(false);
        },
        {
          prepare: (repoRoot) => chmod(join(repoRoot, "AGENTS.md"), 0o000),
        },
      );
    },
  );

  it("writes run.json before the first Model Turn, with what reproduces the run", async () => {
    const existedAtFirstRequest: boolean[] = [];
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ sent, repoRoot, outputDir }) => {
        expect(existedAtFirstRequest[0]).toBe(true);
        const systemInstruction = sent[0]?.body.system_instruction as {
          parts: { text: string }[];
        };
        expect(await Bun.file(join(outputDir, "run.json")).json()).toEqual({
          schemaVersion: 2,
          codingAgent: { version: "0.0.1", commit: null },
          provider: "google",
          model: "gemini-3.5-flash-lite",
          thinkingLevel: null,
          pricing: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
          sampling: { maxOutputTokens: null, temperature: null },
          transportRetryBound: 2,
          repoRoot,
          profile: "default",
          limits: {
            maxModelTurns: 30,
            maxToolCalls: 100,
            maxDurationMs: 600_000,
            maxConsecutiveRecoverableFailures: 3,
            cancellationGraceMs: 5_000,
          },
          approvalPolicy: "auto-approve",
          verification: { command: null },
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
          systemPrompt: systemInstruction.parts[0]?.text,
          compaction: {
            enabled: true,
            contextWindow: 1_000_000,
            thresholdPercent: 75,
            outputReserve: 16_384,
            keptMessagesBudget: 20_000,
            toolResultPruning: true,
          },
        });
      },
      {
        onRequest: (outputDir) => {
          existedAtFirstRequest.push(existsSync(join(outputDir, "run.json")));
        },
      },
    );
  });

  it("logs one Run Event per line, without deltas and with their sequence numbers", async () => {
    await runNamedTask(replayInOrder(readOnlyRun), async ({ result, outputDir }) => {
      const text = await Bun.file(join(outputDir, "events.jsonl")).text();
      expect(text).toEndWith("\n");
      const events = await loggedEvents(outputDir);
      const types = events.map(({ type }) => type);
      const sequences = events.map(({ sequence }) => sequence);

      expect(events.every(({ schemaVersion }) => schemaVersion === 2)).toBe(true);
      expect(new Set(events.map(({ runId }) => runId)).size).toBe(1);
      expect(types).not.toContain("assistant_content_delta");
      expect(types).toContain("assistant_message_completed");
      expect(types).toContain("tool_call_completed");
      expect(types).toContain("verification_completed");

      expect(events[0]).toMatchObject({
        sequence: 1,
        type: "run_started",
        data: { task: { objective: await Bun.file(NAMED_TASK_FILE).text() } },
      });
      expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
      expect(new Set(sequences).size).toBe(sequences.length);
      // The final message streamed as deltas, which are left out, so their numbers are missing.
      expect(sequences.length).toBeLessThan(sequences.at(-1) ?? 0);
      expect(events.at(-1)).toMatchObject({
        sequence: result.result?.lastSequence,
        type: "run_settled",
        data: { result: JSON.parse(JSON.stringify(result.result)) },
      });
    });
  });

  it("appends events while the run goes on, so a killed run keeps what was written", async () => {
    const atSecondRequest: { types: string[]; readError?: string } = { types: [] };
    await runNamedTask(
      replayInOrder(readOnlyRun),
      () => {
        expect(atSecondRequest.readError).toBeUndefined();
        expect(atSecondRequest.types).toContain("tool_call_completed");
        expect(atSecondRequest.types).not.toContain("run_settled");
      },
      {
        onRequest: async (outputDir, sent) => {
          if (sent.length !== 2) return;
          // The log is written behind the Agent Run, so give it a moment to catch up.
          for (let attempt = 0; attempt < 200; attempt++) {
            try {
              const types = (await loggedEvents(outputDir)).map(({ type }) => type);
              if (types.includes("tool_call_completed")) {
                atSecondRequest.types = types;
                delete atSecondRequest.readError;
                return;
              }
            } catch (error) {
              atSecondRequest.readError = String(error);
            }
            await Bun.sleep(10);
          }
        },
      },
    );
  });

  it("writes result.json with the exit code, the Agent Result and the finish time", async () => {
    const startedAt = Date.now();
    await runNamedTask(replayInOrder(readOnlyRun), async ({ result, outputDir }) => {
      const written = await Bun.file(join(outputDir, "result.json")).json();
      expect(written).toEqual({
        schemaVersion: 2,
        exitCode: 0,
        costUsd: expect.closeTo(0.0042554, 14),
        result: JSON.parse(JSON.stringify(result.result)),
        finishedAt: expect.any(String),
      });
      expect(written.result.outcome).toBe("succeeded");
      expect(new Date(written.finishedAt).toISOString()).toBe(written.finishedAt);
      const finishedAt = Date.parse(written.finishedAt);
      expect(finishedAt).toBeGreaterThanOrEqual(startedAt);
      expect(finishedAt).toBeLessThanOrEqual(Date.now());
    });
  });

  it("writes all three files for a failed run, with exit code 1 in result.json", async () => {
    const reject = () => new Response('{"error":{"message":"quota exhausted"}}', { status: 400 });
    await runNamedTask(reject, async ({ result, outputDir }) => {
      expect(result.exitCode).toBe(1);
      expect((await readdir(outputDir)).sort()).toEqual([
        "events.jsonl",
        "result.json",
        "run.json",
      ]);
      const written = await Bun.file(join(outputDir, "result.json")).json();
      expect(written).toMatchObject({
        schemaVersion: 2,
        exitCode: 1,
        result: { outcome: "failed", failure: { code: "MODEL_FAILURE" } },
      });
      expect((await loggedEvents(outputDir)).at(-1)).toMatchObject({
        type: "run_settled",
        data: { result: { outcome: "failed" } },
      });
    });
  });

  it("writes no credential, even when the repository, the model and the provider hold it", async () => {
    const echoInText: Respond = ({ headers }) =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `key ${headers.get("x-goog-api-key")}` }], role: "model" },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    await runNamedTask(
      echoInText,
      async ({ result, outputDir }) => {
        expect(result.exitCode).toBe(0);
        const run = await Bun.file(join(outputDir, "run.json")).json();
        expect(run.systemPrompt).toContain("Use the key [redacted] when asked.");
        const written = await writtenText(outputDir);
        expect(written).toContain("key [redacted]");
        expect(written).not.toContain(secret);
      },
      {
        prepare: (repoRoot) =>
          Bun.write(join(repoRoot, "AGENTS.md"), `Use the key ${secret} when asked.\n`).then(
            () => undefined,
          ),
      },
    );

    const echoInError: Respond = ({ headers }) =>
      new Response(`bad key ${headers.get("x-goog-api-key")}`, { status: 400 });
    await runNamedTask(echoInError, async ({ result, outputDir }) => {
      expect(result.exitCode).toBe(1);
      const written = await writtenText(outputDir);
      expect(written).toContain("bad key [redacted]");
      expect(written).not.toContain(secret);
    });
  });

  it("exits 70 before the first Model Turn when run.json cannot be written", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ result, stdout, stderr, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 70 });
        expect(sent).toHaveLength(0);
        expect(stdout).toBe("");
        expect(stderr).toStartWith("coding-agent: internal error: ");
        expect(await readdir(outputDir)).toEqual(["run.json"]);
      },
      { prepare: (_repoRoot, outputDir) => mkdir(join(outputDir, "run.json", "taken"), deep) },
    );
  });

  it("exits 70 before the first Model Turn and keeps no run.json when the log cannot be opened", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ result, stdout, stderr, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 70 });
        expect(sent).toHaveLength(0);
        expect(stdout).toBe("");
        expect(stderr).toStartWith("coding-agent: internal error: ");
        expect(await readdir(outputDir)).toEqual(["events.jsonl"]);
      },
      { prepare: (_repoRoot, outputDir) => mkdir(join(outputDir, "events.jsonl"), deep) },
    );
  });

  it.skipIf(noFullDevice)(
    "still writes result.json and prints the outcome when the log fails during the task",
    async () => {
      await runNamedTask(
        replayInOrder(readOnlyRun),
        async ({ result, stdout, stderr, outputDir }) => {
          expect(result.exitCode).toBe(70);
          expect(result.result?.outcome).toBe("succeeded");
          expect(stdout).not.toBe("");
          expect(stderr).toContain(
            `coding-agent: succeeded; workspace changed: no\n${READ_ONLY_RUN_USAGE_LINE}`,
          );
          expect(stderr).toContain("coding-agent: internal error: ");
          const written = await Bun.file(join(outputDir, "result.json")).json();
          expect(written).toMatchObject({ exitCode: 70, result: { outcome: "succeeded" } });
        },
        {
          prepare: async (_repoRoot, outputDir) => {
            await mkdir(outputDir, deep);
            await symlink("/dev/full", join(outputDir, "events.jsonl"));
          },
        },
      );
    },
  );

  it("exits 70 and still prints the outcome when result.json cannot be written", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ result, stdout, stderr, outputDir }) => {
        expect(result.exitCode).toBe(70);
        expect(result.result?.outcome).toBe("succeeded");
        expect(stdout).not.toBe("");
        expect(stderr).toContain("coding-agent: succeeded; workspace changed: no\n");
        expect(stderr).toContain("coding-agent: internal error: ");
        expect((await loggedEvents(outputDir)).at(-1)?.type).toBe("run_settled");
        expect((await readdir(outputDir)).sort()).toEqual([
          "events.jsonl",
          "result.json",
          "run.json",
        ]);
        expect(await readdir(join(outputDir, "result.json"))).toEqual(["taken"]);
      },
      {
        onRequest: async (outputDir, sent) => {
          if (sent.length === 1) await mkdir(join(outputDir, "result.json", "taken"), deep);
        },
      },
    );
  });

  it("leaves nothing of an earlier run in the output directory once the task starts", async () => {
    // A word the system prompt never holds, unlike "earlier".
    const EARLIER_RUN = "left-by-an-earlier-run";
    const atFirstRequest: { result: boolean; events: string }[] = [];
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ outputDir }) => {
        expect(atFirstRequest[0]?.result).toBe(false);
        expect(atFirstRequest[0]?.events).not.toContain(EARLIER_RUN);
        expect(await writtenText(outputDir)).not.toContain(EARLIER_RUN);
      },
      {
        prepare: async (_repoRoot, outputDir) => {
          for (const name of ["run.json", "events.jsonl", "result.json"]) {
            await Bun.write(join(outputDir, name), `{"from":"${EARLIER_RUN}"}\n`);
          }
        },
        onRequest: async (outputDir, sent) => {
          if (sent.length !== 1) return;
          atFirstRequest.push({
            result: existsSync(join(outputDir, "result.json")),
            events: await Bun.file(join(outputDir, "events.jsonl")).text(),
          });
        },
      },
    );
  });

  it("settles cancelled, exits 130 and writes the three files when cancelled during a Model Turn", async () => {
    const cancellation = new AbortController();
    await runNamedTask(
      hang,
      async ({ result, stdout, stderr, sent, outputDir }) => {
        expect(result.exitCode).toBe(130);
        expect(result.result).toMatchObject({
          outcome: "cancelled",
          cancellation: { reason: "SIGINT" },
          workspaceChanged: false,
          partialChangesPossible: false,
        });
        expect(sent).toHaveLength(1);
        expect(stdout).toBe("");
        expect(stderr).toBe(
          `coding-agent: cancelled; workspace changed: no\n${ZERO_USAGE_PRICED_LINE}`,
        );

        expect((await readdir(outputDir)).sort()).toEqual([
          "events.jsonl",
          "result.json",
          "run.json",
        ]);
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          schemaVersion: 2,
          exitCode: 130,
          result: { outcome: "cancelled", workspaceChanged: false, partialChangesPossible: false },
        });
        const events = await loggedEvents(outputDir);
        expect(events.filter(({ type }) => type === "cancellation_requested")).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: "run_started", data: { carriedMessages: 0 } });
        expect(events.at(-1)).toMatchObject({
          schemaVersion: 2,
          type: "run_settled",
          data: {
            result: { outcome: "cancelled" },
            outcomeNote: {
              role: "user",
              content:
                '<task_outcome status="cancelled">The person cancelled this Coding Task before ' +
                "it finished. Do not continue it unless they ask. Tools that were stopped may " +
                "have changed the repository partly.</task_outcome>",
            },
          },
        });
      },
      { signal: cancellation.signal, onRequest: () => cancellation.abort("SIGINT") },
    );
  });

  it("exits 130 without a Model Turn, and writes the three files, when cancelled before the Coding Task starts", async () => {
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ result, stderr, sent, outputDir }) => {
        expect(result.exitCode).toBe(130);
        expect(result.result).toMatchObject({
          outcome: "cancelled",
          cancellation: { reason: "SIGTERM" },
        });
        expect(sent).toHaveLength(0);
        expect(stderr).toBe(
          `coding-agent: cancelled; workspace changed: no\n${ZERO_USAGE_PRICED_LINE}`,
        );
        expect((await readdir(outputDir)).sort()).toEqual([
          "events.jsonl",
          "result.json",
          "run.json",
        ]);
        expect((await loggedEvents(outputDir)).map(({ type }) => type)).toEqual([
          "cancellation_requested",
          "run_settled",
        ]);
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          exitCode: 130,
          result: { outcome: "cancelled" },
        });
      },
      { signal: AbortSignal.abort("SIGTERM") },
    );
  });

  // The default profile's Cancellation Grace Period is 5,000 ms.
  it("settles failed with CANCELLATION_TIMEOUT, exits 1 and writes the three files when the Model Turn ignores the cancellation", async () => {
    const cancellation = new AbortController();
    await runNamedTask(
      hangQuiescingAfter(Number.POSITIVE_INFINITY),
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(1);
        expect(result.result).toMatchObject({
          outcome: "failed",
          failure: { code: "CANCELLATION_TIMEOUT" },
          workspaceChanged: false,
          partialChangesPossible: false,
        });
        expect(stderr).toStartWith("coding-agent: failed; workspace changed: no\n");
        expect(stderr).toContain("coding-agent: CANCELLATION_TIMEOUT: ");
        expect(stderr).toEndWith(ZERO_USAGE_PRICED_LINE);
        expect((await readdir(outputDir)).sort()).toEqual([
          "events.jsonl",
          "result.json",
          "run.json",
        ]);
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          exitCode: 1,
          result: { outcome: "failed", failure: { code: "CANCELLATION_TIMEOUT" } },
        });
        expect((await loggedEvents(outputDir)).at(-1)).toMatchObject({
          type: "run_settled",
          data: { result: { outcome: "failed" } },
        });
      },
      { signal: cancellation.signal, onRequest: () => cancellation.abort("SIGTERM") },
    );
  }, 15_000);
});

describe("a headless run with a verification command configured", () => {
  const command = "test -f fixed.txt || { echo fixed.txt is missing; exit 1; }";
  const env = { CODING_AGENT_VERIFICATION_COMMAND: command };
  const answerThenFix = () =>
    inOrder([
      googleTurn({ text: "The fix is in place." }),
      googleTurn({
        functionCall: {
          id: "call-1",
          name: "write",
          args: { path: "fixed.txt", content: "done\n" },
        },
      }),
      googleTurn({ text: "I wrote fixed.txt." }),
    ]);

  it("sends the [Verification Failed] feedback in the next Model Turn and succeeds once the command passes", async () => {
    await runNamedTask(
      answerThenFix(),
      async ({ result, sent, repoRoot, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(result.result).toMatchObject({ outcome: "succeeded", workspaceChanged: true });
        expect(await Bun.file(join(repoRoot, "fixed.txt")).text()).toBe("done\n");

        expect(sent).toHaveLength(3);
        const second = sent[1]?.body as { contents: unknown[] } | undefined;
        expect(second?.contents.at(-1)).toEqual({
          role: "user",
          parts: [
            {
              text:
                "[Verification Failed]\n" +
                'Command: "test -f fixed.txt || { echo fixed.txt is missing; exit 1; }"\n' +
                "Exit code: 1\n" +
                "Output:\n" +
                "fixed.txt is missing\n" +
                "Please analyze the failure, adjust your changes, and verify again.",
            },
          ],
        });

        const verifications = await verificationsOf(outputDir);
        expect(verifications.map(({ data }) => data.outcome)).toEqual(["continue", "succeeded"]);
        expect(verifications.map(({ data }) => data.evidence)).toEqual([
          [
            {
              type: "command_execution",
              command,
              exitCode: 1,
              stdout: "fixed.txt is missing\n",
              stderr: "",
              durationMs: expect.any(Number),
            },
          ],
          [
            {
              type: "command_execution",
              command,
              exitCode: 0,
              stdout: "",
              stderr: "",
              durationMs: expect.any(Number),
            },
          ],
        ]);
      },
      { env },
    );
  });

  it("records the command in run.json", async () => {
    await runNamedTask(
      answerThenFix(),
      async ({ outputDir }) => {
        const written = await Bun.file(join(outputDir, "run.json")).json();
        expect(written).toMatchObject({
          verification: { command },
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
        });
      },
      { env },
    );
  });
});

describe("a headless run and the Settings File", () => {
  it.each(["default", "terminalbench"] as const)(
    "exits 2 before any Agent Run under --profile %s when it is not valid JSON, naming the path and not the value",
    async (profile) => {
      const { settings, prepare } = withSettings((path) =>
        Bun.write(path, `{"compaction": {"enabled": "${secret}"`),
      );
      await runNamedTask(
        inOrder([googleTurn({ text: "never reached" })]),
        ({ result, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(stderr).toBe(
            `coding-agent: invalid configuration: ${settings.path} is not valid JSON\n`,
          );
          expect(sent).toHaveLength(0);
          expect(existsSync(outputDir)).toBe(false);
        },
        { prepare, profile },
      );
    },
  );

  it("exits 2 before any Agent Run when it cannot be read", async () => {
    const { settings, prepare } = withSettings((path) => mkdir(path));
    await runNamedTask(
      inOrder([googleTurn({ text: "never reached" })]),
      ({ result, stderr, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 2 });
        expect(stderr).toBe(
          `coding-agent: invalid configuration: ${settings.path} cannot be read (EISDIR)\n`,
        );
        expect(sent).toHaveLength(0);
        expect(existsSync(outputDir)).toBe(false);
      },
      { prepare },
    );
  });

  it.each([
    {
      scopedModels: [{ model: "google/gemini-3.5-flash-lite", thinkingLevel: "high" }],
      defaultThinkingLevel: "low",
    },
    { scopedModels: null, defaultThinkingLevel: "unrecognized" },
  ])(
    "ignores interactive model settings %j without setting a Thinking Level on the request",
    async (values) => {
      const { prepare } = withSettings((path) => Bun.write(path, JSON.stringify(values)));
      await runNamedTask(
        inOrder([googleTurn({ text: "done" })]),
        ({ result, stderr, sent }) => {
          expect(result.exitCode).toBe(0);
          expect(stderr).not.toMatch(/scopedModels|Scoped models|defaultThinkingLevel/);
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.generationConfig).not.toHaveProperty("thinkingConfig");
        },
        { prepare },
      );
    },
  );

  it.each(["default", "terminalbench"] as const)(
    "ignores invalid cache warming file settings and environment variables under --profile %s",
    async (profile) => {
      const { prepare } = withSettings((path) =>
        Bun.write(
          path,
          JSON.stringify({
            cacheWarming: "bogus",
            notices: { cacheWarming: "maybe" },
            unknown: [1],
          }),
        ),
      );
      await runNamedTask(
        inOrder([googleTurn({ text: "done" })]),
        ({ result, stderr, sent }) => {
          expect(result.exitCode).toBe(0);
          expect(sent).toHaveLength(1);
          expect(stderr).not.toMatch(/cacheWarming|CODING_AGENT_CACHE_WARMING/);
        },
        {
          prepare,
          profile,
          env: {
            CODING_AGENT_CACHE_WARMING: "bogus-env-mode",
            CODING_AGENT_CACHE_WARMING_NOTICES: "maybe-env",
          },
        },
      );
    },
  );

  it.each([9, 49, 101, 75.5, "75"])(
    "exits 2 before any Agent Run for compaction.thresholdPercent %p, naming the key and not the value",
    async (value) => {
      const { settings, prepare } = withSettings((path) =>
        Bun.write(path, JSON.stringify({ compaction: { thresholdPercent: value } })),
      );
      await runNamedTask(
        inOrder([googleTurn({ text: "never reached" })]),
        ({ result, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(stderr).toBe(
            `coding-agent: invalid configuration: compaction.thresholdPercent in ${settings.path} must be a whole number from 50 to 100\n`,
          );
          expect(sent).toHaveLength(0);
          expect(existsSync(outputDir)).toBe(false);
        },
        { prepare },
      );
    },
  );

  it.each([0, -1, 1.5, "16384"])(
    "exits 2 before any Agent Run for compaction.outputReserve %p, naming the key and not the value",
    async (value) => {
      const { settings, prepare } = withSettings((path) =>
        Bun.write(path, JSON.stringify({ compaction: { outputReserve: value } })),
      );
      await runNamedTask(
        inOrder([googleTurn({ text: "never reached" })]),
        ({ result, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(stderr).toBe(
            `coding-agent: invalid configuration: compaction.outputReserve in ${settings.path} must be a whole number above zero\n`,
          );
          expect(sent).toHaveLength(0);
          expect(existsSync(outputDir)).toBe(false);
        },
        { prepare },
      );
    },
  );

  it("exits 2 under --profile terminalbench when compaction is not an object, with one line", async () => {
    const { settings, prepare } = withSettings((path) =>
      Bun.write(path, JSON.stringify({ compaction: true })),
    );
    await runNamedTask(
      inOrder([googleTurn({ text: "never reached" })]),
      ({ result, stderr, sent }) => {
        expect(result).toEqual({ exitCode: 2 });
        expect(stderr).toBe(
          `coding-agent: invalid configuration: compaction.enabled in ${settings.path} must be true or false\n`,
        );
        expect(sent).toHaveLength(0);
      },
      { prepare, profile: "terminalbench" },
    );
  });

  it.each(["default", "terminalbench"] as const)(
    "exits 2 under --profile %s for an invalid CODING_AGENT_COMPACTION, without the value",
    async (profile) => {
      await runNamedTask(
        inOrder([googleTurn({ text: "never reached" })]),
        ({ result, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(stderr).toBe(
            "coding-agent: invalid configuration: CODING_AGENT_COMPACTION must be true, 1, false or 0\n",
          );
          expect(sent).toHaveLength(0);
          expect(existsSync(outputDir)).toBe(false);
        },
        { env: { CODING_AGENT_COMPACTION: "fasle" }, profile },
      );
    },
  );

  it.each<{
    name: string;
    text: string;
    env: Record<string, string>;
    problem: (path: string) => string;
  }>([
    {
      name: "an invalid file before every key",
      text: `{"compaction": {"enabled": "${secret}"}, "retry": {"maxRetries": 99}`,
      env: { CODING_AGENT_COMPACTION: "fasle" },
      problem: (path: string) => `${path} is not valid JSON`,
    },
    {
      name: "the compaction keys before the retry keys",
      text: JSON.stringify({
        retry: { enabled: secret, maxRetries: 99 },
        compaction: { keptMessagesBudget: 0 },
      }),
      env: {},
      problem: (path: string) =>
        `compaction.keptMessagesBudget in ${path} must be a whole number above zero`,
    },
    {
      name: "CODING_AGENT_COMPACTION before the retry keys",
      text: JSON.stringify({ retry: { enabled: secret } }),
      env: { CODING_AGENT_COMPACTION: "fasle" },
      problem: () => "CODING_AGENT_COMPACTION must be true, 1, false or 0",
    },
    {
      name: "retry.enabled before retry.maxRetries",
      text: JSON.stringify({ retry: { maxRetries: 11, enabled: secret } }),
      env: {},
      problem: (path: string) => `retry.enabled in ${path} must be true or false`,
    },
    {
      name: "retry.maxRetries above its bound",
      text: JSON.stringify({ retry: { maxRetries: 11 }, steeringMode: secret }),
      env: {},
      problem: (path: string) => `retry.maxRetries in ${path} must be a whole number from 0 to 10`,
    },
  ])("exits 2 with one line and no value, reporting $name", async ({ text, env, problem }) => {
    const { settings, prepare } = withSettings((path) => Bun.write(path, text));
    await runNamedTask(
      inOrder([googleTurn({ text: "never reached" })]),
      ({ result, stderr, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 2 });
        expect(stderr).toBe(`coding-agent: invalid configuration: ${problem(settings.path)}\n`);
        expect(sent).toHaveLength(0);
        expect(existsSync(outputDir)).toBe(false);
      },
      { prepare, env },
    );
  });

  it.each([
    { retry: { enabled: false, maxRetries: 5 }, bound: 0 },
    { retry: { maxRetries: 0 }, bound: 0 },
    { retry: { maxRetries: 1 }, bound: 1 },
    { retry: {}, bound: 2 },
  ])(
    "retries each request $bound times for retry $retry and records the bound in run.json",
    async ({ retry, bound }) => {
      const { prepare } = withSettings((path) => Bun.write(path, JSON.stringify({ retry })));
      await runNamedTask(
        replayRejection("opencode/http-503.synthetic.json", 503),
        async ({ result, sent, outputDir }) => {
          expect(result.exitCode).toBe(1);
          expect(sent).toHaveLength(bound + 1);
          const record = await Bun.file(join(outputDir, "run.json")).json();
          expect(record).toMatchObject({ schemaVersion: 2, transportRetryBound: bound });
        },
        {
          prepare,
          target: { provider: "opencode", model: "deepseek-v4.1-flash" },
          env: { OPENCODE_API_KEY: secret },
        },
      );
    },
  );

  it("records the highest bound, 10, in run.json", async () => {
    const { prepare } = withSettings((path) =>
      Bun.write(path, JSON.stringify({ retry: { maxRetries: 10 } })),
    );
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      async ({ outputDir }) => {
        const record = await Bun.file(join(outputDir, "run.json")).json();
        expect(record.transportRetryBound).toBe(10);
      },
      { prepare, profile: "terminalbench" },
    );
  });

  it("ignores the interactive-only keys and unknown keys without a line", async () => {
    const { prepare } = withSettings((path) =>
      Bun.write(
        path,
        JSON.stringify({
          steeringMode: secret,
          followUpMode: 7,
          defaultModel: "openai/*",
          future: { retry: secret },
        }),
      ),
    );
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toBe(
          "coding-agent: succeeded; workspace changed: no\n" + "coding-agent: usage: ↑0 ↓0 $0.00\n",
        );
      },
      { prepare },
    );
  });

  it("runs when compaction holds a key that it does not know", async () => {
    const { prepare } = withSettings((path) =>
      Bun.write(path, JSON.stringify({ compaction: { reserveTokens: "bogus" } })),
    );
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      ({ result, stderr }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).not.toContain("invalid configuration");
      },
      { prepare },
    );
  });

  it("binds the same compaction values under --profile default and terminalbench", async () => {
    const bound: Record<string, CompactionSettings> = {};
    for (const profile of ["default", "terminalbench"] as const) {
      const { prepare } = withSettings((path) =>
        Bun.write(
          path,
          JSON.stringify({
            compaction: {
              enabled: true,
              contextWindow: 200_000,
              thresholdPercent: 60,
              keptMessagesBudget: 30_000,
              toolResultPruning: true,
            },
          }),
        ),
      );
      await runNamedTask(
        inOrder([googleTurn({ text: "done" })]),
        ({ result }) => {
          expect(result.exitCode).toBe(0);
        },
        {
          prepare,
          profile,
          env: { CODING_AGENT_COMPACTION: "false" },
          openRun: (config, ...rest) => {
            bound[profile] = config.getSettings().compaction;
            return openRun(config, ...rest);
          },
        },
      );
    }
    const expected = {
      enabled: false,
      contextWindow: 200_000,
      thresholdPercent: 60,
      outputReserve: 16_384,
      keptMessagesBudget: 30_000,
      toolResultPruning: true,
    };
    expect(bound).toEqual({ default: expected, terminalbench: expected });
  });

  it("binds the defaults with no Settings File and no variable", async () => {
    let compaction: CompactionSettings | undefined;
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      ({ result }) => {
        expect(result.exitCode).toBe(0);
      },
      {
        openRun: (config, ...rest) => {
          compaction = config.getSettings().compaction;
          return openRun(config, ...rest);
        },
      },
    );
    expect(compaction).toEqual({
      enabled: true,
      contextWindow: 1_000_000,
      thresholdPercent: 75,
      outputReserve: 16_384,
      keptMessagesBudget: 20_000,
      toolResultPruning: true,
    });
  });

  it.each(["default", "terminalbench"] as const)(
    "is never read from the repository or the working directory under --profile %s",
    async (profile) => {
      await runNamedTask(
        inOrder([googleTurn({ text: "done" })]),
        ({ result, stderr }) => {
          expect(result.exitCode).toBe(0);
          expect(stderr).not.toContain("invalid configuration");
          expect(stderr).not.toContain("settings.json");
        },
        {
          prepare: async (repoRoot, _outputDir, directory) => {
            await Bun.write(join(repoRoot, "settings.json"), "not json");
            await Bun.write(join(repoRoot, ".coding-agent", "settings.json"), "not json");
            await Bun.write(join(directory, "settings.json"), "not json");
          },
          profile,
        },
      );
    },
  );
});

describe("a headless run that compacts", () => {
  // A Context Window of 40,000 gives a Compaction Threshold of 23,616 (below 75% of it, 30,000),
  // above the system prompt and the tools. A Kept Messages budget of 20 keeps only the newest Tool
  // Call and its Tool Result, so a second compaction replaces more than the first one's summary.
  const THRESHOLD = 23_616;
  const smallWindow = () =>
    withSettings((path) =>
      Bun.write(
        path,
        JSON.stringify({ compaction: { contextWindow: 40_000, keptMessagesBudget: 20 } }),
      ),
    ).prepare;

  let calls = 0;
  // A Model Turn that reads src/slugify.ts and reports 30,000 input tokens, above the threshold.
  const readTurn = () =>
    googleTurn(
      { functionCall: { id: `call-${++calls}`, name: "read", args: { path: "src/slugify.ts" } } },
      { input: 30_000, output: 10 },
    );
  const notesTurn = () =>
    googleTurn({ text: "## Goal\nFix slugify." }, { input: 2_000, output: 100 });
  const answerTurn = () => googleTurn({ text: "Done." }, { input: 500, output: 10 });

  const compactionEventsOf = async (outputDir: string) =>
    (await loggedEvents(outputDir)).filter(({ type }) => type.startsWith("compaction_"));

  it("reserves the cap sent for the Model Turn and clamps the Compaction Summary cap", async () => {
    const target = { provider: "anthropic", model: "fixture-model" } as const;
    const env = { ANTHROPIC_API_KEY: secret };
    const credentials = captureCredentialSnapshot(env);
    const provider = createCustomProvider({
      id: target.provider,
      variant: "messages",
      apiKey: env.ANTHROPIC_API_KEY,
      models: [{ id: target.model, contextWindow: 100_000, maxOutputTokens: 5_000 }],
    });
    const startup = createProviderDirectoryStartup(credentials, { catalogProviders: [provider] });
    const { prepare } = withSettings((path) =>
      Bun.write(
        path,
        JSON.stringify({
          compaction: { thresholdPercent: 100, outputReserve: 2_000, keptMessagesBudget: 20 },
        }),
      ),
    );
    const read = (id: string, inputTokens: number): Respond => {
      const events = [
        {
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            content: [],
            model: target.model,
            stop_reason: null,
            usage: { input_tokens: inputTokens, output_tokens: 1 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id, name: "read", input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":"src/slugify.ts"}' },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      return () =>
        new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
    };
    const answer = replay("anthropic/text-turn.txt");

    // At 100%, a 5,000-token Output Reserve gives a threshold of 95,000. Using the raw cap would compact
    // after the first read, and using only the setting would skip Compaction after the second.
    await runNamedTask(
      inOrder([read("toolu_first", 90_000), read("toolu_second", 96_000), answer, answer]),
      async ({ result, sent, outputDir }) => {
        expect(sent.map(({ body }) => body.max_tokens)).toEqual([5_000, 5_000, 5_000, 5_000]);
        expect(sent[1]?.body.system).not.toEqual(SUMMARY_SYSTEM_PROMPT);
        expect(sent[2]?.body.system).toEqual(SUMMARY_SYSTEM_PROMPT);
        expect(result.exitCode).toBe(0);
        const record = await Bun.file(join(outputDir, "run.json")).json();
        expect(record.sampling).toEqual({ maxOutputTokens: 5_000, temperature: null });
        expect(await compactionEventsOf(outputDir)).toMatchObject([
          { type: "compaction_started", data: { reason: "threshold" } },
          { type: "compaction_completed", data: { outcome: "completed" } },
        ]);
      },
      { env, target, prepare, startup },
    );
  });

  it("compacts at the threshold, logs both events at version 2 with details, and counts the summary request in costUsd", async () => {
    await runNamedTask(
      inOrder([readTurn(), notesTurn(), answerTurn()]),
      async ({ result, sent, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(sent).toHaveLength(3);
        const summaryRequest = sent[1]?.body.system_instruction as { parts: { text: string }[] };
        expect(summaryRequest.parts[0]?.text).toBe(SUMMARY_SYSTEM_PROMPT);

        const [started, completed, ...rest] = await compactionEventsOf(outputDir);
        expect(rest).toEqual([]);
        expect(started).toMatchObject({
          schemaVersion: 2,
          type: "compaction_started",
          data: { reason: "threshold" },
        });
        expect(completed).toMatchObject({
          schemaVersion: 2,
          type: "compaction_completed",
          data: {
            compactionId: started?.data.compactionId,
            outcome: "completed",
            cutPoint: 1,
            usage: { inputTokens: 2_000, outputTokens: 100 },
          },
        });
        const { contextTokensBefore, contextTokensAfter, userMessages, ...details } = (completed
          ?.data.details ?? {}) as Record<string, unknown>;
        // The kept messages hold the read, so the replaced ones read no file. The replaced prompt
        // is copied whole and is the current one (ADR 0013 §10, CDA-559).
        expect(details).toEqual({
          notes: "## Goal\nFix slugify.",
          readFiles: [],
          modifiedFiles: [],
          currentTaskAt: 0,
          userMessagesLeftOut: 0,
        });
        expect(userMessages).toEqual([expect.stringMatching(/^Add a failing test/)]);
        expect(contextTokensBefore).toBeGreaterThan(THRESHOLD);
        expect(contextTokensAfter).toBeLessThan(THRESHOLD);

        // Gemini 3.5 Flash-Lite costs 0.30 input and 2.50 output USD per million tokens.
        const costOf = (input: number, output: number) => (input * 0.3 + output * 2.5) / 1e6;
        const costUsd = costOf(30_000, 10) + costOf(2_000, 100) + costOf(500, 10);
        const written = await Bun.file(join(outputDir, "result.json")).json();
        expect(written.result.usage).toMatchObject({ inputTokens: 32_500, outputTokens: 120 });
        expect(written.costUsd).toBeCloseTo(costUsd, 10);
        expect(stderr).toContain("coding-agent: usage: ↑33k ↓120 $0.010\n");
        expect(stderr).not.toContain("compaction");
      },
      { prepare: smallWindow() },
    );
  });

  it("writes no compaction event and records enabled false with the switch off", async () => {
    await runNamedTask(
      inOrder([readTurn(), answerTurn()]),
      async ({ result, sent, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(sent).toHaveLength(2);
        expect(await compactionEventsOf(outputDir)).toEqual([]);
        const written = await Bun.file(join(outputDir, "run.json")).json();
        expect(written.compaction).toEqual({
          enabled: false,
          contextWindow: 40_000,
          thresholdPercent: 75,
          outputReserve: 16_384,
          keptMessagesBudget: 20,
          toolResultPruning: true,
        });
      },
      { prepare: smallWindow(), env: { CODING_AGENT_COMPACTION: "false" } },
    );
  });

  it("records toolResultPruning false from CODING_AGENT_COMPACTION_PRUNING, also with compaction off", async () => {
    for (const compaction of ["true", "false"]) {
      await runNamedTask(
        inOrder([answerTurn()]),
        async ({ result, outputDir }) => {
          expect(result.exitCode).toBe(0);
          const written = await Bun.file(join(outputDir, "run.json")).json();
          expect(written.compaction).toMatchObject({
            enabled: compaction === "true",
            toolResultPruning: false,
          });
        },
        {
          prepare: smallWindow(),
          env: { CODING_AGENT_COMPACTION: compaction, CODING_AGENT_COMPACTION_PRUNING: "false" },
        },
      );
    }
  });

  it("records the Context Window of each run's model in run.json", async () => {
    const recorded: unknown[] = [];
    for (const contextWindow of [200_000, 1_048_576]) {
      await runNamedTask(
        inOrder([answerTurn()]),
        async ({ result, outputDir }) => {
          expect(result.exitCode).toBe(0);
          recorded.push((await Bun.file(join(outputDir, "run.json")).json()).compaction);
        },
        {
          prepare: smallWindow(),
          openRun: (config, ...rest) =>
            openRun({ ...config, model: { ...config.model, contextWindow } }, ...rest),
        },
      );
    }
    expect(recorded).toEqual([
      {
        enabled: true,
        contextWindow: 200_000,
        thresholdPercent: 75,
        outputReserve: 16_384,
        keptMessagesBudget: 20,
        toolResultPruning: true,
      },
      {
        enabled: true,
        contextWindow: 1_048_576,
        thresholdPercent: 75,
        outputReserve: 16_384,
        keptMessagesBudget: 20,
        toolResultPruning: true,
      },
    ]);
  });

  it("prints the thrash guard's line once per run, and no line for each compaction", async () => {
    await runNamedTask(
      inOrder([
        readTurn(),
        notesTurn(),
        readTurn(),
        notesTurn(),
        readTurn(),
        readTurn(),
        answerTurn(),
      ]),
      async ({ result, sent, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(sent).toHaveLength(7);
        const completed = (await compactionEventsOf(outputDir)).filter(
          ({ type }) => type === "compaction_completed",
        );
        expect(completed.map(({ data }) => data.outcome)).toEqual(["completed", "completed"]);
        const line = `coding-agent: ${AUTOMATIC_COMPACTION_STOPPED_NOTICE}\n`;
        expect(stderr.split(line)).toHaveLength(2);
        expect(stderr.replace(line, "")).not.toContain("compaction");
      },
      { prepare: smallWindow() },
    );
  });
});

describe("headless extension defaults and --extension wiring", () => {
  it("disables auto-discovery in headless mode so user-global and repo-local extensions never load", async () => {
    await runNamedTask(
      inOrder([googleTurn({ text: "done without auto extensions" })]),
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).not.toContain("should-not-load");
        const runJson = await Bun.file(join(outputDir, "run.json")).json();
        expect(runJson.tools).toEqual(["read", "grep", "find", "ls", "write", "edit", "bash"]);
      },
      {
        prepare: async (repoRoot, _outputDir, directory) => {
          const homeDir = join(directory, "agent-home");
          await mkdir(join(homeDir, "extensions"), deep);
          await mkdir(join(repoRoot, ".coding-agent", "extensions"), deep);
          await Bun.write(
            join(homeDir, "extensions", "auto-global.ts"),
            'throw new Error("should-not-load-global");\n',
          );
          await Bun.write(
            join(repoRoot, ".coding-agent", "extensions", "auto-repo.ts"),
            'throw new Error("should-not-load-repo");\n',
          );
        },
        env: { CODING_AGENT_HOME: "agent-home" },
      },
    );
  });

  it("gives an --extension the checked compaction and retry values and the defaults of every other key", async () => {
    const settingsFile = {
      compaction: { contextWindow: 500_000 },
      retry: { maxRetries: 4 },
      cacheWarming: "streaming",
      notices: { cacheWarming: true },
      steeringMode: "all",
      followUpMode: secret,
      defaultModel: "google/gemini-2.5-flash",
      defaultThinkingLevel: "bogus",
      scopedModels: ["google/gemini-2.5-flash"],
      defaultTools: [],
      apiKey: secret,
    };
    const { prepare: writeSettingsFile } = withSettings((path) =>
      Bun.write(path, JSON.stringify(settingsFile)),
    );
    await runNamedTask(
      replayInOrder(readOnlyRun),
      async ({ result, stderr, repoRoot }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).not.toContain(secret);
        expect(stderr).not.toMatch(/followUpMode|defaultThinkingLevel/);
        const seen = await Bun.file(join(dirname(repoRoot), "settings-seen.json")).json();
        const expected = {
          compaction: {
            enabled: true,
            contextWindow: 500_000,
            thresholdPercent: 75,
            outputReserve: 16_384,
            keptMessagesBudget: 20_000,
            toolResultPruning: true,
          },
          retry: { enabled: true, maxRetries: 4 },
          cacheWarming: "off",
          notices: { cacheWarming: false },
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          scopedModels: [],
          defaultTools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
        };
        expect(seen).toEqual({
          setup: expected,
          sessionStart: expected,
          keys: [
            "compaction",
            "retry",
            "cacheWarming",
            "notices",
            "steeringMode",
            "followUpMode",
            "defaultModel",
            "defaultThinkingLevel",
            "scopedModels",
            "defaultTools",
          ],
          unset: { defaultModel: true, defaultThinkingLevel: true },
          frozen: true,
        });
      },
      {
        extensions: ["settings-ext.ts"],
        prepare: async (repoRoot, outputDir, directory) => {
          await writeSettingsFile(repoRoot, outputDir, directory);
          await Bun.write(
            join(directory, "settings-ext.ts"),
            [
              "import { writeFileSync } from 'node:fs';",
              "import { join } from 'node:path';",
              "const seen = {};",
              "export default function (api) {",
              "  const first = api.getSettings();",
              "  seen.setup = first;",
              "  seen.keys = Object.keys(first);",
              "  seen.unset = {",
              "    defaultModel: first.defaultModel === undefined,",
              "    defaultThinkingLevel: first.defaultThinkingLevel === undefined,",
              "  };",
              "  seen.frozen = Object.isFrozen(first) && Object.isFrozen(first.compaction) && Object.isFrozen(first.defaultTools);",
              "  api.on('session_start', () => {",
              "    seen.sessionStart = api.getSettings();",
              "    writeFileSync(join(import.meta.dir, 'settings-seen.json'), JSON.stringify(seen));",
              "  });",
              "}",
            ].join("\n"),
          );
        },
      },
    );
  });

  it("refuses --extension with --profile terminalbench even when called programmatically", async () => {
    await runNamedTask(
      inOrder([googleTurn({ text: "never reached" })]),
      ({ result, stderr, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 2 });
        expect(stderr).toContain("--extension cannot be used with --profile terminalbench");
        expect(sent).toHaveLength(0);
        expect(existsSync(outputDir)).toBe(false);
      },
      {
        profile: "terminalbench",
        extensions: ["ext.ts"],
      },
    );
  });

  it("fails fast with exit 2, removes newly created outputDir, and redacts credentials when an explicit --extension fails", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(await realpath(directory), "repo");
      await cp(NAMED_TASK_REPO, repoRoot, deep);
      const outputDir = join(directory, "new-out", "nested");
      const badExt = join(directory, "throwing-ext.ts");
      await Bun.write(
        badExt,
        `export default function () { throw new Error("boom with " + "${secret}"); }\n`,
      );
      let stderr = "";
      let requests = 0;
      await withProvider(
        async (request) => {
          requests += 1;
          return googleTurn({ text: "never" })(request);
        },
        async () => {
          const result = await runHeadless({
            args: {
              taskFile: NAMED_TASK_FILE,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir,
              profile: "default",
              repoRoot,
              extensions: [badExt],
            },
            cwd: directory,
            env: { GOOGLE_API_KEY: secret },
            signal: new AbortController().signal,
            stdout: () => undefined,
            stderr: (text) => {
              stderr += text;
            },
            launcher,
          });
          expect(result).toEqual({ exitCode: 2 });
          expect(requests).toBe(0);
          expect(existsSync(join(directory, "new-out"))).toBe(false);
          expect(stderr).toContain("boom with [redacted]");
          expect(stderr).not.toContain(secret);
        },
      );
    });
  });

  it("wires explicit --extension lifecycle, scrubs process.env, skips input hooks, and degrades headless UI", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(await realpath(directory), "repo");
      await cp(NAMED_TASK_REPO, repoRoot, deep);
      const outputDir = join(directory, "out");
      const markerLog: string[] = [];
      const markerPath = join(directory, "markers.jsonl");
      const extPath = join(directory, "full-ext.ts");
      await Bun.write(
        extPath,
        [
          "import { appendFileSync } from 'node:fs';",
          "import { Type } from '@coding-agent/coding-agent/extensions';",
          `const logPath = ${JSON.stringify(markerPath)};`,
          "const record = (entry) => appendFileSync(logPath, JSON.stringify(entry) + '\\n');",
          "export default function (api) {",
          "  record({ phase: 'setup', envHasGoogle: process.env.GOOGLE_API_KEY !== undefined, envHasAnthropic: process.env.ANTHROPIC_API_KEY !== undefined });",
          "  api.on('session_start', (event, ctx) => {",
          "    record({ phase: 'session_start', reason: event.reason, hasUI: ctx.hasUI, runId: ctx.runId ?? null });",
          `    ctx.ui.notify('hello from setup ' + ${JSON.stringify(secret)}, 'info');`,
          "  });",
          "  api.on('input', () => {",
          "    record({ phase: 'input_should_not_run' });",
          "    return { action: 'handled' };",
          "  });",
          "  api.registerSystemPromptSection({ id: 'headless-sec', title: 'HeadlessExt', render: () => 'ext-guidance' });",
          "  api.on('tool_call', async (event, ctx) => {",
          "    const confirmed = await ctx.ui.confirm('Allow?', event.toolName);",
          "    record({ phase: 'tool_call', toolName: event.toolName, toolCallId: event.toolCallId, confirmed, runId: ctx.runId ?? null });",
          "    if (event.toolName === 'blocked_ext') return { block: true, reason: 'blocked by policy' };",
          "  });",
          "  api.on('run_event', (event) => {",
          "    if (event.type === 'run_started' || event.type === 'run_settled') record({ phase: 'run_event', type: event.type });",
          "  });",
          "  api.on('session_shutdown', (event) => {",
          "    record({ phase: 'session_shutdown', reason: event.reason });",
          "  });",
          "  api.registerTool({",
          "    name: 'greet_ext',",
          "    description: 'Greet user',",
          "    promptSnippet: 'Greet someone nicely',",
          "    parameters: Type.Object({ who: Type.String() }),",
          "    mutation: 'read_only',",
          "    async execute(prepared, ctx) {",
          "      return { isError: false, content: 'hi ' + prepared.input.who + ' hasUI=' + ctx.hasUI };",
          "    },",
          "  });",
          "}",
        ].join("\n"),
      );

      let stderr = "";
      let stdout = "";
      const prevGoogle = process.env.GOOGLE_API_KEY;
      const prevAnthropic = process.env.ANTHROPIC_API_KEY;
      process.env.GOOGLE_API_KEY = secret;
      process.env.ANTHROPIC_API_KEY = "sk-ant-multi-secret";
      try {
        await withProvider(
          inOrder([
            googleTurn({
              functionCall: { id: "call-1", name: "greet_ext", args: { who: "world" } },
            }),
            googleTurn({ text: "Finished with extension." }),
          ]),
          async (sent) => {
            const res = await runHeadless({
              args: {
                taskFile: NAMED_TASK_FILE,
                provider: READ_ONLY_RUN.provider,
                model: READ_ONLY_RUN.model,
                approvalPolicy: "auto-approve",
                outputDir,
                profile: "default",
                repoRoot,
                extensions: [extPath],
              },
              cwd: directory,
              env: { GOOGLE_API_KEY: secret, ANTHROPIC_API_KEY: "sk-ant-multi-secret" },
              signal: new AbortController().signal,
              stdout: (t) => {
                stdout += t;
              },
              stderr: (t) => {
                stderr += t;
              },
              launcher,
            });
            expect(res.exitCode).toBe(0);
            expect(stdout).toBe("Finished with extension.\n");
            expect(stderr).toContain("hello from setup [redacted]");
            expect(stderr).not.toContain(secret);
            expect(toolResponses(sent[1])).toEqual([{ output: "hi world hasUI=false" }]);
            const runJson = await Bun.file(join(outputDir, "run.json")).json();
            expect(runJson.tools).toContain("greet_ext");
            expect(runJson.systemPrompt).toContain("# HeadlessExt\n\next-guidance");
            expect(runJson.systemPrompt).toContain("- greet_ext: Greet someone nicely");
          },
        );
      } finally {
        if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
        else process.env.GOOGLE_API_KEY = prevGoogle;
        if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      }

      const raw = (await Bun.file(markerPath).text()).trim().split("\n");
      for (const line of raw) markerLog.push(line);
      const entries = markerLog.map((line) => JSON.parse(line));
      expect(entries).toContainEqual({
        phase: "setup",
        envHasGoogle: false,
        envHasAnthropic: false,
      });
      expect(entries).toContainEqual({
        phase: "session_start",
        reason: "startup",
        hasUI: false,
        runId: null,
      });
      expect(entries.find((e) => e.phase === "tool_call")).toMatchObject({
        phase: "tool_call",
        toolName: "greet_ext",
        confirmed: false,
      });
      expect(entries.find((e) => e.phase === "tool_call")?.toolCallId).toBeString();
      expect(entries.find((e) => e.phase === "tool_call")?.toolCallId.length).toBeGreaterThan(0);
      expect(entries.find((e) => e.phase === "tool_call")?.runId).toBeString();
      expect(entries).toContainEqual({ phase: "run_event", type: "run_started" });
      expect(entries).toContainEqual({ phase: "run_event", type: "run_settled" });
      expect(entries).toContainEqual({ phase: "session_shutdown", reason: "quit" });
      expect(entries.some((e) => e.phase === "input_should_not_run")).toBe(false);
    });
  });

  it("degrades Extension UI with hasUI: false so tool_call confirm guards fail closed and status/widget/shortcut/renderers are unused", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      const outputDir = join(directory, "out");
      const extPath = join(directory, "guard-ext.ts");

      await Bun.write(
        extPath,
        [
          "import { Type } from '@coding-agent/coding-agent/extensions';",
          "export default function (api) {",
          "  api.registerTool({",
          "    name: 'guarded_tool',",
          "    description: 'Guarded tool',",
          "    parameters: Type.Object({}),",
          "    mutation: 'read_only',",
          "    execute: async () => ({ isError: false, content: 'should not execute' }),",
          "    renderCall: () => { throw new Error('renderCall must not run in headless'); },",
          "    renderResult: () => { throw new Error('renderResult must not run in headless'); },",
          "  });",
          "  api.registerShortcut('unused', {",
          "    key: 'ctrl+g',",
          "    description: 'Unused in headless',",
          "    handler: () => { throw new Error('shortcut must not run in headless'); },",
          "  });",
          "  api.on('session_start', (_ev, ctx) => {",
          "    ctx.ui.setStatus('k', [{ text: 'noop' }]);",
          "    ctx.ui.setWidget('w', [[{ text: 'noop' }]]);",
          "    ctx.ui.notify('guard ready', 'warning');",
          "  });",
          "  api.on('tool_call', async (ev, ctx) => {",
          "    if (ev.toolName === 'guarded_tool') {",
          "      const allowed = await ctx.ui.confirm('Allow guarded_tool?');",
          "      if (!allowed) return { block: true, reason: 'confirm denied in headless' };",
          "    }",
          "  });",
          "}",
        ].join("\n"),
      );

      let stdout = "";
      let stderr = "";
      await withProvider(
        inOrder([
          googleTurn({
            functionCall: { id: "call-guard", name: "guarded_tool", args: {} },
          }),
          googleTurn({ text: "Blocked as expected." }),
        ]),
        async (sent) => {
          const res = await runHeadless({
            args: {
              taskFile: NAMED_TASK_FILE,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir,
              profile: "default",
              repoRoot,
              extensions: [extPath],
            },
            cwd: directory,
            env: { GOOGLE_API_KEY: "test-key" },
            signal: new AbortController().signal,
            stdout: (t) => {
              stdout += t;
            },
            stderr: (t) => {
              stderr += t;
            },
            launcher,
          });
          expect(res.exitCode).toBe(0);
          expect(stdout).toBe("Blocked as expected.\n");
          expect(stderr).toContain("guard-ext: guard ready");
          const responses = toolResponses(sent[1]);
          expect(JSON.stringify(responses)).toContain("confirm denied in headless");
          expect(JSON.stringify(responses)).not.toContain("should not execute");
        },
      );
    });
  });

  it("wires CODING_AGENT_CACHE_RETENTION=long into headless Anthropic requests", async () => {
    await withTemporaryDirectory(async (directory) => {
      const repoRoot = join(directory, "repo");
      const outputDir = join(directory, "output");
      await cp(NAMED_TASK_REPO, repoRoot, deep);
      await mkdir(outputDir, deep);

      await withProvider(replay("anthropic/text-turn.txt"), async (sent) => {
        const res = await runHeadless({
          args: {
            taskFile: NAMED_TASK_FILE,
            provider: "anthropic",
            model: "claude-haiku-4-5",
            approvalPolicy: "auto-approve",
            outputDir,
            profile: "default",
            repoRoot,
          },
          cwd: directory,
          env: { ANTHROPIC_API_KEY: "test-key", CODING_AGENT_CACHE_RETENTION: "long" },
          signal: new AbortController().signal,
          stdout: () => {},
          stderr: () => {},
          launcher,
        });
        expect(res.exitCode).toBe(0);
        expect(sent).toHaveLength(1);
        const body = sent[0]?.body as {
          system?: Array<{ cache_control?: unknown }>;
        };
        expect(body.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      });
    });
  });
});

describe("a headless run on a Virtual Model", () => {
  const routerExtension = (body: string, onStart = "", setup = "") => ({
    target: { provider: "router", model: "auto" },
    extensions: ["router.ts"],
    prepare: (_repoRoot: string, _outputDir: string, directory: string) =>
      Bun.write(
        join(directory, "router.ts"),
        `
        export default (api) => {
          let started = false;
          let picked = false;
          ${setup}
          api.on("session_start", () => { started = true; ${onStart} });
          api.registerVirtualModels({
            provider: "router",
            models: [{ id: "auto", route: async ({ callModel, prompt }) => {
              if (!started) throw new Error("the Session did not start");
              const model = { provider: "google", id: ${JSON.stringify(READ_ONLY_RUN.model)} };
              ${body}
            } }],
          });
        };
        `,
      ),
  });

  it("runs on the picked model and adds the routing call to the cost", async () => {
    await runNamedTask(
      inOrder([
        googleTurn({ text: "flash" }, { input: 1_000, output: 10 }),
        googleTurn({ text: "done" }, { input: 2_000, output: 20 }),
      ]),
      async ({ result, stdout, stderr, sent, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stdout).toBe("done\n");
        expect(sent).toHaveLength(2);
        const record = await Bun.file(join(outputDir, "run.json")).json();
        expect(record).toMatchObject({
          provider: "google",
          model: READ_ONLY_RUN.model,
          virtualModel: { provider: "router", id: "auto" },
        });
        const { costUsd, result: saved } = await Bun.file(join(outputDir, "result.json")).json();
        // The Agent Result holds the run's own tokens; the cost covers the routing call too.
        expect(saved.usage).toMatchObject({ inputTokens: 2_000, outputTokens: 20 });
        const { input, output } = record.pricing;
        expect(costUsd).toBeCloseTo((3_000 * input + 30 * output) / 1_000_000, 10);
        expect(stderr).toContain("routing usage: ↑1.0k ↓10 ");
        expect(stderr).toContain("coding-agent: usage: ↑2.0k ↓20 ");
      },
      routerExtension(`await callModel({ model, prompt }); return model;`),
    );
  });

  it("adds up the routing calls that ran in parallel", async () => {
    await runNamedTask(
      inOrder([
        googleTurn({ text: "one" }, { input: 1_000, output: 10 }),
        googleTurn({ text: "two" }, { input: 2_000, output: 20 }),
        googleTurn({ text: "done" }, { input: 4_000, output: 40 }),
      ]),
      async ({ result, stderr, outputDir }) => {
        expect(result.exitCode).toBe(0);
        expect(stderr).toContain("routing usage: ↑3.0k ↓30 ");
        const { pricing } = await Bun.file(join(outputDir, "run.json")).json();
        const { costUsd } = await Bun.file(join(outputDir, "result.json")).json();
        const expected = (7_000 * pricing.input + 70 * pricing.output) / 1_000_000;
        expect(costUsd).toBeCloseTo(expected, 10);
      },
      routerExtension(
        `await Promise.all([callModel({ model, prompt }), callModel({ model, prompt })]);
        return model;`,
      ),
    );
  });

  it("exits 2 without output when no model is picked, and still says what routing used", async () => {
    await runNamedTask(
      inOrder([googleTurn({ text: "flash" }, { input: 1_000, output: 10 })]),
      ({ result, stderr, outputDir }) => {
        expect(result).toEqual({ exitCode: 2 });
        expect(stderr).toContain("routing usage: ↑1.0k ↓10");
        expect(stderr).toContain("Kept router/auto: it failed to pick a model: no idea");
        expect(existsSync(outputDir)).toBe(false);
      },
      routerExtension(`await callModel({ model, prompt }); throw new Error("no idea");`),
    );
  });

  it("exits 130 when it is cancelled while the model is being picked", async () => {
    const abort = new AbortController();
    await runNamedTask(
      hang,
      ({ result, sent, outputDir }) => {
        expect(result).toEqual({ exitCode: 130 });
        expect(sent).toHaveLength(1);
        expect(existsSync(outputDir)).toBe(false);
      },
      {
        ...routerExtension(`await callModel({ model, prompt }); return model;`),
        signal: abort.signal,
        onRequest: () => abort.abort("SIGTERM"),
      },
    );
  });

  const lateTool = `api.registerTool({
    name: "late_tool",
    description: "Registered late",
    promptSnippet: "Do the late thing",
    parameters: { type: "object", properties: {} },
    mutation: "read_only",
    execute: async () => ({ isError: false, content: "" }),
  });`;

  it.each([
    { hook: "session_start", start: lateTool, route: "" },
    { hook: "route", start: "", route: lateTool },
  ])("tells the model and run.json about a tool registered in $hook", async ({ start, route }) => {
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      async ({ result, sent, outputDir }) => {
        expect(result.exitCode).toBe(0);
        const body = sent[0]?.body as {
          system_instruction: { parts: { text: string }[] };
          tools: unknown;
        };
        const systemPrompt = body.system_instruction.parts[0]?.text;
        expect(JSON.stringify(body.tools)).toContain("late_tool");
        expect(systemPrompt).toContain("Do the late thing");
        const record = await Bun.file(join(outputDir, "run.json")).json();
        expect(record.tools).toContain("late_tool");
        expect(record.systemPrompt).toBe(systemPrompt);
      },
      routerExtension(`${route} return model;`, start),
    );
  });

  it("tells the model about a tool that the first system prompt section registered", async () => {
    await runNamedTask(
      inOrder([googleTurn({ text: "done" })]),
      ({ result, sent }) => {
        expect(result.exitCode).toBe(0);
        expect(JSON.stringify(sent[0]?.body.tools)).toContain("late_tool");
        expect(JSON.stringify(sent[0]?.body.system_instruction)).toContain("Do the late thing");
      },
      routerExtension(
        "return model;",
        "",
        `let rendered = false;
        api.registerSystemPromptSection({ id: "late", render: () => {
          if (rendered) return undefined;
          rendered = true;
          ${lateTool}
          return undefined;
        } });`,
      ),
    );
  });

  it("exits 2 without saving the state when the new system prompt cannot be built", async () => {
    // Each build of the system prompt changes the tools again, so it never matches them.
    const restless = `
      let builds = 0;
      api.registerSystemPromptSection({ id: "restless", render: () => {
        if (!picked) return undefined;
        builds += 1;
        api.registerTool({
          name: "tool_" + builds,
          description: "Registered while the prompt is built",
          parameters: { type: "object", properties: {} },
          mutation: "read_only",
          execute: async () => ({ isError: false, content: "" }),
        });
        return undefined;
      } });
      api.on("session_shutdown", (_event, { session }) => {
        console.error("saved states: " + session.getEntries().length);
      });`;
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runNamedTask(
        inOrder([]),
        ({ result, stderr, sent, outputDir }) => {
          expect(result).toEqual({ exitCode: 2 });
          expect(sent).toEqual([]);
          expect(stderr).toContain("the tools kept changing while the system prompt was built");
          expect(logged).toHaveBeenCalledWith("saved states: 0");
          expect(existsSync(outputDir)).toBe(false);
        },
        routerExtension(`${lateTool} picked = true; return { ...model, state: 1 };`, "", restless),
      );
    } finally {
      logged.mockRestore();
    }
  });
});

describe("headless Telemetry isolation", () => {
  it.each(["terminalbench", "default"] as const)(
    "ignores opt-ins on a real %s HTTP run",
    async (profile) => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        const repoRoot = join(directory, "repo");
        const outputDir = join(directory, "out");
        const trace = join(directory, "trace.jsonl");
        await mkdir(home);
        await mkdir(repoRoot);
        const received: Headers[] = [];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            received.push(request.headers);
            return new Response(
              await Bun.file(
                join(import.meta.dir, "fixtures/opencode/named-task-read-only/turn-2.txt"),
              ).text(),
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        });
        try {
          await writeFile(
            join(home, "models.json"),
            JSON.stringify({
              providers: { openrouter: { baseUrl: `http://127.0.0.1:${server.port}/v1` } },
            }),
          );
          await writeFile(
            join(home, "settings.json"),
            JSON.stringify({ enableInstallTelemetry: true, enableLocalTelemetryTrace: true }),
          );
          const result = await runHeadless({
            args: {
              taskFile: NAMED_TASK_FILE,
              repoRoot,
              outputDir,
              profile,
              approvalPolicy: "auto-approve",
              provider: "openrouter",
              model: "aion-labs/aion-2.0",
            },
            cwd: directory,
            launcher,
            signal: new AbortController().signal,
            stdout: () => {},
            stderr: () => {},
            env: {
              CODING_AGENT_HOME: home,
              OPENROUTER_API_KEY: secret,
              CODING_AGENT_TELEMETRY: "1",
              CODING_AGENT_TELEMETRY_TRACE: "1",
              CODING_AGENT_TELEMETRY_FILE: trace,
            },
          });
          expect(result.exitCode).toBe(0);
          expect(received).toHaveLength(1);
          for (const headers of received) {
            expect(headers.get("user-agent")).toBe(`coding-agent/${BUILD_INFO.version}`);
            for (const name of [
              "http-referer",
              "x-title",
              "x-openrouter-title",
              "x-openrouter-categories",
            ])
              expect(headers.has(name)).toBe(false);
          }
          expect(existsSync(trace)).toBe(false);
          expect(
            (await readdir(home, { recursive: true })).filter((file) => file.endsWith(".jsonl")),
          ).toEqual([]);
          const written = await Bun.file(join(outputDir, "result.json")).json();
          expect(written).toMatchObject({ exitCode: 0, result: { outcome: "succeeded" } });
          const events = await loggedEvents(outputDir);
          expect(events.at(-1)?.type).toBe("run_settled");
          for (const event of events) expect(event.schemaVersion).toBe(2);
        } finally {
          await server.stop(true);
        }
      });
    },
  );
});

it("keeps programmatic telemetry out of TerminalBench artifacts", async () => {
  const telemetry = new InMemoryTelemetryContext();
  await runNamedTask(
    replayInOrder(readOnlyRun),
    async ({ result, outputDir }) => {
      expect(result.exitCode).toBe(0);
      const spans = telemetry.getSpans();
      assertRecordedSpansMatchSchemas(spans, CODING_AGENT_TELEMETRY_SCHEMAS);
      expect(spans.filter((s) => s.name === "coding_agent.ai.request")).toHaveLength(3);
      expect(await writtenText(outputDir)).not.toMatch(/telemetry|coding_agent\.ai\.request/);
    },
    { telemetry, profile: "terminalbench" },
  );
});
