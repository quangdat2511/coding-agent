import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type ChildProcessLauncher,
  createToolAcquirer,
  type ManagedToolAsset,
  type ManagedToolsManifest,
  type PlatformArchKey,
  type ToolAcquirer,
} from "@coding-agent/tools";
import { prefetchManagedBinaries } from "../src/prefetch.ts";
import { onWindows } from "./support/platform.ts";

// These tests run the real acquirer, so what they prove is how prefetch and a Tool Call share it.
// Only the network and the child processes are fake. A Windows download is a zip that a different
// extractor unpacks, which the fake launcher below does not stand in for.

const ARCHIVE = new TextEncoder().encode("archive");
const TARGETS: readonly PlatformArchKey[] = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];

const manifest: ManagedToolsManifest = (() => {
  const asset: ManagedToolAsset = {
    asset: "archive.tar.gz",
    bytes: ARCHIVE.byteLength,
    sha256: createHash("sha256").update(ARCHIVE).digest("hex"),
  };
  const assets = Object.fromEntries(TARGETS.map((key) => [key, asset])) as Record<
    PlatformArchKey,
    ManagedToolAsset
  >;
  return {
    schemaVersion: 1,
    tools: {
      fd: {
        version: "10.5.2",
        repo: "sharkdp/fd",
        tagPrefix: "v",
        minimumVersion: "10.5.1",
        assets,
      },
      rg: {
        version: "16.0.0",
        repo: "BurntSushi/ripgrep",
        tagPrefix: "",
        minimumVersion: "13.0.0",
        assets,
      },
    },
  };
})();

// Runs `tar` by writing both binaries into the extraction directory, and answers --version.
const launcher: ChildProcessLauncher = {
  terminateAll() {},
  launch(command) {
    const [program = "", ...rest] = command;
    let stdout = "";
    if (basename(program) === "tar") {
      for (const name of ["rg", "fd"]) {
        const path = join(rest[3] ?? "", name);
        writeFileSync(path, "binary");
        chmodSync(path, 0o755);
      }
    } else {
      stdout = basename(program) === "rg" ? "ripgrep 16.0.0\n" : "fd 10.5.2\n";
    }
    const text = (value: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (value !== "") controller.enqueue(new TextEncoder().encode(value));
          controller.close();
        },
      });
    return {
      pid: 1,
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
      stdout: text(stdout),
      stderr: text(""),
      kill: () => undefined,
    } as unknown as ReturnType<ChildProcessLauncher["launch"]>;
  },
};

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-prefetch-")));
});

afterEach(async () => {
  await rm(cacheDir, { recursive: true, force: true });
});

// A network that holds each download until `release()`, or refuses it while `down` is set.
function network() {
  const gate = Promise.withResolvers<void>();
  const state = { downloads: 0, down: false, held: true };
  const fetchImpl = async () => {
    state.downloads++;
    if (state.held) await gate.promise;
    if (state.down) throw new Error("connection refused");
    return new Response(ARCHIVE);
  };
  return {
    state,
    fetchImpl,
    release: () => {
      state.held = false;
      gate.resolve();
    },
  };
}

function realAcquirer(fetchImpl: () => Promise<Response>): ToolAcquirer {
  return createToolAcquirer({
    launcher,
    env: { PATH: "", CODING_AGENT_CACHE_DIR: cacheDir },
    manifest,
    fetchImpl,
    sleep: async () => undefined,
    retryBackoffMs: [],
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 5_000) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe.skipIf(onWindows)("prefetching the Managed Binaries over the real acquirer", () => {
  it("shares its download with a Tool Call that needs the binary meanwhile", async () => {
    const net = network();
    const acquirer = realAcquirer(net.fetchImpl);
    const notices: string[] = [];

    const prefetch = prefetchManagedBinaries(acquirer, (text) => notices.push(text));
    await until(() => net.state.downloads === 2);
    // grep and find ask the acquirer exactly like this, while rg is still downloading.
    const toolCall = acquirer.acquire("rg");
    await Bun.sleep(20);
    net.release();
    const result = await toolCall;
    // stop() aborts what is still in flight. The Tool Call waited for rg only, and fd can still be
    // installing, so wait for both notices before stopping the prefetch.
    await until(() => notices.length === 2);
    await prefetch.stop();

    expect(result).toMatchObject({ ok: true, version: "16.0.0" });
    // One download per binary: the Tool Call joined the prefetch's rg download.
    expect(net.state.downloads).toBe(2);
    expect(notices).toHaveLength(2);
  });

  it("leaves a failed fetch to be tried again by the next Tool Call", async () => {
    const net = network();
    net.release();
    net.state.down = true;
    const acquirer = realAcquirer(net.fetchImpl);
    const notices: string[] = [];

    await prefetchManagedBinaries(acquirer, (text) => notices.push(text)).stop();
    const failedDownloads = net.state.downloads;

    // The failure is silent in the Session, and nothing remembers it.
    expect(failedDownloads).toBeGreaterThanOrEqual(2);
    expect(notices).toEqual([]);

    net.state.down = false;
    const retried = await acquirer.acquire("rg");

    expect(retried).toMatchObject({ ok: true, version: "16.0.0" });
    expect(net.state.downloads).toBeGreaterThan(failedDownloads);
  });
});
