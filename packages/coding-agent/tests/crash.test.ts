import { expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommandLine } from "../src/command-line.ts";
import { applyCommandCrashContext, type CrashContext, writeCrashLog } from "../src/crash-log.ts";
import { noModeBits, noSignalHandlers } from "./support/platform.ts";
import {
  bunLikeShebang,
  runProcess,
  startProcess,
  withTemporaryDirectory,
} from "./support/process.ts";

it.each(["uncaughtException", "unhandledRejection", "mainCatch"])(
  "logs %s and releases the Session lock",
  async (trigger) => {
    await withTemporaryDirectory(async (cwd) => {
      const result = await runProcess(
        [...bunLikeShebang, join(import.meta.dir, "support/crash-process.ts"), trigger],
        {
          cwd,
          env: {
            CODING_AGENT_HOME: cwd,
            GOOGLE_API_KEY: "env-secret",
            OTHER: "private-env",
            TERM: "env-secret",
          },
        },
      );
      expect(result.exitCode).toBe(70);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /^coding-agent: internal error: failure [^\n]+\ncoding-agent: crash log written to .+\n$/,
      );
      const logs = join(cwd, "logs");
      const files = readdirSync(logs);
      expect(files).toHaveLength(1);
      const file = join(logs, files[0] ?? "");
      const text = readFileSync(file, "utf8");
      expect(JSON.parse(text)).toMatchObject({ schemaVersion: 1, trigger, exitCode: 70 });
      expect(text + result.stderr).not.toMatch(/env-secret|login-secret|private-/);
      expect(existsSync(readFileSync(join(cwd, "lock-path"), "utf8"))).toBe(false);
    });
  },
);

const context = (home: string) => ({
  home,
  repoRoot: join(home, "repo"),
  env: {},
  redact: (s: string) => s,
});
it.skipIf(noModeBits)("creates private logs", async () =>
  withTemporaryDirectory(async (home) => {
    writeCrashLog(context(home), "mainCatch", new Error("oops"));
    const logs = join(home, "logs");
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    expect(statSync(join(logs, readdirSync(logs)[0] ?? "")).mode & 0o777).toBe(0o600);
  }),
);
it.each(["EPERM", "EBUSY"])("reports %s without retry", async (code) =>
  withTemporaryDirectory(async (home) => {
    let calls = 0;
    const report = writeCrashLog(context(home), "mainCatch", "failure", undefined, () => {
      calls++;
      throw Object.assign(new Error("private"), { code });
    });
    expect(calls).toBe(1);
    expect(report).toContain(`could not be written: ${code}`);
    expect(report).not.toContain("private");
  }),
);
it("bounds cyclic aggregates and rotates only crash files", async () =>
  withTemporaryDirectory(async (home) => {
    const args = context(home);
    writeCrashLog(args, "mainCatch", "first");
    const logs = join(home, "logs");
    for (let i = 0; i < 22; i++) writeFileSync(join(logs, `crash-0${i}.json`), "");
    writeFileSync(join(logs, "debug-old.json"), "");
    const error = new AggregateError(
      [new Error("Cookie: hidden")],
      `${args.repoRoot}/src?token=hidden`,
    );
    error.cause = error;
    error.stack = "🦊".repeat(70000);
    writeCrashLog(args, "mainCatch", error);
    const files = readdirSync(logs);
    expect(files).toHaveLength(21);
    expect(files).toContain("debug-old.json");
    const text =
      files
        .filter((name) => name.startsWith("crash-"))
        .map((name) => readFileSync(join(logs, name), "utf8"))
        .find((s) => s.includes("<REPO>")) ?? "";
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(65536);
    expect(JSON.parse(text).error.stack).toContain("[truncated]");
    expect(text).not.toContain("hidden");
  }));

it.each(["force", "render", "recursive", "exit"])(
  "runs synchronous cleanup on %s",
  async (mode) => {
    await withTemporaryDirectory(async (cwd) => {
      const result = await runProcess(
        [...bunLikeShebang, join(import.meta.dir, "support/crash-process.ts"), mode],
        { cwd, env: { CODING_AGENT_HOME: cwd } },
      );
      expect(result.exitCode).toBe(mode === "force" ? 130 : mode === "exit" ? 0 : 70);
      expect(readFileSync(join(cwd, "cleanup"), "utf8")).toBe(
        mode === "exit" ? "children" : "terminal children",
      );
      if (mode !== "render") {
        expect(result.stderr).toBe("");
        expect(existsSync(join(cwd, "logs"))).toBe(false);
      } else expect(result.stderr).toContain("crash log written");
    });
  },
);

it("keeps schema enums valid when a short secret overlaps a command", async () =>
  withTemporaryDirectory(async (home) => {
    const args = context(home);
    writeCrashLog(
      { ...args, command: "interactive", redact: (text) => text.replaceAll("a", "[redacted]") },
      "mainCatch",
      new Error("a"),
    );
    const logs = join(home, "logs");
    const record = JSON.parse(readFileSync(join(logs, readdirSync(logs)[0] ?? ""), "utf8"));
    expect(record).toMatchObject({
      trigger: "mainCatch",
      runtime: { entryMode: "interactive" },
      error: { message: "[redacted]" },
    });
  }));

it.each([
  ["interactive", "interactive"],
  ["run", "headless"],
  ["rpc", "rpc"],
  ["acp", "acp"],
  ["one-shot", "one-shot"],
  ["sessions", "cli"],
  ["packages", "cli"],
] as const)("logs the entry mode of %s as %s", async (command, entryMode) =>
  withTemporaryDirectory(async (home) => {
    writeCrashLog({ ...context(home), command }, "mainCatch", new Error("oops"));
    const logs = join(home, "logs");
    const record = JSON.parse(readFileSync(join(logs, readdirSync(logs)[0] ?? ""), "utf8"));
    expect(record).toMatchObject({ runtime: { entryMode, subcommand: command } });
  }),
);

it("records packages subcommand, packageAction, offline/temporaryPackageCount flags, and CODING_AGENT_OFFLINE while excluding NPM_*/BUN_*/GIT_* env vars", async () =>
  withTemporaryDirectory(async (home) => {
    const parsedPackages = parseCommandLine(
      ["packages", "install", "npm:secret-pkg", "--offline"],
      home,
    );
    expect(parsedPackages.ok).toBe(true);
    const pkgCtx = {
      ...context(home),
      env: {
        CODING_AGENT_OFFLINE: "1",
        BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache",
        NPM_TOKEN: "npm_secret_token",
        BUN_CONFIG_TOKEN: "bun_secret_token",
        GIT_ASKPASS: "/usr/bin/askpass",
        GIT_SSH_COMMAND: "ssh -i /home/user/.ssh/id_secret",
      },
    };
    if (parsedPackages.ok) applyCommandCrashContext(pkgCtx, parsedPackages);
    writeCrashLog(pkgCtx, "mainCatch", new Error("install failed"));

    const logs = join(home, "logs");
    const raw = readFileSync(join(logs, readdirSync(logs)[0] ?? ""), "utf8");
    const record = JSON.parse(raw);
    expect(record.runtime).toMatchObject({
      entryMode: "cli",
      subcommand: "packages",
      packageAction: "install",
      flags: { offline: true },
    });
    expect(record.terminal.env).toEqual({ CODING_AGENT_OFFLINE: "1" });
    expect(raw).not.toContain("secret-pkg");
    expect(raw).not.toContain("bun-cache");
    expect(raw).not.toContain("npm_secret_token");
    expect(raw).not.toContain("bun_secret_token");
    expect(raw).not.toContain("askpass");
    expect(raw).not.toContain("id_secret");

    // Interactive/one-shot/rpc record temporaryPackageCount, never raw --package values.
    const parsedInteractive = parseCommandLine(
      ["--offline", "--package", "npm:@corp/private-pkg", "--package", "git:corp.internal/a/b"],
      home,
    );
    expect(parsedInteractive.ok).toBe(true);
    const interactiveCtx: CrashContext = context(home);
    if (parsedInteractive.ok) applyCommandCrashContext(interactiveCtx, parsedInteractive);
    expect(interactiveCtx.flags).toEqual({ offline: true, temporaryPackageCount: 2 });
    expect(JSON.stringify(interactiveCtx)).not.toContain("private-pkg");
    expect(JSON.stringify(interactiveCtx)).not.toContain("corp.internal");
  }));

it.skipIf(noSignalHandlers)(
  "forces shutdown on a second signal during stalled startup",
  async () => {
    await withTemporaryDirectory(async (cwd) => {
      const child = startProcess(
        [...bunLikeShebang, join(import.meta.dir, "support/crash-process.ts"), "signals"],
        { cwd, env: { CODING_AGENT_HOME: cwd } },
      );
      const waitFor = async (name: string) => {
        const end = Date.now() + 5000;
        while (!existsSync(join(cwd, name))) {
          if (Date.now() > end) throw new Error(`No ${name} marker`);
          await Bun.sleep(10);
        }
      };
      try {
        await waitFor("ready");
        child.signal("SIGINT");
        await waitFor("aborting");
        child.signal("SIGTERM");
        expect(await child.finished).toMatchObject({
          exitCode: 130,
          killedBy: null,
          stderr: "",
          stdout: "",
        });
        expect(readFileSync(join(cwd, "cleanup"), "utf8")).toBe("terminal children");
        expect(existsSync(readFileSync(join(cwd, "lock-path"), "utf8"))).toBe(false);
      } finally {
        child.signal("SIGKILL");
        await child.finished;
      }
    });
  },
  15000,
);
