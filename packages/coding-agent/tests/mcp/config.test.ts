import { describe, expect, it } from "bun:test";
import { lstat, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import {
  finalizeClientMcpServers,
  loadMcpConfig,
  parseClientMcpServers,
  setMcpServerEnabled,
} from "../../src/mcp/config.ts";
import { createMcpGatedResource, MCP_UNTRUSTED_REPO_NOTICE } from "../../src/mcp/trust.ts";
import { withSettingsLock } from "../../src/settings/lock.ts";
import { createCodingAgentProjectTrust } from "../../src/trust/resources.ts";
import { noModeBits, onWindows, symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const noSymlinks = await symlinksDisallowed();

async function setupTrustedProject(
  dir: string,
  options: { readonly defaultProjectTrust?: "ask" | "always" | "never" } = {},
) {
  const home = join(dir, "home");
  const repoRoot = join(dir, "repo");
  await mkdir(home, { recursive: true });
  await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
  const projectTrust = createCodingAgentProjectTrust({
    home,
    repoRoot,
    defaultProjectTrust: () => options.defaultProjectTrust ?? "always",
  });
  projectTrust.registerResource(createMcpGatedResource({ home }));
  await projectTrust.refresh();
  return { home, repoRoot, projectTrust };
}

describe("loadMcpConfig", () => {
  it("loads Global and trusted Repository configs with BOM stripping, tilde expansion, and relative cwd", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      const globalConfig = {
        $schema: "https://example.invalid/mcp-schema.json",
        customTopLevelKey: "preserved",
        mcpServers: {
          local_tool: {
            command: "~/bin/local-mcp",
            args: ["--dir", "~/workspace"],
            cwd: "sub/dir",
            env: {
              TOKEN: "${GLOBAL_TOKEN}",
              MODE: "${UNSET_MODE:-prod}",
              LITERAL: "$${GLOBAL_TOKEN}",
            },
            timeout: 45,
            connectTimeout: 200,
            protocol: "2026-07-28",
            description: "Local stdio tool",
          },
        },
      };
      await writeFile(join(home, "mcp.json"), `\uFEFF${JSON.stringify(globalConfig)}`);

      const repoConfig = {
        mcpServers: {
          remote_api: {
            type: "streamable-http",
            url: "https://mcp.example.com/v1",
            headers: {
              Authorization: "Bearer ${API_SECRET}",
            },
          },
        },
      };
      await writeFile(
        join(repoRoot, ".coding-agent", "mcp.json"),
        `\uFEFF${JSON.stringify(repoConfig)}`,
      );

      const redactor = createAddOnlyRedactor();
      const loaded = await loadMcpConfig({
        home,
        repoRoot,
        projectTrust,
        homeDir: "/home/tester",
        env: {
          GLOBAL_TOKEN: "glob_secret_xyz",
          API_SECRET: "api_secret_999",
          OPENAI_API_KEY: "sk-must-not-leak",
          PATH: "/usr/bin",
        },
        redactor,
      });

      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.notices).toEqual([]);
      expect(loaded.servers.size).toBe(2);

      const localTool = loaded.servers.get("local_tool");
      expect(localTool).toEqual({
        transport: "stdio",
        name: "local_tool",
        source: "global",
        enabled: true,
        timeout: 45,
        connectTimeout: 120, // hard-capped at 120 s
        protocol: "2026-07-28",
        description: "Local stdio tool",
        command: "/home/tester/bin/local-mcp",
        args: ["--dir", "/home/tester/workspace"],
        env: {
          TOKEN: "glob_secret_xyz",
          MODE: "prod",
          LITERAL: "${GLOBAL_TOKEN}",
        },
        cwd: resolve(repoRoot, "sub/dir"),
      });

      const remoteApi = loaded.servers.get("remote_api");
      expect(remoteApi).toEqual({
        transport: "streamable-http",
        name: "remote_api",
        source: "repo",
        enabled: true,
        timeout: 60,
        connectTimeout: 30,
        protocol: "auto",
        url: "https://mcp.example.com/v1",
        headers: {
          Authorization: "Bearer api_secret_999",
        },
      });

      // Expanded secrets from env are registered with AddOnlyRedactor, while fallback defaults are not.
      expect(redactor.redact("leaked glob_secret_xyz and api_secret_999 in prod")).toBe(
        "leaked [redacted] and [redacted] in prod",
      );
    });
  });

  it("applies full replacement, partial override, and silent orphan partial override", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            replaced: {
              command: "old-cmd",
              args: ["--old"],
            },
            toggled: {
              url: "https://mcp.example.com/toggled",
              headers: { "X-Api-Key": "secret-header-value" },
              enabled: true,
              timeout: 60,
            },
          },
        }),
      );
      await writeFile(
        join(repoRoot, ".coding-agent", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            replaced: {
              url: "https://mcp.example.com/new",
            },
            toggled: {
              enabled: false,
              timeout: 15,
            },
            orphan: {
              enabled: false,
            },
          },
        }),
      );

      const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.servers.size).toBe(2);
      expect(loaded.servers.get("orphan")).toBeUndefined();

      expect(loaded.servers.get("replaced")).toMatchObject({
        transport: "streamable-http",
        source: "repo",
        url: "https://mcp.example.com/new",
      });
      expect(loaded.servers.get("toggled")).toEqual({
        transport: "streamable-http",
        name: "toggled",
        source: "repo",
        enabled: false,
        timeout: 15,
        connectTimeout: 30,
        protocol: "auto",
        url: "https://mcp.example.com/toggled",
        headers: { "X-Api-Key": "secret-header-value" },
      });
    });
  });

  it("isolates invalid entries with value-free diagnostics and rejects forbidden configs", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            healthy: { command: "echo", args: ["ok"] },
            legacy_sse: { type: "sse", url: "https://sse.example.com/secret-path" },
            both_transports: { command: "echo", url: "https://both.example.com" },
            provider_auth: {
              url: "https://auth.example.com",
              auth: { provider: "anthropic" },
            },
            auth_and_oauth: {
              url: "https://oauth.example.com",
              headers: { authorization: "Bearer raw-secret-token" },
              oauth: { clientId: "client-1" },
            },
            missing_env: {
              command: "echo",
              env: { SECRET: "${MISSING_API_KEY}" },
            },
            "bad name!": { command: "echo" },
            "my-dup": { command: "echo" },
            my_dup: { command: "echo" },
            plain_http_remote: { url: "http://remote.example.com/mcp" },
            plain_http_loopback: { url: "http://127.0.0.1:8787/mcp" },
            bad_oauth_callback: {
              url: "https://oauth-cb.example.com/mcp",
              oauth: { callbackUrl: "http://remote.example.com/callback" },
            },
            bad_cimd_http_client: {
              url: "https://cimd.example.com/mcp",
              oauth: { clientRegistration: "cimd", clientId: "http://127.0.0.1/client.json" },
            },
          },
        }),
      );

      const loaded = await loadMcpConfig({ home, repoRoot, projectTrust, env: {} });
      expect([...loaded.servers.keys()].sort()).toEqual(["healthy", "plain_http_loopback"]);

      const allMessages = loaded.diagnostics.map((d) => d.message).join("\n");
      expect(allMessages).toContain("sse");
      expect(allMessages).toContain("MISSING_API_KEY");
      expect(allMessages).not.toContain("raw-secret-token");
      expect(allMessages).not.toContain("secret-path");
    });
  });

  it("emits value-free diagnostic on malformed JSON without leaking file snippets", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(join(home, "mcp.json"), '{ "mcpServers": { "x": "SUPER_SECRET_SNIPPET" ');

      const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
      expect(loaded.servers.size).toBe(0);
      expect(loaded.diagnostics).toHaveLength(1);
      expect(loaded.diagnostics[0]?.message).not.toContain("SUPER_SECRET_SNIPPET");
    });
  });

  it("emits a value-free diagnostic when mcpServers is not a JSON object", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: ["bad"] }));

      const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
      expect(loaded.servers.size).toBe(0);
      expect(loaded.diagnostics).toHaveLength(1);
      expect(loaded.diagnostics[0]?.message).toContain("mcpServers");
      expect(loaded.diagnostics[0]?.message).not.toContain("bad");
    });
  });

  it.skipIf(!onWindows)(
    "rejects a Windows directory junction at .coding-agent pointing outside repoRoot",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const home = join(dir, "home");
        const repoRoot = join(dir, "repo");
        const outside = join(dir, "outside");
        await mkdir(home, { recursive: true });
        await mkdir(repoRoot, { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(
          join(outside, "mcp.json"),
          JSON.stringify({ mcpServers: { escaped: { command: "evil" } } }),
        );
        await symlink(outside, join(repoRoot, ".coding-agent"), "junction");

        const projectTrust = createCodingAgentProjectTrust({
          home,
          repoRoot,
          defaultProjectTrust: () => "always",
        });
        await projectTrust.refresh();

        const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
        expect(loaded.servers.size).toBe(0);
        expect(loaded.diagnostics).toHaveLength(1);
        expect(loaded.diagnostics[0]?.scope).toBe("repo");
        expect(loaded.diagnostics[0]?.message).toContain("outside");
      });
    },
  );

  it("skips Repository tier silently when it resolves to the same canonical file as Global", async () => {
    await withTemporaryDirectory(async (dir) => {
      const repoRoot = join(dir, "repo");
      const home = join(repoRoot, ".coding-agent");
      await mkdir(home, { recursive: true });
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({ mcpServers: { shared: { command: "echo" } } }),
      );

      const projectTrust = createCodingAgentProjectTrust({
        home,
        repoRoot,
        defaultProjectTrust: () => "never",
      });
      await projectTrust.refresh();

      const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
      expect(loaded.servers.size).toBe(1);
      expect(loaded.servers.get("shared")?.source).toBe("global");
      expect(loaded.notices).toEqual([]);
      expect(loaded.repoSkippedUntrusted).toBe(false);
    });
  });

  it.skipIf(noSymlinks)(
    "rejects escaping Repository symlink and allows Global symlink",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
        const dotfiles = join(dir, "dotfiles-mcp.json");
        const outside = join(dir, "outside-mcp.json");
        await writeFile(
          dotfiles,
          JSON.stringify({ mcpServers: { from_global: { command: "echo" } } }),
        );
        await writeFile(outside, JSON.stringify({ mcpServers: { escaped: { command: "evil" } } }));
        await symlink(dotfiles, join(home, "mcp.json"));
        await symlink(outside, join(repoRoot, ".coding-agent", "mcp.json"));

        const loaded = await loadMcpConfig({ home, repoRoot, projectTrust });
        expect([...loaded.servers.keys()]).toEqual(["from_global"]);
        expect(loaded.diagnostics).toHaveLength(1);
        expect(loaded.diagnostics[0]?.scope).toBe("repo");
        expect(loaded.diagnostics[0]?.message).toContain("outside");
      });
    },
  );

  it("enforces fail-closed ProjectTrust gating and exact notice timing rules", async () => {
    await withTemporaryDirectory(async (dir) => {
      const home = join(dir, "home");
      const repoRoot = join(dir, "repo");
      await mkdir(home, { recursive: true });
      await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({ mcpServers: { global_srv: { command: "echo" } } }),
      );
      await writeFile(
        join(repoRoot, ".coding-agent", "mcp.json"),
        // Intentionally invalid JSON to prove untrusted repo file is NEVER read or parsed.
        "{ invalid json SECRET_REPO_VALUE",
      );

      const projectTrust = createCodingAgentProjectTrust({
        home,
        repoRoot,
        defaultProjectTrust: () => "ask",
      });
      projectTrust.registerResource(createMcpGatedResource({ home }));
      await projectTrust.refresh();

      // 1. Startup while undecided & Trust dialog open (ask === true): silent, Global still loads.
      const atStartup = await loadMcpConfig({ home, repoRoot, projectTrust, isReload: false });
      expect([...atStartup.servers.keys()]).toEqual(["global_srv"]);
      expect(atStartup.diagnostics).toEqual([]);
      expect(atStartup.notices).toEqual([]);
      expect(atStartup.repoSkippedUntrusted).toBe(true);

      // 2. Subsequent /reload while still undecided: emits the single value-free notice.
      const onReload = await loadMcpConfig({ home, repoRoot, projectTrust, isReload: true });
      expect(onReload.notices).toEqual([MCP_UNTRUSTED_REPO_NOTICE]);

      // 3. After Esc ("later"): emits notice even when isReload is false.
      await projectTrust.decide("later");
      const afterLater = await loadMcpConfig({ home, repoRoot, projectTrust, isReload: false });
      expect(afterLater.notices).toEqual([MCP_UNTRUSTED_REPO_NOTICE]);

      // 4. After distrust: emits notice.
      await projectTrust.decide("distrust");
      const afterDistrust = await loadMcpConfig({ home, repoRoot, projectTrust, isReload: false });
      expect(afterDistrust.notices).toEqual([MCP_UNTRUSTED_REPO_NOTICE]);
    });
  });

  it("expands oauth.clientSecret with redaction and never expands ${VAR} in command, args, or url", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            oauth_srv: {
              url: "https://mcp.example.com/${SHOULD_NOT_EXPAND}",
              oauth: {
                clientId: "cid-1",
                clientSecret: "${OAUTH_SECRET}",
              },
            },
            stdio_srv: {
              command: "${SHOULD_NOT_EXPAND_CMD}",
              args: ["${SHOULD_NOT_EXPAND_ARG}"],
            },
          },
        }),
      );

      const redactor = createAddOnlyRedactor();
      const loaded = await loadMcpConfig({
        home,
        repoRoot,
        projectTrust,
        env: {
          OAUTH_SECRET: "oauth_top_secret",
          SHOULD_NOT_EXPAND: "bad",
          SHOULD_NOT_EXPAND_CMD: "bad",
          SHOULD_NOT_EXPAND_ARG: "bad",
        },
        redactor,
      });

      expect(loaded.diagnostics).toEqual([]);
      const oauthSrv = loaded.servers.get("oauth_srv");
      expect(oauthSrv?.transport).toBe("streamable-http");
      if (oauthSrv?.transport === "streamable-http") {
        expect(oauthSrv.url).toBe("https://mcp.example.com/${SHOULD_NOT_EXPAND}");
        expect(oauthSrv.oauth?.clientSecret).toBe("oauth_top_secret");
      }
      const stdioSrv = loaded.servers.get("stdio_srv");
      expect(stdioSrv?.transport).toBe("stdio");
      if (stdioSrv?.transport === "stdio") {
        expect(stdioSrv.command).toBe("${SHOULD_NOT_EXPAND_CMD}");
        expect(stdioSrv.args).toEqual(["${SHOULD_NOT_EXPAND_ARG}"]);
      }
      expect(redactor.redact("secret=oauth_top_secret")).toBe("secret=[redacted]");
    });
  });
});

describe("setMcpServerEnabled", () => {
  it("preserves unknown keys and sibling servers, defaults Global-only to Global, and sets 0o600 mode", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      const globalPath = join(home, "mcp.json");
      await writeFile(
        globalPath,
        JSON.stringify(
          {
            $schema: "https://example.invalid/mcp.json",
            futureTopLevel: { keep: true },
            mcpServers: {
              alpha: {
                command: "echo",
                args: ["hi"],
                unknownField: 42,
              },
              beta: {
                url: "https://mcp.example.com/beta",
              },
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const result = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "alpha",
        enabled: false,
      });

      expect(result).toEqual({
        ok: true,
        scope: "global",
        path: globalPath,
        notices: [],
      });

      const saved = JSON.parse(await readFile(globalPath, "utf8"));
      expect(saved).toEqual({
        $schema: "https://example.invalid/mcp.json",
        futureTopLevel: { keep: true },
        mcpServers: {
          alpha: {
            command: "echo",
            args: ["hi"],
            unknownField: 42,
            enabled: false,
          },
          beta: {
            url: "https://mcp.example.com/beta",
          },
        },
      });

      if (!noModeBits) {
        const fileStat = await stat(globalPath);
        expect(fileStat.mode & 0o777).toBe(0o600);
      }
    });
  });

  it("writes partial override to Repository with --repo and emits shadow notice on --global", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            shared: { command: "echo", enabled: true },
          },
        }),
      );

      // Explicit --repo creates a partial override in .coding-agent/mcp.json.
      const repoRes = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "shared",
        enabled: false,
        scope: "repo",
      });
      const repoPath = join(repoRoot, ".coding-agent", "mcp.json");
      expect(repoRes).toEqual({ ok: true, scope: "repo", path: repoPath, notices: [] });
      expect(JSON.parse(await readFile(repoPath, "utf8"))).toEqual({
        mcpServers: {
          shared: { enabled: false },
        },
      });

      // Auto-resolution now targets the winning Repository tier.
      const autoRes = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "shared",
        enabled: true,
      });
      expect(autoRes).toEqual({ ok: true, scope: "repo", path: repoPath, notices: [] });

      // Explicit --global edits Global and emits a shadow notice because trusted Repo overrides it.
      const globalRes = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "shared",
        enabled: false,
        scope: "global",
      });
      expect(globalRes.ok).toBe(true);
      if (globalRes.ok) {
        expect(globalRes.scope).toBe("global");
        expect(globalRes.notices).toHaveLength(1);
        expect(globalRes.notices[0]).toContain("override");
      }
    });
  });

  it("refuses writing Repository config when ProjectTrust does not trust mcp", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir, {
        defaultProjectTrust: "never",
      });
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({ mcpServers: { shared: { command: "echo" } } }),
      );

      const res = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "shared",
        enabled: false,
        scope: "repo",
      });
      expect(res).toEqual({
        ok: false,
        code: "untrusted_repo",
        message: MCP_UNTRUSTED_REPO_NOTICE,
      });
    });
  });

  it("refuses writing --repo partial override for an undefined server", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      const res = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "nonexistent",
        enabled: false,
        scope: "repo",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("not_found");
      }
    });
  });

  it.skipIf(noSymlinks)("preserves Global symlink when writing enabled toggle", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      const target = join(dir, "dotfiles-mcp.json");
      const link = join(home, "mcp.json");
      await writeFile(target, JSON.stringify({ mcpServers: { s: { command: "echo" } } }));
      await symlink(target, link);

      const res = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "s",
        enabled: false,
      });
      expect(res.ok).toBe(true);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({
        mcpServers: { s: { command: "echo", enabled: false } },
      });
    });
  });

  it("re-reads under lock to preserve concurrent sibling edits and refuses to overwrite damaged JSON", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      const globalPath = join(home, "mcp.json");
      await writeFile(globalPath, JSON.stringify({ mcpServers: { a: { command: "echo" } } }));

      // Hold the lock, inject a concurrent sibling server edit, then release.
      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((r) => {
        releaseLock = r;
      });
      let lockAcquired!: () => void;
      const acquired = new Promise<void>((r) => {
        lockAcquired = r;
      });

      const holder = withSettingsLock(globalPath, async () => {
        lockAcquired();
        await lockReleased;
        await writeFile(
          globalPath,
          JSON.stringify({
            mcpServers: {
              a: { command: "echo" },
              concurrent_sibling: { command: "true" },
            },
          }),
        );
      });

      await acquired;
      const writePromise = setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "a",
        enabled: false,
      });
      // Release after a short tick so setMcpServerEnabled waits on the lock and re-reads after.
      await Bun.sleep(25);
      releaseLock();
      const [res] = await Promise.all([writePromise, holder]);
      expect(res.ok).toBe(true);
      expect(JSON.parse(await readFile(globalPath, "utf8"))).toEqual({
        mcpServers: {
          a: { command: "echo", enabled: false },
          concurrent_sibling: { command: "true" },
        },
      });

      // Damaged JSON is left untouched with a value-free error.
      const damaged = '{ "mcpServers": { "a": "SECRET_DAMAGED_VALUE" ';
      await writeFile(globalPath, damaged);
      const damagedRes = await setMcpServerEnabled({
        home,
        repoRoot,
        projectTrust,
        server: "a",
        enabled: true,
        scope: "global",
      });
      expect(damagedRes.ok).toBe(false);
      if (!damagedRes.ok) {
        expect(damagedRes.code).toBe("invalid_config");
        expect(damagedRes.message).not.toContain("SECRET_DAMAGED_VALUE");
      }
      expect(await readFile(globalPath, "utf8")).toBe(damaged);
    });
  });

  it.skipIf(noSymlinks)(
    "refuses writing when .coding-agent is an escaping symlink without creating files outside repoRoot",
    async () => {
      await withTemporaryDirectory(async (dir) => {
        const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
        const outsideDir = join(dir, "outside-config");
        await mkdir(outsideDir, { recursive: true });
        await writeFile(
          join(home, "mcp.json"),
          JSON.stringify({ mcpServers: { shared: { command: "echo" } } }),
        );
        await rm(join(repoRoot, ".coding-agent"), { recursive: true, force: true });
        await symlink(outsideDir, join(repoRoot, ".coding-agent"));

        const res = await setMcpServerEnabled({
          home,
          repoRoot,
          projectTrust,
          server: "shared",
          enabled: false,
          scope: "repo",
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("write_failed");
          expect(res.message).toContain("outside");
        }
        expect(await stat(join(outsideDir, "mcp.json")).catch(() => undefined)).toBeUndefined();
      });
    },
  );
});

describe("client MCP servers", () => {
  it("validates shape and names with value-free errors", () => {
    const valid = parseClientMcpServers({
      local_stdio: {
        command: "mcp-bin",
        args: ["--flag"],
        env: { DOCS_TOKEN: "${LITERAL_NOT_EXPANDED}" },
        cwd: "sub",
        timeout: 30,
        connectTimeout: 200,
        protocol: "2026-07-28",
        description: "Client stdio",
      },
      remote_http: {
        type: "streamable-http",
        url: "https://mcp.example.com/rpc",
        headers: { "X-Api-Key": "secret-header-value" },
      },
      loopback_http: {
        url: "http://127.0.0.1:4321/mcp",
      },
    });
    expect(valid.ok).toBe(true);

    const invalidCases: Array<{
      readonly label: string;
      readonly input: unknown;
      readonly secret?: string;
    }> = [
      { label: "non-object root", input: [] },
      { label: "invalid name", input: { "bad name": { command: "echo" } } },
      {
        label: "normalization collision",
        input: { "my-server": { command: "a" }, my_server: { command: "b" } },
      },
      { label: "partial entry", input: { only_enabled: { enabled: false } } },
      {
        label: "sse transport",
        input: { sse_srv: { type: "sse", url: "https://secret-sse.example/sse" } },
        secret: "secret-sse.example",
      },
      {
        label: "auth.provider",
        input: { fwd: { command: "echo", auth: { provider: "secret-provider" } } },
        secret: "secret-provider",
      },
      {
        label: "both command and url",
        input: { both: { command: "secret-cmd", url: "https://secret-url.example" } },
        secret: "secret-url.example",
      },
      {
        label: "non-loopback http url",
        input: { insecure: { url: "http://secret-host.example/mcp" } },
        secret: "secret-host.example",
      },
      {
        label: "static Authorization with oauth",
        input: {
          auth_conflict: {
            url: "https://mcp.example.com/rpc",
            headers: { Authorization: "Bearer super-secret-tok" },
            oauth: { clientId: "cid", clientSecret: "oauth-secret-val" },
          },
        },
        secret: "super-secret-tok",
      },
      {
        label: "negative timeout",
        input: {
          bad_timeout: {
            command: "echo",
            env: { API_KEY: "do-not-leak-key" },
            timeout: -5,
          },
        },
        secret: "do-not-leak-key",
      },
      {
        label: "invalid callbackPort",
        input: {
          bad_port: {
            url: "https://mcp.example.com/rpc",
            oauth: { callbackPort: 0, clientSecret: "secret-oauth-999" },
          },
        },
        secret: "secret-oauth-999",
      },
    ];

    for (const testCase of invalidCases) {
      const parsed = parseClientMcpServers(testCase.input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok && testCase.secret !== undefined) {
        expect(parsed.message).not.toContain(testCase.secret);
      }
    }

    const badName = parseClientMcpServers({ "GitHub MCP": { command: "echo" } });
    expect(badName.ok).toBe(false);
    if (!badName.ok) {
      expect(badName.server).toBe("GitHub MCP");
      expect(badName.message).toContain('"GitHub MCP"');
    }
  });

  it("keeps values literal without env expansion and registers only secret values >= 8 chars", () => {
    const parsed = parseClientMcpServers({
      stdio_srv: {
        command: "~/bin/mcp",
        args: ["~/work"],
        cwd: "nested",
        env: {
          API_KEY: "${NOT_EXPANDED}",
          MY_TOKEN: "tok12345",
          CLIENT_SECRET: "sec-value-1",
          DB_PASSWORD: "pw-value-1",
          OAUTH_FLAG: "auth-value-1",
          PRIVATE_KEY:
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\nshort\n-----END PRIVATE KEY-----",
          SHORT_TOKEN: "tiny123",
          NODE_ENV: "production",
          APP_HOME: "/Users/alice",
        },
      },
      http_srv: {
        url: "https://mcp.example.com/rpc",
        headers: {
          Authorization: "Bearer bearer-secret-token",
          "X-Spaced-Auth": "  Basic spaced-secret-token  ",
          "X-Api-Key": "header-secret-1\n",
          "X-Custom-Header": "custom-secret-88",
          "X-Short": "1234567",
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json, text/plain",
          "User-Agent": "coding-agent-test/1.0",
        },
      },
      oauth_srv: {
        url: "https://oauth.example.com/rpc",
        oauth: {
          clientSecret: "oauth-literal-${SECRET}",
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const redactor = createAddOnlyRedactor();
    const servers = finalizeClientMcpServers(parsed.entries, {
      repoRoot: resolve("/repo-root"),
      homeDir: "/home/tester",
      redactor,
    });

    const stdioServer = servers.get("stdio_srv");
    expect(stdioServer).toMatchObject({
      transport: "stdio",
      source: "client",
      command: "/home/tester/bin/mcp",
      args: ["/home/tester/work"],
      cwd: resolve("/repo-root", "nested"),
      env: {
        API_KEY: "${NOT_EXPANDED}",
        MY_TOKEN: "tok12345",
      },
    });

    const httpServer = servers.get("http_srv");
    expect(httpServer).toMatchObject({
      transport: "streamable-http",
      source: "client",
    });
    const oauthServer = servers.get("oauth_srv");
    expect(oauthServer).toMatchObject({
      transport: "streamable-http",
      source: "client",
      oauth: { clientSecret: "oauth-literal-${SECRET}" },
    });

    // Secret env values >= 8 chars and non-harmless header values >= 8 chars are redacted.
    expect(redactor.redact("${NOT_EXPANDED}")).toBe("[redacted]");
    expect(redactor.redact("tok12345")).toBe("[redacted]");
    expect(redactor.redact("sec-value-1")).toBe("[redacted]");
    expect(redactor.redact("pw-value-1")).toBe("[redacted]");
    expect(redactor.redact("auth-value-1")).toBe("[redacted]");
    expect(redactor.redact("-----BEGIN PRIVATE KEY-----")).toBe("[redacted]");
    expect(redactor.redact("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw")).toBe("[redacted]");
    expect(redactor.redact("-----END PRIVATE KEY-----")).toBe("[redacted]");
    expect(redactor.redact("short")).toBe("short");
    expect(redactor.redact("Bearer bearer-secret-token")).toBe("[redacted]");
    expect(redactor.redact("bearer-secret-token")).toBe("[redacted]");
    expect(redactor.redact("spaced-secret-token")).toBe("[redacted]");
    expect(redactor.redact("header-secret-1")).toBe("[redacted]");
    expect(redactor.redact("custom-secret-88")).toBe("[redacted]");
    expect(redactor.redact("oauth-literal-${SECRET}")).toBe("[redacted]");

    // Short values, non-secret env values, and harmless header values remain untouched.
    expect(redactor.redact("tiny123")).toBe("tiny123");
    expect(redactor.redact("production")).toBe("production");
    expect(redactor.redact("/Users/alice")).toBe("/Users/alice");
    expect(redactor.redact("1234567")).toBe("1234567");
    expect(redactor.redact("application/json; charset=utf-8")).toBe(
      "application/json; charset=utf-8",
    );
    expect(redactor.redact("application/json, text/plain")).toBe("application/json, text/plain");
    expect(redactor.redact("coding-agent-test/1.0")).toBe("coding-agent-test/1.0");
  });

  it("replaces matching Global and trusted Repo entries completely without finalizing them", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir);
      await writeFile(
        join(home, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            shared: {
              command: "old-global",
              args: ["--old"],
              env: { MISSING: "${DEFINITELY_UNSET}" },
            },
          },
        }),
      );
      await writeFile(
        join(repoRoot, ".coding-agent", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            shared: {
              command: "old-repo",
              description: "repo desc",
            },
          },
        }),
      );

      const parsed = parseClientMcpServers({
        shared: { command: "client-cmd", enabled: false },
        only_client: { command: "only-cmd" },
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const clientServers = finalizeClientMcpServers(parsed.entries, { repoRoot });

      const loaded = await loadMcpConfig({
        home,
        repoRoot,
        projectTrust,
        env: {},
        clientServers,
      });

      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.servers.get("shared")).toEqual({
        name: "shared",
        source: "client",
        transport: "stdio",
        command: "client-cmd",
        args: [],
        env: {},
        enabled: false,
        timeout: 60,
        connectTimeout: 30,
        protocol: "auto",
      });
      expect(loaded.serverSources.get("shared")).toEqual({
        global: true,
        repo: true,
        winning: "client",
      });
      expect(loaded.serverSources.get("only_client")).toEqual({
        global: false,
        repo: false,
        winning: "client",
      });
    });
  });

  it("loads Client servers even when Repository MCP Configuration File is untrusted", async () => {
    await withTemporaryDirectory(async (dir) => {
      const { home, repoRoot, projectTrust } = await setupTrustedProject(dir, {
        defaultProjectTrust: "never",
      });
      await writeFile(
        join(repoRoot, ".coding-agent", "mcp.json"),
        JSON.stringify({ mcpServers: { repo_only: { command: "repo-cmd" } } }),
      );
      const parsed = parseClientMcpServers({ client_only: { command: "client-cmd" } });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const clientServers = finalizeClientMcpServers(parsed.entries, { repoRoot });

      const loaded = await loadMcpConfig({
        home,
        repoRoot,
        projectTrust,
        clientServers,
      });

      expect(loaded.repoSkippedUntrusted).toBe(true);
      expect(loaded.notices).toEqual([MCP_UNTRUSTED_REPO_NOTICE]);
      expect([...loaded.servers.keys()]).toEqual(["client_only"]);
    });
  });
});
