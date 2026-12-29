import { readFileSync } from "node:fs";
import { join } from "node:path";

interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content?: unknown;
}

interface Call {
  readonly name: string;
  readonly input: object;
}

interface Reply {
  readonly reasoning?: string;
  readonly text?: string;
  readonly calls?: readonly Call[];
  readonly paceMs?: number;
  readonly finish?: "stop" | "length";
  readonly httpStatus?: number;
}

const REASONING =
  "The person wants to see how a reply looks while it is being written. I should think for a " +
  "moment, so that this block is visible, and then answer with a heading, a list, a code block " +
  "and a table. The project is small, so there is no need to read any file first.";

const MARKDOWN = `## A streamed reply

This text arrives **in small pieces**, the way a real model sends it. It has:

- a list with \`inline code\`
- a link to a file: [src/greeter.ts](src/greeter.ts)
- a longer line, to see how the editor wraps text while more of it is still arriving at the end

\`\`\`ts
export function greet(name: string): string {
  return \`Hello, \${name}!\`;
}
\`\`\`

| Tool | Asks first |
| --- | --- |
| \`read\` | no |
| \`edit\` | yes |

That is the end of the reply.`;

const LONG = Array.from(
  { length: 60 },
  (_, index) =>
    `${index + 1}. This is line ${index + 1} of a long answer, so there is time to press stop.`,
).join("\n");

const greeter = (demo: string): string => readFileSync(join(demo, "src/greeter.ts"), "utf8");

function editCall(demo: string): Call {
  const welcome = greeter(demo).includes("Welcome");
  const [from, to] = welcome ? ["Welcome", "Hello"] : ["Hello", "Welcome"];
  const [fromBye, toBye] = welcome ? ["See you soon", "Goodbye"] : ["Goodbye", "See you soon"];
  return {
    name: "edit",
    input: {
      path: "src/greeter.ts",
      edits: [
        { oldText: `return \`${from}, \${name}!\`;`, newText: `return \`${to}, \${name}!\`;` },
        {
          oldText: `return \`${fromBye}, \${name}.\`;`,
          newText: `return \`${toBye}, \${name}.\`;`,
        },
      ],
    },
  };
}

const SLOW_COMMAND =
  'for i in $(seq 1 12); do echo "step $i of 12: building module $i"; sleep 0.5; done; ' +
  "printf '\\033[32mall modules built\\033[0m\\n'";

type Scenario = (step: number, demo: string) => Reply;

const EVERYTHING: readonly (readonly [string, number])[] = [
  ["tools", 0],
  ["tools", 1],
  ["edit", 0],
  ["bash", 0],
  ["fail", 0],
  ["fail", 1],
  ["fail", 2],
  ["fail", 3],
  ["text", 0],
];

const SCENARIOS: Readonly<Record<string, Scenario>> = {
  all: (step, demo) => {
    const [name, at] = EVERYTHING[step] ?? ["text", 0];
    return SCENARIOS[name]?.(at, demo) ?? { text: "Done." };
  },
  text: () => ({ reasoning: REASONING, text: MARKDOWN, paceMs: 35 }),
  tools: (step) =>
    [
      {
        reasoning: "I should look at the project before I say anything about it.",
        text: "I'll look at the project first.",
        calls: [
          { name: "ls", input: {} },
          { name: "read", input: { path: "src/greeter.ts" } },
        ],
      },
      {
        calls: [
          { name: "grep", input: { pattern: "greet", path: "src" } },
          { name: "find", input: { pattern: "*.ts" } },
        ],
      },
      { text: "The project has one module, `src/greeter.ts`, and `src/main.ts` calls it." },
    ][step] ?? { text: "Done." },
  edit: (step, demo) =>
    step === 0
      ? { text: "I'll change both greetings.", calls: [editCall(demo)] }
      : { text: "I changed both greetings in `src/greeter.ts`." },
  write: (step) =>
    step === 0
      ? {
          text: "I'll add a short note.",
          calls: [
            {
              name: "write",
              input: {
                path: "notes/today.md",
                content: `# Notes\n\n- Written at ${new Date().toLocaleTimeString("en-GB")}\n- The greeter has two functions\n`,
              },
            },
          ],
        }
      : { text: "I wrote `notes/today.md`." },
  bash: (step) =>
    step === 0
      ? { text: "I'll run the build.", calls: [{ name: "bash", input: { command: SLOW_COMMAND } }] }
      : { text: "The build finished with no errors." },
  fail: (step) =>
    [
      {
        text: "Three tool calls that fail, and one that works.",
        calls: [{ name: "read", input: { path: "src/missing.ts" } }],
      },
      {
        calls: [
          {
            name: "edit",
            input: {
              path: "src/greeter.ts",
              edits: [{ oldText: "this text is not in the file", newText: "x" }],
            },
          },
        ],
      },
      { calls: [{ name: "ls", input: { path: "src" } }] },
      {
        calls: [
          {
            name: "bash",
            input: {
              command:
                'echo "2 tests ran"; echo "FAIL src/greeter.test.ts: expected Hello, got Welcome" >&2; exit 1',
            },
          },
        ],
      },
      { text: "Three failed and one worked, as planned." },
    ][step] ?? { text: "Done." },
  error: () => ({ httpStatus: 500 }),
  expired: () => ({ httpStatus: 401 }),
  cutoff: () => ({
    text: "This answer stops in the middle because the model ran out of",
    paceMs: 40,
    finish: "length",
  }),
  long: () => ({ text: LONG, paceMs: 120 }),
  limit: (step) => ({
    text: `Step ${step + 1}. `,
    calls: [{ name: "ls", input: { path: "src" } }],
    paceMs: 1,
  }),
  ask: (step) =>
    step === 0
      ? {
          text: "I need a decision from you.",
          calls: [{ name: "ask_person", input: { question: "Which environment should I use?" } }],
        }
      : { text: "Thanks, I'll use that." },
  crash: (step) =>
    step === 0
      ? {
          text: "Allow this command to end the process of this thread in the middle of its work.",
          calls: [{ name: "bash", input: { command: "sleep 1; kill -9 $PPID; sleep 5" } }],
        }
      : { text: "The process is still running." },
};

const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? "").join("")
      : "";

function replyTo(messages: readonly ChatMessage[], demo: string): Reply {
  const system = contentText(messages[0]?.content);
  if (system.startsWith("Name this coding conversation")) {
    const prompt = contentText(messages.at(-1)?.content);
    const scenario = /\[scenario: (\S+)\]/.exec(prompt)?.[1];
    return { text: scenario === undefined ? "Chat with the demo" : `Look at ${scenario}` };
  }
  if (messages.some(({ content }) => contentText(content).includes("<conversation>"))) {
    return {
      text: "## Goal\nLook at Coding Agent inside an editor.\n\n## Progress\nThe demo prompts so far ran as expected.",
      paceMs: 60,
    };
  }
  let asked = -1;
  let scenario: string | undefined;
  messages.forEach((message, index) => {
    const found =
      message.role === "user" ? /\[scenario: (\S+)\]/.exec(contentText(message.content)) : null;
    const isPrompt = message.role === "user" && contentText(message.content) !== "";
    if (isPrompt) {
      asked = index;
      scenario = found?.[1];
    }
  });
  const step = messages.slice(asked + 1).filter(({ role }) => role === "assistant").length;
  const play = SCENARIOS[scenario ?? ""];
  if (play !== undefined) return play(step, demo);
  const said = contentText(messages[asked]?.content).trim().slice(0, 300);
  return { text: `This is a scripted model. You wrote:\n\n> ${said.replaceAll("\n", "\n> ")}` };
}

export function startScriptedModel(options: {
  readonly port: number;
  readonly demo: string;
  readonly log?: (line: string) => void;
}) {
  const { port, demo, log } = options;
  let calls = 0;
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
        return new Response("Not found", { status: 404 });
      }
      const body = (await request.json()) as { model: string; messages: ChatMessage[] };
      const reply = replyTo(body.messages, demo);
      log?.(`${new Date().toISOString()} ${body.model} ${JSON.stringify(reply).slice(0, 120)}`);
      if (reply.httpStatus !== undefined) {
        const message =
          reply.httpStatus === 401
            ? "Your sign-in has expired."
            : "The scripted model is overloaded.";
        return Response.json(
          { error: { message, type: "server_error" } },
          { status: reply.httpStatus },
        );
      }
      const encoder = new TextEncoder();
      const pace = reply.paceMs ?? 15;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (delta: object, finish: string | null = null, extra: object = {}): void => {
            const chunk = {
              id: "scripted",
              object: "chat.completion.chunk",
              created: 0,
              model: body.model,
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...extra,
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          };
          const pieces = (text: string): string[] => text.match(/\S+\s*|\s+/g) ?? [];
          try {
            if (reply.reasoning !== undefined) {
              send({ role: "assistant", content: "<<think>>" });
              for (const piece of pieces(reply.reasoning)) {
                if (request.signal.aborted) return;
                send({ content: piece, reasoning_content: piece });
                await Bun.sleep(pace);
              }
              send({ content: "<</think>>" });
            }
            for (const piece of pieces(reply.text ?? "")) {
              if (request.signal.aborted) return;
              send({ content: piece });
              await Bun.sleep(pace);
            }
            reply.calls?.forEach(({ name, input }, index) => {
              calls += 1;
              send({
                tool_calls: [
                  {
                    index,
                    id: `call_${process.pid}_${calls}`,
                    type: "function",
                    function: { name, arguments: JSON.stringify(input) },
                  },
                ],
              });
            });
            const finish = reply.finish ?? (reply.calls === undefined ? "stop" : "tool_calls");
            const prompt = Math.round(JSON.stringify(body.messages).length / 4) + 9_000;
            send({}, finish, {
              usage: {
                prompt_tokens: prompt,
                completion_tokens: 240,
                total_tokens: prompt + 240,
              },
            });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch {}
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
}
