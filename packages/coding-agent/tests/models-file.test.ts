import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCustomProvider,
  defaultProviders,
  defineProvider,
  PROVIDER_CREDENTIAL_ENV_VARS,
} from "@coding-agent/ai";
import { checkAncestorCredentials } from "../src/ancestor-credentials.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import { runHeadless } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import {
  formatAutoApproveKeyCommandRefusal,
  formatBlockedProviderRefusal,
  MAX_MODELS_FILE_BYTES,
  MODELS_FILE_NAME,
  readModelsFile,
} from "../src/models-file.ts";
import {
  createProviderDirectoryStartup,
  findModel,
  listAvailableModels,
  listModels,
  ProviderLoginExpiredError,
  resolveDirectoryModel,
} from "../src/provider-directory.ts";
import {
  captureCredentialSnapshot,
  prepareProcessCredentials,
  scrubProcessCredentials,
} from "../src/run-config.ts";
import { noFifos, symlinksDisallowed } from "./support/platform.ts";

const noSymlinks = await symlinksDisallowed();
const tempDirs: string[] = [];

function makeTempDir(prefix = "cda-359-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Models File reader and JSONC scanner", () => {
  test("treats missing file and missing CODING_AGENT_HOME as silent absence without creating anything", async () => {
    const missingHome = join(makeTempDir(), "does-not-exist", "nested");
    const result = await readModelsFile(missingHome);
    expect(result).toEqual({
      status: "missing",
      path: join(missingHome, MODELS_FILE_NAME),
      scrubEnvVars: [],
    });
    expect(existsSync(missingHome)).toBe(false);
  });

  test("reports numeric overflow as a declaration error and retains credential isolation", async () => {
    const home = makeTempDir();
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      `{
        "providers": {
          "openai": {
            "models": [{ "id": "new-model", "contextWindow": 1e400 }],
            "apiKeyEnv": "WORK_OPENAI_KEY"
          }
        }
      }`,
    );

    const result = await readModelsFile(home);
    if (result.status !== "declaration_error") throw new Error("Expected a declaration error");
    expect(result.problems.map(({ code, path }) => [code, path])).toEqual([
      ["invalid_value", "providers.openai.models[0].contextWindow"],
    ]);
    expect(result.blockedBuiltInProviders).toEqual(["openai"]);
    expect(result.scrubEnvVars).toEqual(["WORK_OPENAI_KEY"]);
  });

  test.skipIf(noSymlinks)("follows symlinks and strips a single leading UTF-8 BOM", async () => {
    const home = makeTempDir();
    const targetDir = makeTempDir();
    const targetFile = join(targetDir, "real-models.jsonc");
    writeFileSync(
      targetFile,
      `\uFEFF// Leading comment\n{\n  /* Block comment */\n  "$schema": "https://example.invalid/never-fetched.json",\n  "providers": {\n    "local-llm": {\n      "variant": "chat_completions",\n      "baseUrl": "http://127.0.0.1:11434/v1///",\n      "headers": { "X-Note": "// not a comment, /* also not */", },\n      "models": [{ "id": "llama-3", "name": "Llama // 3", },],\n    },\n  },\n}\n`,
      "utf8",
    );
    symlinkSync(targetFile, join(home, MODELS_FILE_NAME));

    const result = await readModelsFile(home);
    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    expect(result.customProviders).toHaveLength(1);
    const local = result.customProviders[0];
    expect(local).toBeDefined();
    if (local === undefined) return;
    expect(local.id).toBe("local-llm");
    expect(local.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(local.headers).toEqual({ "X-Note": "// not a comment, /* also not */" });
    expect(local.models[0]?.name).toBe("Llama // 3");
  });

  test("rejects directory, oversized (> 1 MiB), non-UTF-8, double BOM, empty, and unterminated comment", async () => {
    const dirHome = makeTempDir();
    mkdirSync(join(dirHome, MODELS_FILE_NAME));
    const dirResult = await readModelsFile(dirHome);
    expect(dirResult.status).toBe("file_error");
    if (dirResult.status === "file_error") {
      expect(dirResult.code).toBe("io_error");
      expect(dirResult.notice).toContain("(it is a directory)");
    }

    const bigHome = makeTempDir();
    writeFileSync(join(bigHome, MODELS_FILE_NAME), " ".repeat(MAX_MODELS_FILE_BYTES + 1));
    const bigResult = await readModelsFile(bigHome);
    expect(bigResult.status).toBe("file_error");
    if (bigResult.status === "file_error") {
      expect(bigResult.code).toBe("too_large");
      expect(bigResult.notice).toContain("larger than 1 MiB");
    }

    const badUtf8Home = makeTempDir();
    writeFileSync(join(badUtf8Home, MODELS_FILE_NAME), Buffer.from([0xff, 0xfe, 0x00]));
    const badUtf8 = await readModelsFile(badUtf8Home);
    expect(badUtf8.status).toBe("file_error");
    if (badUtf8.status === "file_error") {
      expect(badUtf8.code).toBe("invalid_utf8");
      expect(badUtf8.notice).toContain("not valid UTF-8");
    }

    const doubleBomHome = makeTempDir();
    writeFileSync(join(doubleBomHome, MODELS_FILE_NAME), "\uFEFF\uFEFF{}");
    const doubleBom = await readModelsFile(doubleBomHome);
    expect(doubleBom.status).toBe("file_error");
    if (doubleBom.status === "file_error") {
      expect(doubleBom.code).toBe("syntax_error");
    }

    const emptyHome = makeTempDir();
    writeFileSync(join(emptyHome, MODELS_FILE_NAME), "  // only a comment\n");
    const empty = await readModelsFile(emptyHome);
    expect(empty.status).toBe("file_error");
    if (empty.status === "file_error") {
      expect(empty.code).toBe("syntax_error");
      expect(empty.position).toEqual({ line: 2, column: 1 });
    }

    const unterminatedHome = makeTempDir();
    writeFileSync(join(unterminatedHome, MODELS_FILE_NAME), "{\n  /* never ends\n");
    const unterminated = await readModelsFile(unterminatedHome);
    expect(unterminated.status).toBe("file_error");
    if (unterminated.status === "file_error") {
      expect(unterminated.code).toBe("syntax_error");
      expect(unterminated.position).toEqual({ line: 2, column: 3 });
    }
  });

  test.skipIf(noFifos)("rejects non-regular files (FIFO) without blocking", async () => {
    const fifoHome = makeTempDir();
    const fifoPath = join(fifoHome, MODELS_FILE_NAME);
    execFileSync("mkfifo", [fifoPath]);
    const result = await readModelsFile(fifoHome);
    expect(result.status).toBe("file_error");
    if (result.status === "file_error") {
      expect(result.code).toBe("io_error");
      expect(result.notice).toContain("is not a regular file");
    }
  });

  test("rejects duplicate keys at the second key's line and column and restricts root keys", async () => {
    const dupHome = makeTempDir();
    writeFileSync(
      join(dupHome, MODELS_FILE_NAME),
      '{\n  "providers": {\n    "openai": { "baseUrl": "https://a.example" },\n    "openai": { "baseUrl": "https://b.example" }\n  }\n}\n',
    );
    const dup = await readModelsFile(dupHome);
    expect(dup.status).toBe("file_error");
    if (dup.status === "file_error") {
      expect(dup.code).toBe("duplicate_key");
      expect(dup.position).toEqual({ line: 4, column: 5 });
      expect(dup.notice).toContain('duplicate key "openai" (line 4, column 5)');
    }

    const badRootHome = makeTempDir();
    writeFileSync(join(badRootHome, MODELS_FILE_NAME), '{ "providerz": {} }');
    const badRoot = await readModelsFile(badRootHome);
    expect(badRoot.status).toBe("file_error");
    if (badRoot.status === "file_error") {
      expect(badRoot.code).toBe("invalid_root");
      expect(badRoot.notice).toContain('"providerz" is not allowed at the top level');
      expect(badRoot.notice).toContain('did you mean "providers"?');
    }

    const badSchemaHome = makeTempDir();
    writeFileSync(join(badSchemaHome, MODELS_FILE_NAME), '{ "$schema": 123 }');
    const badSchema = await readModelsFile(badSchemaHome);
    expect(badSchema.status).toBe("file_error");
    if (badSchema.status === "file_error") {
      expect(badSchema.code).toBe("invalid_root");
      expect(badSchema.notice).toContain('"$schema" must be a string');
    }
  });
});

describe("Models File declaration validation, composition, and reporting", () => {
  test("collects every problem code, migration hints, suggestions, 5-problem cap, and never echoes values", async () => {
    const home = makeTempDir();
    const secretUrl = "ftp://secret-token-url.example/v1?token=SUPER_SECRET_URL_TOKEN";
    const secretKey = "sk-literal-never-echo-me";
    const secretHeader = "Bearer SUPER_SECRET_HEADER_VALUE";
    const openaiModelId =
      defaultProviders()
        .find((p) => p.id === "openai")
        ?.getModels()[0]?.id ?? "";

    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify(
        {
          providers: {
            openai: {
              variant: "chat_completions",
              name: "Nope",
              apiKey: secretKey,
              baseUrl: secretUrl,
              headers: { Authorization: secretHeader, Bad: 42 },
              models: [
                {
                  id: openaiModelId,
                  provider: "openai",
                  maxTokens: 1000,
                  thinkingLevelMap: { max: "high" },
                  type: "chat",
                },
                { id: "dup-added" },
                { id: "dup-added" },
              ],
              modelOverrides: {
                "definitely-not-a-model-id": {
                  cost: { input: 1, output: 2 },
                },
              },
            },
            opneai: {
              baseUrl: "https://custom.example/v1",
              models: [{ id: "m1" }],
              modelOverrides: {},
            },
            "Bad/Provider": {
              variant: "messages",
              baseUrl: "https://custom.example/v1",
              apiKeyEnv: "$PREFIXED_ENV",
              apiKeyCommand: ["op", "read", "op://vault/SUPER_SECRET_VAULT_PATH"],
              models: [],
            },
          },
        },
        null,
        2,
      ),
    );

    const result = await readModelsFile(home);
    expect(result.status).toBe("declaration_error");
    if (result.status !== "declaration_error") return;

    const codes = new Set(result.problems.map((p) => p.code));
    expect(codes.has("not_allowed_here")).toBe(true);
    expect(codes.has("credential")).toBe(true);
    expect(codes.has("invalid_value")).toBe(true);
    expect(codes.has("unknown_key")).toBe(true);
    expect(codes.has("catalog_model")).toBe(true);
    expect(codes.has("duplicate_model")).toBe(true);
    expect(codes.has("unknown_model")).toBe(true);
    expect(codes.has("missing_key")).toBe(true);

    // Fixed migration hints & suggestions
    const messages = result.problems.map((p) => p.message).join("\n");
    expect(messages).toContain('"maxTokens" is not allowed; use "maxOutputTokens"');
    expect(messages).toContain('"thinkingLevelMap" is not allowed; use "thinkingLevels"');
    expect(messages).toContain('"type" is not allowed; every model is a chat model');
    expect(messages).toContain('"apiKey" is not allowed; use "apiKeyEnv" or "apiKeyCommand"');
    expect(messages).toContain('did you mean the built-in provider "openai"?');

    // 5-problem cap + remaining count
    expect(result.problems.length).toBeGreaterThan(5);
    expect(result.refusals).toHaveLength(5);
    expect(result.refusals[4]).toContain(`…and ${result.problems.length - 5} more`);
    expect(result.notice).toContain(`…and ${result.problems.length - 5} more`);

    // Never echo field values
    const allText = `${result.notice}\n${result.refusals.join("\n")}\n${messages}`;
    expect(allText).not.toContain("dup-added");
    expect(allText).not.toContain(openaiModelId);
    expect(allText).not.toContain(secretUrl);
    expect(allText).not.toContain(secretKey);
    expect(allText).not.toContain(secretHeader);
    expect(allText).not.toContain("SUPER_SECRET_VAULT_PATH");
  });

  test("rejects reserved apiKeyEnv names on POSIX and Windows (case-insensitive)", async () => {
    const home = makeTempDir();
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          p1: {
            variant: "chat_completions",
            baseUrl: "https://p1.example/v1",
            apiKeyEnv: "PATH",
            models: [{ id: "m1" }],
          },
          p2: {
            variant: "chat_completions",
            baseUrl: "https://p2.example/v1",
            apiKeyEnv: "LC_ALL",
            models: [{ id: "m1" }],
          },
          p3: {
            variant: "chat_completions",
            baseUrl: "https://p3.example/v1",
            apiKeyEnv: "CODING_AGENT_HOME",
            models: [{ id: "m1" }],
          },
          p4: {
            variant: "chat_completions",
            baseUrl: "https://p4.example/v1",
            apiKeyEnv: "userprofile",
            models: [{ id: "m1" }],
          },
          p5: {
            variant: "chat_completions",
            baseUrl: "https://p5.example/v1",
            apiKeyEnv: "SystemRoot",
            models: [{ id: "m1" }],
          },
        },
      }),
    );

    const posixRes = await readModelsFile(home, { platform: "linux" });
    expect(posixRes.status).toBe("declaration_error");
    if (posixRes.status === "declaration_error") {
      // On POSIX, PATH, LC_ALL, CODING_AGENT_HOME are reserved; userprofile/SystemRoot are not.
      expect(posixRes.problems.map((p) => p.providerId)).toEqual(["p1", "p2", "p3"]);
      expect(posixRes.scrubEnvVars).toEqual(["userprofile", "SystemRoot"]);
    }

    const winRes = await readModelsFile(home, { platform: "win32" });
    expect(winRes.status).toBe("declaration_error");
    if (winRes.status === "declaration_error") {
      expect(winRes.problems.map((p) => p.providerId)).toEqual(["p1", "p2", "p3", "p4", "p5"]);
      expect(winRes.scrubEnvVars).toEqual([]);
      expect(winRes.refusals.join("\n")).not.toContain("CODING_AGENT_HOME");
    }
  });

  test("reports invalid declarations before checking composed models", async () => {
    const home = makeTempDir();
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify(
        {
          providers: {
            "cross-field": {
              variant: "messages",
              baseUrl: "https://example.test/v1",
              models: [{ id: "large-output", contextWindow: 64, maxOutputTokens: 128 }],
            },
            invalid: {
              variant: "chat_completions",
              baseUrl: "https://example.test/one\u2028two",
              headers: { "Bad Name": "value", "X-Value": "\r\nprivate-value" },
              models: [{ id: "one\u2028two" }, { id: "one\ttwo" }],
            },
          },
        },
        null,
        2,
      ),
    );

    const modelsFile = await readModelsFile(home);
    if (modelsFile.status !== "declaration_error") throw new Error("Expected declaration errors");
    expect(modelsFile.problems.map(({ code, path }) => [code, path])).toEqual([
      ["invalid_value", "providers.invalid.baseUrl"],
      ["invalid_value", 'providers.invalid.headers["Bad Name"]'],
      ["invalid_value", 'providers.invalid.headers["X-Value"]'],
      ["invalid_value", "providers.invalid.models[0].id"],
      ["invalid_value", "providers.invalid.models[1].id"],
    ]);
    expect(modelsFile.notice).not.toContain("private-value");
  });

  test("composes built-in model additions and overrides and rechecks cross-field constraints", async () => {
    const openai = defaultProviders().find((p) => p.id === "openai");
    const catalogModel = openai?.getModels()[0];
    if (catalogModel === undefined) throw new Error("Missing openai catalog model");

    // First: valid override and addition
    const validHome = makeTempDir();
    writeFileSync(
      join(validHome, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          openai: {
            baseUrl: "https://proxy.example/v1/",
            headers: { "x-custom": "one" },
            models: [
              {
                id: "gpt-custom-added",
                name: "GPT Custom",
                contextWindow: 64000,
                maxOutputTokens: 8000,
                capabilities: { promptCacheKey: false },
              },
            ],
            modelOverrides: {
              [catalogModel.id]: {
                name: "Overridden Name",
                contextWindow: 128000,
                maxOutputTokens: 16000,
                cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
                thinkingLevels: { low: "low", max: "high" },
                promptCache: { short: 600 },
                capabilities: { serverSideTools: true },
              },
            },
          },
        },
      }),
    );

    const loaded = await readModelsFile(validHome);
    expect(loaded.status).toBe("loaded");
    if (loaded.status !== "loaded") return;

    const creds = captureCredentialSnapshot({ OPENAI_API_KEY: "sk-openai-valid-key" });
    const startup = createProviderDirectoryStartup(creds, { modelsFile: loaded });
    const snap = startup.owner.reader.snapshot();

    const overridden = findModel(snap, "openai", catalogModel.id);
    expect(overridden).toBeDefined();
    if (overridden?.kind !== "physical") throw new Error("expected a physical model");
    expect(overridden.name).toBe("Overridden Name");
    expect(overridden.contextWindow).toBe(128000);
    expect(overridden.maxOutputTokens).toBe(16000);
    expect(overridden.cost).toEqual({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 });
    expect(overridden.thinkingLevels).toEqual({ low: "low", max: "high" });
    expect(overridden.promptCache?.short).toBe(600);
    expect(overridden.capabilities?.serverSideTools).toBe(true);
    expect(overridden.capabilities?.parallelToolCallControl).toBe(
      catalogModel.capabilities?.parallelToolCallControl,
    );
    expect(Object.isFrozen(overridden.thinkingLevels)).toBe(true);

    const added = findModel(snap, "openai", "gpt-custom-added");
    expect(added).toBeDefined();
    if (added?.kind !== "physical") throw new Error("expected a physical model");
    expect(added.name).toBe("GPT Custom");
    expect(added.capabilities?.promptCacheKey).toBe(false);
    expect(added.capabilities?.usageTiming).toBe("final");

    // Second: cross-field composed_model failure (maxOutputTokens > contextWindow after override)
    const badComposeHome = makeTempDir();
    writeFileSync(
      join(badComposeHome, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          openai: {
            modelOverrides: {
              [catalogModel.id]: {
                contextWindow: 4096,
                maxOutputTokens: 8192,
              },
            },
          },
        },
      }),
    );
    const badCompose = await readModelsFile(badComposeHome);
    expect(badCompose.status).toBe("declaration_error");
    if (badCompose.status === "declaration_error") {
      expect(badCompose.problems).toHaveLength(1);
      expect(badCompose.problems[0]?.code).toBe("composed_model");
      expect(badCompose.problems[0]?.message).toContain(
        "maxOutputTokens is larger than contextWindow after this override",
      );
    }
  });

  test("keeps the catalog's readable reasoning mark on listed and overridden models, and accepts none", async () => {
    const markedModels = async (modelOverrides: Record<string, unknown>) => {
      const home = makeTempDir();
      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({ providers: { anthropic: { modelOverrides } } }),
      );
      const modelsFile = await readModelsFile(home);
      if (modelsFile.status !== "loaded") return modelsFile.status;
      const { owner } = createProviderDirectoryStartup(captureCredentialSnapshot({}), {
        modelsFile,
      });
      return ["claude-opus-5", "claude-sonnet-5", "claude-opus-4-8"].filter((id) => {
        const model = findModel(owner.reader.snapshot(), "anthropic", id);
        return model?.kind === "physical" && model.readableReasoning === true;
      });
    };

    expect(
      await markedModels({
        "claude-opus-5": { thinkingLevels: { max: "max" } },
        "claude-opus-4-8": { thinkingLevels: { max: "max" } },
      }),
    ).toEqual(["claude-opus-5", "claude-sonnet-5"]);
    expect(await markedModels({ "claude-opus-4-8": { readableReasoning: true } })).toBe(
      "declaration_error",
    );
  });
});

describe("No-fallback blocking, credential precedence, isolation, and add-only redactor", () => {
  test("blocks built-ins naming credential/endpoint/headers on declaration errors even with login port, while metadata-only falls back to catalog", async () => {
    const home = makeTempDir();
    const openaiModelId =
      defaultProviders()
        .find((p) => p.id === "openai")
        ?.getModels()[0]?.id ?? "";
    const anthropicModelId =
      defaultProviders()
        .find((p) => p.id === "anthropic")
        ?.getModels()[0]?.id ?? "";

    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          openai: {
            apiKeyEnv: "WORK_OPENAI_KEY",
          },
          anthropic: {
            modelOverrides: {
              [anthropicModelId]: { name: "Meta Only" },
            },
          },
          broken: {
            variant: "chat_completions",
            // missing baseUrl and models
          },
        },
      }),
    );

    const modelsFile = await readModelsFile(home);
    expect(modelsFile.status).toBe("declaration_error");
    if (modelsFile.status !== "declaration_error") return;
    expect(modelsFile.blockedBuiltInProviders).toEqual(["openai"]);
    // WORK_OPENAI_KEY still joins the scrub set even though the file was ignored!
    expect(modelsFile.scrubEnvVars).toEqual(["WORK_OPENAI_KEY"]);

    const creds = captureCredentialSnapshot(
      {
        OPENAI_API_KEY: "sk-openai-default",
        WORK_OPENAI_KEY: "sk-openai-work",
        ANTHROPIC_API_KEY: "sk-anthropic-default",
      },
      process.platform,
      modelsFile.scrubEnvVars,
    );

    let loginResolved = false;
    const startup = createProviderDirectoryStartup(creds, {
      modelsFile,
      loginPort: {
        resolve: (providerId) =>
          providerId === "openai"
            ? {
                source: {
                  name: "OpenAI login",
                  resolve: async () => {
                    loginResolved = true;
                    return "login-token";
                  },
                },
                status: { state: "ready", source: "login" },
              }
            : undefined,
      },
    });

    const snap = startup.owner.reader.snapshot();
    // Custom Provider from ignored file is NOT composed
    expect(snap.providers.some((p) => p.id === "broken")).toBe(false);
    // Blocked openai models are still findable, report login credentialStatus independently,
    // are NOT available, and are refused before login resolution
    const blockedOpenai = snap.providers.find((p) => p.id === "openai");
    expect(blockedOpenai?.configuration.usable).toBe(false);
    expect(blockedOpenai?.credentialStatus).toEqual({ state: "ready", source: "login" });
    expect(findModel(snap, "openai", openaiModelId)).toBeDefined();
    expect(listAvailableModels(snap).some((m) => m.provider === "openai")).toBe(false);
    const blockedRes = resolveDirectoryModel(startup.owner, "openai", openaiModelId);
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok && blockedRes.code === "unusable_provider") {
      expect(blockedRes.message).toBe(formatBlockedProviderRefusal("openai"));
    } else {
      throw new Error("Expected unusable_provider");
    }
    expect(loginResolved).toBe(false);

    // Metadata-only anthropic reverts to Model Catalog data and stays usable
    const anthropicModel = findModel(snap, "anthropic", anthropicModelId);
    expect(anthropicModel?.name).not.toBe("Meta Only");
    expect(resolveDirectoryModel(startup.owner, "anthropic", anthropicModelId).ok).toBe(true);
  });

  test("enforces source precedence with no fallback when Models File apiKeyEnv is unset, and keeps keyless custom providers usable", async () => {
    const home = makeTempDir();
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          openai: { apiKeyEnv: "UNSET_WORK_OPENAI_KEY" },
          "local-runner": {
            variant: "chat_completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [{ id: "local-m1" }],
          },
          "cmd-provider": {
            variant: "chat_completions",
            baseUrl: "https://cmd.example/v1",
            apiKeyCommand: ["op", "read", "op://dev/key"],
            models: [{ id: "cmd-m1" }],
          },
        },
      }),
    );

    const modelsFile = await readModelsFile(home);
    expect(modelsFile.status).toBe("loaded");
    if (modelsFile.status !== "loaded") return;

    const creds = captureCredentialSnapshot(
      { OPENAI_API_KEY: "sk-standard-openai-key" },
      process.platform,
      modelsFile.scrubEnvVars,
    );
    const startup = createProviderDirectoryStartup(creds, { modelsFile });
    const snap = startup.owner.reader.snapshot();

    // OpenAI does NOT fall back to OPENAI_API_KEY!
    const openaiSnap = snap.providers.find((p) => p.id === "openai");
    expect(openaiSnap?.credentialStatus).toEqual({ state: "missing", source: "none" });
    expect(openaiSnap?.credentialLabel).toBe("no credential: UNSET_WORK_OPENAI_KEY is not set");
    const firstOpenAiModel = openaiSnap?.models[0];
    if (firstOpenAiModel === undefined) throw new Error("Missing openai model");
    const openaiRes = resolveDirectoryModel(startup.owner, "openai", firstOpenAiModel.id);
    expect(openaiRes.ok).toBe(false);
    if (!openaiRes.ok && openaiRes.code === "no_credential") {
      expect(openaiRes.variables).toEqual(["UNSET_WORK_OPENAI_KEY"]);
    }

    // Keyless custom provider is available and usable
    const localSnap = snap.providers.find((p) => p.id === "local-runner");
    expect(localSnap?.credentialStatus).toEqual({ state: "keyless", source: "none" });
    expect(localSnap?.credentialLabel).toBe("no key needed");
    expect(resolveDirectoryModel(startup.owner, "local-runner", "local-m1").ok).toBe(true);

    // Key Command is lazy (not run at startup)
    const cmdSnap = snap.providers.find((p) => p.id === "cmd-provider");
    expect(cmdSnap?.credentialStatus).toEqual({
      state: "ready",
      source: "key_command",
      note: "key_command_not_run",
    });
    expect(cmdSnap?.credentialLabel).toBe("key command (not run yet)");
  });

  test("ignores unusable login input and publishes auth rejections for the Models File credential", async () => {
    const home = makeTempDir("cda361-home-");
    const sent: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        sent.push(req.headers.get("authorization") ?? "");
        return Response.json({ error: { message: "synthetic refusal details" } }, { status: 403 });
      },
    });

    try {
      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            openai: { baseUrl: server.url.href, apiKeyEnv: "WORK_OPENAI_KEY" },
          },
        }),
      );
      const modelsFile = await readModelsFile(home);
      const env = { OPENAI_API_KEY: "ambient-key", WORK_OPENAI_KEY: "work-file-key" };
      const credentials = captureCredentialSnapshot(env, process.platform, modelsFile.scrubEnvVars);
      const { owner } = createProviderDirectoryStartup(credentials, {
        modelsFile,
        loginPort: {
          ignored: true,
          resolve() {
            throw new Error("Ignored login input must not be read");
          },
        },
      });
      const first = owner.reader.snapshot();
      expect(first.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: { state: "ready", source: "models_file_env", note: "login_ignored" },
        credentialLabel: "WORK_OPENAI_KEY (models.json)",
      });
      const binding = owner.execution.bind("openai", "gpt-4o");
      if (binding === undefined) throw new Error("Expected the fallback credential to be usable");
      expect(sent).toEqual([]);
      env.WORK_OPENAI_KEY = "subsequent-work-key";

      const request = (signal?: AbortSignal) =>
        binding
          .stream(
            binding.model,
            {
              messages: [{ role: "user", content: "hello" }],
            },
            { maxRetries: 0, signal },
          )
          .result();
      const published = Promise.withResolvers<ReturnType<typeof owner.reader.snapshot>>();
      const stop = owner.reader.subscribe((snapshot) => {
        if (snapshot !== first) published.resolve(snapshot);
      });
      const rejected = binding.stream(
        binding.model,
        {
          messages: [{ role: "user", content: "hello without a stream consumer" }],
        },
        { maxRetries: 0 },
      );
      const failing = await published.promise;
      await expect(rejected.result()).rejects.toMatchObject({ httpStatus: 403 });
      stop();
      expect(failing.revision).toBe(first.revision + 1);
      const openai = failing.providers.find(({ id }) => id === "openai");
      expect(openai).toMatchObject({
        credentialStatus: {
          state: "failing",
          source: "models_file_env",
          note: "login_ignored",
          failure: { kind: "request_rejected", httpStatus: 403 },
        },
        credentialLabel: "⚠ last request rejected (403)",
      });
      if (openai?.credentialStatus.state !== "failing") throw new Error("Expected rejection");
      expect(Object.isFrozen(openai.credentialStatus.failure)).toBe(true);
      await expect(request()).rejects.toMatchObject({ httpStatus: 403 });
      await expect(request(AbortSignal.abort())).rejects.toThrow();
      expect(owner.reader.snapshot()).toBe(failing);
      expect(sent).toEqual(["Bearer work-file-key", "Bearer work-file-key"]);
      const serialized = JSON.stringify(failing);
      expect(serialized).not.toContain("work-file-key");
      expect(serialized).not.toContain("synthetic refusal details");
      expect(serialized).not.toContain(server.url.href);

      await server.stop(true);
      await expect(request()).rejects.toThrow("Connection error");
      expect(owner.reader.snapshot()).toBe(failing);
      expect(owner.reader.snapshot().revision).toBe(failing.revision);
    } finally {
      server.stop(true);
    }
  });

  test("publishes login readiness offline and changes status only for dead login or authenticated success", async () => {
    const home = makeTempDir("cda361-home-");
    const modelId = "gpt-4o";
    const sent: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        sent.push(req.headers.get("authorization") ?? "");
        return new Response(
          'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            openai: { baseUrl: server.url.href, apiKeyEnv: "WORK_OPENAI_KEY" },
          },
        }),
      );
      const modelsFile = await readModelsFile(home);
      const credentials = captureCredentialSnapshot(
        { OPENAI_API_KEY: "ambient-key", WORK_OPENAI_KEY: "work-file-key" },
        process.platform,
        modelsFile.scrubEnvVars,
      );
      const refreshTimeout = new Error("synthetic refresh timeout");
      let failure: Error | undefined = refreshTimeout;
      let loginResolutions = 0;
      const { owner } = createProviderDirectoryStartup(credentials, {
        modelsFile,
        loginPort: {
          resolve: (id) =>
            id === "openai"
              ? {
                  status: { state: "ready", source: "login", note: "login_expired_refreshable" },
                  source: {
                    name: "synthetic login",
                    resolve: async () => {
                      loginResolutions++;
                      if (failure !== undefined) throw failure;
                      return "synthetic-login-value";
                    },
                  },
                  subscriptionBacked: true,
                }
              : undefined,
        },
      });
      const first = owner.reader.snapshot();
      const observed: Array<{ published: number; current: number }> = [];
      const stop = owner.reader.subscribe((snapshot) => {
        observed.push({ published: snapshot.revision, current: owner.reader.snapshot().revision });
      });
      expect(first.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: { state: "ready", source: "login", note: "login_expired_refreshable" },
        credentialLabel: "signed in (subscription)",
      });
      const model = findModel(first, "openai", modelId);
      if (model === undefined) throw new Error("Expected an exact model match");
      expect(listModels(first)).toContain(model);
      expect(listAvailableModels(first)).toContain(model);
      const binding = owner.execution.bind("openai", modelId);
      if (binding === undefined) throw new Error("Expected login-ready model");
      expect(loginResolutions).toBe(0);
      expect(sent).toEqual([]);

      const request = () =>
        binding
          .stream(
            binding.model,
            {
              messages: [{ role: "user", content: "hello" }],
            },
            { maxRetries: 0 },
          )
          .result();
      await expect(request()).rejects.toThrow(refreshTimeout.message);
      expect(owner.reader.snapshot()).toBe(first);

      failure = new ProviderLoginExpiredError("openai");
      await expect(request()).rejects.toThrow(failure.message);
      const dead = owner.reader.snapshot();
      expect(dead.providers.find(({ id }) => id === "openai")).toMatchObject({
        credentialStatus: { state: "failing", source: "login", failure: { kind: "login_expired" } },
        credentialLabel: "⚠ sign-in expired: run /login openai",
      });
      expect(listAvailableModels(dead)).toContain(model);
      expect(sent).toEqual([]);
      await expect(request()).rejects.toThrow(failure.message);
      expect(owner.reader.snapshot()).toBe(dead);

      failure = undefined;
      await request();
      const recovered = owner.reader.snapshot();
      expect(recovered.providers.find(({ id }) => id === "openai")?.credentialStatus).toEqual({
        state: "ready",
        source: "login",
      });
      expect(observed).toEqual([
        { published: first.revision, current: first.revision },
        { published: dead.revision, current: dead.revision },
        { published: recovered.revision, current: recovered.revision },
      ]);
      expect(recovered.revision).toBe(first.revision + 2);
      expect(sent).toEqual(["Bearer synthetic-login-value"]);
      expect(JSON.stringify(recovered)).not.toContain("synthetic-login");
      stop();
    } finally {
      server.stop(true);
    }
  });

  test("treats an unset environment variable with an inherited name as missing", () => {
    const credentials = captureCredentialSnapshot({}, process.platform, ["constructor"]);
    expect(credentials.resolve(["constructor"])).toBeUndefined();
  });

  test("retains credential values captured before the same resolver rotates", () => {
    const redactor = createAddOnlyRedactor();
    let value = "sample-first-key";
    const credential = { reveal: () => value };
    redactor.add(credential);
    value = "sample-second-key";
    redactor.add(credential);
    expect(redactor.redact("sample-first-key sample-second-key")).toBe("[redacted] [redacted]");
  });

  test("pins dynamic catalog headers once per binding, beneath Models File and request headers", async () => {
    const home = makeTempDir();
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      JSON.stringify({ providers: { openai: { headers: { "x-override": "models-file" } } } }),
    );

    let headerReads = 0;
    const stop = new Error("stop after capturing headers");
    const model = { id: "m1", name: "m1", provider: "openai" };
    const catalog = defineProvider({
      id: "openai",
      auth: {},
      models: [model],
      headers: () => {
        headerReads += 1;
        return { "X-Override": "catalog", "X-Catalog": "kept" };
      },
      api: {
        stream: (_model, _context, options) => {
          expect(options?.headers).toEqual({
            "X-Catalog": "kept",
            "x-override": "models-file",
            "x-request": "request",
          });
          throw stop;
        },
      },
    });

    const modelsFile = await readModelsFile(home, { catalogProviders: [catalog] });
    const credentials = captureCredentialSnapshot({ OPENAI_API_KEY: "sample-openai-key" });
    const { owner } = createProviderDirectoryStartup(credentials, {
      modelsFile,
      catalogProviders: [catalog],
    });

    expect(headerReads).toBe(0);
    const binding = owner.execution.bind("openai", model.id);
    if (binding === undefined) throw new Error("Expected a binding for the catalog model");
    expect(headerReads).toBe(1);
    for (let turn = 0; turn < 2; turn++) {
      expect(() =>
        binding.stream(binding.model, { messages: [] }, { headers: { "x-request": "request" } }),
      ).toThrow(stop.message);
    }
    expect(headerReads).toBe(1);
  });

  test("scrubs Models File apiKeyEnv from process.env, child launcher, and ancestor check; add-only redactor retains old values and warns on short values", async () => {
    const customVar = "CDA_359_TEST_CUSTOM_KEY";
    const previous = process.env[customVar];
    process.env[customVar] = "short1";
    try {
      const prepared = prepareProcessCredentials(
        { ...process.env, [customVar]: "short1" },
        undefined,
        process.platform,
        [customVar],
      );
      expect(process.env[customVar]).toBeUndefined();
      expect(prepared.env[customVar]).toBeUndefined();
      expect(prepared.credentials.resolve([customVar])?.reveal()).toBe("short1");

      // Add-only redactor keeps old value when a new one is added
      const redactor = createAddOnlyRedactor([{ reveal: () => "first-secret-value" }]);
      redactor.add({ reveal: () => "second-secret-value" });
      expect(redactor.redact("a first-secret-value b second-secret-value")).toBe(
        "a [redacted] b [redacted]",
      );

      // Short credential (< 8 chars) produces startup notice and is still redacted
      const home = makeTempDir();
      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            local: {
              variant: "chat_completions",
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKeyEnv: customVar,
              models: [{ id: "m1" }],
            },
          },
        }),
      );
      const modelsFile = await readModelsFile(home);
      expect(modelsFile.status).toBe("loaded");
      if (modelsFile.status === "loaded") {
        const startup = createProviderDirectoryStartup(prepared.credentials, { modelsFile });
        expect(startup.notices).toContain(
          'A credential for "local" is shorter than 8 characters; text that contains it will also be redacted.',
        );
        expect(startup.redactor.redact("leak short1 here")).toBe("leak [redacted] here");
      }

      // Ancestor check uses the widened variable set
      const ancestorResult = await checkAncestorCredentials({
        platform: "linux",
        variables: [...PROVIDER_CREDENTIAL_ENV_VARS, customVar],
        proc: {
          stat: async (pid) =>
            pid === "self"
              ? "100 (coding-agent) S 50 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 10"
              : "50 (bash) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5",
          environ: async () => `${customVar}=secret-in-parent\0PATH=/usr/bin\0`,
          cmdline: async () => "bash\0",
        },
      });
      expect(ancestorResult.ok).toBe(false);
      if (!ancestorResult.ok) {
        expect(ancestorResult.code).toBe("CREDENTIAL_IN_ANCESTOR");
        expect(ancestorResult.message).toContain(customVar);
      }

      // Child launcher scrubs customVar from child environment
      process.env[customVar] = "must-not-leak";
      const launcherRes = createConfiguredChildLauncher([customVar]);
      expect(launcherRes.ok).toBe(true);
      if (launcherRes.ok) {
        const spawned = launcherRes.launcher.launch(
          [process.execPath, "-e", `console.log(process.env.${customVar} ?? "SCRUBBED")`],
          { cwd: tmpdir() },
        );
        const stdoutText = await new Response(spawned.stdout).text();
        await spawned.exited;
        expect(stdoutText.trim()).toBe("SCRUBBED");
      }
    } finally {
      scrubProcessCredentials(process.env, process.platform, [customVar]);
      if (previous !== undefined) process.env[customVar] = previous;
    }
  });
});

describe("End-to-end startup modes and fake HTTP requests", () => {
  test("headless exits 2 under both profiles for invalid Models File or Key Command under auto-approve before writing output", async () => {
    const repo = makeTempDir("repo-");
    const taskFile = join(repo, "task.txt");
    writeFileSync(taskFile, "Say hello");
    const launcherRes = createConfiguredChildLauncher();
    if (!launcherRes.ok) throw new Error(launcherRes.message);

    // 1. Invalid Models File under both profiles
    const badHome = makeTempDir("bad-home-");
    writeFileSync(join(badHome, MODELS_FILE_NAME), "{ invalid jsonc");

    for (const profile of ["default", "terminalbench"] as const) {
      const outDir = join(makeTempDir("out-"), "never-created");
      let stderr = "";
      let openRunCalled = false;
      const res = await runHeadless({
        args: {
          model: "openai/gpt-5.4",
          taskFile,
          outputDir: outDir,
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile,
        },
        cwd: repo,
        env: { CODING_AGENT_HOME: badHome, OPENAI_API_KEY: "sk-test-openai-key" },
        stdout: () => {},
        stderr: (t) => {
          stderr += t;
        },
        launcher: launcherRes.launcher,
        signal: new AbortController().signal,
        openRun: async () => {
          openRunCalled = true;
          throw new Error("should not open");
        },
      });
      expect(res.exitCode).toBe(2);
      expect(openRunCalled).toBe(false);
      expect(existsSync(outDir)).toBe(false);
      expect(stderr).toContain("is not valid JSONC");
    }

    // 2. Key Command under auto-approve exits 2 even when another provider is selected
    const cmdHome = makeTempDir("cmd-home-");
    writeFileSync(
      join(cmdHome, MODELS_FILE_NAME),
      JSON.stringify({
        providers: {
          "other-provider": {
            variant: "chat_completions",
            baseUrl: "https://other.example/v1",
            apiKeyCommand: ["op", "read", "op://dev/key"],
            models: [{ id: "m1" }],
          },
        },
      }),
    );
    const cmdOutDir = join(makeTempDir("cmd-out-"), "never-created");
    let cmdStderr = "";
    const cmdRes = await runHeadless({
      args: {
        model: "openai/gpt-5.4",
        taskFile,
        outputDir: cmdOutDir,
        repoRoot: repo,
        approvalPolicy: "auto-approve",
        profile: "default",
      },
      cwd: repo,
      env: { CODING_AGENT_HOME: cmdHome, OPENAI_API_KEY: "sk-test-openai-key" },
      stdout: () => {},
      stderr: (t) => {
        cmdStderr += t;
      },
      launcher: launcherRes.launcher,
      signal: new AbortController().signal,
    });
    expect(cmdRes.exitCode).toBe(2);
    expect(existsSync(cmdOutDir)).toBe(false);
    expect(cmdStderr).toContain(
      formatAutoApproveKeyCommandRefusal(join(cmdHome, MODELS_FILE_NAME), "other-provider"),
    );
  });

  test("headless exits 2 when CODING_AGENT_HOME is a regular file", async () => {
    const repo = makeTempDir("repo-");
    const home = join(makeTempDir(), "not-a-directory");
    writeFileSync(home, "");
    const taskFile = join(repo, "task.txt");
    writeFileSync(taskFile, "Say hello");
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);

    // On Windows both a file and a path nested below a file can look like missing paths.
    for (const invalidHome of [home, join(home, "nested")]) {
      const outputDir = join(makeTempDir("out-"), "never-created");
      let stderr = "";
      let openRunCalled = false;
      const result = await runHeadless({
        args: {
          model: "openai/gpt-5.4",
          taskFile,
          outputDir,
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile: "default",
        },
        cwd: repo,
        env: { CODING_AGENT_HOME: invalidHome, OPENAI_API_KEY: "sk-test-openai-key" },
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
        launcher: launcher.launcher,
        signal: new AbortController().signal,
        openRun: async () => {
          openRunCalled = true;
          throw new Error("should not open");
        },
      });

      expect(result.exitCode).toBe(2);
      expect(stderr).toContain(join(invalidHome, MODELS_FILE_NAME));
      expect(stderr).toContain("cannot be read");
      expect(openRunCalled).toBe(false);
      expect(existsSync(outputDir)).toBe(false);
    }
  });

  test("headless runs Custom Provider (chat_completions + apiKeyEnv) and built-in override (baseUrl + case-insensitive headers) over fake HTTP, ignoring repo models.json", async () => {
    const received: Array<{ path: string; auth: string | null; headers: Record<string, string> }> =
      [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const headersObj: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
        received.push({
          path: url.pathname,
          auth: req.headers.get("authorization"),
          headers: headersObj,
        });
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "custom-model",
            choices: [{ index: 0, delta: { role: "assistant", content: "Hello from fake HTTP" } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "custom-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const home = makeTempDir("http-home-");
      const repo = makeTempDir("http-repo-");
      // Put a poisonous models.json inside repo — must NEVER be read!
      mkdirSync(join(repo, ".coding-agent"), { recursive: true });
      writeFileSync(join(repo, ".coding-agent", MODELS_FILE_NAME), "{ broken repo file");

      const taskFile = join(repo, "task.txt");
      writeFileSync(taskFile, "Say hello");

      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            "my-proxy": {
              variant: "chat_completions",
              baseUrl: `http://127.0.0.1:${server.port}/v1/`,
              apiKeyEnv: "MY_PROXY_API_KEY",
              headers: { "X-Custom-Header": "proxy-val" },
              models: [{ id: "custom-model", name: "Custom Model", contextWindow: 32000 }],
            },
          },
        }),
      );

      const launcherRes = createConfiguredChildLauncher(["MY_PROXY_API_KEY"]);
      if (!launcherRes.ok) throw new Error(launcherRes.message);

      const outDir = join(makeTempDir("http-out-"), "run");
      let stdout = "";
      let stderr = "";
      const res = await runHeadless({
        args: {
          model: "my-proxy/custom-model",
          taskFile,
          outputDir: outDir,
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile: "default",
        },
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          CODING_AGENT_HOME: home,
          MY_PROXY_API_KEY: "sk-custom-proxy-secret-value",
        },
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
        launcher: launcherRes.launcher,
        signal: new AbortController().signal,
      });

      expect(res.exitCode).toBe(0);
      expect(stdout).toContain("Hello from fake HTTP");
      expect(stderr).not.toContain("sk-custom-proxy-secret-value");
      expect(received).toHaveLength(1);
      expect(received[0]?.path).toBe("/v1/chat/completions");
      expect(received[0]?.auth).toBe("Bearer sk-custom-proxy-secret-value");
      expect(received[0]?.headers["x-custom-header"]).toBe("proxy-val");
    } finally {
      server.stop(true);
    }
  });

  test("interactive starts with one startup notice on invalid Models File and keeps non-blocked built-ins usable", async () => {
    const home = makeTempDir("tui-home-");
    const repo = makeTempDir("tui-repo-");
    writeFileSync(join(home, MODELS_FILE_NAME), "{ invalid jsonc");
    const launcherRes = createConfiguredChildLauncher();
    if (!launcherRes.ok) throw new Error(launcherRes.message);

    const seenNotices: string[] = [];
    const exitCode = await runInteractive({
      args: {
        model: { provider: "openai", id: "gpt-5.4" },
        approvalPolicy: "ask",
        repoRoot: repo,
        noExtensions: true,
        noPromptTemplates: true,
      },
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        CODING_AGENT_HOME: home,
        OPENAI_API_KEY: "sk-openai-interactive-key",
      },
      stdout: () => {},
      stderr: () => {},
      signal: new AbortController().signal,
      isTerminal: true,
      launcher: launcherRes.launcher,
      render: ({ model, handlers }) => {
        for (const item of model.sessionView) {
          if (item.kind === "notice") seenNotices.push(item.text);
        }
        queueMicrotask(() => {
          void handlers.onAction("app.quit", { discard: 0 });
        });
        return {
          update: (next) => {
            for (const item of next.sessionView) {
              if (item.kind === "notice") seenNotices.push(item.text);
            }
          },
          emergencyTeardown() {},
          unmount: async () => {},
        };
      },
    });

    expect(exitCode).toBe(0);
    expect(seenNotices.some((n) => n.includes("Ignored models.json: it is not valid JSONC"))).toBe(
      true,
    );
  });

  test("headless runs built-in override (baseUrl, case-insensitive headers, apiKeyEnv) and keyless Custom Provider (messages) over fake HTTP", async () => {
    const received: Array<{ path: string; headers: Record<string, string> }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const headersObj: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
        received.push({ path: url.pathname, headers: headersObj });
        if (url.pathname.endsWith("/messages")) {
          const sse = [
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [],
                model: "local-claude",
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 1 },
              },
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello from messages" },
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 4 },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-5.4",
            choices: [{ index: 0, delta: { role: "assistant", content: "Hello from built-in" } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-5.4",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const home = makeTempDir("http2-home-");
      const repo = makeTempDir("http2-repo-");
      const taskFile = join(repo, "task.txt");
      writeFileSync(taskFile, "Say hi");
      writeFileSync(
        join(home, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            openai: {
              baseUrl: `http://127.0.0.1:${server.port}/builtin/v1/`,
              apiKeyEnv: "WORK_OPENAI_OVERRIDE_KEY",
              headers: { "x-extra-tag": "override-value" },
            },
            "local-anthropic": {
              variant: "messages",
              baseUrl: `http://127.0.0.1:${server.port}/anthropic/`,
              models: [{ id: "local-claude", maxOutputTokens: 1024 }],
            },
          },
        }),
      );

      const launcherRes = createConfiguredChildLauncher(["WORK_OPENAI_OVERRIDE_KEY"]);
      if (!launcherRes.ok) throw new Error(launcherRes.message);

      // 1. Built-in override uses WORK_OPENAI_OVERRIDE_KEY (not OPENAI_API_KEY) and custom baseUrl/headers
      let stdout1 = "";
      const res1 = await runHeadless({
        args: {
          model: "openai/gpt-5.4",
          taskFile,
          outputDir: join(makeTempDir("http2-out1-"), "run"),
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile: "default",
        },
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          CODING_AGENT_HOME: home,
          OPENAI_API_KEY: "sk-standard-must-not-be-used",
          WORK_OPENAI_OVERRIDE_KEY: "sk-override-work-key",
        },
        stdout: (t) => {
          stdout1 += t;
        },
        stderr: () => {},
        launcher: launcherRes.launcher,
        signal: new AbortController().signal,
      });
      expect(res1.exitCode).toBe(0);
      expect(stdout1).toContain("Hello from built-in");
      expect(received[0]?.path).toBe("/builtin/v1/chat/completions");
      expect(received[0]?.headers.authorization).toBe("Bearer sk-override-work-key");
      expect(received[0]?.headers["x-extra-tag"]).toBe("override-value");

      // 2. Keyless Custom Provider (messages variant) works without any env credential
      let stdout2 = "";
      const res2 = await runHeadless({
        args: {
          model: "local-anthropic/local-claude",
          taskFile,
          outputDir: join(makeTempDir("http2-out2-"), "run"),
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile: "default",
        },
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          CODING_AGENT_HOME: home,
        },
        stdout: (t) => {
          stdout2 += t;
        },
        stderr: () => {},
        launcher: launcherRes.launcher,
        signal: new AbortController().signal,
      });
      expect(res2.exitCode).toBe(0);
      expect(stdout2).toContain("Hello from messages");
      expect(received[1]?.path).toBe("/anthropic/v1/messages");
    } finally {
      server.stop(true);
    }
  });

  test("sorts problems in strict source order, rejects newlines in baseUrl/id, blocks built-in literal apiKey, and overrides built-in headers case-insensitively", async () => {
    const home = makeTempDir();
    // Line 4 has invalid baseUrl (newline), line 5 has unknown key; line 4 must report BEFORE line 5!
    writeFileSync(
      join(home, MODELS_FILE_NAME),
      [
        "{",
        '  "providers": {',
        '    "openai": {',
        '      "baseUrl": "https://bad.example/v1\\n",',
        '      "bogusKey": true,',
        '      "apiKey": "sk-never-allowed"',
        "    },",
        '    "nl-custom": {',
        '      "variant": "chat_completions",',
        '      "baseUrl": "https://ok.example/v1",',
        '      "models": [{ "id": "bad\\nid" }]',
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );

    const res = await readModelsFile(home);
    expect(res.status).toBe("declaration_error");
    if (res.status !== "declaration_error") return;
    // Strict source order: line 4 < line 5 < line 6 < line 11
    const lines = res.problems.map((p) => p.position.line);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
    expect(lines[0]).toBe(4);
    expect(res.blockedBuiltInProviders).toEqual(["openai"]);

    // Case-insensitive header override on built-in openrouter ("X-Title" overridden by "x-title")
    // plus short-credential notice in headless stderr
    const receivedTitles: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        receivedTitles.push(req.headers.get("x-title"));
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-or",
            object: "chat.completion.chunk",
            created: 1,
            model: "openrouter/auto",
            choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-or",
            object: "chat.completion.chunk",
            created: 1,
            model: "openrouter/auto",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const orHome = makeTempDir("or-home-");
      const repo = makeTempDir("or-repo-");
      const taskFile = join(repo, "task.txt");
      writeFileSync(taskFile, "Hi");
      const openrouterModelId =
        defaultProviders()
          .find((p) => p.id === "openrouter")
          ?.getModels()[0]?.id ?? "";
      writeFileSync(
        join(orHome, MODELS_FILE_NAME),
        JSON.stringify({
          providers: {
            openrouter: {
              baseUrl: `http://127.0.0.1:${server.port}/v1`,
              headers: { "x-title": "My Custom Title" },
            },
          },
        }),
      );
      const launcherRes = createConfiguredChildLauncher();
      if (!launcherRes.ok) throw new Error(launcherRes.message);

      let stderr = "";
      const runRes = await runHeadless({
        args: {
          model: `openrouter/${openrouterModelId}`,
          taskFile,
          outputDir: join(makeTempDir("or-out-"), "run"),
          repoRoot: repo,
          approvalPolicy: "auto-approve",
          profile: "default",
        },
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          CODING_AGENT_HOME: orHome,
          OPENROUTER_API_KEY: "k12345",
        },
        stdout: () => {},
        stderr: (t) => {
          stderr += t;
        },
        launcher: launcherRes.launcher,
        signal: new AbortController().signal,
      });
      expect(runRes.exitCode).toBe(0);
      expect(receivedTitles).toEqual(["My Custom Title"]);
      expect(stderr).toContain(
        'A credential for "openrouter" is shorter than 8 characters; text that contains it will also be redacted.',
      );
    } finally {
      server.stop(true);
    }
  });

  test("preserves programmatic AI createCustomProvider apiKey and optional baseUrl contracts", () => {
    const provider = createCustomProvider({
      id: "programmatic-test",
      variant: "chat_completions",
      apiKey: "sk-programmatic-only",
      models: [{ id: "m1" }],
    });
    expect(provider.id).toBe("programmatic-test");
    expect(provider.baseUrl).toBeUndefined();
    expect(
      listModels(
        createProviderDirectoryStartup(captureCredentialSnapshot({})).owner.reader.snapshot(),
      ).length,
    ).toBeGreaterThan(0);
  });
});
