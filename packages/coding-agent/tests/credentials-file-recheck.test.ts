import { expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { saveApiKeyLogin } from "../src/credentials-file.ts";
import { runInteractive } from "../src/interactive.ts";
import { awaitIdle, type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { bunLikeShebang, withTemporaryDirectory } from "./support/process.ts";
import { type Respond, type SentRequest, withProvider } from "./support/recorded-provider.ts";

// ADR 0025 §9: a sign-in or sign-out in another process reaches an open Session before its next
// Agent Run and before it lists models.

const FIRST = "synthetic-openrouter-first-key";
const SECOND = "synthetic-openrouter-second-key";
const THIRD = "synthetic-openrouter-third-key";
const ENVIRONMENT_KEY = "synthetic-openrouter-environment-key";
const MODEL = { provider: "openrouter", id: "openai/gpt-4o-mini" } as const;
const signInElsewhere = join(import.meta.dir, "support", "sign-in-elsewhere.ts");

const keyOf = (request: SentRequest): string =>
  (request.headers.get("authorization") ?? "").replace(/^Bearer /u, "");

const chunk = (choice: object, rest: object = {}) =>
  `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 1, model: MODEL.id, choices: [{ index: 0, ...choice }], ...rest })}\n\n`;
const usage = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const stream = (body: string) =>
  new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });

// Ends the Coding Task with an answer that repeats the key of the request, so a key that the
// redactor did not learn would show in the TUI.
const answerWithKey: Respond = (request) =>
  stream(
    chunk({ delta: { role: "assistant", content: `Done with ${keyOf(request)}.` } }) +
      chunk({ delta: {}, finish_reason: "stop" }, usage),
  );

// One Tool Call, so that the Agent Run sends a second request.
const listFiles = () =>
  stream(
    chunk({
      delta: {
        role: "assistant",
        tool_calls: [
          { index: 0, id: "call-ls", type: "function", function: { name: "ls", arguments: "{}" } },
        ],
      },
    }) + chunk({ delta: {}, finish_reason: "tool_calls" }, usage),
  );

const noticesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
const outcomes = (tui: FakeTui) =>
  tui.latest().sessionView.filter((entry) => entry.kind === "outcome").length;
const submit = (tui: FakeTui, text: string) => tui.act("session.submit", { text, kind: "steer" });

async function runTask(tui: FakeTui, text: string): Promise<void> {
  const before = outcomes(tui);
  expect(await submit(tui, text)).toMatchObject({ ok: true });
  await waitFor(() => outcomes(tui) > before, "the Coding Task's outcome");
  await awaitIdle(tui);
}

// A real second process changes the Credentials File, as another Session would.
async function elsewhere(home: string, key: string): Promise<void> {
  const child = Bun.spawn([...bunLikeShebang, signInElsewhere, home, MODEL.provider, key], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`the other process exited with ${code}: ${out}${err}`);
}

async function listed(tui: FakeTui) {
  const reply = await tui.act("model.list", {});
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return {
    available: reply.models.find(
      ({ provider, id }) => provider === MODEL.provider && id === MODEL.id,
    )?.available,
    label: reply.providers.find(({ provider }) => provider === MODEL.provider)?.label,
  };
}

// Opens a Session on OpenRouter with the first key saved, runs `drive`, then quits.
async function withSession(
  directory: string,
  environment: Record<string, string>,
  drive: (tui: FakeTui, home: string) => Promise<void>,
): Promise<void> {
  const repoRoot = join(directory, "repo");
  const home = join(directory, "home");
  await mkdir(repoRoot);
  const saved = await saveApiKeyLogin(home, MODEL.provider, FIRST);
  if (!saved.ok) throw new Error(JSON.stringify(saved));
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const tui = fakeTui();
  const printed: string[] = [];
  const ready = Promise.withResolvers<void>();
  const exit = runInteractive({
    args: { model: MODEL, repoRoot, approvalPolicy: "ask" },
    cwd: repoRoot,
    env: {
      CODING_AGENT_HOME: home,
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(directory, "cache"),
      ...environment,
    },
    userHome: directory,
    stdout: (text) => printed.push(text),
    stderr: (text) => printed.push(text),
    signal: new AbortController().signal,
    isTerminal: true,
    launcher: launcher.launcher,
    render: tui.render,
    onReady: () => ready.resolve(),
    openBrowser: () => undefined,
  });
  // A refused startup fails at once instead of timing out inside withProvider.
  await Promise.race([
    ready.promise,
    exit.then((code) => {
      throw new Error(`exited with ${code}: ${printed.join("")}`);
    }),
  ]);
  await drive(tui, home);
  expect((await tui.act("app.quit", { discard: 0 })).ok).toBe(true);
  expect(await exit).toBe(0);
}

it("uses a key that another process saved for the next run and refuses a run after its sign-out", async () => {
  await withTemporaryDirectory(async (directory) => {
    await withProvider(answerWithKey, async (sent) => {
      await withSession(directory, {}, async (tui, home) => {
        await runTask(tui, "first");
        await elsewhere(home, SECOND);
        await runTask(tui, "second");
        expect(sent.map(keyOf)).toEqual([FIRST, SECOND]);
        // The redactor learned the new key before the run sent it.
        expect(JSON.stringify(tui.latest())).not.toContain(SECOND);

        await elsewhere(home, "--logout");
        expect(await listed(tui)).toMatchObject({ available: false });
        const refused = await submit(tui, "third");
        expect(refused).toMatchObject({ ok: false, reason: { code: "failed" } });
        expect(JSON.stringify(refused)).toContain("no credential");
        expect(sent).toHaveLength(2);
      });
    });
  });
}, 60_000);

it("falls back to the environment key after a sign-out elsewhere, and an open run keeps its key", async () => {
  await withTemporaryDirectory(async (directory) => {
    let signInDuringRun: (() => Promise<void>) | undefined;
    const respond: Respond = async (request) => {
      const during = signInDuringRun;
      if (during === undefined) return answerWithKey(request);
      signInDuringRun = undefined;
      await during();
      return listFiles();
    };
    await withProvider(respond, async (sent) => {
      await withSession(directory, { OPENROUTER_API_KEY: ENVIRONMENT_KEY }, async (tui, home) => {
        await runTask(tui, "first");
        await elsewhere(home, "--logout");
        expect(await listed(tui)).toEqual({ available: true, label: "OPENROUTER_API_KEY" });
        await runTask(tui, "second");
        await elsewhere(home, SECOND);
        // The sign-in lands while the run waits for its first answer. Listing the models then
        // uses the new file, and the run still sends its second request with the key it opened
        // with.
        signInDuringRun = async () => {
          await elsewhere(home, THIRD);
          expect(await listed(tui)).toMatchObject({ available: true, label: "signed in" });
        };
        await runTask(tui, "third");
        await runTask(tui, "fourth");
        expect(sent.map(keyOf)).toEqual([FIRST, ENVIRONMENT_KEY, SECOND, SECOND, THIRD]);
        expect(noticesOf(tui.latest()).join("\n")).not.toContain("credentials.json");
        expect(JSON.stringify(tui.latest())).not.toContain(THIRD);
      });
    });
  });
}, 60_000);
