import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, ChildProcessLauncher } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { canonicalPathKey } from "../../src/extensions/path-key.ts";
import { gitUpdateIncompleteMarker, PackageManager } from "../../src/packages/manager.ts";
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
        pid: 42425,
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

describe("PackageManager update and resolve", () => {
  let root: string;
  let home: string;
  let repoRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cda-619-upd-"));
    home = join(root, "home");
    repoRoot = join(root, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("update in offline mode skips all network activity and returns ok", async () => {
    await writeFile(join(home, "settings.json"), JSON.stringify({ packages: ["npm:foo"] }));
    const { launcher, commands } = createFakeLauncher(() => ({ exitCode: 0 }));
    const settings = await SettingsManager.create({ home, repoRoot });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: { CODING_AGENT_OFFLINE: "true" },
    });

    const result = await manager.update();
    expect(result.ok).toBe(true);
    expect(result.skippedOffline).toBe(true);
    expect(result.message).toBe("Skipped package updates (offline mode)");
    expect(commands).toHaveLength(0);
  });

  test("update skips pinned npm and local, hints on targeted pinned npm, and handles partial failures", async () => {
    const localPkg = join(root, "local-pkg");
    await mkdir(localPkg, { recursive: true });
    await writeFile(join(localPkg, "index.ts"), "export default () => {};\n");

    const npmBase = join(home, "packages", "npm", "node_modules");
    await mkdir(join(npmBase, "pinned-pkg"), { recursive: true });
    await writeFile(
      join(npmBase, "pinned-pkg", "package.json"),
      JSON.stringify({ name: "pinned-pkg", version: "1.0.0" }),
    );
    await mkdir(join(npmBase, "unpinned-pkg"), { recursive: true });
    await writeFile(
      join(npmBase, "unpinned-pkg", "package.json"),
      JSON.stringify({ name: "unpinned-pkg", version: "1.0.0" }),
    );
    await mkdir(join(npmBase, "broken-pkg"), { recursive: true });
    await writeFile(
      join(npmBase, "broken-pkg", "package.json"),
      JSON.stringify({ name: "broken-pkg", version: "1.0.0" }),
    );

    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({
        packages: ["npm:pinned-pkg@1.0.0", "npm:unpinned-pkg@^1.0.0", "npm:broken-pkg", localPkg],
      }),
    );

    const { launcher, commands } = createFakeLauncher(async (argv, cwd) => {
      if (argv[1] === "add" && argv.includes("unpinned-pkg@^1.0.0")) {
        await writeFile(
          join(cwd, "node_modules", "unpinned-pkg", "package.json"),
          JSON.stringify({ name: "unpinned-pkg", version: "1.1.0" }),
        );
        return { exitCode: 0 };
      }
      if (argv[1] === "add" && argv.includes("broken-pkg@latest")) {
        return { exitCode: 1, stderr: "error: registry unreachable" };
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

    // Bulk update continues past broken-pkg and reports partial failure.
    const bulk = await manager.update({ scope: "global" });
    expect(bulk.ok).toBe(false);
    const byId = new Map(bulk.items.map((item) => [item.canonicalIdentity, item]));
    expect(byId.get("npm:pinned-pkg")?.status).toBe("pinned (skipped)");
    expect(byId.get("npm:unpinned-pkg")?.status).toBe("updated");
    expect(byId.get("npm:broken-pkg")?.status).toBe("failed");
    expect(byId.get(`local:${canonicalPathKey(localPkg)}`)?.status).toBe("local (skipped)");
    // Unversioned npm package updates via `bun add <name>@latest`, ranged via `bun add <name>@<range>`.
    expect(
      commands.some((c) => c.argv[1] === "add" && c.argv.includes("unpinned-pkg@^1.0.0")),
    ).toBe(true);
    expect(commands.some((c) => c.argv[1] === "add" && c.argv.includes("broken-pkg@latest"))).toBe(
      true,
    );

    // Targeted pinned npm reports pinned (skipped) with install hint.
    const targeted = await manager.update({ source: "npm:pinned-pkg", scope: "global" });
    expect(targeted.ok).toBe(true);
    expect(targeted.items).toHaveLength(1);
    expect(targeted.items[0]?.status).toBe("pinned (skipped)");
    expect(targeted.items[0]?.hint).toContain("coding-agent packages install");
  });

  test("git update caps concurrency at 4 and uses .update-incomplete marker", async () => {
    const repos = ["r1", "r2", "r3", "r4", "r5", "r6"];
    const gitBase = join(home, "packages", "git", "github.com", "acme");
    for (const r of repos) {
      const dir = join(gitBase, r);
      await mkdir(join(dir, ".git"), { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: r }));
    }
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ packages: repos.map((r) => `git:github.com/acme/${r}`) }),
    );

    let activeGitFetches = 0;
    let maxActiveGitFetches = 0;
    let markerSeenDuringReset = false;

    const { launcher, commands } = createFakeLauncher(async (argv, cwd) => {
      if (argv.includes("rev-parse") && argv.includes("--show-toplevel")) {
        return { exitCode: 0, stdout: `${cwd}\n` };
      }
      if (argv.includes("rev-parse") && argv.includes("HEAD")) {
        return { exitCode: 0, stdout: "1111111111111111111111111111111111111111\n" };
      }
      if (argv.includes("rev-parse") && argv.includes("FETCH_HEAD^{commit}")) {
        return { exitCode: 0, stdout: "2222222222222222222222222222222222222222\n" };
      }
      if (argv.includes("fetch")) {
        activeGitFetches++;
        maxActiveGitFetches = Math.max(maxActiveGitFetches, activeGitFetches);
        await Bun.sleep(20);
        activeGitFetches--;
        return { exitCode: 0 };
      }
      if (argv.includes("reset")) {
        if (existsSync(gitUpdateIncompleteMarker(cwd))) {
          markerSeenDuringReset = true;
        }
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

    const result = await manager.update({ scope: "global" });
    expect(result.ok).toBe(true);
    expect(result.items).toHaveLength(6);
    expect(result.items.every((i) => i.status === "updated")).toBe(true);
    expect(maxActiveGitFetches).toBeLessThanOrEqual(4);
    expect(maxActiveGitFetches).toBeGreaterThan(1);
    expect(markerSeenDuringReset).toBe(true);
    // Markers removed after completion.
    for (const r of repos) {
      expect(existsSync(gitUpdateIncompleteMarker(join(gitBase, r)))).toBe(false);
    }
    // Unpinned git fetch explicitly targets remote `HEAD`.
    expect(commands.some((c) => c.argv.includes("fetch") && c.argv.includes("HEAD"))).toBe(true);
  });

  test("git update reinstalls instead of resetting parent repo when package .git is missing", async () => {
    // Package directory exists under repoRoot/.coding-agent/packages/git/... but has no `.git`.
    const targetDir = join(
      repoRoot,
      ".coding-agent",
      "packages",
      "git",
      "github.com",
      "acme",
      "lost-git",
    );
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "stale.txt"), "stale");
    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({ packages: ["git:github.com/acme/lost-git"] }),
    );

    const { launcher, commands } = createFakeLauncher(async (argv) => {
      if (argv.includes("clone")) {
        const dest = argv[argv.length - 1] ?? "";
        await mkdir(join(dest, ".git"), { recursive: true });
        await writeFile(join(dest, "fresh.txt"), "fresh");
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });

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

    const result = await manager.update({ scope: "repository" });
    expect(result.ok).toBe(true);
    expect(commands.some((c) => c.argv.includes("reset"))).toBe(false);
    expect(commands.some((c) => c.argv.includes("clone"))).toBe(true);
    expect(existsSync(join(targetDir, "fresh.txt"))).toBe(true);
  });

  test("unpinned git update fetches remote HEAD (main) rather than an alphabetically earlier branch", async () => {
    // Real git integration check: a bare repo with `aaa-feature` and default `HEAD -> main`.
    const bare = join(root, "bare.git");
    const work = join(root, "work");
    const clone = join(root, "clone");
    const run = (cmd: string[], cwd: string) => {
      const res = Bun.spawnSync(cmd, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      if (!res.success) {
        throw new Error(`${cmd.join(" ")} failed: ${res.stderr.toString()}`);
      }
      return res.stdout.toString().trim();
    };

    await mkdir(bare, { recursive: true });
    await mkdir(work, { recursive: true });
    await mkdir(clone, { recursive: true });
    run(["git", "init", "--bare", "--initial-branch=main"], bare);
    run(["git", "init", "--initial-branch=main"], work);
    run(["git", "remote", "add", "origin", bare], work);
    await writeFile(join(work, "branch.txt"), "main-v1");
    run(["git", "add", "."], work);
    run(["git", "commit", "-m", "v1"], work);
    run(["git", "tag", "v1"], work);
    run(["git", "push", "origin", "main", "v1"], work);

    run(["git", "checkout", "-b", "aaa-feature"], work);
    await writeFile(join(work, "branch.txt"), "aaa-feature");
    run(["git", "commit", "-am", "aaa"], work);
    run(["git", "push", "origin", "aaa-feature"], work);

    run(["git", "checkout", "main"], work);
    await writeFile(join(work, "branch.txt"), "main-v2");
    run(["git", "commit", "-am", "main-v2"], work);
    run(["git", "push", "origin", "main"], work);

    // Simulate a repo originally created via `git init` + pinned fetch of `v1`.
    run(["git", "init"], clone);
    run(["git", "remote", "add", "origin", bare], clone);
    run(["git", "fetch", "--depth", "1", "--no-tags", "origin", "v1"], clone);
    run(["git", "checkout", "--detach", "FETCH_HEAD"], clone);

    // Fetching explicit `origin HEAD` selects `main-v2`, not `aaa-feature`.
    run(["git", "fetch", "--depth", "1", "--no-tags", "origin", "HEAD"], clone);
    run(["git", "reset", "--hard", "FETCH_HEAD^{commit}"], clone);
    expect(await Bun.file(join(clone, "branch.txt")).text()).toBe("main-v2");
  });

  test("update and remove not-found errors never leak query tokens from raw source", async () => {
    const { launcher } = createFakeLauncher(() => ({ exitCode: 0 }));
    const settings = await SettingsManager.create({ home, repoRoot });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings,
      isRepositoryTrusted: () => true,
      env: {},
    });

    const secretUrl = "https://git.corp/org/repo?private_token=SECRET123";
    const updated = await manager.update({ source: secretUrl, scope: "global" });
    expect(updated.ok).toBe(false);
    expect(updated.message).not.toContain("SECRET123");
    expect(updated.message).toContain("git:git.corp/org/repo");

    const removed = await manager.remove(secretUrl, { scope: "global" });
    expect(removed.ok).toBe(false);
    if (!removed.ok) {
      expect(removed.message).not.toContain("SECRET123");
      expect(removed.message).toContain("git:git.corp/org/repo");
    }
  });

  test("real Bun npm update upgrades unchanged semver range, moved dist-tag, unversioned latest, and changed range", async () => {
    // Build a minimal valid POSIX ustar `.tgz` containing `package/package.json`.
    const makeTarball = (name: string, version: string): Uint8Array => {
      const content = new TextEncoder().encode(`${JSON.stringify({ name, version }, null, 2)}\n`);
      const header = new Uint8Array(512);
      const writeStr = (offset: number, text: string) => {
        const bytes = new TextEncoder().encode(text);
        header.set(bytes, offset);
      };
      const writeOctal = (offset: number, value: number, width: number) => {
        writeStr(offset, `${value.toString(8).padStart(width - 1, "0")}\0`);
      };
      writeStr(0, "package/package.json");
      writeOctal(100, 0o644, 8);
      writeOctal(108, 0, 8);
      writeOctal(116, 0, 8);
      writeOctal(124, content.length, 12);
      writeOctal(136, Math.floor(Date.now() / 1000), 12);
      header.fill(0x20, 148, 156);
      writeStr(156, "0");
      writeStr(257, "ustar\0");
      writeStr(263, "00");
      let checksum = 0;
      for (const byte of header) checksum += byte;
      writeStr(148, `${checksum.toString(8).padStart(6, "0")}\0 `);

      const paddedSize = Math.ceil(content.length / 512) * 512;
      const tar = new Uint8Array(512 + paddedSize + 1024);
      tar.set(header, 0);
      tar.set(content, 512);
      return Bun.gzipSync(tar);
    };

    const tarballs = new Map<string, Uint8Array>();
    const versionsByPkg: Record<string, { distTags: Record<string, string>; versions: string[] }> =
      {
        "demo-range": { distTags: { latest: "1.0.0" }, versions: ["1.0.0"] },
        "demo-tag": { distTags: { latest: "1.0.0", next: "1.0.0" }, versions: ["1.0.0"] },
        "demo-latest": { distTags: { latest: "1.0.0" }, versions: ["1.0.0"] },
      };

    const ensureTarball = (name: string, version: string) => {
      const key = `${name}-${version}.tgz`;
      let bytes = tarballs.get(key);
      if (bytes === undefined) {
        bytes = makeTarball(name, version);
        tarballs.set(key, bytes);
      }
      return { key, bytes };
    };

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname.replace(/^\/+/, "");
        if (path.endsWith(".tgz")) {
          const bytes = tarballs.get(path);
          if (!bytes) return new Response("not found", { status: 404 });
          return new Response(new Uint8Array(bytes), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        const entry = versionsByPkg[path];
        if (!entry) return new Response("not found", { status: 404 });
        const versions: Record<string, unknown> = {};
        for (const v of entry.versions) {
          const { key, bytes } = ensureTarball(path, v);
          const shasum = createHash("sha1").update(bytes).digest("hex");
          const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
          versions[v] = {
            name: path,
            version: v,
            dist: {
              tarball: `http://127.0.0.1:${server.port}/${key}`,
              shasum,
              integrity,
            },
          };
        }
        return Response.json({
          name: path,
          "dist-tags": entry.distTags,
          versions,
        });
      },
    });

    const prevRegistry = process.env.NPM_CONFIG_REGISTRY;
    process.env.NPM_CONFIG_REGISTRY = `http://127.0.0.1:${server.port}`;

    try {
      const launched = createConfiguredChildLauncher([]);
      expect(launched.ok).toBe(true);
      if (!launched.ok) return;

      const settings = await SettingsManager.create({ home, repoRoot });
      const manager = new PackageManager({
        codingAgentHome: home,
        repoRoot,
        launcher: launched.launcher,
        settings,
        isRepositoryTrusted: () => true,
        env: {
          NPM_CONFIG_REGISTRY: `http://127.0.0.1:${server.port}`,
          BUN_INSTALL_CACHE_DIR: join(root, "bun-cache"),
        },
      });

      const readInstalledVersion = async (name: string) => {
        const raw = await readFile(
          join(home, "packages", "npm", "node_modules", name, "package.json"),
          "utf8",
        );
        return (JSON.parse(raw) as { version: string }).version;
      };

      // Install initial 1.0.0 versions.
      expect((await manager.install("npm:demo-range@^1.0.0", { scope: "global" })).ok).toBe(true);
      expect((await manager.install("npm:demo-tag@next", { scope: "global" })).ok).toBe(true);
      expect((await manager.install("npm:demo-latest", { scope: "global" })).ok).toBe(true);
      expect(await readInstalledVersion("demo-range")).toBe("1.0.0");
      expect(await readInstalledVersion("demo-tag")).toBe("1.0.0");
      expect(await readInstalledVersion("demo-latest")).toBe("1.0.0");

      // Publish 1.1.0, 2.0.0, and 2.1.0; move `next` to 2.0.0 (with newer 2.1.0 also published)
      // and `latest` to 2.0.0.
      versionsByPkg["demo-range"] = {
        distTags: { latest: "2.0.0" },
        versions: ["1.0.0", "1.1.0", "2.0.0"],
      };
      versionsByPkg["demo-tag"] = {
        distTags: { latest: "1.0.0", next: "2.0.0" },
        versions: ["1.0.0", "2.0.0", "2.1.0"],
      };
      versionsByPkg["demo-latest"] = {
        distTags: { latest: "2.0.0" },
        versions: ["1.0.0", "2.0.0"],
      };

      const updated = await manager.update({ scope: "global" });
      expect(updated.ok).toBe(true);
      expect(await readInstalledVersion("demo-range")).toBe("1.1.0");
      // Must stay at the exact version `next` points to (2.0.0), not overshoot to 2.1.0.
      expect(await readInstalledVersion("demo-tag")).toBe("2.0.0");
      expect(await readInstalledVersion("demo-latest")).toBe("2.0.0");

      // Change Settings range from `^1.0.0` to `^2.0.0` and update again.
      await writeFile(
        join(home, "settings.json"),
        JSON.stringify({ packages: ["npm:demo-range@^2.0.0"] }),
      );
      await settings.reload();
      const rangeChanged = await manager.update({ scope: "global" });
      expect(rangeChanged.ok).toBe(true);
      expect(await readInstalledVersion("demo-range")).toBe("2.0.0");
    } finally {
      server.stop(true);
      if (prevRegistry === undefined) {
        delete process.env.NPM_CONFIG_REGISTRY;
      } else {
        process.env.NPM_CONFIG_REGISTRY = prevRegistry;
      }
    }
  });

  test("resolve discovers resources, applies repo-over-global precedence and autoload:false delta, and returns storeRoots", async () => {
    const globalPkg = join(home, "packages", "npm", "node_modules", "shared");
    await mkdir(join(globalPkg, "extensions"), { recursive: true });
    await writeFile(join(globalPkg, "extensions", "a.ts"), "export default () => {};\n");
    await writeFile(join(globalPkg, "extensions", "b.ts"), "export default () => {};\n");

    const localExt = join(repoRoot, "local-pkg");
    await mkdir(join(localExt, "prompts"), { recursive: true });
    await writeFile(join(localExt, "prompts", "review.md"), "# Review\n");

    await writeFile(join(home, "settings.json"), JSON.stringify({ packages: ["npm:shared"] }));
    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({
        packages: [
          { source: "npm:shared", autoload: false, extensions: ["!extensions/b.ts"] },
          { source: "npm:unmatched-global", autoload: false, extensions: ["!x.ts"] },
          "../local-pkg",
        ],
      }),
    );

    const { launcher } = createFakeLauncher(() => ({ exitCode: 0 }));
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

    const resolved = await manager.resolve({ mode: "startup" });
    expect(resolved.extensions.map((e) => e.relativePath)).toEqual(["extensions/a.ts"]);
    expect(resolved.prompts.map((p) => p.relativePath)).toEqual(["prompts/review.md"]);
    expect(resolved.diagnostics.some((d) => d.code === "unmatched_delta_filter")).toBe(true);
    expect(resolved.storeRoots.length).toBeGreaterThan(0);
  });

  test("resolve recovers git packages with .update-incomplete marker and handles temporary --package offline/fallback", async () => {
    const gitTarget = join(home, "packages", "git", "github.com", "acme", "broken");
    await mkdir(join(gitTarget, ".git"), { recursive: true });
    await writeFile(gitUpdateIncompleteMarker(gitTarget), "incomplete\n");
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ packages: ["git:github.com/acme/broken"] }),
    );

    const { launcher, commands } = createFakeLauncher(async (argv) => {
      if (argv.includes("clone")) {
        const dest = argv[argv.length - 1] ?? "";
        await mkdir(join(dest, "extensions"), { recursive: true });
        await writeFile(join(dest, "extensions", "recovered.ts"), "export default () => {};\n");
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

    const resolved = await manager.resolve({ mode: "startup" });
    expect(commands.some((c) => c.argv.includes("clone"))).toBe(true);
    expect(existsSync(gitUpdateIncompleteMarker(gitTarget))).toBe(false);
    expect(resolved.extensions.map((e) => e.relativePath)).toEqual(["extensions/recovered.ts"]);

    // Offline temporary package that is uncached fails clearly.
    const offlineResolved = await manager.resolve({
      mode: "startup",
      offline: true,
      temporarySources: ["npm:uncached-temp@1.0.0"],
    });
    expect(offlineResolved.temporaryFailures).toHaveLength(1);
    expect(offlineResolved.temporaryFailures[0]?.message).toContain("offline");
  });

  test("keeps the other Packages when resolving one of them throws", async () => {
    const localPkg = join(root, "local-pkg");
    await mkdir(join(localPkg, "extensions"), { recursive: true });
    await writeFile(join(localPkg, "extensions", "ok.ts"), "export default () => {};\n");
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ packages: ["npm:throws", localPkg] }),
    );
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher: createFakeLauncher(() => ({ exitCode: 0 })).launcher,
      settings: await SettingsManager.create({ home, repoRoot }),
      isRepositoryTrusted: () => true,
      env: {},
    });

    const resolved = await manager.resolve({
      mode: "startup",
      onProgress: () => {
        throw new Error("boom");
      },
    });

    expect(resolved.extensions.map((entry) => entry.relativePath)).toEqual(["extensions/ok.ts"]);
    expect(resolved.diagnostics).toContainEqual(
      expect.objectContaining({ code: "resolve_failed", origin: "npm:throws" }),
    );
  });

  test("names a --package git source without a package name after its repository", async () => {
    const { launcher } = createFakeLauncher(async (argv) => {
      if (argv.includes("clone")) {
        const dest = argv[argv.length - 1] ?? "";
        await mkdir(join(dest, ".git"), { recursive: true });
        await mkdir(join(dest, "extensions"), { recursive: true });
        await writeFile(join(dest, "extensions", "a.ts"), "export default () => {};\n");
      }
      return { exitCode: 0 };
    });
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings: await SettingsManager.create({ home, repoRoot }),
      isRepositoryTrusted: () => true,
      env: {},
    });

    const resolved = await manager.resolve({
      mode: "startup",
      temporarySources: ["git:github.com/acme/tools"],
    });

    expect(resolved.extensions.map((entry) => entry.packageName)).toEqual(["tools"]);
  });

  test("an aborted resolve skips only the installs and still loads what is on disk", async () => {
    const localPkg = join(root, "after-pkg");
    await mkdir(localPkg, { recursive: true });
    await writeFile(join(localPkg, "index.ts"), "export default () => {};\n");
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ packages: ["npm:missing-one", "npm:missing-two", localPkg] }),
    );
    const { launcher, commands } = createFakeLauncher(() => ({ exitCode: 0 }));
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings: await SettingsManager.create({ home, repoRoot }),
      isRepositoryTrusted: () => true,
      env: {},
    });

    const resolved = await manager.resolve({ mode: "reload", signal: AbortSignal.abort() });

    expect(commands).toHaveLength(0);
    expect(resolved.summary.cancelled).toBe(true);
    expect(resolved.packages.map((entry) => entry.status)).toEqual([
      "failed",
      "failed",
      "installed",
    ]);
    expect(resolved.extensions).toHaveLength(1);
    expect(resolved.diagnostics.filter((d) => d.code === "aborted")).toHaveLength(2);
  });

  test("an aborted resolve lists a --package source it did not install, with no progress", async () => {
    const { launcher, commands } = createFakeLauncher(() => ({ exitCode: 0 }));
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher,
      settings: await SettingsManager.create({ home, repoRoot }),
      isRepositoryTrusted: () => true,
      env: {},
    });
    const progress: string[] = [];

    const resolved = await manager.resolve({
      mode: "reload",
      temporarySources: ["npm:temp-missing"],
      signal: AbortSignal.abort(),
      onProgress: (event) => progress.push(event.message),
    });

    expect(commands).toHaveLength(0);
    expect(progress).toEqual([]);
    expect(resolved.summary.cancelled).toBe(true);
    expect(resolved.packages).toMatchObject([{ scope: "temporary", status: "failed" }]);
    expect(resolved.temporaryFailures).toHaveLength(1);
    expect(resolved.diagnostics.map((d) => d.code)).toContain("aborted");
  });

  test("lists a --package source that is not cached offline, or cannot be read", async () => {
    const manager = new PackageManager({
      codingAgentHome: home,
      repoRoot,
      launcher: createFakeLauncher(() => ({ exitCode: 0 })).launcher,
      settings: await SettingsManager.create({ home, repoRoot }),
      isRepositoryTrusted: () => true,
      env: {},
    });

    const resolved = await manager.resolve({
      mode: "startup",
      offline: true,
      temporarySources: ["npm:uncached-temp@1.0.0", join(root, "no-such-dir")],
    });

    expect(resolved.packages.map((entry) => entry.status)).toEqual(["missing", "failed"]);
  });
});
