import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChildLaunchOptions,
  type ChildProcess,
  type ChildProcessLauncher,
  createChildProcessLauncher,
} from "@coding-agent/tools";
import {
  buildBunArgs,
  buildGitArgs,
  extractRedactedErrorLine,
  MAX_STDERR_LINE_LENGTH,
  removeStagingDirWithRetries,
  runBun,
  runGit,
  STRIPPED_GIT_ENV_VARS,
} from "../src/packages/runner.ts";
import { noSignalHandlers } from "./support/platform.ts";

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "packages-runner-test-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("package runner argument builders", () => {
  it("constructs embedded bun argv with all fixed non-overridable flags", () => {
    const argv = buildBunArgs("add", ["my-pkg@1.2.3"], {
      execPath: "/usr/local/bin/coding-agent",
      bunfigPath: "/home/.coding-agent/packages/npm/bunfig.toml",
      cacheDir: "/home/.coding-agent/cache/bun",
      env: {},
    });

    expect(argv).toEqual([
      "/usr/local/bin/coding-agent",
      "add",
      "--ignore-scripts",
      "--linker=hoisted",
      "--config=/home/.coding-agent/packages/npm/bunfig.toml",
      "--no-progress",
      "--silent",
      "--omit=peer",
      "--cache-dir=/home/.coding-agent/cache/bun",
      "my-pkg@1.2.3",
    ]);
  });

  it("adds --omit=dev for git dependency installs, --offline when offline, and respects BUN_INSTALL_CACHE_DIR", () => {
    const argv = buildBunArgs("install", [], {
      execPath: "/bin/bun",
      bunfigPath: "/store/npm/bunfig.toml",
      cacheDir: "/store/cache/bun",
      omitDev: true,
      offline: true,
      env: { BUN_INSTALL_CACHE_DIR: "/custom/cache" },
    });

    expect(argv).toContain("--ignore-scripts");
    expect(argv).toContain("--linker=hoisted");
    expect(argv).toContain("--omit=peer");
    expect(argv).toContain("--omit=dev");
    expect(argv).toContain("--offline");
    expect(argv.some((arg) => arg.startsWith("--cache-dir="))).toBe(false);
  });

  it("rejects flag arguments in bun args so fixed flags cannot be overridden", () => {
    expect(() =>
      buildBunArgs("add", ["--linker=isolated", "my-pkg"], {
        bunfigPath: "/store/npm/bunfig.toml",
      }),
    ).toThrow(/Unexpected flag "--linker=isolated"/);
    expect(() =>
      buildBunArgs("add", ["--", "my-pkg"], {
        bunfigPath: "/store/npm/bunfig.toml",
      }),
    ).toThrow(/Unexpected flag "--"/);
  });

  it("constructs hardened git argv for POSIX and Windows", () => {
    const posixArgv = buildGitArgs(["clone", "--depth", "1", "https://github.com/org/repo.git"], {
      platform: "linux",
    });
    expect(posixArgv).toEqual([
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.symlinks=false",
      "-c",
      "core.longpaths=true",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "submodule.recurse=false",
      "clone",
      "--depth",
      "1",
      "https://github.com/org/repo.git",
    ]);

    const winArgv = buildGitArgs(["fetch", "origin", "main"], { platform: "win32" });
    expect(winArgv.slice(0, 11)).toEqual([
      "git",
      "-c",
      "core.hooksPath=NUL",
      "-c",
      "core.symlinks=false",
      "-c",
      "core.longpaths=true",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "submodule.recurse=false",
    ]);
  });
});

describe("extractRedactedErrorLine", () => {
  it("extracts one meaningful error line, redacts secrets/tokens/userinfo, scrubs paths, and strips ANSI controls", () => {
    const rawStderr = [
      "Cloning into '/tmp/staging'...",
      "\x1b[31mfatal: authentication failed for 'https://user:ghp_secretToken123456@git.corp.internal/org/repo.git?token=abc123' in /home/alice/work/repo/.coding-agent/packages\x1b[0m",
      "hint: check your credentials",
    ].join("\n");

    const line = extractRedactedErrorLine(rawStderr, {
      redact: (text) => text.replaceAll("secret-credential", "[redacted]"),
      repoRoot: "/home/alice/work/repo",
      homeDir: "/home/alice",
      platform: "linux",
    });

    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\x1b");
    expect(line).not.toContain("ghp_secretToken123456");
    expect(line).not.toContain("abc123");
    expect(line).not.toContain("/home/alice");
    expect(line).toContain("https://[redacted]@git.corp.internal/org/repo.git");
    expect(line).toContain("<REPO>/.coding-agent/packages");
    expect(line?.length).toBeLessThanOrEqual(MAX_STDERR_LINE_LENGTH);
  });

  it("truncates long error lines to at most 256 characters", () => {
    const longStderr = `error: ${"x".repeat(400)}`;
    const line = extractRedactedErrorLine(longStderr);
    expect(line).toBeDefined();
    expect(line?.length).toBeLessThanOrEqual(MAX_STDERR_LINE_LENGTH);
    expect(line?.endsWith("...")).toBe(true);
  });

  it("prioritizes fatal:/error: lines ahead of warning lines containing secondary keywords", () => {
    const stderr = [
      "warning: unable to access '/root/.config/git/attributes': Permission denied",
      "fatal: repository 'https://github.com/org/missing.git' not found",
    ].join("\n");
    expect(extractRedactedErrorLine(stderr)).toBe(
      "fatal: repository 'https://github.com/org/missing.git' not found",
    );
  });

  it("returns undefined for blank stderr", () => {
    expect(extractRedactedErrorLine("   \n\t\n  ")).toBeUndefined();
  });
});

describe("staging cleanup retries", () => {
  it("retries up to 3 times on Windows EBUSY/EPERM and warns instead of throwing if still locked", async () => {
    let attempts = 0;
    const slept: number[] = [];
    const lockedResult = await removeStagingDirWithRetries("/staging/abc", {
      platform: "win32",
      sleep: async (ms) => {
        slept.push(ms);
      },
      removeDir: async () => {
        attempts++;
        throw errnoError("EBUSY", "resource busy");
      },
    });

    expect(attempts).toBe(3);
    expect(slept.length).toBe(2);
    expect(lockedResult.ok).toBe(false);
    if (!lockedResult.ok) {
      expect(lockedResult.warning).toContain("resource busy");
    }

    let okAttempts = 0;
    const recovered = await removeStagingDirWithRetries("/staging/def", {
      platform: "win32",
      sleep: async () => {},
      removeDir: async () => {
        okAttempts++;
        if (okAttempts < 3) throw errnoError("EPERM", "operation not permitted");
      },
    });
    expect(okAttempts).toBe(3);
    expect(recovered).toEqual({ ok: true });
  });
});

describe("runBun and runGit", () => {
  it("forces BUN_BE_BUN=1 via overrideEnv and captures stdout/stderr", async () => {
    const capturedCalls: Array<{
      command: readonly string[];
      options?: ChildLaunchOptions;
    }> = [];
    const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
    if (!configured.ok) throw new Error(configured.message);

    const spyLauncher: ChildProcessLauncher = {
      terminateAll: () => configured.launcher.terminateAll(),
      launch: (command, options) => {
        capturedCalls.push({ command, options });
        return configured.launcher.launch(
          [
            process.execPath,
            "--no-env-file",
            "-e",
            `console.log(process.env.BUN_BE_BUN); console.error("error: token npm_1234567890abcdef failed"); process.exit(1);`,
          ],
          options,
        );
      },
    };

    const result = await runBun({
      launcher: spyLauncher,
      subcommand: "add",
      args: ["example-pkg"],
      cwd: tempDir,
      bunfigPath: join(tempDir, "bunfig.toml"),
      cacheDir: join(tempDir, "cache"),
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.options?.overrideEnv).toEqual({ BUN_BE_BUN: "1" });
    expect(capturedCalls[0]?.command).toContain("--ignore-scripts");
    expect(capturedCalls[0]?.command).toContain("--linker=hoisted");
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.trim()).toBe("1");
    expect(result.stderrLine).toBeDefined();
    expect(result.stderrLine).not.toContain("npm_1234567890abcdef");
    expect(result.stderrLine).toContain("[redacted]");
  });

  it("forces GIT_TERMINAL_PROMPT=0, sets default GIT_SSH_COMMAND, and returns an actionable error on ENOENT", async () => {
    let seenOptions: ChildLaunchOptions | undefined;
    const missingGitLauncher: ChildProcessLauncher = {
      terminateAll() {},
      launch(_command, options): ChildProcess {
        seenOptions = options;
        throw errnoError("ENOENT", "spawn git ENOENT");
      },
    };

    const winResult = await runGit({
      launcher: missingGitLauncher,
      args: ["clone", "https://github.com/org/repo.git"],
      cwd: tempDir,
      platform: "win32",
    });

    expect(seenOptions?.overrideEnv).toEqual({
      ...STRIPPED_GIT_ENV_VARS,
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(seenOptions?.defaultEnv).toEqual({ GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    expect(winResult.ok).toBe(false);
    expect(winResult.errorCode).toBe("git_not_found");
    expect(winResult.message).toContain("git");
    expect(winResult.message).toContain("PATH");
    expect(winResult.message).toContain("Git for Windows");

    const missingCwdResult = await runGit({
      launcher: missingGitLauncher,
      args: ["status"],
      cwd: join(tempDir, "does-not-exist"),
      platform: "win32",
    });
    expect(missingCwdResult.ok).toBe(false);
    expect(missingCwdResult.errorCode).toBe("spawn_failed");
  });

  it("strips host GIT_DIR and GIT_ALLOW_PROTOCOL while preserving GIT_CONFIG_COUNT in real child processes", async () => {
    const savedGitDir = process.env.GIT_DIR;
    const savedAllow = process.env.GIT_ALLOW_PROTOCOL;
    const savedConfigCount = process.env.GIT_CONFIG_COUNT;
    process.env.GIT_DIR = "/host/override/git-dir";
    process.env.GIT_ALLOW_PROTOCOL = "file";
    process.env.GIT_CONFIG_COUNT = "1";
    try {
      const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
      if (!configured.ok) throw new Error(configured.message);
      const envPrinter: ChildProcessLauncher = {
        terminateAll: () => configured.launcher.terminateAll(),
        launch: (_command, options) =>
          configured.launcher.launch(
            [
              process.execPath,
              "--no-env-file",
              "-e",
              `console.log(JSON.stringify({ gitDir: process.env.GIT_DIR ?? null, allow: process.env.GIT_ALLOW_PROTOCOL ?? null, configCount: process.env.GIT_CONFIG_COUNT ?? null, prompt: process.env.GIT_TERMINAL_PROMPT }));`,
            ],
            options,
          ),
      };

      const result = await runGit({
        launcher: envPrinter,
        args: ["status"],
        cwd: tempDir,
      });
      expect(result.ok).toBe(true);
      expect(JSON.parse(result.stdout)).toEqual({
        gitDir: null,
        allow: null,
        configCount: "1",
        prompt: "0",
      });
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
      if (savedAllow === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = savedAllow;
      if (savedConfigCount === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = savedConfigCount;
    }
  });

  it("blocks network requests when runBun runs with offline: true", async () => {
    const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
    if (!configured.ok) throw new Error(configured.message);

    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const bunfigPath = join(tempDir, "bunfig.toml");
      await writeFile(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "offline-test", private: true }),
      );
      await writeFile(bunfigPath, `[install]\nregistry = "http://127.0.0.1:${server.port}"\n`);

      const result = await runBun({
        launcher: configured.launcher,
        subcommand: "add",
        args: ["nonexistent-offline-test-pkg@1.0.0"],
        cwd: tempDir,
        bunfigPath,
        cacheDir: join(tempDir, "empty-cache"),
        offline: true,
        env: {},
      });

      expect(result.ok).toBe(false);
      expect(hits).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  it("preserves already-received stdout when a background descendant holds pipes open", async () => {
    const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
    if (!configured.ok) throw new Error(configured.message);

    const leakyLauncher: ChildProcessLauncher = {
      terminateAll: () => configured.launcher.terminateAll(),
      launch: (_command, options) =>
        configured.launcher.launch(
          [
            process.execPath,
            "--no-env-file",
            "-e",
            `console.log("hello"); Bun.spawn([process.execPath, "--no-env-file", "-e", "await Bun.sleep(600)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();`,
          ],
          options,
        ),
    };

    const result = await runBun({
      launcher: leakyLauncher,
      subcommand: "install",
      args: [],
      cwd: tempDir,
      bunfigPath: join(tempDir, "bunfig.toml"),
    });

    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("hello");
  });

  it.skipIf(noSignalHandlers)(
    "escalates to SIGKILL and waits for a process that ignores SIGTERM before returning on abort",
    async () => {
      const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
      if (!configured.ok) throw new Error(configured.message);
      const markerPath = join(tempDir, "after-abort.txt");
      const controller = new AbortController();

      const stubbornLauncher: ChildProcessLauncher = {
        terminateAll: () => configured.launcher.terminateAll(),
        launch: (_command, options) =>
          configured.launcher.launch(
            [
              process.execPath,
              "--no-env-file",
              "-e",
              `process.on("SIGTERM", () => {}); console.log("ready"); await Bun.sleep(5000); await Bun.write(${JSON.stringify(markerPath)}, "leaked");`,
            ],
            options,
          ),
      };

      setTimeout(() => controller.abort(), 80);
      const result = await runBun({
        launcher: stubbornLauncher,
        subcommand: "install",
        args: [],
        cwd: tempDir,
        bunfigPath: join(tempDir, "bunfig.toml"),
        signal: controller.signal,
      });

      expect(result.ok).toBe(false);
      expect(result.aborted).toBe(true);
      await Bun.sleep(150);
      expect(await stat(markerPath).catch(() => undefined)).toBeUndefined();
    },
  );

  it("terminates subprocess and cleans stagingDir when AbortSignal fires", async () => {
    const stagingDir = join(tempDir, "staging");
    await mkdir(stagingDir, { recursive: true });
    const configured = createChildProcessLauncher(["CDA_TEST_CREDENTIAL"]);
    if (!configured.ok) throw new Error(configured.message);

    const controller = new AbortController();
    let intercepted = false;
    const hangingLauncher: ChildProcessLauncher = {
      terminateAll: () => configured.launcher.terminateAll(),
      launch: (command, options) => {
        if (!intercepted) {
          intercepted = true;
          return configured.launcher.launch(
            [process.execPath, "--no-env-file", "-e", "setInterval(() => {}, 1000);"],
            options,
          );
        }
        return configured.launcher.launch(command, options);
      },
    };

    setTimeout(() => controller.abort(), 50);
    const result = await runBun({
      launcher: hangingLauncher,
      subcommand: "install",
      args: [],
      cwd: tempDir,
      bunfigPath: join(tempDir, "bunfig.toml"),
      signal: controller.signal,
      stagingDir,
    });

    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.errorCode).toBe("aborted");
    expect(await stat(stagingDir).catch(() => undefined)).toBeUndefined();
  });
});
