import { join } from "node:path";
import {
  type ClientCapabilities,
  type ClientContext,
  client,
  methods,
  ndJsonStream,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { BASE, DEMO, PORT, setUpDemo } from "./demo.ts";
import { startScriptedModel } from "./scripted-model.ts";

const program = process.argv[2] ?? "coding-agent";
const only = process.argv[3];
const UNKNOWN = "6f1c1c1e-0000-4000-8000-000000000000";

const ZED: ClientCapabilities = {
  fs: { readTextFile: true, writeTextFile: true },
  terminal: true,
  auth: { terminal: true },
  session: { compaction: {}, configOptions: { boolean: {} }, notices: {} },
  elicitation: { form: {}, url: {} },
  _meta: { terminal_output: true, "terminal-auth": true },
};

interface Seen {
  readonly at: number;
  readonly sessionId: string;
  readonly update: SessionUpdate;
}

const failures: string[] = [];
const check = (name: string, passed: boolean, detail: unknown = ""): void => {
  if (!passed) failures.push(name);
  console.log(`${passed ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}`);
};

function start(name: string) {
  const child = Bun.spawn([join(BASE, "bin", name), "acp"], {
    cwd: DEMO,
    stdio: ["pipe", "pipe", "inherit"],
    detached: true,
  });
  const seen: Seen[] = [];
  const asked: RequestPermissionRequest[] = [];
  const forms: unknown[] = [];
  const held = new Set<string>();
  const began = performance.now();
  const app = client({ name: "drive" })
    .onNotification(methods.client.session.update, ({ params }) => {
      seen.push({
        at: Math.round(performance.now() - began),
        sessionId: params.sessionId,
        update: params.update,
      });
    })
    .onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
      asked.push(params);
      const cancelled = new Promise<undefined>((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      );
      const session = params.options.find(({ optionId }) => optionId === "trust_session");
      const optionId = await (held.has(params.sessionId)
        ? cancelled
        : (session ?? params.options[0])?.optionId);
      return {
        outcome:
          optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId },
      };
    })
    .onRequest(methods.client.elicitation.create, ({ params }) => {
      forms.push(params);
      return { action: "accept", content: { answer: "debug" } };
    });
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      child.stdin.write(chunk);
      child.stdin.flush();
    },
  });
  const run = <T>(work: (agent: ClientContext) => Promise<T>): Promise<T> =>
    app.connectWith(ndJsonStream(output, child.stdout), async (agent) => await work(agent));
  return { child, seen, asked, forms, held, run };
}

const kinds = (seen: readonly Seen[]): string =>
  Object.entries(
    seen.reduce<Record<string, number>>((all, { update }) => {
      all[update.sessionUpdate] = (all[update.sessionUpdate] ?? 0) + 1;
      return all;
    }, {}),
  )
    .map(([kind, count]) => `${kind} x${count}`)
    .join(", ");

const spoken = (seen: readonly Seen[]): string =>
  seen
    .flatMap(({ update }) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? [update.content.text]
        : [],
    )
    .join("");

const descendants = (pid: number): string => {
  const { stdout } = Bun.spawnSync(["pgrep", "-P", String(pid)]);
  return stdout.toString().trim();
};

const messageOf = (error: unknown): string => {
  const { code, message, data } = error as { code?: number; message?: string; data?: unknown };
  return `${code} ${message} ${JSON.stringify(data) ?? ""}`;
};

setUpDemo();
let model: ReturnType<typeof startScriptedModel> | undefined;
try {
  model = startScriptedModel({ port: PORT, demo: DEMO });
} catch {
  console.log("Using the scripted model that already runs.");
}

const main = start(program);

async function thread(agent: ClientContext, name: string) {
  const began = performance.now();
  const { sessionId, configOptions } = await agent.request(methods.agent.session.new, {
    cwd: DEMO,
    mcpServers: [],
  });
  check(`${name}: session/new`, sessionId !== "", `${Math.round(performance.now() - began)} ms`);
  const own = () => main.seen.filter((entry) => entry.sessionId === sessionId);
  const prompt = async (look: string, text = `/look-${look}`) => {
    const from = own().length;
    const askedFrom = main.asked.length;
    const started = performance.now();
    const outcome = await agent
      .request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] })
      .then(({ stopReason }) => stopReason as string, messageOf);
    const seen = own().slice(from);
    const took = Math.round(performance.now() - started);
    console.log(`     ${name} ${look}: ${outcome} in ${took} ms, ${kinds(seen)}`);
    const asked = main.asked.slice(askedFrom).filter((entry) => entry.sessionId === sessionId);
    return { outcome, seen, asked };
  };
  const cancel = () => agent.notify(methods.agent.session.cancel, { sessionId });
  return { sessionId, configOptions, own, prompt, cancel };
}

const groups: Readonly<Record<string, (agent: ClientContext) => Promise<void>>> = {
  async looks(agent) {
    const { prompt } = await thread(agent, "looks");
    const text = await prompt("text");
    check("text ends the turn", text.outcome === "end_turn");
    check("reasoning is streamed", kinds(text.seen).includes("agent_thought_chunk"));
    check("no marker leaks", !spoken(text.seen).includes("think>>"));
    const tools = await prompt("tools");
    check("four tool calls", kinds(tools.seen).includes("tool_call x4"), tools.outcome);
    const edit = await prompt("edit");
    const diff = edit.asked[0]?.toolCall.content?.[0];
    check("the Approval carries a diff", diff?.type === "diff", edit.outcome);
    await prompt("write");
    const compact = await prompt("compact", "/compact");
    check("compaction is shown", kinds(compact.seen).includes("compaction_update"));
  },
  async queue(agent) {
    const { prompt } = await thread(agent, "queue");
    const first = prompt("bash");
    await Bun.sleep(500);
    const second = prompt("tools");
    const { outcome, seen } = await first;
    const outputs = seen.filter(({ update }) => "_meta" in update && update._meta);
    check("live terminal output", outputs.length > 5, `${outputs.length} updates`);
    check("a second prompt waits", outcome === "end_turn", outcome);
    check("the second prompt then runs", (await second).outcome === "end_turn");
  },
  async failures(agent) {
    const { prompt } = await thread(agent, "failures");
    const fail = await prompt("fail");
    check("failed tool calls do not end the turn", fail.outcome === "end_turn", fail.outcome);
    const error = await prompt("error");
    check("a model failure is an error", error.outcome.startsWith("-32603"), error.outcome);
    check("a failure leaves a line", spoken(error.seen).includes("Failed:"));
    await prompt("expired");
    await prompt("cutoff");
    const limit = await prompt("limit");
    check("the Run Limit has a stop reason", limit.outcome === "max_turn_requests", limit.outcome);
    check("the Run Limit leaves a line", spoken(limit.seen).includes("Failed:"));
  },
  async cancels(agent) {
    const { prompt, cancel, sessionId } = await thread(agent, "cancels");
    const long = prompt("long");
    await Bun.sleep(1_000);
    await cancel();
    const stopped = await long;
    check("cancel ends the turn", stopped.outcome === "cancelled");
    check("a stop leaves a line", spoken(stopped.seen).trimEnd().endsWith("*Stopped.*"));
    main.held.add(sessionId);
    const open = prompt("edit");
    await Bun.sleep(1_000);
    await cancel();
    check("cancel closes an open Approval", (await open).outcome === "cancelled");
    main.held.delete(sessionId);
    const early = prompt("text");
    await cancel();
    check("cancel right after the prompt", (await early).outcome === "cancelled");
  },
  async dialogs(agent) {
    const { prompt } = await thread(agent, "dialogs");
    await prompt("ask");
    check("a form is asked during the turn", main.forms.length === 1);
    const { outcome } = await prompt("dialogs");
    const atEnd = main.forms.length;
    await Bun.sleep(1_000);
    check("dialogs come after the turn ended", main.forms.length > atEnd, outcome);
  },
  async saved(agent) {
    const { prompt, sessionId } = await thread(agent, "saved");
    await prompt("tools");
    await prompt("edit");
    await prompt("error");
    const list = await agent.request(methods.agent.session.list, { cwd: DEMO });
    check(
      "session/list",
      list.sessions.some((entry) => entry.sessionId === sessionId),
    );
    await agent.request(methods.agent.session.close, { sessionId });
    const from = main.seen.length;
    const began = performance.now();
    await agent.request(methods.agent.session.load, { sessionId, cwd: DEMO, mcpServers: [] });
    const replayed = main.seen.slice(from).filter((entry) => entry.sessionId === sessionId);
    const took = Math.round(performance.now() - began);
    check("session/load", replayed.length > 0, `${took} ms, ${kinds(replayed)}`);
    check("the line is there after a reload", spoken(replayed).includes("Failed:"));
    const missing = await agent
      .request(methods.agent.session.load, { sessionId: UNKNOWN, cwd: DEMO, mcpServers: [] })
      .then(() => "opened", messageOf);
    check("an unknown Session", missing.startsWith("-32002"), missing);
  },
  async crash(agent) {
    const { prompt } = await thread(agent, "crash");
    const crash = await prompt("crash");
    check("a killed child fails the prompt", crash.outcome.startsWith("-32603"), crash.outcome);
    check("a crash leaves a line", spoken(crash.seen).includes("stopped unexpectedly here"));
    const again = await prompt("tools");
    check("the next prompt starts the child again", again.outcome === "end_turn", again.outcome);
  },
};

async function startsWithoutModel(name: string): Promise<void> {
  const probe = start(name);
  await probe.run(async (agent) => {
    await agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: ZED });
    const outcome = await agent
      .request(methods.agent.session.new, { cwd: DEMO, mcpServers: [] })
      .then(({ sessionId }) =>
        agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "hello" }],
        }),
      )
      .then(({ stopReason }) => stopReason as string, messageOf);
    console.log(`     ${name}: ${outcome}`);
  });
  probe.child.kill();
}

const others =
  only === undefined
    ? ["coding-agent-signed-out", "coding-agent-no-model"].map(startsWithoutModel)
    : [];

await main.run(async (agent) => {
  const hello = await agent.request(methods.agent.initialize, {
    protocolVersion: 1,
    clientCapabilities: ZED,
  });
  check("initialize", hello.protocolVersion === 1, JSON.stringify(hello.agentInfo));
  if (only !== undefined && groups[only] === undefined) {
    const { prompt, configOptions } = await thread(agent, only);
    console.log(`     options ${JSON.stringify(configOptions)}`);
    const { seen } = await prompt(only);
    for (const { at, update } of seen) console.log(at, JSON.stringify(update).slice(0, 400));
    return;
  }
  const first = await thread(agent, "trust");
  const trust = await first.prompt("trust", "hello");
  check("trust is asked first", trust.asked[0]?.toolCall.title === "Trust this repository?");
  const chosen = only === undefined ? Object.values(groups) : [groups[only]];
  await Promise.all(chosen.map((group) => group?.(agent)));
});
await Promise.all(others);

const children = descendants(main.child.pid);
console.log(`     children while the agent runs: ${children.replaceAll("\n", ", ")}`);
main.child.kill("SIGKILL");
await Bun.sleep(1_500);
const alive = children
  .split("\n")
  .filter((pid) => pid !== "" && Bun.spawnSync(["kill", "-0", pid]).exitCode === 0);
check("children end when the agent is killed", alive.length === 0, alive.join(", "));

console.log(failures.length === 0 ? "\nAll checks passed." : `\nFailed: ${failures.join("; ")}`);
await model?.stop(true);
process.exit(failures.length === 0 ? 0 : 1);
