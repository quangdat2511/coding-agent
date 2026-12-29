import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Readable } from "node:stream";
import {
  type AgentContext,
  type AnyMessage,
  agent,
  type ClientCapabilities,
  methods,
  ndJsonStream,
  RequestError,
  type Stream,
} from "@agentclientprotocol/sdk";
import { BUILD_INFO } from "../build-info.ts";
import type { ExitCode } from "../exit-codes.ts";
import { listSessions } from "../session-list.ts";
import { createSessionLocks } from "../session-lock.ts";
import { codingAgentHome } from "../sessions-folder.ts";
import { type AcpSession, createAcpSession, detailed } from "./acp-session.ts";
import type { RpcUpdate } from "./rpc-child.ts";
import { ChildEnded, startRpcChild } from "./rpc-client.ts";

type Env = Readonly<Record<string, string | undefined>>;

const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.includes("~BUN");

const selfCommand = (): readonly string[] =>
  compiled
    ? [process.execPath]
    : [process.execPath, "--no-env-file", "--config=/dev/null", "--no-install", Bun.main];

async function signIn(env: Env, cwd: string): Promise<ExitCode> {
  const source = env.CDA552_SIGN_IN_FROM;
  if (source === undefined) {
    process.stderr.write("This stand-in needs CDA552_SIGN_IN_FROM.\n");
    return 2;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write("Stand-in for signing in to a Model Provider.\n\n");
  await terminal.question("Press Enter to sign in, or Ctrl+C to give up: ");
  terminal.close();
  const home = codingAgentHome(env, cwd);
  mkdirSync(home, { recursive: true });
  for (const name of ["models.json", "settings.json"])
    copyFileSync(join(source, name), join(home, name));
  process.stdout.write("\nSigned in.\n");
  return 0;
}

function createLog(env: Env) {
  const folder = env.CDA552_LOGS;
  if (folder === undefined) return () => undefined;
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `acp-${new Date().toISOString().replaceAll(":", "-")}.jsonl`);
  return (channel: string, value: unknown): void => {
    appendFileSync(path, `${JSON.stringify({ at: Date.now(), channel, value })}\n`);
  };
}

function logged(stream: Stream, log: (channel: string, value: unknown) => void): Stream {
  const tap = (channel: string) =>
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        log(channel, message);
        controller.enqueue(message);
      },
    });
  const outgoing = tap("agent>editor");
  void outgoing.readable.pipeTo(stream.writable).catch(() => undefined);
  return {
    readable: stream.readable.pipeThrough(tap("editor>agent")),
    writable: outgoing.writable,
  };
}

export async function runAcpAgent(
  argv: readonly string[],
  cwd: string,
  env: Env,
): Promise<ExitCode | "tui"> {
  if (argv.includes("--login-tui")) return "tui";
  if (argv.includes("--login")) return await signIn(env, cwd);
  console.log = console.error;
  const log = createLog(env);
  const home = codingAgentHome(env, cwd);
  const sessions = new Map<string, AcpSession>();
  let capabilities: ClientCapabilities = {};

  const early = new Map<string, readonly RpcUpdate[]>();

  const start = async (
    client: AgentContext,
    root: string,
    saved?: { readonly id: string; readonly history: boolean },
  ): Promise<AcpSession> => {
    const command = [
      ...selfCommand(),
      "rpc",
      ...argv,
      ...(saved === undefined ? [] : ["--session", saved.id]),
    ];
    let session: AcpSession | undefined;
    const held: RpcUpdate[] = [];
    const childFor = (onUpdate: (update: RpcUpdate) => void) => {
      const channel = `child ${saved?.id ?? "new"}`;
      return startRpcChild({
        command,
        cwd: root,
        env,
        onUpdate,
        log: (direction, value) => log(`${channel} ${direction}`, value),
      });
    };
    const child = childFor((update) => {
      if (session === undefined) held.push(update);
      else session.receive(update);
    });
    try {
      const { state, commands } = await child.initialize({ history: saved?.history ?? false });
      const models = await child.act("model.list", {});
      if (state.session.model === undefined && !models.models.some(({ available }) => available)) {
        await child.close();
        throw RequestError.authRequired(
          undefined,
          "Sign in to a Model Provider to use Coding Agent.",
        );
      }
      session = createAcpSession({
        client,
        capabilities,
        state,
        commands,
        models,
        child,
        restart: async (onUpdate) => {
          const next = startRpcChild({
            command: [...selfCommand(), "rpc", ...argv, "--session", state.session.id],
            cwd: root,
            env,
            onUpdate,
            log: (direction, value) => log(`child ${state.session.id} ${direction}`, value),
          });
          await next.initialize({ history: false });
          return next;
        },
      });
    } catch (error) {
      if (!(error instanceof ChildEnded)) throw error;
      const { stderr } = error.exit;
      const message = (stderr.replace(/^coding-agent: /, "").split("\nusage:")[0] ?? "").trim();
      if (saved !== undefined && /no saved Session|not found|no Session/i.test(message)) {
        throw RequestError.sessionNotFound(saved.id);
      }
      throw detailed(message || error.message);
    }
    sessions.set(session.id, session);
    if (saved?.history === true) for (const update of held) session.receive(update);
    else early.set(session.id, held);
    return session;
  };

  const sessionOf = (id: string): AcpSession => {
    const session = sessions.get(id);
    if (session === undefined) throw RequestError.sessionNotFound(id);
    return session;
  };

  const opened = (session: AcpSession) => {
    const { configOptions } = session;
    setTimeout(() => {
      for (const update of early.get(session.id) ?? []) session.receive(update);
      early.delete(session.id);
      session.opened();
    }, 0);
    return configOptions;
  };

  const app = agent({ name: "coding-agent" })
    .onRequest(methods.agent.initialize, ({ params }) => {
      capabilities = params.clientCapabilities ?? {};
      const terminalSignIn = capabilities.auth?.terminal === true;
      return {
        protocolVersion: 1,
        agentInfo: { name: "coding-agent", title: "Coding Agent", version: BUILD_INFO.version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
          sessionCapabilities: { list: {}, close: {}, resume: {} },
        },
        authMethods: terminalSignIn
          ? [
              {
                type: "terminal" as const,
                id: "sign-in",
                name: "Sign in (stand-in)",
                description: "Prototype: pretends to sign in to a Model Provider",
                args: ["--login"],
              },
              {
                type: "terminal" as const,
                id: "sign-in-tui",
                name: "Open Coding Agent to sign in",
                description: "Runs Coding Agent in the terminal, where /login works",
                args: ["--login-tui"],
              },
            ]
          : [],
      };
    })
    .onRequest(methods.agent.authenticate, () => ({}))
    .onRequest(methods.agent.session.new, async ({ params, client }) => {
      const session = await start(client, params.cwd);
      return { sessionId: session.id, configOptions: opened(session) };
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      const session = await start(client, params.cwd, { id: params.sessionId, history: true });
      return { configOptions: opened(session) };
    })
    .onRequest(methods.agent.session.resume, async ({ params, client }) => {
      const session = await start(client, params.cwd, { id: params.sessionId, history: false });
      return { configOptions: opened(session) };
    })
    .onRequest(methods.agent.session.list, async ({ params }) => {
      const root = params.cwd ?? cwd;
      const saved = await listSessions(createSessionLocks({ home, repoRoot: root }));
      return {
        sessions: saved
          .filter(({ status }) => status.kind !== "damaged" && status.kind !== "newer")
          .map(({ id, name, lastActivity }) => ({
            sessionId: id,
            cwd: root,
            title: name ?? null,
            updatedAt: new Date(lastActivity).toISOString(),
          })),
      };
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      const session = sessionOf(params.sessionId);
      sessions.delete(params.sessionId);
      await session.close();
      return {};
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => ({
      configOptions: await sessionOf(params.sessionId).setOption(params.configId, params.value),
    }))
    .onRequest(methods.agent.session.prompt, ({ params }) =>
      sessionOf(params.sessionId).prompt(params.prompt),
    )
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      sessions.get(params.sessionId)?.cancel();
    });

  const output = new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise((resolve, reject) => {
        process.stdout.write(chunk, (error) => (error ? reject(error) : resolve()));
      }),
  });
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const connection = app.connect(logged(ndJsonStream(output, input), log));
  await connection.closed;
  await Promise.all([...sessions.values()].map((session) => session.close()));
  return 0;
}
