import { expect, it } from "bun:test";
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { noModeBits, symlinksDisallowed } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const noSymlinks = await symlinksDisallowed();

function run(
  cwd: string,
  home: string,
  policy: "ask" | "auto-approve",
  options: {
    model?: string;
    env?: Record<string, string>;
    profile?: string;
    outputDir?: string;
    extension?: string;
  } = {},
) {
  return runProcess(
    [
      ...bunLikeShebang,
      bin,
      "run",
      "--task-file",
      "task.md",
      "--model",
      options.model ?? "google/gemini-2.5-flash",
      "--approval-policy",
      policy,
      "--output-dir",
      options.outputDir ?? "out",
      "--profile",
      options.profile ?? "default",
      ...(options.extension === undefined ? [] : ["--extension", options.extension]),
    ],
    { cwd, env: { CODING_AGENT_HOME: home, CODING_AGENT_OFFLINE: "1", ...options.env } },
  );
}

it.each(["ask", "auto-approve"] as const)(
  "refuses a malformed Credentials File before opening a run under %s",
  async (policy) => {
    await withTemporaryDirectory(async (cwd) => {
      const home = join(cwd, "home");
      const path = join(home, "credentials.json");
      await mkdir(home);
      await writeFile(path, "{synthetic-secret", { mode: 0o600 });
      const result = await run(cwd, home, policy);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(
        policy === "ask" ? `${path} is not valid JSON` : `${path} exists; sign-ins cannot be used`,
      );
      expect(result.stderr).not.toContain("synthetic-secret");
      expect(await readdir(cwd)).toEqual(["home"]);
      expect(await readdir(home)).toEqual(["credentials.json"]);
    });
  },
);

const model = "openrouter/openai/gpt-4o-mini";
const access = "synthetic-stored-access";
const xaiAccess = "synthetic-gated-access";
const refresh = "synthetic-gated-refresh";
const openrouter = { flow: "openrouter-pkce", kind: "permanent", access, obtainedAt: 1 };
const xai = {
  flow: "xai-device",
  kind: "expiring",
  access: xaiAccess,
  refresh,
  obtainedAt: 1,
  expires: 2,
};

const credentials = JSON.stringify({ version: 1, logins: { openrouter, xai } });
const disabledFlowNotice =
  "Ignored stored sign-ins for xai because their flows are disabled. " +
  "Other configured credential sources can still be used.";

// What `coding-agent models` says of OpenRouter's Provider Login, without any other credential.
async function listOpenrouter(cwd: string, home = cwd) {
  const { exitCode, stdout, stderr } = await runProcess(
    [...bunLikeShebang, bin, "models", "--provider", "openrouter", "--all", "--json"],
    { cwd, env: { CODING_AGENT_HOME: home } },
  );
  expect(stdout + stderr).not.toContain(access);
  const { models, problems } = JSON.parse(stdout);
  const { available, statusLabel, credentialStatus } = models[0];
  return { exitCode, stderr, problems, openrouter: { available, statusLabel, credentialStatus } };
}

const signedIn = {
  available: true,
  statusLabel: "signed in",
  credentialStatus: { state: "ready", source: "login", note: null, failure: null },
};

it.each([
  { name: "JSONC comments", content: `// comment\n${credentials}`, error: "is not valid JSON" },
  { name: "trailing commas", content: '{"version":1,"logins":{},}', error: "is not valid JSON" },
  {
    name: "duplicate provider ids",
    content: `{"version":1,"logins":{"openrouter":${JSON.stringify(openrouter)},"openrouter":{}}}`,
    error: "has a duplicate key",
  },
  {
    name: "an unsupported version",
    content: '{"version":2,"logins":{}}',
    error: "has an unsupported version",
  },
  {
    name: "a future root schema",
    content: '{"version":2,"entries":{},"newField":true}',
    error: "has an unsupported version",
  },
  {
    name: "invalid UTF-8",
    content: Uint8Array.of(0xc3, 0x28),
    error: "is not valid UTF-8",
  },
  {
    name: "an oversized file",
    content: " ".repeat(1024 * 1024 + 1),
    error: "is larger than 1 MiB",
  },
])("refuses $name without echoing file values", async ({ content, error }) => {
  await withTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "credentials.json");
    await writeFile(path, content, { mode: 0o600 });
    const result = await run(cwd, cwd, "ask", { model });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`${path} ${error}`);
    expect(result.stderr).not.toContain(access);
    expect(await readdir(cwd)).toEqual(["credentials.json"]);
  });
});

it.each([
  {
    name: "a forged subscription flag",
    content: JSON.stringify({
      version: 1,
      logins: { openrouter: { ...openrouter, subscriptionBacked: true } },
    }),
    provider: "openrouter",
  },
  {
    name: "pasted legacy API key shape",
    content: JSON.stringify({ version: 1, logins: { openrouter: { apiKey: access } } }),
    provider: "openrouter",
  },
  {
    name: "a flow under a different provider",
    content: JSON.stringify({ version: 1, logins: { google: openrouter } }),
    provider: "google",
  },
  {
    name: "an incomplete expiring entry",
    content: JSON.stringify({ version: 1, logins: { xai: { ...xai, refresh: undefined } } }),
    provider: "xai",
  },
])("isolates $name to that provider without echoing file values", async ({ content, provider }) => {
  await withTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "credentials.json");
    await writeFile(path, content, { mode: 0o600 });
    const result = await run(cwd, cwd, "ask", { model });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`Invalid Provider Login entry for ${provider}.`);
    expect(result.stderr).not.toContain(access);
    expect(await readdir(cwd)).toEqual(["credentials.json"]);
  });
});

it("refuses a nonregular Credentials File, including under the TerminalBench profile", async () => {
  await withTemporaryDirectory(async (cwd) => {
    await mkdir(join(cwd, "credentials.json"));
    const ask = await run(cwd, cwd, "ask");
    expect(ask.stderr).toContain("credentials.json is not a regular file");
    const automatic = await run(cwd, cwd, "auto-approve", { profile: "terminalbench" });
    expect(automatic.exitCode).toBe(2);
    expect(automatic.stderr).toContain("credentials.json exists; sign-ins cannot be used");
    expect(await readdir(cwd)).toEqual(["credentials.json"]);
  });
});

it.skipIf(noSymlinks)("follows a Credentials File symlink for ask and models", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const home = join(cwd, "home");
    const target = join(cwd, "linked-credentials.json");
    await mkdir(home);
    await writeFile(target, `\uFEFF${JSON.stringify({ version: 1, logins: { openrouter } })}`, {
      mode: 0o600,
    });
    await symlink(target, join(home, "credentials.json"));

    // Startup reaches task validation only when the symlink target provides the credential.
    const ask = await run(cwd, home, "ask", { model });
    expect(ask.exitCode).toBe(2);
    expect(ask.stderr).toContain("task.md");
    expect(ask.stderr).not.toContain("no credential");

    expect(await listOpenrouter(cwd, home)).toEqual({
      exitCode: 0,
      stderr: "",
      problems: [],
      openrouter: signedIn,
    });

    if (!noModeBits) {
      await chmod(target, 0o644);
      const exposed = await run(cwd, home, "ask", { model });
      expect(exposed.exitCode).toBe(2);
      expect(exposed.stderr).toContain("is readable by group or other");
    }
  });
});

it.skipIf(noSymlinks)(
  "refuses a dangling Credentials File symlink under auto-approve",
  async () => {
    await withTemporaryDirectory(async (cwd) => {
      await symlink(join(cwd, "missing.json"), join(cwd, "credentials.json"));
      const result = await run(cwd, cwd, "auto-approve");
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("credentials.json exists; sign-ins cannot be used");
      expect(await readdir(cwd)).toEqual(["credentials.json"]);
    });
  },
);

it.skipIf(noModeBits)("rejects a Credentials File readable by group or other", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "credentials.json");
    await writeFile(path, credentials);
    await chmod(path, 0o640);
    const result = await run(cwd, cwd, "ask", { model });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("is readable by group or other");
  });
});

it("does not create an absent Coding Agent home during startup", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const home = join(cwd, "missing-home");
    const result = await run(cwd, home, "ask");
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("no credential for google/");
    expect(await readdir(cwd)).toEqual([]);
  });
});

it("uses the stored login on the wire, redacts login tokens, and never retries with a lower source", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const authorization: (string | null)[] = [];
    let reject = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        authorization.push(request.headers.get("authorization"));
        if (reject) return Response.json({ error: { message: access } }, { status: 401 });
        const chunk = {
          choices: [
            {
              index: 0,
              delta: { content: `Done ${access} ${xaiAccess} ${refresh}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      await writeFile(join(cwd, "task.md"), "Reply with a greeting.");
      const path = join(cwd, "credentials.json");
      await writeFile(path, credentials, { mode: 0o600 });
      const declaration = { baseUrl: server.url.origin, apiKeyEnv: "MODELS_FILE_KEY" };
      const modelsPath = join(cwd, "models.json");
      await writeFile(modelsPath, JSON.stringify({ providers: { openrouter: declaration } }));
      const env = {
        OPENROUTER_API_KEY: "synthetic-environment",
        MODELS_FILE_KEY: "synthetic-declared",
      };
      const options = { env, model };
      const extension = join(cwd, "probe.ts");
      const inheritance = join(cwd, "inheritance.json");
      const observed = join(cwd, "observed.jsonl");
      await writeFile(
        extension,
        `
        import { appendFileSync, writeFileSync } from "node:fs";
        const values = ${JSON.stringify([access, xaiAccess, refresh])};
        const hasLogin = () => Object.values(process.env).some(value => values.includes(value));
        const moduleLoad = hasLogin();
        export default (api) => {
          api.on("run_event", event => appendFileSync(${JSON.stringify(observed)}, JSON.stringify(event) + "\\n"));
          const child = Bun.spawnSync([process.execPath, "-e",
            "process.stdout.write(String(Object.values(process.env).some(value => " +
            JSON.stringify(values) + ".includes(value))))"]);
          writeFileSync(${JSON.stringify(inheritance)}, JSON.stringify({
            moduleLoad, setup: hasLogin(), child: child.stdout.toString(), exit: child.exitCode,
          }));
        };
      `,
      );
      const success = await run(cwd, cwd, "ask", { ...options, extension });
      expect(JSON.parse(await readFile(inheritance, "utf8"))).toEqual({
        moduleLoad: false,
        setup: false,
        child: "false",
        exit: 0,
      });
      expect(success.exitCode).toBe(0);
      expect(success.stderr).toContain(disabledFlowNotice);
      expect(success.stdout).toBe("Done [redacted] [redacted] [redacted]\n");
      expect(authorization).toEqual([`Bearer ${access}`]);
      const out = join(cwd, "out");
      const records = await Promise.all(
        ["events.jsonl", "run.json", "result.json"].map((name) =>
          readFile(join(out, name), "utf8"),
        ),
      );
      const observerEvents = await readFile(observed, "utf8");
      expect(observerEvents).toContain('"type":"run_settled"');
      for (const secret of [access, xaiAccess, refresh]) {
        expect(records.join("\n") + success.stderr).not.toContain(secret);
        expect(observerEvents.includes(secret)).toBe(false);
      }

      reject = true;
      const failed = await run(cwd, cwd, "ask", { ...options, outputDir: "rejected" });
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).not.toContain(access);
      expect(authorization).toEqual([`Bearer ${access}`, `Bearer ${access}`]);

      await writeFile(
        modelsPath,
        JSON.stringify({
          providers: { openrouter: { ...declaration, models: [{ id: "" }] } },
        }),
      );
      const blocked = await run(cwd, cwd, "ask", { ...options, outputDir: "blocked" });
      expect(blocked.exitCode).toBe(2);
      expect(blocked.stderr).toContain("models.json");
      expect(authorization).toHaveLength(2);

      reject = false;
      await writeFile(
        modelsPath,
        JSON.stringify({ providers: { xai: { baseUrl: server.url.origin } } }),
      );
      const xaiKey = "synthetic-xai-environment";
      const gated = await run(cwd, cwd, "ask", {
        model: "xai/grok-4.3",
        env: { XAI_API_KEY: xaiKey },
        outputDir: "gated",
      });
      expect(gated.exitCode).toBe(0);
      expect(gated.stderr).toContain(disabledFlowNotice);
      expect(authorization).toEqual([`Bearer ${access}`, `Bearer ${access}`, `Bearer ${xaiKey}`]);
      expect(await readFile(path, "utf8")).toBe(credentials);
      expect(await readdir(cwd)).not.toContain("credentials.json.lock");
    } finally {
      await server.stop(true);
    }
  });
});

it("lists a Provider Login offline even when a credentials lock exists", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "credentials.json");
    const lock = join(cwd, "credentials.json.lock");
    await writeFile(path, credentials, { mode: 0o600 });
    await writeFile(lock, "lock owned by another process");
    const loginProblem = { severity: "warning", source: "credentials_file", blocking: false };
    expect(await listOpenrouter(cwd)).toMatchObject({
      exitCode: 0,
      stderr: `coding-agent: ${disabledFlowNotice}\n`,
      problems: [{ ...loginProblem, code: "provider_login_ignored", message: disabledFlowNotice }],
      openrouter: signedIn,
    });

    await writeFile(path, "{damaged");
    const damagedNotice =
      "Ignored credentials.json: it is not valid JSON (line 1, column 2). Sign-ins are not used; environment keys still are.";
    expect(await listOpenrouter(cwd)).toMatchObject({
      exitCode: 0,
      stderr: `coding-agent: ${damagedNotice}\n`,
      problems: [{ ...loginProblem, code: "credentials_file_ignored", message: damagedNotice }],
      openrouter: {
        available: false,
        credentialStatus: {
          state: "missing",
          source: "none",
          note: "login_ignored",
          failure: null,
        },
      },
    });
    expect(await readFile(lock, "utf8")).toBe("lock owned by another process");
    expect(await readFile(path, "utf8")).toBe("{damaged");
    expect((await readdir(cwd)).sort()).toEqual(["credentials.json", "credentials.json.lock"]);
  });
});

it("cancels a headless ask run when a Tool Call requires Approval", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const toolCall = {
      index: 0,
      id: "call-approval",
      type: "function",
      function: { name: "bash", arguments: JSON.stringify({ command: "touch unexpected" }) },
    };
    const chunk = {
      choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    });
    try {
      await writeFile(join(cwd, "task.md"), "Create a file named unexpected.");
      await writeFile(join(cwd, "credentials.json"), credentials, { mode: 0o600 });
      await writeFile(
        join(cwd, "models.json"),
        JSON.stringify({
          providers: { openrouter: { baseUrl: server.url.origin } },
        }),
      );
      const result = await run(cwd, cwd, "ask", { model });
      expect(result.exitCode).toBe(130);
      expect(result.stderr).toContain("coding-agent: Headless mode cannot receive an Approval");
      expect(await readdir(cwd)).not.toContain("unexpected");
      const events = await readFile(join(cwd, "out", "events.jsonl"), "utf8");
      expect(events).toContain('"type":"approval_requested"');
      expect(events).toContain("Headless mode cannot receive an Approval");
    } finally {
      await server.stop(true);
    }
  });
});
