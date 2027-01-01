import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, ChildProcessLauncher } from "@coding-agent/tools";
import { PackageManager } from "../../src/packages/manager.ts";
import { SettingsManager } from "../../src/settings/manager.ts";

interface RecordedCommand {
  readonly argv: readonly string[];
  readonly cwd: string;
}

function createFakeLauncher(
  handler: (
    argv: readonly string[],
    cwd: string,
  ) =>
    | Promise<{ exitCode: number; stdout?: string; stderr?: string }>
    | {
        exitCode: number;
        stdout?: string;
        stderr?: string;
      },
): { launcher: ChildProcessLauncher; commands: RecordedCommand[] } {
  const commands: RecordedCommand[] = [];
  const launcher: ChildProcessLauncher = {
    terminateAll() {},
    launch(argv, options) {
      const cwd = options?.cwd ?? process.cwd();
      commands.push({ argv, cwd });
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
        pid: 42424,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: streamOf(stdoutChunks),
        stderr: streamOf(stderrChunks),
        exited,
        kill() {},
      };
      childRef = childState;
      return childState as unknown as ChildProcess;
    },
  };
  return { launcher, commands };
}

describe("PackageManager install, remove, and list", () => {
  let root: string;
  let home: string;
  let repoRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cda-619-mgr-"));
    home = join(root, "home");
    repoRoot = join(root, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("install persists npm source verbatim, preserves existing filters on same identity, and lists it", async () => {
    const { launcher, commands } = createFakeLauncher(async (argv, cwd) => {
      if (argv[1] === "add") {
        const spec = argv[argv.length - 1] ?? "";
        const name = spec.startsWith("@")
          ? spec.slice(
              0,
              spec.indexOf("@", spec.indexOf("/") + 1) === -1
                ? spec.length
                : spec.indexOf("@", spec.indexOf("/") + 1),
            )
          : (spec.split("@")[0] ?? spec);
        const pkgDir = join(cwd, "node_modules", ...name.split("/"));
        await mkdir(pkgDir, { recursive: true });
        await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name, version: "1.2.3" }));
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });

    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({
        packages: [{ source: "npm:@org/tool@^1.0.0", extensions: ["!bad.ts"] }],
      }),
    );

    const settings = await SettingsManager.create({ home, repoRoot });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: {},
    });

    const installed = await manager.install("npm:@org/tool@1.2.3", { scope: "global" });
    expect(installed.ok).toBe(true);
    expect(commands.some((c) => c.argv[1] === "add" && c.argv.includes("@org/tool@1.2.3"))).toBe(
      true,
    );

    // Source updated verbatim and existing filter preserved.
    const raw = JSON.parse(await readFile(join(home, "settings.json"), "utf8")) as {
      packages: Array<{ source: string; extensions?: string[] }>;
    };
    expect(raw.packages).toHaveLength(1);
    expect(raw.packages[0]?.source).toBe("npm:@org/tool@1.2.3");
    expect(raw.packages[0]?.extensions).toEqual(["!bad.ts"]);

    const listed = await manager.list({ scope: "global" });
    expect(listed.global).toHaveLength(1);
    expect(listed.global[0]?.canonicalIdentity).toBe("npm:@org/tool");
    expect(listed.global[0]?.installed).toBe(true);
    expect(listed.global[0]?.pinned).toBe(true);
    expect(listed.global[0]?.filtered).toBe(true);
  });

  test("install rolls back newly installed npm artifact when Settings write fails", async () => {
    const removedSpecs: string[] = [];
    const { launcher } = createFakeLauncher(async (argv, cwd) => {
      if (argv[1] === "add") {
        const pkgDir = join(cwd, "node_modules", "rollback-pkg");
        await mkdir(pkgDir, { recursive: true });
        await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "rollback-pkg" }));
        return { exitCode: 0 };
      }
      if (argv[1] === "remove") {
        removedSpecs.push(argv[argv.length - 1] ?? "");
        await rm(join(cwd, "node_modules", "rollback-pkg"), { recursive: true, force: true });
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });

    // Read-only SettingsManager forces Settings write to fail.
    const settings = await SettingsManager.createReadOnly({ home });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => false,
      env: {},
    });

    const result = await manager.install("npm:rollback-pkg@1.0.0", { scope: "global" });
    expect(result.ok).toBe(false);
    expect(removedSpecs).toEqual(["rollback-pkg"]);
    expect(existsSync(join(home, "packages", "npm", "node_modules", "rollback-pkg"))).toBe(false);
  });

  test("local install validates path without copying and remove never deletes local files", async () => {
    const localPkg = join(repoRoot, "tools", "my-ext");
    await mkdir(localPkg, { recursive: true });
    await writeFile(join(localPkg, "index.ts"), "export default () => {};\n");

    const { launcher } = createFakeLauncher(() => ({ exitCode: 0 }));
    const settings = await SettingsManager.create({
      home,
      repoRoot,
      trustGate: { evaluate: () => ({ allowed: true }) },
    });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      cwd: repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: {},
    });

    const installed = await manager.install("./tools/my-ext", { scope: "repository" });
    expect(installed.ok).toBe(true);

    const repoSettings = JSON.parse(
      await readFile(join(repoRoot, ".coding-agent", "settings.json"), "utf8"),
    ) as { packages: Array<{ source: string }> };
    expect(repoSettings.packages[0]?.source).toBe("../tools/my-ext");

    const removed = await manager.remove("./tools/my-ext", { scope: "repository" });
    expect(removed.ok).toBe(true);
    // Local files on disk must still exist!
    expect(existsSync(join(localPkg, "index.ts"))).toBe(true);
  });

  test("remove of repository autoload:false delta never touches global store", async () => {
    const globalPkgDir = join(home, "packages", "npm", "node_modules", "shared-pkg");
    await mkdir(globalPkgDir, { recursive: true });
    await writeFile(join(globalPkgDir, "package.json"), JSON.stringify({ name: "shared-pkg" }));
    await writeFile(join(home, "settings.json"), JSON.stringify({ packages: ["npm:shared-pkg"] }));

    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({
        packages: [{ source: "npm:shared-pkg", autoload: false, skills: ["!noisy"] }],
      }),
    );

    const { launcher, commands } = createFakeLauncher(() => ({ exitCode: 0 }));
    const settings = await SettingsManager.create({
      home,
      repoRoot,
      trustGate: { evaluate: () => ({ allowed: true }) },
    });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: {},
    });

    const removed = await manager.remove("npm:shared-pkg", { scope: "repository" });
    expect(removed.ok).toBe(true);
    expect(commands).toHaveLength(0);
    expect(existsSync(globalPkgDir)).toBe(true);

    const repoSettings = JSON.parse(
      await readFile(join(repoRoot, ".coding-agent", "settings.json"), "utf8"),
    ) as { packages: unknown[] };
    expect(repoSettings.packages).toHaveLength(0);
  });

  test("git install stages then renames atomically and remove prunes empty parents", async () => {
    const { launcher, commands } = createFakeLauncher(async (argv, cwd) => {
      if (argv.includes("clone")) {
        const dest = argv[argv.length - 1] ?? "";
        await mkdir(join(dest, ".git"), { recursive: true });
        await writeFile(join(dest, "package.json"), JSON.stringify({ name: "git-pkg" }));
        return { exitCode: 0 };
      }
      if (argv[1] === "install") {
        await mkdir(join(cwd, "node_modules"), { recursive: true });
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });

    const settings = await SettingsManager.create({ home, repoRoot });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: {},
    });

    const installed = await manager.install("git:github.com/acme/plugin", { scope: "global" });
    expect(installed.ok).toBe(true);
    const targetDir = join(home, "packages", "git", "github.com", "acme", "plugin");
    expect(existsSync(join(targetDir, "package.json"))).toBe(true);
    // Ran bun install --omit=dev --omit=peer because package.json exists.
    expect(commands.some((c) => c.argv[1] === "install" && c.argv.includes("--omit=dev"))).toBe(
      true,
    );

    const removed = await manager.remove("git:github.com/acme/plugin", { scope: "global" });
    expect(removed.ok).toBe(true);
    expect(existsSync(targetDir)).toBe(false);
    // Empty parent directories pruned up to git/.
    expect(existsSync(join(home, "packages", "git", "github.com"))).toBe(false);
    expect(existsSync(join(home, "packages", "git"))).toBe(true);
  });

  test("zero-arg install pre-warms missing declared packages and skips untrusted repo on --all", async () => {
    const { launcher, commands } = createFakeLauncher(async (argv, cwd) => {
      if (argv[1] === "add") {
        const pkgDir = join(cwd, "node_modules", "missing-pkg");
        await mkdir(pkgDir, { recursive: true });
        await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "missing-pkg" }));
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });

    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ packages: ["npm:missing-pkg@1.0.0"] }),
    );
    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({ packages: ["npm:repo-pkg"] }),
    );

    const settings = await SettingsManager.create({
      home,
      repoRoot,
      trustGate: {
        evaluate: () => ({
          allowed: false,
          code: "untrusted_repo_settings",
          reason: "untrusted",
        }),
      },
    });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => false,
      env: {},
    });

    const result = await manager.installDeclared({ scope: "all" });
    expect(result.ok).toBe(true);
    expect(commands.some((c) => c.argv.includes("missing-pkg@1.0.0"))).toBe(true);
    expect(result.notices.some((n) => n.toLowerCase().includes("not trusted"))).toBe(true);
  });
});
