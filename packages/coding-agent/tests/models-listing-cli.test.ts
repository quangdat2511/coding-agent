// `coding-agent models` as a process: the listing, its JSON v1, its diagnostics and its exit codes
// (CDA-376, ADR 0009 §9.5).
import { expect, it } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { noFullDevice } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const controlledOutput = join(import.meta.dir, "support/controlled-cli-output.ts");

const NO_AVAILABLE_MODELS =
  "coding-agent: No available models. Use coding-agent models --all to inspect credential and configuration status.\n";
const NO_MATCHES =
  "coding-agent: No models matched the filters. Try removing --provider or --search, or add --all.\n";

interface Listing {
  readonly schemaVersion: number;
  readonly models: readonly {
    readonly kind: string;
    readonly provider: string;
    readonly id: string;
    readonly reference: string;
    readonly name: string;
    readonly available: boolean;
    readonly statusLabel: string;
    readonly credentialStatus: unknown;
    readonly configuration: {
      readonly usable: boolean;
      readonly blockingProblemIds: readonly string[];
    } | null;
    readonly contextWindow: number | null;
    readonly maxOutputTokens: number | null;
    readonly thinkingLevels: readonly string[] | null;
    readonly cost: unknown;
  }[];
  readonly problems: readonly {
    readonly id: string;
    readonly code: string;
    readonly severity: string;
    readonly source: string;
    readonly provider: string | null;
    readonly field: string | null;
    readonly message: string;
    readonly blocking: boolean;
  }[];
}

// Runs in a folder outside any Git repository. `files` are written to its `home`, the Coding Agent
// home, except names that start with "./", which go beside it.
async function listModels(
  flags: readonly string[],
  options: {
    readonly files?: Readonly<Record<string, string>>;
    readonly env?: Record<string, string>;
    readonly preload?: string;
  } = {},
) {
  return withTemporaryDirectory(async (cwd) => {
    const home = join(cwd, "home");
    if (options.files !== undefined) await mkdir(home);
    for (const [name, content] of Object.entries(options.files ?? {})) {
      await writeFile(name.startsWith("./") ? join(cwd, name) : join(home, name), content, {
        mode: 0o600,
      });
    }
    const before = (await readdir(cwd, { recursive: true })).sort();
    const preload = options.preload === undefined ? [] : ["--preload", options.preload];
    const result = await runProcess([...bunLikeShebang, ...preload, bin, "models", ...flags], {
      cwd,
      env: { CODING_AGENT_HOME: home, ...options.env },
    });
    const after = (await readdir(cwd, { recursive: true })).sort();
    return { ...result, before, after };
  });
}

const listingOf = ({ stdout }: { readonly stdout: string }): Listing => JSON.parse(stdout);
const referencesOf = (listing: Listing) => listing.models.map(({ reference }) => reference);

const modelsFile = (providers: unknown) => ({ "models.json": JSON.stringify({ providers }) });

const local = {
  name: "Local runner",
  variant: "chat_completions",
  baseUrl: "http://127.0.0.1:9/synthetic-endpoint",
  headers: { "x-team": "synthetic-header" },
  models: [
    { id: "zeta", name: "Zeta" },
    {
      id: "team/alpha:free",
      name: "Alpha",
      contextWindow: 1000,
      maxOutputTokens: 100,
      thinkingLevels: { max: "synthetic-wire-max", off: "synthetic-wire-off", low: "low" },
      cost: { input: 0, output: 1.5, cacheRead: 0, cacheWrite: 0 },
    },
  ],
};

it("lists only Available Models as a table of full references, names and Credential Status", async () => {
  const result = await listModels([], {
    files: modelsFile({
      local,
      company: { ...local, name: undefined, apiKeyEnv: "COMPANY_KEY", models: [{ id: "tiny" }] },
      unset: { ...local, apiKeyEnv: "UNSET_KEY" },
    }),
    env: { COMPANY_KEY: "synthetic-company-key" },
  });
  expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  expect(result.stdout).toBe(
    [
      "MODEL                  NAME   STATUS",
      "company/tiny           tiny   COMPANY_KEY (models.json)",
      "local/team/alpha:free  Alpha  no key needed",
      "local/zeta             Zeta   no key needed",
      "",
    ].join("\n"),
  );
});

it("sorts by provider id and then model id, and labels unavailable models with --all", async () => {
  const result = await listModels(["--all", "--json"], { files: modelsFile({ local }) });
  expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  const { models } = listingOf(result);
  const sorted = models.toSorted((a, b) => {
    if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  expect(models).toEqual(sorted);
  expect(new Set(models.map(({ provider }) => provider))).toEqual(
    new Set(["anthropic", "google", "local", "openai", "opencode", "openrouter", "xai"]),
  );
  expect(models.find(({ provider }) => provider === "google")).toMatchObject({
    available: false,
    statusLabel: "no credential: set GOOGLE_API_KEY or GEMINI_API_KEY",
    credentialStatus: { state: "missing", source: "none", note: null, failure: null },
    configuration: { usable: true, blockingProblemIds: [] },
  });
});

it("projects the whole JSON v1 model, with unknown data as null and a known zero as 0", async () => {
  const result = await listModels(["--json", "--provider", "local"], {
    files: modelsFile({ local }),
  });
  expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  const common = {
    kind: "physical",
    provider: "local",
    available: true,
    statusLabel: "no key needed",
    credentialStatus: { state: "keyless", source: "none", note: null, failure: null },
    configuration: { usable: true, blockingProblemIds: [] },
  };
  expect(JSON.parse(result.stdout)).toEqual({
    schemaVersion: 1,
    models: [
      {
        ...common,
        id: "team/alpha:free",
        reference: "local/team/alpha:free",
        name: "Alpha",
        contextWindow: 1000,
        maxOutputTokens: 100,
        thinkingLevels: ["off", "low", "max"],
        cost: { input: 0, output: 1.5, cacheRead: 0, cacheWrite: 0 },
      },
      {
        ...common,
        id: "zeta",
        reference: "local/zeta",
        name: "Zeta",
        contextWindow: null,
        maxOutputTokens: null,
        thinkingLevels: [],
        cost: null,
      },
    ],
    problems: [],
  });
  expect(result.stdout).not.toContain("synthetic-");
});

it.each([
  { flags: ["--search", "ALPHA"], expected: ["local/team/alpha:free", "other/alpha"] },
  { flags: ["--search", "l/team"], expected: ["local/team/alpha:free"] },
  { flags: ["--search", "displayed"], expected: ["other/alpha"] },
  { flags: ["--search", "alpha", "--provider", "other"], expected: ["other/alpha"] },
  { flags: ["--search", ""], expected: ["local/team/alpha:free", "local/zeta", "other/alpha"] },
])("filters by $flags", async ({ flags, expected }) => {
  const files = modelsFile({
    local,
    other: { ...local, models: [{ id: "alpha", name: "Displayed" }] },
  });
  const result = await listModels(["--json", ...flags], { files });
  expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  expect(referencesOf(listingOf(result))).toEqual([...expected]);
});

it("lists nothing for a known provider without a credential", async () => {
  expect(await listModels(["--provider", "anthropic"])).toMatchObject({
    exitCode: 0,
    stdout: "",
    stderr: NO_MATCHES,
  });
});

it.each([{ flags: [] }, { flags: ["--json"] }, { flags: ["--all"] }])(
  "refuses an unknown provider with $flags and prints nothing on stdout",
  async ({ flags }) => {
    expect(await listModels(["--provider", "Anthropic", ...flags])).toMatchObject({
      exitCode: 2,
      stdout: "",
      stderr:
        'coding-agent: Unknown provider "Anthropic". Use coding-agent models --all to inspect known providers.\n',
    });
  },
);

it("gives one hint and exits 0 when nothing is available or nothing matches", async () => {
  expect(await listModels([])).toMatchObject({
    exitCode: 0,
    stdout: "",
    stderr: NO_AVAILABLE_MODELS,
  });
  const json = await listModels(["--json", "--search", "no such model", "--all"]);
  expect(json).toMatchObject({ exitCode: 0, stderr: NO_MATCHES });
  expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, models: [], problems: [] });
});

it("needs no Git repository and writes nothing, not even the Coding Agent home", async () => {
  const result = await listModels(["--all"]);
  expect(result.exitCode).toBe(0);
  expect(result.before).toEqual([]);
  expect(result.after).toEqual([]);
});

it("shows control characters and bidirectional controls as escapes in the table", async () => {
  const files = modelsFile({
    local: { ...local, models: [{ id: "red\u001b[31m", name: "two\nlines\u202e" }] },
  });
  const table = await listModels([], { files });
  expect(table).toMatchObject({ exitCode: 0, stderr: "" });
  expect(table.stdout.split("\n")[1]).toBe(
    "local/red\\u001b[31m  two\\u000alines\\u202e  no key needed",
  );
  const json = await listModels(["--json"], { files });
  expect(referencesOf(listingOf(json))).toEqual(["local/red\u001b[31m"]);
});

it("redacts a credential that a declaration repeats", async () => {
  const secret = "synthetic-openai-key";
  const files = modelsFile({ local: { ...local, models: [{ id: "tiny", name: secret }] } });
  const results = await Promise.all(
    [[], ["--json"]].map((flags) =>
      listModels(["--provider", "local", ...flags], { files, env: { OPENAI_API_KEY: secret } }),
    ),
  );
  for (const result of results) {
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toContain("[redacted]");
    expect(result.stdout).not.toContain(secret);
  }
});

it("warns of a credential too short to redact safely, and still exits 0", async () => {
  const result = await listModels(["--json", "--provider", "xai"], {
    env: { XAI_API_KEY: "short#1" },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain('A credential for "xai" is shorter than 8 characters');
  const { models, problems } = listingOf(result);
  expect(models.length).toBeGreaterThan(0);
  expect(problems).toMatchObject([
    { code: "short_credential", source: "environment", severity: "warning", blocking: false },
  ]);
});

it("never runs a Key Command and says that it has not run", async () => {
  await withTemporaryDirectory(async (directory) => {
    const marker = join(directory, "ran");
    const script = join(directory, "key.ts");
    await writeFile(script, `await Bun.write(${JSON.stringify(marker)}, "ran");`);
    const files = modelsFile({
      local: { ...local, apiKeyCommand: [process.execPath, script], models: [{ id: "tiny" }] },
    });
    const result = await listModels(["--json"], { files });
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(listingOf(result).models[0]).toMatchObject({
      available: true,
      statusLabel: "key command (not run yet)",
      credentialStatus: {
        state: "ready",
        source: "key_command",
        note: "key_command_not_run",
        failure: null,
      },
    });
    expect(await readdir(directory)).toEqual(["key.ts"]);
  });
});

it("keeps the built-in models when the Models File cannot be parsed, and exits 2", async () => {
  const result = await listModels(["--json", "--provider", "openai"], {
    files: { "models.json": "{ broken" },
    env: { OPENAI_API_KEY: "synthetic-openai-key" },
  });
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toStartWith("coding-agent: Ignored models.json: ");
  const { models, problems } = listingOf(result);
  expect(models.length).toBeGreaterThan(0);
  expect(models.every(({ available }) => available)).toBe(true);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatchObject({
    severity: "error",
    source: "models_file",
    provider: null,
    field: null,
    blocking: false,
  });
});

it("rejects the whole Models File, blocks its credential entries and lists what is left", async () => {
  const options = {
    files: modelsFile({
      openai: { apiKeyEnv: "WORK_KEY" },
      local,
      broken: { ...local, baseUrl: "not a url" },
    }),
    env: { OPENAI_API_KEY: "synthetic-openai-key", XAI_API_KEY: "synthetic-xai-key" },
  };
  const [all, available, table] = await Promise.all([
    listModels(["--json", "--all"], options),
    listModels(["--json"], options),
    listModels(["--all", "--provider", "openai"], options),
  ]);
  expect(all.exitCode).toBe(2);
  expect(all.stderr).toContain("openai is not usable");
  const { models, problems } = listingOf(all);
  expect(models.some(({ provider }) => provider === "local")).toBe(false);
  const blocked = models.find(({ provider }) => provider === "openai");
  expect(blocked).toMatchObject({ available: false, statusLabel: "blocked (configuration)" });
  expect(blocked?.configuration?.usable).toBe(false);
  expect(blocked?.configuration?.blockingProblemIds).toHaveLength(1);
  const cause = problems.find(({ id }) => id === blocked?.configuration?.blockingProblemIds[0]);
  expect(cause).toMatchObject({ provider: "openai", severity: "error", blocking: true });
  expect(problems.find(({ provider }) => provider === "broken")).toMatchObject({
    code: "invalid_value",
    field: "providers.broken.baseUrl",
    severity: "error",
    blocking: false,
  });

  expect(available.exitCode).toBe(2);
  expect(new Set(listingOf(available).models.map(({ provider }) => provider))).toEqual(
    new Set(["xai"]),
  );
  expect(table.exitCode).toBe(2);
  expect(table.stdout).toContain("blocked (configuration)");
});

it("keeps every current problem when the filters match no model", async () => {
  const files = { "models.json": "{ broken" };
  const result = await listModels(["--json", "--search", "no such model"], { files });
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toEndWith(NO_MATCHES);
  const { models, problems } = listingOf(result);
  expect(models).toEqual([]);
  expect(problems).toHaveLength(1);
});

const failing = `
  export default (api) => {
    api.on("session_start", () => {});
    throw new Error("synthetic setup failure");
  };
`;

it("rolls back a failed Extension, keeps the others, and exits 2 with the listing", async () => {
  await withTemporaryDirectory(async (directory) => {
    const loaded = join(directory, "loaded");
    const healthy = `export default () => { require("node:fs").appendFileSync(${JSON.stringify(loaded)}, "x"); };`;
    const result = await listModels(
      [
        "--json",
        "--no-extensions",
        "--extension",
        "missing.ts",
        "--extension",
        "failing.ts",
        "--extension=healthy.ts",
      ],
      { files: { ...modelsFile({ local }), "./failing.ts": failing, "./healthy.ts": healthy } },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("missing.ts");
    expect(result.stderr).toContain("synthetic setup failure");
    const listing = listingOf(result);
    expect(referencesOf(listing)).toEqual(["local/team/alpha:free", "local/zeta"]);
    expect(listing.problems).toMatchObject([
      {
        code: "not_found",
        source: "extension",
        severity: "error",
        provider: null,
        blocking: false,
      },
      { code: "setup_failed", source: "extension", severity: "error", provider: null, field: null },
    ]);
    expect(new Set(listing.problems.map(({ id }) => id)).size).toBe(2);
    expect(await readFile(loaded, "utf8")).toBe("x");
  });
});

it("loads explicit Extensions only, and never those of the home or the repository", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const home = join(cwd, "home");
    const loaded = join(cwd, "loaded");
    const record = (name: string) => `
      import { appendFileSync } from "node:fs";
      export default (api) => {
        appendFileSync(${JSON.stringify(loaded)}, ${JSON.stringify(name)} + ":" + api.getSettings().cacheWarming);
        api.on("session_start", () => appendFileSync(${JSON.stringify(loaded)}, "session"));
        api.on("session_shutdown", () => appendFileSync(${JSON.stringify(loaded)}, "session"));
      };
    `;
    await mkdir(join(home, "extensions"), { recursive: true });
    await mkdir(join(cwd, "repo", ".coding-agent", "extensions"), { recursive: true });
    await writeFile(join(home, "extensions", "user.ts"), record("user"));
    await writeFile(join(cwd, "repo", ".coding-agent", "extensions", "repo.ts"), record("repo"));
    await writeFile(join(cwd, "explicit.ts"), record("explicit"));
    const result = await runProcess(
      [...bunLikeShebang, bin, "models", "--repo-root", "repo", "--extension", "explicit.ts"],
      { cwd, env: { CODING_AGENT_HOME: home } },
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: NO_AVAILABLE_MODELS });
    expect(await readFile(loaded, "utf8")).toBe("explicit:off");
  });
});

it("keeps stdout to the JSON document when an Extension prints to the console", async () => {
  const noisy = `
    import { log } from "node:console";
    import { info } from "console";
    console.log("synthetic import noise");
    export default () => {
      console.log("synthetic setup noise");
      console.table([{ noise: 1 }]);
      console.write("synthetic written noise\\n");
      log("synthetic named noise");
      info("synthetic bare noise");
      console.error("key: " + "synthetic-" + "openai-key");
    };
  `;
  const result = await listModels(["--json", "--provider", "local", "--extension", "noisy.ts"], {
    files: { ...modelsFile({ local }), "./noisy.ts": noisy },
    env: { OPENAI_API_KEY: "synthetic-openai-key" },
  });
  expect(result.exitCode).toBe(0);
  expect(referencesOf(listingOf(result))).toEqual(["local/team/alpha:free", "local/zeta"]);
  for (const noise of ["import", "setup", "written", "named", "bare"]) {
    expect(result.stderr).toContain(`synthetic ${noise} noise\n`);
  }
  expect(result.stderr).toContain("key: [redacted]");
});

it.each([
  { code: "ENOSPC", exitCode: 2 },
  { code: "EPIPE", exitCode: 0 },
])("exits $exitCode when what an Extension prints meets $code", async ({ code, exitCode }) => {
  const result = await listModels(["--json", "--extension", "noisy.ts"], {
    files: {
      ...modelsFile({ local }),
      "./noisy.ts": 'export default () => console.log("synthetic noise");',
    },
    preload: controlledOutput,
    env: {
      CLI_TEST_OUTPUT_STREAM: "stderr",
      CLI_TEST_OUTPUT_MODE: "callback",
      CLI_TEST_OUTPUT_CODE: code,
    },
  });
  expect(result).toMatchObject({ exitCode, stderr: "" });
  expect(listingOf(result).models).toHaveLength(2);
});

it("keeps the warnings of a loaded Extension in the problems, under any filter, and exits 0", async () => {
  const result = await listModels(
    ["--json", "--search", "no such model", "--extension", "warned.ts"],
    {
      files: {
        "./warned.ts": `export default (api) => {
          api.unregisterTool("read");
          api.wrapTool("no_such_tool", () => ({}));
        };`,
      },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toEndWith(NO_MATCHES);
  const { models, problems } = listingOf(result);
  expect(models).toEqual([]);
  for (const { message } of problems) expect(result.stderr).toContain(message);
  const common = { code: "tool_registration", source: "extension", severity: "warning" };
  expect(problems).toMatchObject([
    { ...common, blocking: false, message: expect.stringContaining('unregister tool "read"') },
    { ...common, blocking: false, message: expect.stringContaining('"no_such_tool"') },
  ]);
});

const registering = (name: string, apiKeyEnv?: string) => `
  export default (api) => {
    api.registerProvider({
      id: "company",
      name: ${JSON.stringify(name)},
      variant: "chat_completions",
      baseUrl: "http://127.0.0.1:9/synthetic-endpoint",
      ${apiKeyEnv === undefined ? "" : `apiKeyEnv: ${JSON.stringify(apiKeyEnv)},`}
      models: [{ id: "tiny", name: ${JSON.stringify(name)} }],
    });
  };
`;

it("lists the models that an explicit Extension registers", async () => {
  const files = {
    "./keyless.ts": registering("Keyless"),
    "./keyed.ts": registering("Keyed", "OPENAI_API_KEY"),
  };
  const flags = ["--json", "--provider", "company", "--extension"];
  const [keyless, missing, keyed] = await Promise.all([
    listModels([...flags, "keyless.ts"], { files }),
    listModels([...flags, "keyed.ts", "--all"], { files }),
    listModels([...flags, "keyed.ts"], { files, env: { OPENAI_API_KEY: "synthetic-openai-key" } }),
  ]);
  for (const result of [keyless, missing, keyed]) {
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(referencesOf(listingOf(result))).toEqual(["company/tiny"]);
    expect(result.stdout).not.toContain("synthetic-");
  }
  expect(listingOf(keyless).models[0]).toMatchObject({
    available: true,
    credentialStatus: { state: "keyless" },
  });
  expect(listingOf(missing).models[0]).toMatchObject({
    available: false,
    credentialStatus: { state: "missing" },
  });
  expect(listingOf(keyed).models[0]).toMatchObject({
    available: true,
    credentialStatus: { state: "ready", source: "extension_env" },
  });
});

it("keeps the first registration of a provider and warns of the second", async () => {
  const result = await listModels(
    ["--json", "--extension", "first.ts", "--extension", "second.ts"],
    { files: { "./first.ts": registering("First"), "./second.ts": registering("Second") } },
  );
  expect(result.exitCode).toBe(0);
  const { models, problems } = listingOf(result);
  expect(models.map(({ name }) => name)).toEqual(["First"]);
  expect(problems).toMatchObject([
    { code: "provider_conflict", source: "extension", severity: "warning", blocking: false },
  ]);
});

it("lists no model of an Extension that registers a provider and then fails", async () => {
  const files = {
    "./broken.ts": `${registering("Broken").replace("export default", "const register =")}
      export default (api) => { register(api); throw new Error("synthetic setup failure"); };`,
  };
  const result = await listModels(["--json", "--all", "--extension", "broken.ts"], { files });
  expect(result.exitCode).toBe(2);
  const { models, problems } = listingOf(result);
  expect(models.some(({ provider }) => provider === "company")).toBe(false);
  expect(problems).toMatchObject([{ code: "setup_failed", severity: "error" }]);
});

it("reports an invalid Global Settings File only when an Extension could read it", async () => {
  const files = {
    ...modelsFile({ local }),
    "settings.json": "{ broken",
    "./quiet.ts": "export default () => {};",
  };
  const [unread, result] = await Promise.all([
    listModels(["--json"], { files }),
    listModels(["--json", "--extension", "quiet.ts"], { files }),
  ]);
  expect(unread).toMatchObject({ exitCode: 0, stderr: "" });
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("settings.json");
  const listing = listingOf(result);
  expect(listing.models).toHaveLength(2);
  expect(listing.problems).toMatchObject([
    { source: "settings_file", severity: "error", blocking: false },
  ]);
});

it("refuses a --repo-root that is no directory", async () => {
  const result = await listModels(["--repo-root", "missing"]);
  expect(result).toMatchObject({ exitCode: 2, stdout: "" });
  expect(result.stderr).toBe('coding-agent: --repo-root "missing" does not exist\n');
});

it("exits 70 on an unexpected failure", async () => {
  const result = await listModels([], {
    preload: join(import.meta.dir, "support/fail-models-listing.ts"),
  });
  expect(result).toMatchObject({
    exitCode: 70,
    stdout: "",
  });
  expect(result.stderr).toMatch(
    /^coding-agent: internal error: forced by the test\ncoding-agent: crash log written to .+\n$/,
  );
});

it.each([
  { stream: "stdout", mode: "callback", code: "EPIPE", exitCode: 0 },
  { stream: "stdout", mode: "callback", code: "ENOSPC", exitCode: 2 },
  { stream: "stderr", mode: "throw", code: "ENOSPC", exitCode: 2 },
])("handles $mode $code on $stream with exit $exitCode", async (test) => {
  // Standard error carries the hint only when nothing is listed.
  const files = test.stream === "stdout" ? modelsFile({ local }) : {};
  const result = await listModels([], {
    files,
    preload: controlledOutput,
    env: {
      CLI_TEST_OUTPUT_STREAM: test.stream,
      CLI_TEST_OUTPUT_MODE: test.mode,
      CLI_TEST_OUTPUT_CODE: test.code,
    },
  });
  expect(result).toMatchObject({ exitCode: test.exitCode, stdout: "", stderr: "" });
});

it.skipIf(noFullDevice)("exits 2 when the listing cannot be written to its device", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const output = openSync("/dev/full", "w");
    const child = (() => {
      try {
        return Bun.spawn([...bunLikeShebang, bin, "models", "--all", "--json"], {
          cwd,
          env: { PATH: process.env.PATH ?? "", CODING_AGENT_HOME: join(cwd, "home") },
          stdout: output,
          stderr: "pipe",
        });
      } finally {
        closeSync(output);
      }
    })();
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(2);
  });
});

it("inspects registered Virtual Models without routing or borrowing physical metadata", async () => {
  const files = {
    "./router.ts": `export default api => api.registerVirtualModels({
    provider: "router", models: [{id: "team/auto:v1", name: "Choose", route() {
      console.error("unexpected route");
    }}]
  })`,
  };
  const flags = ["--extension", "./router.ts", "--provider", "router"];
  const result = await listModels([...flags, "--search", "AUTO:V1", "--json"], { files });
  expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  expect(listingOf(result).models).toEqual([
    {
      provider: "router",
      id: "team/auto:v1",
      reference: "router/team/auto:v1",
      name: "Choose",
      kind: "virtual",
      available: true,
      statusLabel: "virtual",
      credentialStatus: null,
      configuration: null,
      contextWindow: null,
      maxOutputTokens: null,
      thinkingLevels: null,
      cost: null,
    },
  ]);
  const table = await listModels(flags, { files });
  expect(table.stderr).toBe("");
  expect(table.stdout).toMatch(/router\/team\/auto:v1 +Choose +virtual/u);
});
