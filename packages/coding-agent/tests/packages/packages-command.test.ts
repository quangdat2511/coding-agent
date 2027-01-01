import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, ChildProcessLauncher } from "@coding-agent/tools";
import { reportInstallTelemetry } from "../../src/install-telemetry.ts";
import type { InteractiveArgs } from "../../src/interactive-args.ts";
import { parsePackagesArgs } from "../../src/packages-args.ts";
import { runPackagesCommand } from "../../src/packages-command.ts";
import { SettingsManager } from "../../src/settings/manager.ts";

function createStubLauncher(
  handler: (
    argv: readonly string[],
    cwd: string,
    signal?: AbortSignal,
  ) =>
    | Promise<{ exitCode: number; stdout?: string; stderr?: string }>
    | {
        exitCode: number;
        stdout?: string;
        stderr?: string;
      },
): ChildProcessLauncher {
  return {
    terminateAll() {},
    launch(argv, options) {
      const cwd = options?.cwd ?? process.cwd();
      let resolveExited: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });
      const stdoutChunks: Uint8Array[] = [];
      const stderrChunks: Uint8Array[] = [];
      let childRef: { exitCode: number | null; signalCode: NodeJS.Signals | null } | undefined;
      const done = Promise.resolve(handler(argv, cwd)).then((res) => {
        if (res.stdout) stdoutChunks.push(new TextEncoder().encode(res.stdout));
        if (res.stderr) stderrChunks.push(new TextEncoder().encode(res.stderr));
        if (childRef !== undefined) {
          childRef.exitCode = res.exitCode;
          childRef.signalCode = null;
        }
        resolveExited(res.exitCode);
      });
      const streamOf = (chunks: Uint8Array[]) =>
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await done;
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        });
      const childState = {
        pid: 42426,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: streamOf(stdoutChunks),
        stderr: streamOf(stderrChunks),
        exited,
        kill() {
          if (childRef !== undefined && childRef.exitCode === null) {
            childRef.exitCode = null;
            childRef.signalCode = "SIGTERM";
            resolveExited(143);
          }
        },
      };
      childRef = childState;
      return childState as unknown as ChildProcess;
    },
  };
}

describe("packages CLI command and offline telemetry", () => {
  let root: string;
  let home: string;
  let repoRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cda-619-cmd-"));
    home = join(root, "home");
    repoRoot = join(root, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("mutating --repository commands fail closed with exit 2 when untrusted", async () => {
    const launcher = createStubLauncher(() => ({ exitCode: 0 }));

    for (const tokens of [
      ["install", "npm:foo", "--repository"],
      ["remove", "npm:foo", "--repository"],
      ["update", "--repository"],
    ]) {
      const parsed = parsePackagesArgs(tokens, repoRoot, "linux");
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      let err = "";
      const code = await runPackagesCommand({
        args: parsed.args,
        cwd: repoRoot,
        home,
        env: {},
        launcher,
        stdout: () => {},
        stderr: (t) => {
          err += t;
        },
      });
      expect(code).toBe(2);
      expect(err).toContain("--trust-project");
      expect(err).toContain("/trust");
    }
  });

  test("packages list is read-only, skips untrusted repo cleanly, and supports --json", async () => {
    const pkgDir = join(home, "packages", "npm", "node_modules", "alpha");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "alpha", version: "1.0.0" }),
    );
    await writeFile(join(home, "settings.json"), JSON.stringify({ packages: ["npm:alpha@1.0.0"] }));

    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({ packages: ["npm:repo-only"] }),
    );

    const launcher = createStubLauncher(() => ({ exitCode: 0 }));
    const parsedText = parsePackagesArgs(["list"], repoRoot, "linux");
    expect(parsedText.ok).toBe(true);
    if (!parsedText.ok) return;

    let out = "";
    const exitText = await runPackagesCommand({
      args: parsedText.args,
      cwd: repoRoot,
      home,
      env: {},
      launcher,
      stdout: (t) => {
        out += t;
      },
      stderr: () => {},
    });
    expect(exitText).toBe(0);
    expect(out).toContain("Global packages:");
    expect(out).toContain("npm:alpha@1.0.0");
    expect(out).toContain("Repository packages:");

    const parsedJson = parsePackagesArgs(["list", "--json"], repoRoot, "linux");
    expect(parsedJson.ok).toBe(true);
    if (!parsedJson.ok) return;
    let jsonOut = "";
    const exitJson = await runPackagesCommand({
      args: parsedJson.args,
      cwd: repoRoot,
      home,
      env: {},
      launcher,
      stdout: (t) => {
        jsonOut += t;
      },
      stderr: () => {},
    });
    expect(exitJson).toBe(0);
    const data = JSON.parse(jsonOut) as {
      global: Array<{ canonicalIdentity: string; status: string }>;
      repositoryTrust: string;
    };
    expect(data.global[0]?.canonicalIdentity).toBe("npm:alpha");
    expect(data.repositoryTrust).toBe("untrusted");
  });

  test("packages update --offline skips network activity and exits 0", async () => {
    const launcher = createStubLauncher(() => ({ exitCode: 1 }));
    const parsed = parsePackagesArgs(["update", "--offline"], repoRoot, "linux");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    let out = "";
    const code = await runPackagesCommand({
      args: parsed.args,
      cwd: repoRoot,
      home,
      env: {},
      launcher,
      stdout: (t) => {
        out += t;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out).toContain("Skipped package updates (offline mode)");
  });

  test("aborted signal releases store lock and exits 130", async () => {
    const controller = new AbortController();
    controller.abort();
    const launcher = createStubLauncher(() => ({ exitCode: 0 }));
    const parsed = parsePackagesArgs(["install", "npm:slow-pkg"], repoRoot, "linux");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const code = await runPackagesCommand({
      args: parsed.args,
      cwd: repoRoot,
      home,
      env: {},
      launcher,
      signal: controller.signal,
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(130);
    expect(existsSync(join(home, "packages", ".lock"))).toBe(false);
  });

  test("reportInstallTelemetry skips telemetry when --offline is set", async () => {
    const settings = await SettingsManager.createReadOnly({ home });
    let called = false;
    const args: InteractiveArgs = {
      repoRoot,
      approvalPolicy: "ask",
      offline: true,
    };
    reportInstallTelemetry(args, settings, {}, () => {
      called = true;
    });
    await Bun.sleep(10);
    expect(called).toBe(false);
  });

  test("CLI subprocess dispatches packages subcommands and enforces exit codes", async () => {
    const cliEntry = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const runCli = async (cliArgs: readonly string[]) => {
      const proc = Bun.spawn([process.execPath, cliEntry, ...cliArgs], {
        cwd: repoRoot,
        env: { ...process.env, CODING_AGENT_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { out, err, code };
    };

    const listRes = await runCli(["packages", "list", "--json"]);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.out)).toMatchObject({ global: [], repository: [] });

    const untrustedRes = await runCli(["packages", "install", "npm:foo", "--repository"]);
    expect(untrustedRes.code).toBe(2);
    expect(untrustedRes.err).toContain("--trust-project");

    const runPkgRes = await runCli([
      "run",
      "--model",
      "gpt-5",
      "--task-file",
      "task.md",
      "--package",
      "npm:foo",
    ]);
    expect(runPkgRes.code).toBe(2);
    expect(runPkgRes.err).toContain("--package");
  });
});
