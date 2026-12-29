import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { startScriptedModel } from "./scripted-model.ts";

export const PORT = Number(process.env.CDA552_PORT ?? 45_552);
export const BASE = process.env.CDA552_BASE ?? join(homedir(), ".cda-552-acp");
export const DEMO = join(BASE, "demo");
const HOME = join(BASE, "agent-home");
const SIGNED_OUT = join(BASE, "home-signed-out");
const NO_MODEL = join(BASE, "home-no-model");
const CLI = join(import.meta.dir, "../cli.ts");

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const model = (id: string, name: string) => ({
  id,
  name,
  contextWindow: 200_000,
  maxOutputTokens: 32_000,
  thinkingLevels: { low: "low", medium: "medium", high: "high", max: "max" },
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
});

const MODELS = {
  providers: {
    scripted: {
      name: "Scripted",
      variant: "chat_completions",
      baseUrl: `http://127.0.0.1:${PORT}`,
      models: [
        model("scripted-large", "Scripted Large"),
        model("scripted-small", "Scripted Small"),
      ],
    },
  },
};

const PROMPTS: Readonly<Record<string, readonly [string, string]>> = {
  all: ["Everything in one turn", "Show me everything."],
  text: ["Streamed text and reasoning", "Show me a streamed reply."],
  tools: ["Read, search and list files", "Have a look around this project."],
  edit: ["An edit that needs an Approval", "Change the greetings."],
  write: ["A new file that needs an Approval", "Write a short note."],
  bash: ["A slow command with live output", "Run the build."],
  fail: ["Tool calls that fail", "Try three things that cannot work."],
  ask: ["An Extension asks you something during the turn", "Ask me what you need to know."],
  long: ["A long answer, to press stop or send a second prompt", "Count to sixty."],
  error: ["The Model Provider answers with an error", "Say hello."],
  expired: ["The sign-in has expired", "Say hello."],
  cutoff: ["The answer is cut off", "Tell me a long story."],
  limit: ["The Run Limit is reached", "Keep listing files."],
  crash: ["The thread's process is killed during the turn", "Run a command."],
};

const EXTENSION = `import { defineExtension, Type } from "@coding-agent/coding-agent/extensions";

export default defineExtension({
  id: "demo",
  setup(api) {
    api.registerCommand("look-dialogs", {
      description: "An Extension Command that asks one question of each kind",
      async handler(_args, ctx) {
        const build = await ctx.ui.select("Which build should I make?", [
          { value: "debug", label: "Debug", description: "Fast to build" },
          { value: "release", label: "Release", description: "Slow to build, fast to run" },
        ]);
        const clean = await ctx.ui.confirm("Delete the old build first?", "This removes the dist folder.");
        const name = await ctx.ui.input("Name this build", "for example nightly-42");
        const notes = await ctx.ui.editor("Release notes", "- First line\\n- Second line");
        ctx.ui.notify(\`Answers: \${build}, \${clean}, \${name}, \${JSON.stringify(notes)}\`, "info");
      },
    });
    api.registerCommand("look-notice", {
      description: "Three notices that arrive after the turn has ended",
      async handler(_args, ctx) {
        for (const level of ["info", "warning", "error"] as const) {
          await Bun.sleep(1500);
          ctx.ui.notify(\`This is a notice of level \${level}.\`, level);
        }
      },
    });
    api.registerCommand("look-crash-idle", {
      description: "The thread's process is killed while nothing runs",
      handler() {
        setTimeout(() => process.kill(process.pid, "SIGKILL"), 1500);
      },
    });
    api.registerTool({
      name: "ask_person",
      description: "Asks the person a question",
      parameters: Type.Object({ question: Type.String() }),
      mutation: "read_only",
      async execute(prepared, ctx) {
        const { question } = prepared.input as { question: string };
        const answer = await ctx.ui.select(question, ["staging", "production"]);
        return { isError: false, content: answer ?? "no answer" };
      },
    });
  },
});
`;

const TOUR = `# Look at Coding Agent in Zed

Open a thread: the sparkle icon at the bottom left, then + at the top right of that panel,
then "Coding Agent". Type the command of a step and press Enter. Press Allow when a card asks.

If something feels wrong, write it after "Notes". This file saves by itself.


1. /look-all
   Press Trust first. Then come file reads, an edit, a slow command, three failures and a
   streamed reply.
   Notes:

2. /look-long
   While it counts, send any second message. Then press stop, and then Send Now.
   Notes:

3. /look-edit
   Press stop while the card is open.
   Notes:

4. /look-error
   The Model Provider fails.
   Notes:

5. A second thread: + and "Coding Agent", then /look-crash and Allow.
   The command kills the process of this thread. Then go back to the first thread and send "hello".
   Notes:

6. Signed out: + and "Coding Agent (signed out)".
   Press "Sign in (stand-in)", press Enter in the terminal, then send "hello".
   Notes:

7. No model: + and "Coding Agent (no model)", then send "hello".
   Pick a model in the menu near the message box and send "hello" again.
   Notes:
`;

const VSCODE = `# The same agent in VS Code

Click the Patchbay icon in the bar on the left, then + for a new session with "Coding Agent".

1. /look-all
   Press Allow each time it asks.

2. /look-long
   While it counts, send any second message. Then press stop.

3. /look-error

If something feels wrong, write it here. This file saves by itself.

Notes:
`;

function setUpVsCode(): void {
  const user = join(BASE, "vscode/User");
  put(
    join(user, "settings.json"),
    json({
      "telemetry.telemetryLevel": "off",
      "update.mode": "none",
      "extensions.autoUpdate": false,
      "extensions.ignoreRecommendations": true,
      "workbench.startupEditor": "none",
      "chat.disableAIFeatures": true,
      "files.autoSave": "afterDelay",
    }),
  );
  const state = join(user, "globalStorage/solutionsunity.acp-patchbay/state.json");
  if (existsSync(state)) return;
  put(
    state,
    json({
      "acpPatchbay.agentConfigs": [
        {
          id: "coding-agent",
          name: "Coding Agent",
          command: join(BASE, "bin/coding-agent"),
          args: ["acp"],
          autoConnect: true,
          defaults: {},
          origin: null,
          link: null,
          previous: null,
          lastSeenVersion: null,
        },
      ],
      "acpPatchbay.writeScopeMachine": [{ location: { kind: "alwaysAsk" }, on: true }],
    }),
  );
}

export function setUpDemo(): void {
  setUpVsCode();
  put(
    join(DEMO, "src/greeter.ts"),
    "export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n\n" +
      "export function sayBye(name: string): string {\n  return `Goodbye, ${name}.`;\n}\n",
  );
  put(
    join(DEMO, "src/main.ts"),
    'import { greet, sayBye } from "./greeter.ts";\n\nconsole.log(greet("Zed"));\nconsole.log(sayBye("Zed"));\n',
  );
  put(join(DEMO, "README.md"), "# Demo\n\nA small project to look at Coding Agent in an editor.\n");
  put(join(DEMO, ".coding-agent/settings.json"), json({ steeringMode: "all" }));
  if (!existsSync(join(DEMO, "TOUR.md"))) put(join(DEMO, "TOUR.md"), TOUR);
  if (!existsSync(join(DEMO, "VSCODE.md"))) put(join(DEMO, "VSCODE.md"), VSCODE);
  if (!existsSync(join(DEMO, ".git"))) {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", DEMO, ...args]);
    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "demo");
  }

  put(join(HOME, "models.json"), json(MODELS));
  put(
    join(HOME, "settings.json"),
    json({
      defaultModel: "scripted/scripted-large",
      compaction: { keptMessagesBudget: 300 },
    }),
  );
  put(join(NO_MODEL, "models.json"), json(MODELS));
  mkdirSync(SIGNED_OUT, { recursive: true });
  put(join(HOME, "extensions/demo.ts"), EXTENSION);
  for (const [name, [description, prompt]] of Object.entries(PROMPTS)) {
    const body = `---\ndescription: ${description}\n---\n${prompt}\n\n[scenario: ${name}]\n`;
    put(join(HOME, `prompts/look-${name}.md`), body);
  }

  const source = `"${process.execPath}" --no-env-file --config=/dev/null --no-install "${CLI}"`;
  const starter = (name: string, program: string, home: string): void => {
    const path = join(BASE, "bin", name);
    put(
      path,
      [
        "#!/bin/sh",
        `export CODING_AGENT_HOME="${home}"`,
        `export CDA552_LOGS="${join(BASE, "logs", name)}"`,
        `export CDA552_SIGN_IN_FROM="${HOME}"`,
        `exec ${program} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(path, 0o755);
  };
  starter("coding-agent", source, HOME);
  starter("coding-agent-compiled", `"${join(BASE, "bin/coding-agent-executable")}"`, HOME);
  starter("coding-agent-signed-out", source, SIGNED_OUT);
  starter("coding-agent-no-model", source, NO_MODEL);

  const server = (name: string) => ({
    type: "custom",
    command: join(BASE, "bin", name),
    args: ["acp"],
    env: {},
  });
  put(
    join(BASE, "zed/config/settings.json"),
    json({
      telemetry: { diagnostics: false, metrics: false },
      auto_update: false,
      autosave: { after_delay: { milliseconds: 1000 } },
      restore_on_startup: "none",
      auto_install_extensions: { html: false },
      suggest_extensions: false,
      enable_language_server: false,
      edit_predictions: { provider: "none" },
      agent_servers: {
        "Coding Agent": server("coding-agent"),
        "Coding Agent (signed out)": server("coding-agent-signed-out"),
        "Coding Agent (no model)": server("coding-agent-no-model"),
        "Coding Agent (compiled)": server("coding-agent-compiled"),
      },
    }),
  );
}

if (import.meta.main) {
  if (process.argv.includes("--reset")) {
    for (const folder of [DEMO, HOME, SIGNED_OUT, NO_MODEL, join(BASE, "logs")])
      rmSync(folder, { recursive: true, force: true });
  }
  setUpDemo();
  startScriptedModel({ port: PORT, demo: DEMO, log: (line) => console.log(line) });
  console.log(`The scripted model listens on port ${PORT}. Open the demo in Zed with:`);
  console.log(`  zed --foreground --user-data-dir ${join(BASE, "zed")} ${DEMO} ${DEMO}/TOUR.md`);
}
